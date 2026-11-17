// 端到端会话日志解码：打印 header、approval/policy、permission/preset、permission/knobs、subagent 事件、session/end-seed、工具调用概览。
// 用法：node tools/e2e-decode.mjs <会话目录或日志文件绝对路径>
import { currentSessionLog, readSessionLog } from './session-log.mjs';
import { statSync } from 'node:fs';

const input = process.argv[2];
if (!input) {
  console.error('usage: node tools/e2e-decode.mjs <sessionDirOrFile>');
  process.exit(1);
}
let file = input;
try {
  if (statSync(input).isDirectory()) {
    // 取当前代（最高 vN）——字典序在 v10+ 会选错代，代次口径走共用 session-log.mjs。
    const current = currentSessionLog(input);
    if (current === undefined) {
      console.error('no session log in directory');
      process.exit(1);
    }
    file = current.file;
  }
} catch {
  // 当文件处理
}
const lines = readSessionLog(file).split('\n').filter((line) => line.trim().length > 0);
console.log(`=== ${file}`);
const header = JSON.parse(lines[0]);
console.log(`header.id=${header.id} parentSession=${header.parentSession ?? '-'} delegationDepth=${header.delegationDepth ?? '-'} isSeeded=${header.isSeeded ?? '-'} origin=${header.origin ?? '-'}`);
const events = lines.slice(1).map((line) => JSON.parse(line));
for (const event of events) {
  const t = event.type;
  if (
    t === 'approval/policy' || t === 'permission/preset' || t === 'permission/knobs' ||
    t === 'subagent/descriptor' || t === 'session/end-seed'
  ) {
    console.log(`seq=${event.seq ?? '-'} ${t} ${JSON.stringify(event.data).slice(0, 240)}`);
  }
}
const toolNames = [];
for (const event of events) {
  const name = event.data?.name ?? event.data?.toolName ?? event.data?.tool?.name;
  if (typeof name === 'string' && (event.type.includes('tool') || event.type === 'assistant/message')) toolNames.push(name);
}
console.log(`(工具名序列: ${toolNames.join(' > ') || '-'}; 总事件 ${events.length})`);
console.log('尾部事件类型:', events.slice(-10).map((e) => `${e.seq ?? '?'}:${e.type}`).join(' '));
