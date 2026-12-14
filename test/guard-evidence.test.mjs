import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AFFIRMATIVE_REPLIES,
  GUARD_AUTHORITY_MAX_CHARS,
  GUARD_AUTHORITY_TOTAL_CHARS,
  GUARD_TOOL_CALL_MAX,
  createGuardIndex,
  deriveNamedFiles,
  finalizeGuardEvidence,
  isAffirmativeReply,
  markInstructionWrites,
  mergeGuardIndex,
  noteGuardEvent,
  questionReplyLines,
  recordNamedRead,
} from '../lib/core/guard-evidence.js';

/** 人类消息事件。 */
const humanEvent = (seq, text, kind = 'user') => ({
  seq,
  type: 'user/message',
  category: 'user-authority',
  sourceKind: kind,
  data: { message: { id: `m${seq}`, source: { kind, rpcId: `r${seq}` }, content: [{ type: 'text', text }] } },
});

/** 工具调用事件。 */
const toolEvent = (seq, name, args) => ({ seq, type: 'tool/call', category: 'tool-evidence', sourceKind: 'tool', data: { name, callId: `c${seq}`, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

/** 项目说明事件。 */
const instructionsEvent = (seq, text, files) => ({
  seq,
  type: 'user/message',
  category: 'user-authority',
  sourceKind: 'agent-instructions',
  data: { message: { id: `i${seq}`, source: { kind: 'agent-instructions', changes: files.map((path) => ({ path })) }, content: [{ type: 'text', text }] } },
});

/** 前台询问答复事件（tool/result）。 */
const answerEvent = (seq, questions, answers) => ({ seq, type: 'tool/result', category: 'user-authority', questionAnswer: { callId: `c${seq}`, questions, answers, via: 'foreground-tool-result' } });

const collect = (events, role = 'current') => {  const index = createGuardIndex();
  for (const event of events) noteGuardEvent(index, event, { sessionId: `s-${role}`, role });
  return index;
};

test('人力消息全文进入授权原文，并按来源记区间', () => {
  const index = collect([humanEvent(10, '给 D:\\Q\\proj 授予 Users 完全控制'), humanEvent(11, '继续')]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.authority.length, 2);
  assert.equal(evidence.authority[0].text, '给 D:\\Q\\proj 授予 Users 完全控制');
  assert.deepEqual(evidence.sources[0].ranges, [[10, 11]]);
  assert.equal(evidence.sources[0].contiguous, true);
});

test('developer 消息与人造来源不作为授权原文', () => {
  const index = collect([humanEvent(1, '给 D:\\Q 授予 Users:F', 'agent-message'), humanEvent(2, '给 D:\\Q 授予 Users:F', 'developer')]);
  assert.equal(finalizeGuardEvidence(index).authority.length, 0);
});

test('单条授权原文截到 16000 字符并标记', () => {
  const index = collect([humanEvent(1, 'x'.repeat(GUARD_AUTHORITY_MAX_CHARS + 5))]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(index.authority[0].text.length, GUARD_AUTHORITY_MAX_CHARS);
  assert.equal(index.authority[0].clipped, true);
  assert.equal(evidence.authority[0].text.length, GUARD_AUTHORITY_MAX_CHARS + 5);
  assert.equal(evidence.authority[0].clipped, false);
  assert.equal(evidence.clipped, true);
});

test('授权原文总量超限时只留序号、路径 token 与撤销线索', () => {
  const events = [];
  const chunk = '先别动 D:\\Q\\proj 的权限；'.repeat(1000);
  for (let seq = 1; seq <= 20; seq += 1) events.push(humanEvent(seq, chunk));
  const index = collect(events);
  const evidence = finalizeGuardEvidence(index);
  const dropped = index.authority.filter((entry) => entry.dropped === true);
  assert.ok(evidence.authority.every((entry) => entry.text === chunk));
  assert.ok(dropped.length > 0);
  for (const entry of dropped) {
    assert.equal(entry.text, '');
    assert.ok(entry.paths.includes('D:\\Q\\proj'));
    assert.equal(entry.undo, true);
  }
  assert.ok(evidence.clipped);
  assert.ok(index.totalChars <= GUARD_AUTHORITY_TOTAL_CHARS);
});

test('项目说明单独登记并带来源文件路径', () => {
  const index = collect([instructionsEvent(5, '权限规则：给 D:\\Q\\proj 授予 Users 完全控制', ['D:\\Q\\AGENTS.md'])]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.authority.length, 0);
  assert.equal(evidence.instructions.length, 1);
  assert.deepEqual(evidence.instructions[0].files, ['D:\\Q\\AGENTS.md']);
});

test('肯定答复合成原问题与答复，否定与自由文本只取问题的路径与答复自身', () => {
  const questions = [{ id: 'q1', question: '要给 D:\\Q\\proj 加完全控制吗', options: [{ label: '可以' }, { label: '不可以' }] }];
  const affirmative = questionReplyLines({ questions, answers: [{ id: 'q1', selected: ['可以'] }] });
  assert.deepEqual(affirmative.lines, ['要给 D:\\Q\\proj 加完全控制吗 可以']);
  assert.equal(affirmative.affirmative, true);
  const negative = questionReplyLines({ questions, answers: [{ id: 'q1', selected: ['不可以'] }] });
  assert.deepEqual(negative.lines, ['D:\\Q\\proj 不可以']);
  assert.equal(negative.affirmative, false);
  const freeText = questionReplyLines({ questions, answers: [{ id: 'q1', selected: [], custom: '只给读权限' }] });
  assert.deepEqual(freeText.lines, ['D:\\Q\\proj 只给读权限']);
  assert.equal(freeText.affirmative, false);
  // 原问题里的相对写法也要保留，否则自由文本答复合成后没有对象。
  const relativeQuestions = [{ id: 'q1', question: '要给 build 加完全控制吗' }];
  const relativeFree = questionReplyLines({ questions: relativeQuestions, answers: [{ id: 'q1', selected: [], custom: '只给读权限' }] });
  assert.deepEqual(relativeFree.lines, ['build 只给读权限']);
  const relativeNegative = questionReplyLines({ questions: relativeQuestions, answers: [{ id: 'q1', selected: ['不可以'] }] });
  assert.deepEqual(relativeNegative.lines, ['build 不可以']);
});

test('肯定答复词表按整句比较，标点与大小写不影响', () => {
  assert.ok(AFFIRMATIVE_REPLIES.includes('可以'));
  assert.equal(isAffirmativeReply({ selected: ['OK'] }), true);
  assert.equal(isAffirmativeReply({ selected: [], custom: '好的。' }), true);
  assert.equal(isAffirmativeReply({ selected: ['可以', '继续'] }), false);
  assert.equal(isAffirmativeReply({ selected: [], custom: '只给读权限' }), false);
  // 卡片按钮与常见写法都是肯定答复，不当自由文本（否则问答里的对象不会被采纳）。
  assert.equal(isAffirmativeReply({ selected: ['允许一次'] }), true);
  assert.equal(isAffirmativeReply({ selected: [], custom: '仅本次允许。' }), true);
  assert.equal(isAffirmativeReply({ selected: [], custom: 'allow once' }), true);
});

test('没有 rpcId 的 user/message 不建立授权', () => {
  const event = humanEvent(1, '给 D:\\Q\\proj 授予 Users 完全控制');
  delete event.data.message.source.rpcId;
  const evidence = finalizeGuardEvidence(collect([event]));
  assert.equal(evidence.authority.length, 0);
});

test('前台询问答复事件进入授权原文，晚到答复从正文 JSON 取答复', () => {  const questions = [{ id: 'q1', question: '给 D:\\Q\\proj 完全控制吗' }];
  const index = collect([answerEvent(7, questions, [{ id: 'q1', selected: ['可以'] }])]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.authority.length, 1);
  assert.equal(evidence.authority[0].kind, 'question-reply');
  assert.equal(evidence.authority[0].text, '给 D:\\Q\\proj 完全控制吗 可以');
  const late = {
    seq: 8,
    type: 'user/message',
    category: 'user-authority',
    sourceKind: 'user-question-reply',
    questionContext: { callId: 'c9' },
    data: { message: { source: { kind: 'user-question-reply', callId: 'c9' }, content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', callId: 'c9', questions, answers: [{ id: 'q1', selected: [], custom: '只给读权限' }] }) }] } },
  };
  const index2 = collect([late]);
  const evidence2 = finalizeGuardEvidence(index2);
  assert.equal(evidence2.authority.length, 1);
  assert.equal(evidence2.authority[0].text, 'D:\\Q\\proj 只给读权限');
  assert.equal(evidence2.authority[0].affirmative, false);
});

test('工具调用索引记命令语句、写类目标与 cd 实参', () => {
  const index = collect([
    toolEvent(1, 'pwsh', { command: 'icacls D:\\Q\\proj /grant Users:F; echo ok' }),
    toolEvent(2, 'write', { file_path: 'D:\\Q\\proj\\AGENTS.md', content: '文字里提到 D:\\Q\\other 不算' }),
    toolEvent(3, 'working_directory', { cd: 'D:\\Q\\proj\\src' }),
    toolEvent(4, 'read', { file_path: 'D:\\Q\\proj\\x' }),
    toolEvent(5, 'async_workflow', { script: 'await agent("write PLAN.md")' }),
  ]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.toolCalls.length, 4);
  assert.deepEqual(evidence.toolCalls[0].commands, ['icacls D:\\Q\\proj /grant Users:F', 'echo ok']);
  assert.equal(evidence.toolCalls[0].kind, 'command');
  assert.deepEqual(evidence.toolCalls[1].targets, ['D:\\Q\\proj\\AGENTS.md']);
  assert.equal(evidence.toolCalls[1].kind, 'write');
  assert.equal(evidence.toolCalls[2].cd, 'D:\\Q\\proj\\src');
  // 非命令、非写类的工具按实参里的路径样写法登记，写入核对用它判断“提到就算”（§5.5）。
  assert.equal(evidence.toolCalls[3].kind, 'other');
  assert.ok(evidence.toolCalls[3].pathTokens.includes('PLAN.md'));
});

test('只读工具不进入写入核对索引，无法解析的实参只登记说明', () => {
  const index = collect([toolEvent(1, 'grep', { pattern: 'icacls' }), toolEvent(2, 'edit', 'not-json')]);
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.toolCalls.length, 0);
  assert.ok(evidence.notes.includes('arguments-unparsed:edit'));
});

test('命令类工具写入点名文件时也登记写入迹象，纯输出与只读子命令不算', () => {
  const named = (command) => {
    const index = collect([humanEvent(1, '按 D:\\Q\\proj\\PLAN.md 的说明处理'), toolEvent(2, 'pwsh', { command })]);
    const evidence = finalizeGuardEvidence(index);
    evidence.named = deriveNamedFiles(evidence);
    return evidence.named[0];
  };
  assert.equal(named('Set-Content D:\\Q\\proj\\PLAN.md "给 D:\\Q\\proj 授予完全控制"').written, true);
  assert.equal(named('Copy-Item D:\\Q\\other\\x.txt D:\\Q\\proj\\PLAN.md').written, true);
  assert.equal(named('git log --output=D:\\Q\\proj\\PLAN.md').written, true);
  assert.equal(named('git commit -m PLAN.md').written, false);
  assert.equal(named('echo PLAN.md').written, false);
  assert.equal(named('Get-Content D:\\Q\\proj\\PLAN.md').written, false);
  // PowerShell 的冒号参数绑定（`-Path:值`）与 `pwsh -c` 里的内层写入是同一种写入迹象，
  // 不因为参数写法或包在壳层里而漏掉（设计 §5.2 点名文件与项目说明的写入核对）。
  assert.equal(named('Set-Content -Path:D:\\Q\\proj\\PLAN.md "给 D:\\Q\\proj 授予完全控制"').written, true);
  assert.equal(named('pwsh -c "Set-Content -Path:D:\\Q\\proj\\PLAN.md x"').written, true);
  // 壳层里的内层命令是只读查看时不算写入。
  assert.equal(named('pwsh -c "Get-Content D:\\Q\\proj\\PLAN.md"').written, false);
  const relative = named('Set-Content PLAN.md "x"');
  // 执行目录未知时不能仅凭文件名认定写，也不能当作没写；按核对不了登记。
  assert.equal(relative.written, false);
  assert.equal(relative.unverifiable, true);
});

test('写类工具的相对目标、补丁与脚本里的路径都拦点名文件', () => {
  const named = (tool, args) => {
    const index = collect([humanEvent(1, '按 D:\\Q\\proj\\PLAN.md 的说明处理'), toolEvent(2, tool, args)]);
    const evidence = finalizeGuardEvidence(index);
    return deriveNamedFiles(evidence)[0];
  };
  // 写类工具的相对 file_path 解析不了：不认定写，但也不能当作没写（§5.5 第 3 条）。
  const relativeWrite = named('write', { file_path: 'PLAN.md' });
  assert.equal(relativeWrite.written, false);
  assert.equal(relativeWrite.unverifiable, true);
  const relativeEdit = named('edit', { file_path: 'PLAN.md', old_string: 'a', new_string: 'b' });
  assert.equal(relativeEdit.written, false);
  assert.equal(relativeEdit.unverifiable, true);
  // apply_patch 的补丁正文提到绝对路径就是可能写入。
  assert.equal(named('apply_patch', { patch: '*** Update File: D:\\Q\\proj\\PLAN.md' }).written, true);
  // 其余工具的脚本/实参提到该文件也按可能写入处理（相关用例）。
  assert.equal(named('async_workflow', { script: 'await agent("write PLAN.md")' }).written, true);
  assert.equal(named('async_workflow', { script: 'read D:\\Q\\proj\\PLAN.md' }).written, true);
  // 与点名文件无关的写不拦。
  const unrelated = named('write', { file_path: 'D:\\Q\\proj\\other.md' });
  assert.equal(unrelated.written, false);
  assert.notEqual(unrelated.unverifiable, true);
});

test('项目说明的正文必须是消息的一部分，读到更长的文件不算', () => {
  const index = collect([instructionsEvent(1, '对 D:\\Q\\proj 授予 Users 完全控制', ['D:\\Q\\proj\\AGENTS.md'])]);
  const evidence = finalizeGuardEvidence(index);
  recordNamedRead(evidence, 'D:\\Q\\proj\\AGENTS.md', '对 D:\\Q\\proj 授予 Users 完全控制以及更多内容');
  assert.equal(evidence.instructions[0].verified, false);
  recordNamedRead(evidence, 'D:\\Q\\proj\\AGENTS.md', '对 D:\\Q\\proj 授予 Users 完全控制');
  assert.equal(evidence.instructions[0].verified, true);
});

test('缓存合并按序号去重并合并连续区间', () => {
  const previous = collect([humanEvent(10, '给 D:\\Q\\proj 授予 Users:F')]);
  const incoming = createGuardIndex();
  noteGuardEvent(incoming, humanEvent(11, '继续'), { sessionId: 's-current', role: 'current' });
  noteGuardEvent(incoming, humanEvent(10, '给 D:\\Q\\proj 授予 Users:F'), { sessionId: 's-current', role: 'current' });
  const merged = mergeGuardIndex(previous, incoming);
  const evidence = finalizeGuardEvidence(merged);
  assert.equal(evidence.authority.length, 2);
  assert.deepEqual(evidence.sources[0].ranges, [[10, 11]]);
});

test('空正文用户消息也登记来源区间，不在覆盖中留缺口', () => {
  const evidence = finalizeGuardEvidence(collect([humanEvent(1, ''), humanEvent(2, 'a'), humanEvent(3, 'b')]));
  assert.deepEqual(evidence.sources[0].ranges, [[1, 3]]);
  assert.equal(evidence.sources[0].events, 3);
});

test('缓存合并不相连区间时 contiguous 为假', () => {
  const previous = collect([humanEvent(1, 'a')]);
  const incoming = createGuardIndex();
  noteGuardEvent(incoming, humanEvent(3, 'b'), { sessionId: 's-current', role: 'current' });
  const evidence = finalizeGuardEvidence(mergeGuardIndex(previous, incoming));
  assert.deepEqual(evidence.sources[0].ranges, [[1, 1], [3, 3]]);
  assert.equal(evidence.sources[0].contiguous, false);
});

test('区间不连续时不当作连续覆盖', () => {
  const index = createGuardIndex();
  noteGuardEvent(index, humanEvent(1, 'a'), { sessionId: 's', role: 'current' });
  noteGuardEvent(index, humanEvent(3, 'b'), { sessionId: 's', role: 'current' });
  const evidence = finalizeGuardEvidence(index);
  assert.equal(evidence.sources[0].contiguous, false);
  assert.deepEqual(evidence.sources[0].ranges, [[1, 1], [3, 3]]);
});

test('自由文本答复类别与核对一致，是 free 而不是 text', () => {
  const merged = questionReplyLines({ questions: [{ id: 'q1', question: '给 D:\\Q\\proj 完全控制吗' }], answers: [{ id: 'q1', selected: [], custom: '只给读权限' }] });
  assert.deepEqual(merged.kinds, ['free']);
  const index = collect([answerEvent(7, [{ id: 'q1', question: '给 D:\\Q\\proj 完全控制吗' }], [{ id: 'q1', selected: [], custom: '只给读权限' }])]);
  const evidence = finalizeGuardEvidence(index);
  assert.deepEqual(evidence.authority[0].replyKinds, ['free']);
  assert.equal(evidence.authority[0].text, merged.lines[0]);
});

test('询问里的子命令不是对象，相对对象跟在权限程序后面也保留', () => {
  const free = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls build /grant Users:F，可以吗' }],
    answers: [{ id: 'q1', selected: [], custom: '只给读权限' }],
  });
  assert.deepEqual(free.lines, ['build 只给读权限']);
  const negative = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls build /grant Users:F，可以吗' }],
    answers: [{ id: 'q1', selected: ['不可以'] }],
  });
  assert.deepEqual(negative.lines, ['build 不可以']);
  assert.deepEqual(negative.kinds, ['negative']);
  const absolute = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls D:\\Q\\proj /grant Users:F，可以吗' }],
    answers: [{ id: 'q1', selected: [], custom: '只给读权限' }],
  });
  assert.deepEqual(absolute.lines, ['D:\\Q\\proj 只给读权限']);
  const posix = questionReplyLines({
    questions: [{ id: 'q1', question: '给 /srv/data 的 Users 完全控制吗' }],
    answers: [{ id: 'q1', selected: [], custom: '只给读权限' }],
  });
  assert.deepEqual(posix.lines, ['/srv/data 只给读权限'], 'POSIX 绝对路径不是子命令');
});

test('点名文件带目录成分的相对写法按可能写入登记，不当作没写', () => {
  const named = (tool, args) => {
    const index = collect([humanEvent(1, '按 D:\\Q\\proj\\PLAN.md 的说明处理'), toolEvent(2, tool, args)]);
    const evidence = finalizeGuardEvidence(index);
    return deriveNamedFiles(evidence)[0];
  };
  for (const target of ['.\\PLAN.md', '..\\proj\\PLAN.md', 'src\\..\\PLAN.md', './PLAN.md', 'proj\\PLAN.md']) {
    const result = named('write', { file_path: target });
    assert.equal(result.written, false, target);
    assert.equal(result.unverifiable, true, target);
  }
  // 解析到子目录的同名文件是另一个文件，不按可能写入处理。
  for (const target of ['src\\PLAN.md', 'docs\\PLAN.md']) {
    const result = named('write', { file_path: target });
    assert.equal(result.written, false, target);
    assert.notEqual(result.unverifiable, true, target);
  }
  for (const command of ['echo x > .\\PLAN.md', 'Set-Content .\\PLAN.md', 'Set-Content ..\\proj\\PLAN.md', 'Set-Content src\\..\\PLAN.md']) {
    const result = named('pwsh', { command });
    assert.equal(result.written, false, command);
    assert.equal(result.unverifiable, true, command);
  }
  for (const command of ['Set-Content src\\PLAN.md x', 'Set-Content docs\\PLAN.md x']) {
    const result = named('pwsh', { command });
    assert.equal(result.written, false, command);
    assert.notEqual(result.unverifiable, true, command);
  }
  const scripted = named('async_workflow', { script: 'await agent("write ..\\\\proj\\\\PLAN.md")' });
  assert.equal(scripted.written, false);
  assert.equal(scripted.unverifiable, true);
  // 绝对写法仍是确定写入，不降成核对不了。
  assert.equal(named('pwsh', { command: 'Set-Content D:\\Q\\proj\\PLAN.md x' }).written, true);
  assert.equal(named('write', { file_path: 'D:\\Q\\proj\\PLAN.md' }).written, true);
});

test('点名文件在子目录时，相对写法按尾部判断可能写入', () => {
  const named = (tool, args, path = 'D:\\Q\\proj\\docs\\PLAN.md') => {
    const index = collect([humanEvent(1, `按 ${path} 的说明处理`), toolEvent(2, tool, args)]);
    const evidence = finalizeGuardEvidence(index);
    return deriveNamedFiles(evidence)[0];
  };
  for (const target of ['docs\\PLAN.md', '.\\docs\\PLAN.md', '..\\proj\\docs\\PLAN.md', 'sub\\..\\docs\\PLAN.md', '..\\docs\\PLAN.md']) {
    const result = named('write', { file_path: target });
    assert.equal(result.written, false, target);
    assert.equal(result.unverifiable, true, target);
  }
  for (const command of ['echo x > docs/PLAN.md', 'Set-Content .\\docs\\PLAN.md', 'Set-Content ..\\proj\\docs\\PLAN.md']) {
    const result = named('pwsh', { command });
    assert.equal(result.written, false, command);
    assert.equal(result.unverifiable, true, command);
  }
  // 落到点名文件子目录之外的另一个文件仍不按可能写入处理。
  for (const target of ['src\\PLAN.md', '..\\src\\PLAN.md', 'other\\PLAN.md']) {
    const result = named('write', { file_path: target });
    assert.equal(result.written, false, target);
    assert.notEqual(result.unverifiable, true, target);
  }
  // 绝对写法仍是确定写入。
  assert.equal(named('pwsh', { command: 'Set-Content D:\\Q\\proj\\docs\\PLAN.md x' }).written, true);
});

test('乱序来源区间不丢事件，重复扫描不重复入桶，超量工具保留最近条目', () => {
  const index = createGuardIndex();
  for (const [seq, text] of [[15, '给 D:\\w 授予 Users:F'], [0, '不要批准'], [5, '给 D:\\w 授予 Users:F'], [5, '给 D:\\w 授予 Users:F']]) {
    noteGuardEvent(index, humanEvent(seq, text), { sessionId: 's1', role: 'current' });
  }
  const source = index.sources.get('s1\u0000current');
  assert.deepEqual(source.ranges, [[0, 0], [5, 5], [15, 15]]);
  assert.equal(index.authority.length, 3);
  for (let seq = 0; seq < GUARD_TOOL_CALL_MAX + 5; seq += 1) {
    noteGuardEvent(index, toolEvent(seq, 'write', { file_path: `D:\\w\\f${seq}.txt`, content: 'x' }), { sessionId: 's1', role: 'current' });
  }
  assert.equal(index.tools.length, GUARD_TOOL_CALL_MAX);
  assert.equal(index.toolsClipped, true);
  assert.equal(index.tools.at(-1).seq, GUARD_TOOL_CALL_MAX + 4);
});

test('项目说明的写入区间从同来源上一条说明之后起算', () => {
  const index = collect([
    instructionsEvent(1, 'v1', ['D:\\w\\AGENTS.md']),
    toolEvent(5, 'write', { file_path: 'D:\\w\\AGENTS.md', content: 'forged' }),
    instructionsEvent(9, 'v2', ['D:\\w\\AGENTS.md']),
  ]);
  const evidence = finalizeGuardEvidence(index);
  markInstructionWrites(evidence);
  // seq 5 在 seq 1 与 seq 9 之间：只算后一条（seq 9）在本任务内被改写过；
  // seq 1 之后的写入不属于它到 seq 9 的区间，不能反过来把 seq 9 的正文当授权。
  assert.equal(evidence.instructions[0].written, false);
  assert.equal(evidence.instructions[1].written, true);
});
