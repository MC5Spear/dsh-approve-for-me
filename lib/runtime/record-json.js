/**
 * 记录行的增量 JSON 字段读取（design §8.4）。
 *
 * 列表只需投影字段、索引只需审批标识与行类型，不为它们把整条旧大行读进内存或 `JSON.parse`
 * 整行。小行仍交给 `JSON.parse` 得到精确结果；超过上界的大行按块喂给本扫描器，只保留目标
 * 顶层字段，其余值（包括嵌套对象、数组和长字符串）边读边跳过，同时保留整行语法是否完整的
 * 判断。扫描器不写任何东西，也不决定哪些字段可出站。
 * @module dsh-approve-for-me/runtime/record-json
 */

const isWhitespace = (ch) => ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';

/**
 * 顶层 JSON 对象字段扫描器。支持分块喂入（多字节字符由调用方的 `StringDecoder` 切好）。
 */
export class JsonTopLevelScanner {
  /**
   * @param {Iterable<string>} fields - 需要保留值的顶层字段名。
   * @param {{maxString?: number}} [options] - `maxString` 是目标字符串值允许的最大字符数。
   */
  constructor(fields, options = {}) {
    this.fields = new Set(fields);
    this.maxString = Number.isSafeInteger(options.maxString) && options.maxString > 0 ? options.maxString : 4096;
    this.values = Object.create(null);
    this.invalid = false;
    this.state = 'root';
    this.token = '';
    this.key = '';
    this.escaped = false;
    this.depth = 0;
    this.stack = [];
    this.capture = false;
    this.tooLong = false;
  }

  /** @param {string} text - 当前行的一段文本。 */
  feed(text) {
    if (this.invalid || text.length === 0) return;
    for (const ch of text) {
      if (this.invalid) return;
      this.#step(ch);
    }
  }

  /** @returns {{valid: boolean, values: Record<string, unknown>}} 整行是否完整、目标字段值。 */
  finish() {
    if (!this.invalid && this.state !== 'end') this.invalid = true;
    return { valid: !this.invalid, values: this.values };
  }

  #appendToken(ch, limit) {
    if (this.token.length < limit) {
      this.token += ch;
      return;
    }
    this.tooLong = true;
  }

  #closeString() {
    if (!this.tooLong) {
      try {
        const value = JSON.parse(this.token);
        if (this.capture) this.values[this.key] = value;
        if (this.state === 'keyString') this.key = value;
      } catch {
        this.invalid = true;
      }
    } else if (this.state === 'keyString') {
      this.invalid = true;
    }
  }

  #finishPrimitive() {
    if (this.token.length === 0) {
      this.invalid = true;
      return;
    }
    try {
      const value = JSON.parse(this.token);
      if (this.capture) this.values[this.key] = value;
    } catch {
      this.invalid = true;
    }
  }

  #step(ch) {
    switch (this.state) {
      case 'root':
        if (isWhitespace(ch)) return;
        if (ch !== '{') {
          this.invalid = true;
          return;
        }
        this.state = 'keyOrEnd';
        return;
      case 'keyOrEnd':
        if (isWhitespace(ch)) return;
        if (ch === '}') {
          this.state = 'end';
          return;
        }
        if (ch !== '"') {
          this.invalid = true;
          return;
        }
        this.token = '"';
        this.escaped = false;
        this.tooLong = false;
        this.capture = false;
        this.state = 'keyString';
        return;
      case 'keyString': {
        if (this.escaped) {
          this.#appendToken(ch, 1024);
          this.escaped = false;
          return;
        }
        if (ch === '\\') {
          this.#appendToken(ch, 1024);
          this.escaped = true;
          return;
        }
        if (ch === '\n' || ch === '\r') {
          this.invalid = true;
          return;
        }
        this.#appendToken(ch, 1024);
        if (ch === '"') {
          const raw = this.token;
          const wasTooLong = this.tooLong;
          this.tooLong = false;
          if (wasTooLong) {
            this.invalid = true;
            return;
          }
          try {
            this.key = JSON.parse(raw);
          } catch {
            this.invalid = true;
            return;
          }
          this.state = 'colon';
        }
        return;
      }
      case 'colon':
        if (isWhitespace(ch)) return;
        if (ch !== ':') {
          this.invalid = true;
          return;
        }
        this.state = 'valueStart';
        return;
      case 'valueStart':
        if (isWhitespace(ch)) return;
        this.capture = this.fields.has(this.key);
        this.tooLong = false;
        if (ch === '"') {
          this.token = '"';
          this.escaped = false;
          this.state = 'valueString';
          return;
        }
        if (ch === '{' || ch === '[') {
          this.stack = [ch === '{' ? '}' : ']'];
          this.state = 'nested';
          return;
        }
        this.token = '';
        this.#appendToken(ch, 256);
        this.state = 'primitive';
        return;
      case 'valueString': {
        if (this.escaped) {
          if (this.capture) this.#appendToken(ch, this.maxString + 2);
          this.escaped = false;
          return;
        }
        if (ch === '\\') {
          if (this.capture) this.#appendToken(ch, this.maxString + 2);
          this.escaped = true;
          return;
        }
        if (ch === '\n' || ch === '\r') {
          this.invalid = true;
          return;
        }
        if (this.capture) this.#appendToken(ch, this.maxString + 2);
        if (ch === '"') {
          if (this.capture) {
            if (!this.tooLong) {
              try {
                this.values[this.key] = JSON.parse(this.token);
              } catch {
                this.invalid = true;
              }
            }
          }
          this.state = 'afterValue';
        }
        return;
      }
      case 'nested': {
        // 嵌套值里的字符串同样跟踪转义，字符串内的括号不算结构。
        if (this.inNestedString) {
          if (this.escaped) {
            this.escaped = false;
          } else if (ch === '\\') {
            this.escaped = true;
          } else if (ch === '\n' || ch === '\r') {
            this.invalid = true;
          } else if (ch === '"') {
            this.inNestedString = false;
          }
          return;
        }
        if (ch === '"') {
          this.inNestedString = true;
          this.escaped = false;
          return;
        }
        if (ch === '{') this.stack.push('}');
        else if (ch === '[') this.stack.push(']');
        else if (ch === '}' || ch === ']') {
          if (this.stack.pop() !== ch) {
            this.invalid = true;
            return;
          }
          if (this.stack.length === 0) this.state = 'afterValue';
        }
        return;
      }
      case 'primitive':
        if (isWhitespace(ch)) {
          this.#finishPrimitive();
          if (!this.invalid) this.state = 'afterValue';
          return;
        }
        if (ch === ',' || ch === '}') {
          this.#finishPrimitive();
          if (this.invalid) return;
          this.state = ch === ',' ? 'keyOrEnd' : 'end';
          return;
        }
        if (ch === '"' || ch === '{' || ch === '[' || ch === ']') {
          this.invalid = true;
          return;
        }
        this.#appendToken(ch, 256);
        if (this.tooLong) this.invalid = true;
        return;
      case 'afterValue':
        if (isWhitespace(ch)) return;
        if (ch === ',') {
          this.state = 'keyOrEnd';
          return;
        }
        if (ch === '}') {
          this.state = 'end';
          return;
        }
        this.invalid = true;
        return;
      case 'end':
        if (!isWhitespace(ch)) this.invalid = true;
        return;
      default:
        this.invalid = true;
    }
  }
}
