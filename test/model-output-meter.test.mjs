import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModelOutputMeter } from '../lib/model-output-meter.mjs';

/** 文本块的 UTF-8 字节数（对照用）。 */
const bytes = (text) => new TextEncoder().encode(text).length;

test('计量器：正文与推理增量逐块累计；块起始不计数', () => {
	const meter = createModelOutputMeter();
	assert.equal(meter.push({ type: 'block-start', index: 0, blockType: 'text' }).accepted, false);
	assert.deepEqual(meter.push({ type: 'text-delta', index: 0, text: 'hello' }), { accepted: true });
	assert.deepEqual(meter.push({ type: 'text-delta', index: 0, text: ' world' }), { accepted: true });
	assert.equal(meter.total(), bytes('hello world'));
	meter.push({ type: 'block-start', index: 1, blockType: 'reasoning' });
	meter.push({ type: 'reasoning-delta', index: 1, text: 'think' });
	assert.equal(meter.total(), bytes('hello world') + bytes('think'));
});

test('计量器：工具参数累计，ID/名称与事件封装不计', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'block-start', index: 0, blockType: 'tool-call' });
	meter.push({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'history_search', argumentsDelta: '{"q":"' });
	meter.push({ type: 'tool-call-delta', index: 0, argumentsDelta: '中文"}' });
	assert.equal(meter.total(), bytes('{"q":"中文"}'));
});

test('计量器：首个 block-end 以完整块替换——净增为零、缩短、加长三种差值', () => {
	const zero = createModelOutputMeter();
	zero.push({ type: 'text-delta', index: 0, text: 'abc' });
	zero.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'abc' } });
	assert.equal(zero.total(), bytes('abc'), '结束事件重带相同正文净增为零');

	const shorter = createModelOutputMeter();
	shorter.push({ type: 'text-delta', index: 0, text: 'abcdef' });
	shorter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'ab' } });
	assert.equal(shorter.total(), bytes('ab'), 'pi-ai 结束重序列化可能缩短：按替换语义减少');

	const longer = createModelOutputMeter();
	longer.push({ type: 'text-delta', index: 0, text: 'ab' });
	longer.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'abcdef' } });
	assert.equal(longer.total(), bytes('abcdef'), '结束块加长按替换语义增加');

	const args = createModelOutputMeter();
	args.push({ type: 'tool-call-delta', index: 0, argumentsDelta: '{"x":' });
	args.push({ type: 'block-end', index: 0, block: { type: 'tool-call', arguments: '{"x":1}' } });
	assert.equal(args.total(), bytes('{"x":1}'));
});

test('计量器：只发结束块计入全部内容（无增量协议）', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'whole' } });
	assert.equal(meter.total(), bytes('whole'));
});

test('计量器：无 block-start 的合法增量按类型自建状态（与宿主 ensure 同形）', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 3, text: 'late' });
	meter.push({ type: 'tool-call-delta', index: 7, argumentsDelta: '{}' });
	assert.equal(meter.total(), bytes('late') + bytes('{}'));
});

test('计量器：已关闭索引的迟到增量与重复结束忽略', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: 'done' });
	meter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'done' } });
	assert.equal(meter.push({ type: 'text-delta', index: 0, text: ' straggler' }).ignored, 'closed');
	assert.equal(meter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'other' } }).ignored, 'duplicate-end');
	assert.equal(meter.total(), bytes('done'));
});

test('计量器：中文字节按 UTF-8 计', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: '审查中' });
	assert.equal(meter.total(), 9);
});

test('计量器：跨增量 UTF-16 代理对在块内配对（3+3 折为 4）', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: '\ud83d' });
	assert.equal(meter.total(), 3, '孤立高代理按 TextEncoder 计 3');
	meter.push({ type: 'text-delta', index: 0, text: '\ude00' });
	assert.equal(meter.total(), 4, '低代理配对后整对 4 字节（补正 −2）');

	const orphan = createModelOutputMeter();
	orphan.push({ type: 'text-delta', index: 0, text: '\ud83d' });
	orphan.push({ type: 'text-delta', index: 0, text: 'x' });
	assert.equal(orphan.total(), 4, '不配对时高代理保持 3（U+FFFD 形态）');

	const two = createModelOutputMeter();
	two.push({ type: 'text-delta', index: 0, text: '\ud83d' });
	two.push({ type: 'text-delta', index: 0, text: '\ud83d' });
	two.push({ type: 'text-delta', index: 0, text: '\ude00' });
	assert.equal(two.total(), 7, '高+高+低＝孤立3＋配对4');

	const inside = createModelOutputMeter();
	inside.push({ type: 'text-delta', index: 0, text: '\ud83d\ude00' });
	assert.equal(inside.total(), 4, '同增量内配对天然正确');
});

test('计量器：配对不跨块——block-end 替换后挂起清除', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: '\ud83d' });
	meter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'a\ud83d\ude00b' } });
	meter.push({ type: 'text-delta', index: 1, text: '\ude00' });
	assert.equal(meter.total(), bytes('a\ud83d\ude00b') + 3, '下一块的孤立低代理自计 3，不回配上一块');
});

test('计量器：usage 与 finish 字节增量为零；finish 后事件一律忽略', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: 'abc' });
	assert.equal(meter.push({ type: 'usage', usage: { inputTokens: 1 } }).accepted, false);
	assert.equal(meter.push({ type: 'finish', reason: { kind: 'stop' } }).accepted, false);
	assert.equal(meter.terminated(), true);
	assert.equal(meter.total(), bytes('abc'));
	assert.equal(meter.push({ type: 'text-delta', index: 1, text: 'after' }).ignored, 'terminated');
	assert.equal(meter.push({ type: 'finish', reason: { kind: 'stop' } }).ignored, 'terminated');
	assert.equal(meter.total(), bytes('abc'), '终止后数据拒用，计量与组装器同判（调用方停止推送）');
});

test('计量器：未知事件类型与畸形块按协议故障上报，不伪报字节截停', () => {
	const meter = createModelOutputMeter();
	assert.ok(String(meter.push({ type: 'whatever' }).fault).startsWith('stream-chunk-unknown-kind:'));
	assert.equal(meter.push(null).fault, 'stream-chunk-malformed');
	assert.equal(meter.push({ type: 'block-end', index: 0, block: { type: 'mystery' } }).fault, 'stream-block-end-unknown-type');
	assert.equal(meter.total(), 0);
});

test('计量器：多块交错累计互不串扰', () => {
	const meter = createModelOutputMeter();
	meter.push({ type: 'text-delta', index: 0, text: 'a' });
	meter.push({ type: 'tool-call-delta', index: 1, argumentsDelta: '{"i":' });
	meter.push({ type: 'text-delta', index: 0, text: 'b' });
	meter.push({ type: 'reasoning-delta', index: 2, text: 'r' });
	meter.push({ type: 'block-end', index: 1, block: { type: 'tool-call', arguments: '{"i":1}' } });
	assert.equal(meter.total(), bytes('ab') + bytes('{"i":1}') + bytes('r'));
});

test('计量器：分项观测按正文、推理与工具参数分列，合计等于总量；结束块替换同步修正', () => {
	const meter = createModelOutputMeter();
	assert.deepEqual(meter.breakdown(), { text: 0, reasoning: 0, toolArguments: 0 });
	meter.push({ type: 'text-delta', index: 0, text: 'ab' });
	meter.push({ type: 'reasoning-delta', index: 1, text: '思考' });
	meter.push({ type: 'tool-call-delta', index: 2, argumentsDelta: '{"x":' });
	assert.deepEqual(meter.breakdown(), { text: 2, reasoning: 6, toolArguments: 5 });
	// 结束块按完整内容替换：只改本块所属分项。
	meter.push({ type: 'block-end', index: 2, block: { type: 'tool-call', arguments: '{"x":1}' } });
	meter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'abcdef' } });
	meter.push({ type: 'block-end', index: 1, block: { type: 'reasoning', text: '思考' } });
	assert.deepEqual(meter.breakdown(), { text: 6, reasoning: 6, toolArguments: 7 });
	const parts = meter.breakdown();
	assert.equal(parts.text + parts.reasoning + parts.toolArguments, meter.total());
	// 迟到增量与重复结束不改分项。
	meter.push({ type: 'text-delta', index: 0, text: 'zz' });
	meter.push({ type: 'block-end', index: 1, block: { type: 'reasoning', text: '别的' } });
	assert.deepEqual(meter.breakdown(), { text: 6, reasoning: 6, toolArguments: 7 });
	// 返回值是快照：改它不影响后续观测。
	const snap = meter.breakdown();
	snap.text = 999;
	assert.equal(meter.breakdown().text, 6);
});
