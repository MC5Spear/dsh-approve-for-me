/**
 * zh 注入归属字节核对。
 *
 * 用法：node tools/probe-zh-bytes.mjs <session.v4.jsonl.zstd> <审计 injectBytes> [out]
 *
 * 判据（全部写进报告档并打印，任一不满足退出 1；判据 4 以审计 injectBytes > 0 为前提，
 * ≤0 时无注入可核、静默跳过）：
 *  1) 会话日志存在 `source.kind='plugin:approve-for-me'` 的注入消息（结构核验：行解析成
 *     规范事件后按声明式消息事件 `agent/inbox/spliced`／`user/message` 等的消息 source
 *     字段判定，不做 JSON 全文子串匹配——正文里出现插件名不算注入）；
 *  2) 注入文本与 `allowText(fields,'zh')` 逐字节相等（head/工具/命令/理由/tail 模板结构核验）；
 *  3) 同 fields 的 en 模板与之不等（语言方向证明：不是 en 文本在凑数）；
 *  4) 注入文本 UTF-8 字节数＝审计行 `injectBytes`（无截断直存）；
 *  5) 每条注入所在轮次在注入**之后**有同轮 `turn/end` 收尾：优先按注入事件自带的
 *     `data.turn` 核对同轮 end；无该字段时按轮次边界（`turn/start`/`turn/end` 配对，与
 *     `lib/transcript.js` 的 `turnBoundariesOf` 同口径）定位注入所在轮。两者都定位不到时
 *     不用「任意 end 存在」近似——历史轮的 end 不能充当本次注入轮的完成，按「无法证明
 *     本轮收尾」失败。
 * @module tools/probe-zh-bytes
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { messagesOfEvent, parseSessionEvents, readSessionLog } from './session-log.mjs';
import { allowText } from '../lib/gate.js';
import { turnBoundariesOf } from '../lib/transcript.js';
import { outputDir } from './local-config.mjs';

const PLUGIN_SOURCE = 'plugin:approve-for-me';
/** zh 放行模板正文锚（区别于拒绝等其他插件文案）。 */
const ZH_ANCHOR = '已自动放行';

/**
 * 注入消息文本：content 的 text 块按行拼接（与 probe-zh-inject 的提取口径一致）。
 * @param {object} message - 声明式消息。
 * @returns {string} 消息文本。
 */
function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join('\n');
}

/**
 * 判定一条注入事件所在轮次是否在其后收尾（判据 5 的绑定次序见头注）。
 * @param {object[]} events - 规范化事件（宿主追加序）。
 * @param {number} index - 注入事件下标。
 * @returns {{turn: number|null, binding: 'turn'|'boundary'|'unresolved', ended: boolean}}
 *   轮次号、绑定方式与收尾结论。
 */
function turnCompletionOf(events, index) {
  const own = events[index]?.data?.turn;
  if (Number.isSafeInteger(own) && own >= 0) {
    const ended = events.some((event, at) => at > index && event?.type === 'turn/end' && event?.data?.turn === own);
    return { turn: own, binding: 'turn', ended };
  }
  for (const boundary of turnBoundariesOf(events)) {
    if (index > boundary.startIdx && index < boundary.endIdx) {
      return { turn: boundary.turn, binding: 'boundary', ended: boundary.open !== true };
    }
  }
  return { turn: null, binding: 'unresolved', ended: false };
}

/**
 * 核对一份会话日志明文（探针核心，测试直测；不做文件读写）。
 * @param {string} text - `readSessionLog` 的明文。
 * @param {number} auditBytes - 审计行 `injectBytes`（≤0 跳过判据 4）。
 * @returns {{code: number, report: string[]}} 退出码与报告行。
 */
export function assessSessionText(text, auditBytes) {
  const { lines, events } = parseSessionEvents(text);
  const report = [`rows: ${lines}`];
  let turnEnds = 0;
  /** 结构核验的注入消息：按事件－消息对收集（同消息出现在 inbox 与持久化两处时各记一行）。 */
  const injected = [];
  events.forEach((event, index) => {
    if (event.type === 'turn/end') turnEnds += 1;
    for (const message of messagesOfEvent(event)) {
      if (message?.source?.kind !== PLUGIN_SOURCE) continue;
      const body = textOfMessage(message);
      if (!body.includes(ZH_ANCHOR)) continue;
      injected.push({ type: event.type, seq: event.seq, body, completion: turnCompletionOf(events, index) });
    }
  });
  report.push('', `plugin-source messages with zh allow text: ${injected.length}`, `turn/end events: ${turnEnds}`, '');

  const failures = [];
  if (injected.length === 0) failures.push(`未找到 source.kind=${PLUGIN_SOURCE} 的 zh 放行注入消息`);

  const template = allowText({ tool: '§T§', command: '§C§', reason: '§R§' }, 'zh');
  const parts = template.split('\n');
  for (const { type, seq, body, completion } of injected) {
    const where = `${type}${seq !== undefined ? ` seq=${seq}` : ''}`;
    const lines2 = body.split('\n');
    const tool = lines2[1]?.startsWith(parts[1].split('§T§')[0]) ? lines2[1].slice(parts[1].split('§T§')[0].length) : undefined;
    const command = lines2[2]?.startsWith(parts[2].split('§C§')[0]) ? lines2[2].slice(parts[2].split('§C§')[0].length) : undefined;
    const reason = lines2[3]?.startsWith(parts[3].split('§R§')[0]) ? lines2[3].slice(parts[3].split('§R§')[0].length) : undefined;
    const expected = allowText({ tool, command, reason }, 'zh');
    const expectedEn = allowText({ tool, command, reason }, 'en');
    const bytes = Buffer.byteLength(body, 'utf8');
    const equal = body === expected;
    const differsFromEn = body !== expectedEn;
    if (!equal) failures.push(`${where}: 注入文本与 zh 模板逐字节不等`);
    if (!differsFromEn) failures.push(`${where}: 注入文本与 en 模板相等（语言方向存疑）`);
    if (auditBytes > 0 && bytes !== auditBytes) failures.push(`${where}: 字节数 ${bytes} ≠ 审计 injectBytes ${auditBytes}`);
    if (!completion.ended) {
      const why = completion.binding === 'unresolved'
        ? '所在轮次无法绑定（无 data.turn，也不在任何轮次边界内）'
        : `所在轮次（turn=${completion.turn}）在注入之后无同轮 turn/end`;
      failures.push(`${where}: ${why}——旧轮的 end 不算本次注入轮完成`);
    }
    report.push(`--- row kind=${type} seq=${seq ?? '-'} turn=${completion.turn ?? '?'} binding=${completion.binding} turnEnd=${completion.ended ? 'yes' : 'no'} bytes=${bytes} ===zhTemplate:${equal} !==enTemplate:${differsFromEn}`);
    report.push(...lines2.map((line) => `  | ${line}`));
    report.push(`  tool=${JSON.stringify(tool)}`);
    report.push(`  command=${JSON.stringify(command)}`);
    report.push(`  reason=${JSON.stringify(reason)}`);
    report.push('');
  }

  report.push(failures.length === 0 ? 'RESULT: PASS' : `RESULT: FAIL\n${failures.map((f) => `- ${f}`).join('\n')}`);
  return { code: failures.length === 0 ? 0 : 1, report };
}

/**
 * 命令行入口（可直接调用便于测试）。
 * @param {string[]} args - `[file, injectBytes, out?]`。
 * @returns {Promise<{code: number, report: string[]}>} 退出码与报告行。
 */
export async function cli(args) {
  const [file, auditArg, outArg] = args;
  const auditBytes = Number(auditArg ?? '0');
  const out = outArg ?? join((await outputDir()) ?? '.', 'zh-bytes-dump.txt');
  if (file === undefined) {
    return { code: 2, report: ['用法：node tools/probe-zh-bytes.mjs <session.v4.jsonl.zstd> <injectBytes> [out]'] };
  }
  let text;
  try {
    text = readSessionLog(file);
  } catch (error) {
    return { code: 1, report: [`ERROR 会话日志不可读：${String(error.message ?? error)}`] };
  }
  const { code, report } = assessSessionText(text, auditBytes);
  writeFileSync(out, [`session log: ${file}`, ...report].join('\n'), 'utf8');
  return { code, report: [`session log: ${file}`, ...report] };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, report } = await cli(process.argv.slice(2));
  console.log(report.join('\n'));
  process.exit(code);
}
