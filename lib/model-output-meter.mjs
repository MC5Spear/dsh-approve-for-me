/**
 * dsh-approve-for-me — 模型输出内容计量器（requirements §4.5 第 3/4 条、design §3.6 模型输出计量）。
 *
 * 与宿主 BlockAssembler 并行的轻量字节投影：按 `StreamChunk.index` 维护每块的内容字节数，
 * 不保存第二份正文、不逐事件重扫前缀。口径与结算一致——text/reasoning 计 `chunk.text`、
 * tool-call 计 `chunk.argumentsDelta`（工具 ID/名称/事件封装不计）；首个 `block-end` 以完整
 * 块内容替换累计值（宿主 StreamChunk 的块完结事件只有 `block-end`，不接受其他整块形状）。
 * 块内容**替换**该索引现值（结束事件重带相同正文净增为零；pi-ai 适配器在结束时重序列化
 * 工具参数可能产生正/负/零差值——替换语义与宿主组装器的「首个结束块替换草稿」一致）。
 * 已关闭索引的迟到增量与重复结束按组装器同判忽略；`usage`/`finish` 字节增量为零；
 * 首个 `finish` 之后的事件一律忽略（终止后数据拒用，组装器不再被覆写——调用方负责
 * 同步停止向组装器推送）。UTF-16 代理对在块内跨增量配对（尾高代理挂起，下一增量以低代理
 * 开头时补正 3+3→4 的差值）；不跨块配对（block-end 替换后挂起状态清除）。
 *
 * 本模块只做计量与顺序不变量；停止、结算、与组装结果的核对由审查器负责。
 *
 * 分项观测（`breakdown()`）：同一份内容字节按块类型分列为正文、推理与工具参数，合计恒等于
 * `total()`。它只用于说明计量口径与诊断，不参与上限判定。
 *
 * @module dsh-approve-for-me/model-output-meter
 */

/** 单字节 UTF-8 编码器（跨流共享；TextEncoder 无内部状态，复用安全）。 */
const encoder = new TextEncoder();

/**
 * 文本的 UTF-8 字节数。
 * @param {unknown} text - 任意值；非字符串按 0 计（协议缺口不伪报字节）。
 * @returns {number} 字节数。
 */
const byteLengthOf = (text) => (typeof text === 'string' ? encoder.encode(text).length : 0);

/**
 * 建立一个流的内容计量器。每个模型流一个实例；不跨流复用。
 *
 * @returns {object} 计量器：push(chunk) 送入一个宿主 StreamChunk；total() 返回已接纳
 *   内容投影字节；breakdown() 返回按正文／推理／工具参数分列的字节快照；terminated() 报告
 *   是否已收到首个 finish；push 返回 {accepted, ignored?, fault?}。
 */
export function createModelOutputMeter() {
	/** @type {Map<number, {type: string, bytes: number, closed: boolean, pendingHigh: boolean}>} 按索引的块投影。 */
	const blocks = new Map();
	/** @type {{text: number, reasoning: number, 'tool-call': number}} 按块类型分列的已接纳内容字节。 */
	const byKind = { text: 0, reasoning: 0, 'tool-call': 0 };
	let total = 0;
	let finished = false;

	/**
	 * 块类型归入三个计量类别：正文、推理与工具参数；其他类型按正文计（封装事件不带内容字节）。
	 * @param {unknown} type - 块类型。
	 * @returns {'text' | 'reasoning' | 'tool-call'} 计量类别。
	 */
	const kindOf = (type) => (type === 'reasoning' || type === 'tool-call' ? type : 'text');

	/**
	 * 把一笔差值计入块所属类别与总量（结束块替换可为负，合计保持一致）。
	 * @param {{type: string}} block - 块投影。
	 * @param {number} delta - 内容字节差值。
	 * @returns {void}
	 */
	const account = (block, delta) => {
		byKind[block.type] += delta;
		total += delta;
	};

	/**
	 * 取索引的块投影，不存在则按类型建立（与宿主组装器 ensure 同形：无开始事件的合法增量自建状态）。
	 * @param {number} index - 块索引。
	 * @param {string} type - 块类型（text/reasoning/tool-call）。
	 * @returns {object} 块投影状态。
	 */
	const ensure = (index, type) => {
		let block = blocks.get(index);
		if (block === undefined) {
			block = { type: kindOf(type), bytes: 0, closed: false, pendingHigh: false };
			blocks.set(index, block);
		}
		return block;
	};

	/**
	 * 增量文本的配对补正字节：尾高代理与下一增量首字符为低代理时，3+3 折为 4。
	 * @param {{bytes: number, pendingHigh: boolean}} block - 块投影。
	 * @param {string} text - 本次增量文本。
	 * @returns {number} 本次增量的字节数（含补正）。
	 */
	const deltaBytes = (block, text) => {
		if (typeof text !== 'string' || text.length === 0) return 0;
		let slice = text;
		let correction = 0;
		if (block.pendingHigh && slice.length > 0) {
			const first = slice.charCodeAt(0);
			if (first >= 0xDC00 && first <= 0xDFFF) correction = -2;
		}
		const last = slice.charCodeAt(slice.length - 1);
		block.pendingHigh = last >= 0xD800 && last <= 0xDBFF;
		return byteLengthOf(slice) + correction;
	};

	return {
		/**
		 * 送入一个宿主 StreamChunk（按流序）。
		 * @param {object} chunk - 宿主流事件。
		 * @returns {{accepted: boolean, ignored?: 'closed' | 'terminated' | 'duplicate-end' | 'empty', fault?: string}}
		 *   accepted=内容投影是否推进；fault 存在时按协议故障结算（不是字节截停）。
		 */
		push(chunk) {
			if (chunk === null || typeof chunk !== 'object' || typeof chunk.type !== 'string') {
				return { accepted: false, fault: 'stream-chunk-malformed' };
			}
			if (finished) return { accepted: false, ignored: 'terminated' };
			switch (chunk.type) {
				case 'block-start':
					ensure(chunk.index, chunk.blockType === 'tool-call' ? 'tool-call' : String(chunk.blockType ?? 'text'));
					return { accepted: false, ignored: 'empty' };
				case 'text-delta':
				case 'reasoning-delta': {
					const block = ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning');
					if (block.closed) return { accepted: false, ignored: 'closed' };
					const delta = deltaBytes(block, chunk.text);
					if (delta === 0) return { accepted: false, ignored: 'empty' };
					block.bytes += delta;
					account(block, delta);
					return { accepted: true };
				}
				case 'tool-call-delta': {
					const block = ensure(chunk.index, 'tool-call');
					if (block.closed) return { accepted: false, ignored: 'closed' };
					const delta = deltaBytes(block, chunk.argumentsDelta);
					if (delta === 0) return { accepted: false, ignored: 'empty' };
					block.bytes += delta;
					account(block, delta);
					return { accepted: true };
				}
				case 'block-end': {
					const type = chunk.block?.type;
					if (type !== 'text' && type !== 'reasoning' && type !== 'tool-call') {
						return { accepted: false, fault: 'stream-block-end-unknown-type' };
					}
					const block = ensure(chunk.index, type);
					if (block.closed) return { accepted: false, ignored: 'duplicate-end' };
					// 完整块内容替换现值：正/负/零差值都合法（pi-ai 结束重序列化、纯分块变化）。
					const full = type === 'tool-call' ? byteLengthOf(chunk.block.arguments) : byteLengthOf(chunk.block.text);
					const delta = full - block.bytes;
					block.bytes = full;
					block.closed = true;
					block.pendingHigh = false;
					account(block, delta);
					return { accepted: delta !== 0, ignored: delta === 0 ? 'duplicate-end' : undefined };
				}
				case 'usage':
					return { accepted: false, ignored: 'empty' };
				case 'finish':
					finished = true;
					return { accepted: false, ignored: 'empty' };
				default:
					return { accepted: false, fault: `stream-chunk-unknown-kind:${chunk.type}` };
			}
		},
		/**
		 * 已接纳内容投影总字节（触发停止事件时的精确投影；不是完整回复大小的断言）。
		 * @returns {number} 字节数。
		 */
		total() {
			return total;
		},
		/**
		 * 已接纳内容字节按块类型分列的快照：正文、推理与工具参数；三者之和等于 total()。
		 * 只说明计量口径，不参与上限判定。返回新对象，改动它不影响后续观测。
		 * @returns {{text: number, reasoning: number, toolArguments: number}} 分项字节。
		 */
		breakdown() {
			return { text: byKind.text, reasoning: byKind.reasoning, toolArguments: byKind['tool-call'] };
		},
		/**
		 * 是否已收到首个 finish（终止后数据拒用的判据；后续事件被忽略）。
		 * @returns {boolean} 已终止为 true。
		 */
		terminated() {
			return finished;
		},
	};
}
