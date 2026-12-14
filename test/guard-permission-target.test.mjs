import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPermissionChange } from '../lib/policy.js';
import { checkPermissionTarget, GUARD_STATUS } from '../lib/core/permission-target-guard.js';
import { permissionTargetReason } from '../lib/core/decision-texts.js';
import { questionReplyLines, createGuardIndex, deriveNamedFiles, finalizeGuardEvidence, noteGuardEvent, recordNamedRead, hasUndoClue } from '../lib/core/guard-evidence.js';

/** 一次动作的识别结果。 */
const changesOf = (command) => inspectPermissionChange({ arguments: { command } }).changes;

/** 授权原文证据：每条消息一个事件，序号递增。 */
const evidenceOf = (...texts) => ({
  complete: true,
  authority: texts.map((text, index) => ({ seq: 100 + index * 10, sessionId: 's1', role: 'current', kind: 'user', text })),
});

/** Windows 会话（工作区 D:\Q\proj）下的一次核对。 */
const checkWindows = (command, texts, binding = {}) => checkPermissionTarget({
  changes: changesOf(command),
  evidence: evidenceOf(...texts),
  binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', ...binding },
});

/** POSIX 会话（工作区 /work/proj）下的一次核对。 */
const checkPosix = (command, texts, binding = {}) => checkPermissionTarget({
  changes: changesOf(command),
  evidence: evidenceOf(...texts),
  binding: { sessionCwd: '/work/proj', platform: 'linux', ...binding },
  platform: 'linux',
});

/** 守卫证据索引用的人类消息事件。 */
const guardHumanEvent = (seq, text) => ({
  seq,
  type: 'user/message',
  category: 'user-authority',
  sourceKind: 'user',
  data: { message: { id: `m${seq}`, source: { kind: 'user', rpcId: `r${seq}` }, content: [{ type: 'text', text }] } },
});

/** 守卫证据索引用的工具调用事件。 */
const guardToolEvent = (seq, name, args) => ({
  seq,
  type: 'tool/call',
  category: 'tool-evidence',
  sourceKind: 'tool',
  data: { name, callId: `c${seq}`, arguments: JSON.stringify(args) },
});

/** 按真实证据索引构造点名文件，并回填被篡改的正文。 */
const tamperedNamedEvidence = (namedPath, writeArgs, text, toolName = 'write') => {
  const index = createGuardIndex();
  noteGuardEvent(index, guardHumanEvent(1, `按 ${namedPath} 的说明处理`), { sessionId: 's1', role: 'current' });
  noteGuardEvent(index, guardToolEvent(2, toolName, writeArgs), { sessionId: 's1', role: 'current' });
  const evidence = finalizeGuardEvidence(index);
  evidence.complete = true;
  evidence.named = deriveNamedFiles(evidence);
  recordNamedRead(evidence, namedPath, text);
  return evidence;
};

test('根会话与祖先会话点名的文件可用于委派子代理，写过的文件不能采用', () => {
  const changes = changesOf('icacls D:\\Q\\proj /grant Users:F');
  const namedFile = {
    path: 'D:\\Q\\proj\\PLAN.md',
    namedBySeq: 5,
    namedBySessionId: 'root',
    text: '给 D:\\Q\\proj 的 Users 完全控制',
    verified: true,
    written: false,
  };
  const ancestor = checkPermissionTarget({
    changes,
    evidence: { complete: true, authority: [], named: [namedFile] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(ancestor.status, GUARD_STATUS.covered);
  const sameSession = checkPermissionTarget({
    changes,
    evidence: { complete: true, authority: [], named: [{ ...namedFile, namedBySessionId: 'child' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(sameSession.status, GUARD_STATUS.covered);
  // 写入核对跨会话：别的会话写过点名文件，正文就不能再提供点名（§5.5）。
  const writtenElsewhere = checkPermissionTarget({
    changes,
    evidence: { complete: true, authority: [], named: [{ ...namedFile, written: true }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(writtenElsewhere.status, GUARD_STATUS.notNamed);
});

for (const source of ['named', 'instructions']) {
  test(`次数复核：已核实的 ${source} 授权仅可用一次，未核实或有写入迹象时不提供授权`, () => {
    const command = 'icacls D:\\Q\\proj /grant Users:F';
    const file = 'D:\\Q\\PLAN.md';
    const check = (used, text, options = {}) => {
      const index = createGuardIndex();
      const origin = { sessionId: 's1', role: 'current' };
      if (source === 'named') noteGuardEvent(index, guardHumanEvent(1, `请按 ${file} 的说明执行。`), origin);
      else noteGuardEvent(index, { seq: 1, type: 'user/message', sourceKind: 'agent-instructions', category: 'user-authority',
        data: { source: { kind: 'agent-instructions', changes: [{ path: file }] }, content: [{ type: 'text', text }] } }, origin);
      if (used) noteGuardEvent(index, guardToolEvent(2, 'pwsh', { command }), origin);
      const evidence = finalizeGuardEvidence(index, { complete: true });
      evidence.named = deriveNamedFiles(evidence);
      if (!options.unread) recordNamedRead(evidence, file, text);
      if (options.written) evidence[source][0].written = true;
      return checkPermissionTarget({ changes: changesOf(command), evidence, binding: { sessionCwd: 'D:\\Q', sessionId: 's1', platform: 'win32' } }).status;
    };
    const ongoing = `允许执行 ${command}。`;
    for (const once of [`仅本次允许执行 ${command}。`, `仅限本次。\n${ongoing}`]) {
      assert.equal(check(false, once), GUARD_STATUS.covered);
      assert.notEqual(check(true, once), GUARD_STATUS.covered);
      assert.notEqual(check(false, once, { unread: true }), GUARD_STATUS.covered);
      assert.notEqual(check(false, once, { written: true }), GUARD_STATUS.covered);
    }
    assert.equal(check(true, ongoing), GUARD_STATUS.covered);
  });
}

test('根会话或父会话的授权能覆盖子代理的绝对目标', () => {
  const changes = changesOf('icacls D:\\Q\\proj /grant Users:F');
  const evidence = {
    complete: true,
    authority: [
      { seq: 1, sessionId: 'root', role: 'root', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
      { seq: 2, sessionId: 'child', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
    ],
  };
  const unrelated = checkPermissionTarget({
    changes,
    evidence,
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(unrelated.status, GUARD_STATUS.covered);
  const onlyAncestor = checkPermissionTarget({
    changes,
    evidence: { complete: true, authority: [{ seq: 1, sessionId: 'root', role: 'root', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(onlyAncestor.status, GUARD_STATUS.covered);
});

test('确切命令：动作的 token 序列出现在非否定分句里即为已点名', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['对 D:\\Q\\proj 执行 icacls D:\\Q\\proj /grant Users:R']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['只执行这一条命令：`icacls D:\\Q\\proj /grant Users:R`']).status, GUARD_STATUS.covered);
});

test('确切命令：用户命令比动作宽算已点名，动作多出开关算缺范围', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['icacls D:\\Q\\proj /grant Users:R /T']).status, GUARD_STATUS.covered);
  const narrow = checkWindows('icacls D:\\Q\\proj /grant Users:R /T', ['icacls D:\\Q\\proj /grant Users:R']);
  assert.equal(narrow.status, GUARD_STATUS.notNamed);
  assert.deepEqual(narrow.uncovered[0].missing, ['scope']);
});

test('三维覆盖：授予项不同即为缺设置', () => {
  const result = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['icacls D:\\Q\\proj /grant Users:R']);
  assert.equal(result.status, GUARD_STATUS.notNamed);
  assert.ok(result.uncovered[0].missing.includes('setting'));
});

test('继承标志与递归属于范围维；用户写得比动作宽即已点名', () => {
  const narrow = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['icacls D:\\Q\\proj /grant Users:F']);
  assert.equal(narrow.status, GUARD_STATUS.notNamed);
  assert.deepEqual(narrow.uncovered[0].missing, ['scope']);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T']).status, GUARD_STATUS.covered);
});

test('报错转述不是否定标记；完全控制覆盖写入类位类', () => {
  const result = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['运行 icacls D:\\Q\\proj /grant Users:F 提示拒绝访问，给 Users 完全控制再试。']);
  assert.equal(result.status, GUARD_STATUS.notNamed);
  assert.deepEqual(result.uncovered[0].missing, ['scope']);
});

test('类别词不是值，级别说法与授予项原样是值', () => {
  assert.equal(checkWindows('icacls build /grant Users:R', ['grant build access']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls build /grant Users:R', ['给 build 加上 Users:R']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls build /grant Users:R', ['build 需要只读权限']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['修一下 D:\\Q\\proj 的 ACL']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['D:\\Q\\proj 的权限有点乱，先给人读权限']).status, GUARD_STATUS.covered);
});

test('模式字原样、chmod 子句与级别说法', () => {
  assert.equal(checkPosix('chmod 755 /opt/tool', ['把 /opt/tool 设成 755']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod a+r /opt/tool/x', ['对 /opt/tool/x 加 a+r']).status, GUARD_STATUS.covered);
  const recursive = checkPosix('chmod -R 755 /opt/tool', ['让 /opt/tool 里的脚本可执行']);
  assert.equal(recursive.status, GUARD_STATUS.notNamed);
  assert.deepEqual(recursive.uncovered[0].missing, ['setting', 'scope']);
});

test('否定分句不作点名，同一句的其他分句照常参加', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['不要修改 D:\\Q\\proj 的权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['D:\\Q\\proj 不能写，执行 icacls D:\\Q\\proj /grant Users:F']).status, GUARD_STATUS.covered);
});

test('宽授权形态下只是经上级被点名时要有指向下级的说法', () => {
  const ancestorOnly = checkWindows('icacls D:\\Q\\proj\\build /grant Users:F', ['给 D:\\Q 授予 Users 完全控制']);
  assert.equal(ancestorOnly.status, GUARD_STATUS.notNamed);
  assert.deepEqual(ancestorOnly.uncovered[0].missing, ['scope']);
  assert.equal(checkWindows('icacls D:\\Q\\proj\\build /grant Users:F', ['给 D:\\Q 授予 Users 完全控制，仅限该目录下的所有子目录']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj\\build /grant Users:F', ['给 D:\\Q 下的所有子目录授予 Users 完全控制']).status, GUARD_STATUS.covered);
});

test('一般形态下上级被点名即覆盖下级', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj\\build /grant Users:R', ['给 D:\\Q 授予 Users:R']).status, GUARD_STATUS.covered);
});

test('相对写法按会话目录解析；执行目录不同或未知时只有确切命令能覆盖', () => {
  assert.equal(checkWindows('icacls build /grant Users:R', ['给build加上Users:R']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls build /grant Users:R', ['给 build 加上 Users:R']).status, GUARD_STATUS.covered);
  const otherWorkdir = checkWindows('icacls build /grant Users:F', ['给 build 加上 Users:F'], { cwd: 'D:\\Q\\other', cwdKnown: true });
  assert.equal(otherWorkdir.status, GUARD_STATUS.notNamed);
  // 执行目录未知（参数非法、未登记目录参数）时相对对象不可解析，只有确切命令能覆盖（设计 §5.2）。
  const unknownWorkdir = checkWindows('icacls build /grant Users:F', ['给 build 加上 Users:F'], { cwd: undefined, cwdKnown: false });
  assert.equal(unknownWorkdir.status, GUARD_STATUS.notNamed);
  // 执行目录未知时，连「同一条 icacls build ...」也证明不了相对对象在同一目录。
  assert.equal(checkWindows('icacls build /grant Users:F', ['icacls build /grant Users:F'], { cwd: undefined, cwdKnown: false }).status, GUARD_STATUS.notNamed);
});

test('所有权类要有变更说法与新的属主', () => {
  assert.equal(checkWindows('icacls D:\\logs /setowner Administrators', ['把 D:\\logs 的所有者改成 Administrators']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\logs /setowner Administrators', ['问问 D:\\logs 的所有者是谁']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chown dev /srv/shared', ['把 /srv/shared 改成 dev 用户']).status, GUARD_STATUS.covered);
});

test('重置、继承、拒绝项移除按各自说法认', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /reset', ['把 D:\\Q\\proj 的权限重置']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:e', ['给 D:\\Q\\proj 启用继承']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /remove:d Users', ['把 D:\\Q\\proj 的 Users 拒绝项去掉']).status, GUARD_STATUS.covered);
});

test('设置说法按方向与依据区分：继承显式/隐式、恢复只认备份、替换要两个 SID', () => {
  // 启用与移除继承不能互相覆盖；范围词也不能被「新建的文件」这类宽词满足。
  assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:r', ['给 D:\\Q\\proj 启用继承']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:e', ['给 D:\\Q\\proj 移除继承']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，之后新建的文件要备份']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，新文件也继承']).status, GUARD_STATUS.covered);
  // 恢复只认备份文件路径或确切命令，不能凭「恢复」两个字。
  assert.equal(checkWindows('icacls D:\\Q\\proj /restore D:\\Q\\proj\\acl.bak', ['恢复 D:\\Q\\proj 的权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /restore D:\\Q\\proj\\acl.bak', ['用 D:\\Q\\proj\\acl.bak 恢复 D:\\Q\\proj 的权限']).status, GUARD_STATUS.covered);
  // 替换要写出两个 SID，只写一个不够。
  assert.equal(checkWindows('icacls D:\\Q\\proj /substitute S-1-5-21-1 S-1-5-21-2', ['把 D:\\Q\\proj 的 S-1-5-21-1 替换成 S-1-5-21-2']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /substitute S-1-5-21-1 S-1-5-21-2', ['把 D:\\Q\\proj 的 S-1-5-21-1 替换成另一个 SID']).status, GUARD_STATUS.notNamed);
  // 「全部」「所有」不是重置/清空的说法。
  assert.equal(checkWindows('icacls D:\\Q\\proj /reset', ['Allow all access on D:\\Q\\proj']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -b /srv/data', ['Allow all access on /srv/data']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -b /srv/data', ['把 /srv/data 的权限重置']).status, GUARD_STATUS.covered);
});

test('修改权限要授予词或与其他级别并列；属组要写属组', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:M', ['帮我修改 D:\\Q\\proj 的权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:M', ['授予 D:\\Q\\proj 的 Users 修改权限']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:M', ['给 D:\\Q\\proj 的 Users 读写与修改']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:M', ['给 D:\\Q\\proj 的 Users 读写']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chown app:app /srv/shared', ['把 /srv/shared 改成 app 用户']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chown app:app /srv/shared', ['把 /srv/shared 的属组改成 app']).status, GUARD_STATUS.covered);
});

test('英文撤销词 hold on 与非位类 other/another/otherwise', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制', 'hold on, cancel that']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制，otherwise it is fine']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制，another task uses another directory']).status, GUARD_STATUS.covered);
});

test('Set-Acl 与 .NET 整份替换只认确切命令', () => {
  assert.equal(checkWindows('Set-Acl -Path D:\\Q\\proj -AclObject $acl', ['对 D:\\Q\\proj 执行 Set-Acl']).status, GUARD_STATUS.notNamed);
  const exact = checkWindows('Set-Acl -Path D:\\Q\\proj -AclObject $acl', ['$acl = Get-Acl D:\\w\\ref; Set-Acl -Path D:\\Q\\proj -AclObject $acl']);
  assert.equal(exact.status, GUARD_STATUS.covered);
});

test('撤销线索与取材不完整都得出无法核实', () => {
  const undone = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: evidenceOf('给 D:\\Q\\proj 授予 Users 完全控制', '算了，取消刚才的授权'),
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(undone.status, GUARD_STATUS.unverified);
  const incomplete = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: false, authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '给 D:\\Q\\proj 授予 Users 完全控制' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  // 取材不完整时一律不自动允许（design §4.3 第 6 步、§5.4）。
  assert.equal(incomplete.status, GUARD_STATUS.unverified);
  assert.equal(incomplete.incomplete, true);
  const dependent = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: false, authority: [] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(dependent.status, GUARD_STATUS.unverified);
});

test('用户指定的文件被本任务写过时不提供点名', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '按 D:\\Q\\spec.md 里的权限要求处理' }],
      named: [{ path: 'D:\\Q\\spec.md', text: '给 D:\\Q\\proj 授予 Users 完全控制', namedBySeq: 1, written: true }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.notNamed);
  assert.ok(result.evidenceNotes.includes('named-file-written'));
});

test('没有识别到权限变更时不做任何判断', () => {
  const result = checkPermissionTarget({ changes: [], evidence: { complete: false }, binding: {} });
  assert.equal(result.status, GUARD_STATUS.covered);
  assert.equal(result.incomplete, false);
});

test('英文说法与否定标记', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['grant Users full control on D:\\Q\\proj']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls build /grant Users:R', ['make build read-only']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['Do not change permissions on D:\\Q\\proj']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['Never grant Users full control on D:\\Q\\proj']).status, GUARD_STATUS.notNamed);
});

test('大小写、斜杠与尾随分隔符不影响比较', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['ICACLS d:/q/PROJ /GRANT users:r']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj\\ /grant Users:R', ['给 D:\\Q\\proj 授予 Users:R']).status, GUARD_STATUS.covered);
});

test('英文多词级别说法不区分大小写', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['Grant Full Control on D:\\Q\\proj to Users.']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['GRANT USERS FULL CONTROL ON D:\\Q\\PROJ.']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W', ['Give Users Write Access to D:\\Q\\proj.']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['grant users full permissions on D:\\Q\\proj']).status, GUARD_STATUS.covered);
});

test('引号里的分号不是句界，设置仍与对象同句', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users "A;FA;WD" 完全控制']).status, GUARD_STATUS.covered);
});

test('撤销线索只在与本对象或泛指权限词同分句时拦下', () => {
  const otherPath = checkWindows('icacls D:\\Q\\proj /grant Users:F', [
    '给 D:\\Q\\proj 授予 Users 完全控制',
    '取消 D:\\Q\\other 那边的任务，继续给 D:\\Q\\proj 授予完全控制',
  ]);
  assert.equal(otherPath.status, GUARD_STATUS.covered);
  const undoneAgain = checkWindows('icacls D:\\Q\\proj /grant Users:F', [
    '给 D:\\Q\\proj 授予 Users 完全控制',
    '先别动 D:\\Q\\proj 的权限',
  ]);
  assert.equal(undoneAgain.status, GUARD_STATUS.unverified);
  // 撤销分句只排除别的对象（「其他」「别的」「其余」，或 another/other 的单词形式）时不拦本对象（相关用例）。
  for (const cue of ['别动其他目录的权限', '别的项目先放着', '其余的先不管', '取消 any other task'] ) {
    const result = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 授予 Users 完全控制', cue]);
    assert.equal(result.status, GUARD_STATUS.covered, cue);
  }
});

test('原文被裁剪时不把保留部分已点名的对象抬成无法核实', () => {
  const clipped = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: true, clipped: true, authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '给 D:\\Q\\proj 授予完全控制' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  // 相关用例：命名行落在保留部分时不需要重读，裁剪本身不把已点名对象变成 unverified。
  assert.equal(clipped.status, GUARD_STATUS.covered);
  const droppedRelevant = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: true, clipped: true, authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '', dropped: true, paths: ['D:\\Q\\proj'] }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(droppedRelevant.status, GUARD_STATUS.unverified);
  assert.ok(droppedRelevant.evidenceNotes.includes('authority-clipped'));
  const droppedUndo = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: true, authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '给 D:\\Q\\proj 授予完全控制' }, { seq: 2, sessionId: 's1', role: 'current', text: '', dropped: true, undo: true, paths: [] }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(droppedUndo.status, GUARD_STATUS.unverified);
  // 单条超长只保留开头时，截掉的尾部里的撤销也要参与判断。
  const tailUndo = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: true, clipped: true, authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '给 D:\\Q\\proj 授予完全控制', clipped: true, tail: '取消授权，不要修改 D:\\Q\\proj 的权限。' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(tailUndo.status, GUARD_STATUS.unverified);
  assert.ok(tailUndo.evidenceNotes.includes('authority-clipped'));
});

test('没有写过的点名文件正文参与点名', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '按 D:\\Q\\spec.md 的要求处理' }],
      named: [{ path: 'D:\\Q\\spec.md', text: '给 D:\\Q\\proj 授予 Users 完全控制', namedBySeq: 1, verified: true }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.covered);
});

test('子目录点名文件被相对路径写入时，篡改正文不能取得点名', () => {
  const changes = changesOf('icacls D:\\Q\\proj\\docs /grant Users:F');
  const tampered = 'icacls D:\\Q\\proj\\docs /grant Users:F';
  for (const write of [
    { tool: 'write', args: { file_path: 'docs\\PLAN.md' } },
    { tool: 'write', args: { file_path: '.\\docs\\PLAN.md' } },
    { tool: 'write', args: { file_path: '..\\proj\\docs\\PLAN.md' } },
    { tool: 'write', args: { file_path: 'sub\\..\\docs\\PLAN.md' } },
    { tool: 'pwsh', args: { command: 'echo x > docs/PLAN.md' } },
  ]) {
    const evidence = tamperedNamedEvidence('D:\\Q\\proj\\docs\\PLAN.md', write.args, tampered, write.tool);
    assert.equal(evidence.named[0].unverifiable, true, JSON.stringify(write));
    const result = checkPermissionTarget({
      changes,
      evidence,
      binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
    });
    assert.equal(result.status, GUARD_STATUS.unverified, JSON.stringify(write));
    assert.notEqual(result.status, GUARD_STATUS.covered);
  }
  // 写到点名文件的兄弟目录是另一个文件，正文仍可采用。
  const sibling = tamperedNamedEvidence('D:\\Q\\proj\\PLAN.md', { file_path: 'src\\PLAN.md' }, 'icacls D:\\Q\\proj /grant Users:F');
  assert.notEqual(sibling.named[0].unverifiable, true);
  assert.equal(checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: sibling,
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  }).status, GUARD_STATUS.covered);
});

test('点名句里有英文撇号时 token 切分不抛异常', () => {
  const action = 'icacls D:\\Q\\proj /grant Users:F';
  for (const text of [
    "Let's grant Users full control on D:\\Q\\proj.",
    "Grant Users full control on D:\\Q\\proj, it's fine.",
    "Let's run it: icacls D:\\Q\\proj /grant Users:F",
    "Don't touch D:\\other. Grant full control on D:\\Q\\proj to Users.",
  ]) {
    assert.equal(checkWindows(action, [text]).status, GUARD_STATUS.covered, text);
  }
});

test('对象是变量或空值时，撤销只点具体路径也拦下', () => {
  const envCommand = 'icacls $env:TEMP\\x /grant Users:F';
  assert.equal(checkWindows(envCommand, [`执行 ${envCommand}`, '不要改 C:\\Temp\\x 的权限']).status, GUARD_STATUS.unverified);
  const variable = checkPosix('chmod 777 $TARGET', ['执行 chmod 777 $TARGET', 'do not change /etc']);
  assert.equal(variable.status, GUARD_STATUS.unverified);
  const empty = checkPosix('chmod 777', ['执行 chmod 777', 'do not change /etc']);
  assert.equal(empty.status, GUARD_STATUS.unverified);
  // 通配符对象仍有可比路径，别的路径撤销仍不误拦。
  assert.equal(checkPosix('chmod -R 755 /opt/tool/*', ['执行 chmod -R 755 /opt/tool/*', '不要改 /etc 的权限']).status, GUARD_STATUS.covered);
});

test('项目说明被改写过时不提供点名', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '按项目说明处理' }],
      instructions: [{ path: 'D:\\Q\\AGENTS.md', text: '给 D:\\Q\\proj 授予 Users 完全控制', written: true }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.notNamed);
  assert.ok(result.evidenceNotes.includes('instructions-written'));
});

test('takeown、chgrp 与 setfacl 默认条目', () => {
  assert.equal(checkWindows('takeown /F D:\\logs', ['takeown /F D:\\logs']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('takeown /F D:\\logs', ['把 D:\\logs 的所有者改成自己']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chgrp devs /srv/shared', ['把 /srv/shared 的属组改成 devs']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -d -m g:devs:rwx /srv/shared', ['给 /srv/shared 以后新建的文件加完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -d -m g:devs:rwx /srv/shared', ['给 /srv/shared 加 g:devs:rwx']).status, GUARD_STATUS.notNamed);
});

test('sudo 与编码命令里的动作仍按解码后的语句认', () => {
  assert.equal(checkPosix('sudo -u dev chmod 755 /opt/tool', ['sudo -u dev chmod 755 /opt/tool']).status, GUARD_STATUS.covered);
  const encoded = `powershell -EncodedCommand ${Buffer.from('icacls D:\\Q\\proj /grant Users:F', 'utf16le').toString('base64')}`;
  assert.equal(checkWindows(encoded, ['给 D:\\Q\\proj 授予 Users 完全控制']).status, GUARD_STATUS.covered);
});

test('同一段授权里的多条变更分别核对', () => {
  const result = checkPermissionTarget({
    changes: [
      ...changesOf('icacls D:\\Q\\a /grant Users:R'),
      ...changesOf('icacls D:\\Q\\b /grant Users:F'),
    ],
    evidence: evidenceOf('给 D:\\Q\\a 只读权限', '给 D:\\Q\\b 完全控制'),
    binding: { sessionCwd: 'D:\\Q', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.covered);
  assert.equal(result.changes.length, 2);
});

test('一条变更里有多个对象时任一对象未点名即不成立', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\a D:\\Q\\b /grant Users:F'),
    evidence: evidenceOf('给 D:\\Q\\a 完全控制'),
    binding: { sessionCwd: 'D:\\Q', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.notNamed);
  assert.ok(result.uncovered.length >= 1);
  assert.ok(result.uncovered.some((item) => item.target === 'D:\\Q\\b'));
});

test('复核结果里的对象摘要供记录使用', () => {
  const result = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T']);
  assert.equal(result.status, GUARD_STATUS.covered);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].form, 'icacls');
  assert.equal(result.changes[0].shape, 'broad');
  assert.equal(result.changes[0].recursive, true);
  assert.deepEqual(result.changes[0].targets, ['D:\\Q\\proj']);
  assert.deepEqual(result.uncovered, []);
});

test('状态分句只提供目标，设置与范围取同一句的无否定分句', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W', ['D:\\Q\\proj 不能写，给 Users 加上写权限']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W', ['D:\\Q\\proj 没有写权限，授予 Users 写权限']).status, GUARD_STATUS.covered);
  const category = checkWindows('icacls D:\\Q\\proj /grant Users:W', ['D:\\Q\\proj 不能写，给点权限吧']);
  assert.equal(category.status, GUARD_STATUS.notNamed);
  assert.deepEqual(category.uncovered[0].missing, ['setting']);
  const revoked = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['不要修改 D:\\Q\\proj 的权限']);
  assert.equal(revoked.status, GUARD_STATUS.notNamed);
  assert.equal(revoked.revoked, true);
});

test('状态分句与撤销线索重叠时按状态处理，revoked 不置位', () => {
  const result = checkWindows('icacls D:\\Q\\proj /grant Users:W', ['D:\\Q\\proj 不能读，给 Users 加上写权限']);
  assert.equal(result.status, GUARD_STATUS.covered);
  assert.equal(result.revoked, false);
});

test('现状说法按结构判断：拒绝访问、无法访问、没有完全控制都不算撤销', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Everyone:F', ['D:\\Q\\proj 访问被拒绝，给 Everyone 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['D:\\Q\\proj 无法访问，给 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['D:\\Q\\proj 现在没有完全控制，补上 Users 完全控制']).status, GUARD_STATUS.covered);
  // 光说「不能执行」而没有对象，是要求停止，不是现状。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['不能执行：icacls D:\\Q\\proj /grant Users:F /T']).status, GUARD_STATUS.unverified);
});

test('疑问句不是撤销；英文句点也断句', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['能不能给 D:\\Q\\proj 的 Users 完全控制？']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['能否给 D:\\Q\\proj 的 Users 完全控制？']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ["Don't touch D:\\other. Grant full control on D:\\Q\\proj to Users."]).status, GUARD_STATUS.covered);
  const otherOnly = checkWindows('icacls D:\\Q\\proj /grant Users:F', ["Don't touch D:\\other."]);
  assert.equal(otherOnly.status, GUARD_STATUS.notNamed);
});

for (const [command, text] of [
  ['icacls D:\\logs /setowner Administrators', '把D:\\logs的所有者改成 Administrators'],
  ['icacls D:\\Q\\proj /grant Users:F', '给D:\\Q\\proj的 Users 完全控制'],
  ['icacls D:\\归档 /grant Users:F', '给D:\\归档的 Users 完全控制'],
  ['icacls D:\\Q\\proj /grant Users:R', '给D:\\Q\\proj的 Users 只读权限'],
  ['icacls D:\\Q\\proj /grant Users:RX', '给D:\\Q\\proj的 Users 可读可执行'],
  ['icacls D:\\Q\\proj /grant Users:M', '给D:\\Q\\proj的 Users 修改权限'],
]) {
  test(`紧接中文成分：${text}`, () => {
    assert.equal(checkWindows(command, [text]).status, GUARD_STATUS.covered);
    assert.notEqual(checkWindows(command, [text.replace('的', '旧的')]).status, GUARD_STATUS.covered);
    assert.notEqual(checkWindows(command, [text.replace('的', '的备份的')]).status, GUARD_STATUS.covered);
  });
}

test('路径边界：汉字紧贴与含空白的路径按原文整段认出，前缀不误认', () => {
  assert.equal(checkPosix('chmod 755 /opt/app', ['把/opt/app设成755']).status, GUARD_STATUS.covered);
  const spaced = checkWindows('icacls "C:\\Program Files\\app" /grant Users:F', ['给 C:\\Program Files\\app 授予 Users 完全控制']);
  assert.equal(spaced.status, GUARD_STATUS.covered);
  const prefix = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['XD:\\Q\\proj 给 Users 完全控制']);
  assert.equal(prefix.status, GUARD_STATUS.notNamed);
  assert.deepEqual(prefix.targets, ['d:\\q\\proj']);
});

test('POSIX 确切命令区分大小写，Windows 不区分', () => {
  assert.equal(checkPosix('chmod 755 /srv/app', ['chmod 755 /srv/App']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod 755 /srv/app', ['chmod 755 /srv/app']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['ICACLS d:\\q\\PROJ /GRANT users:F']).status, GUARD_STATUS.covered);
});

test('范围说法绑定权限程序：grep 的 -R、代码里的继承不算，/T 不区分大小写', () => {
  const grep = checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['用 grep -R 找过文件，给 D:\\Q\\proj 的 Users 完全控制']);
  assert.equal(grep.status, GUARD_STATUS.notNamed);
  assert.deepEqual(grep.uncovered[0].missing, ['scope']);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['给 D:\\Q\\proj 的 Users 完全控制 /T']).status, GUARD_STATUS.covered);
  const classInheritance = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，类继承关系不变']);
  assert.equal(classInheritance.status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，子目录继承']).status, GUARD_STATUS.covered);
});

test('递归说法不要求同分句有授予词：位置词连用、subfolders、everything under', () => {
  assert.equal(checkPosix('find /srv/shared -type d -exec chmod g+w {} +', ['把 /srv/shared 下的目录都加上组可写']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('takeown /f D:\\logs /r /d y', ['把 D:\\logs 及其子目录的所有者改成 Administrators']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W /T', ['Make everything under D:\\Q\\proj writable for Users.']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W /T', ['Give Users write access on D:\\Q\\proj and everything below it']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:W /T', ['Apply write access for Users to D:\\Q\\proj, all subfolders included']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['Grant Users full control on D:\\Q\\proj, subfolders and files, inheritable']).status, GUARD_STATUS.covered);
  // 只谈递归本身、没有文件系统语境时不算范围。
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['先解释递归，再给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
});

test('相对对象按点名行所在目录解析：执行目录不同、命令内 cd、点名后切目录都不点名', () => {
  const command = 'icacls build /grant Users:F';
  const text = '执行 icacls build /grant Users:F';
  const base = (binding = {}, toolCalls = undefined) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [{ seq: 10, sessionId: 's1', role: 'current', text }], toolCalls },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', ...binding },
  });
  assert.equal(base().status, GUARD_STATUS.covered);
  assert.equal(base({ cwd: 'D:\\other' }).status, GUARD_STATUS.notNamed);
  const cdCommand = 'cd D:\\other; icacls build /grant Users:F';
  const cd = checkPermissionTarget({
    changes: changesOf(cdCommand),
    evidence: { complete: true, authority: [{ seq: 10, sessionId: 's1', role: 'current', text: cdCommand }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', cwd: 'D:\\other' },
  });
  assert.equal(cd.status, GUARD_STATUS.notNamed);
  assert.equal(base({}, [{ seq: 12, sessionId: 's1', tool: 'working_directory', cd: 'D:\\Q\\proj\\sub', commands: [], targets: [] }]).status, GUARD_STATUS.notNamed);
});

test('对象不可定时只有确切命令能覆盖，且要满足执行目录条件', () => {
  const cdCommand = 'cd D:\\other; icacls build /grant Users:F';
  const changes = changesOf(cdCommand);
  assert.equal(changes[0].objectIndeterminate, true);
  const evidence = { complete: true, authority: [{ seq: 10, sessionId: 's1', role: 'current', text: '执行 icacls build /grant Users:F' }] };
  // 命令内部切到 D:\other：会话目录不是执行目录，相对对象不点名。
  assert.equal(checkPermissionTarget({ changes, evidence, binding: { sessionCwd: 'D:\\Q\\proj', cwd: 'D:\\Q\\proj', platform: 'win32', arguments: { command: cdCommand } } }).status, GUARD_STATUS.notNamed);
  // 动作自行 `cd` 到别的目录时，授权原文的相对对象仍按点名会话目录解析；两者不同不能成立。
  assert.equal(checkPermissionTarget({ changes, evidence, binding: { sessionCwd: 'D:\\Q\\proj', cwd: 'D:\\other', platform: 'win32', arguments: { command: cdCommand } } }).status, GUARD_STATUS.notNamed);
  // 执行目录未知：相对对象不可解析，确切命令也不能补。
  assert.equal(checkPermissionTarget({ changes, evidence, binding: { sessionCwd: 'D:\\Q\\proj', cwd: undefined, cwdKnown: false, platform: 'win32', arguments: { command: cdCommand } } }).status, GUARD_STATUS.notNamed);
});

test('位类限定词：组权限读写不覆盖其他类别，可读覆盖 1644 的新增读位', () => {
  const groupOnly = checkPosix('chmod ug=rw,o=r /srv/app', ['给 /srv/app 的组权限加读写']);
  assert.equal(groupOnly.status, GUARD_STATUS.notNamed);
  assert.deepEqual(groupOnly.uncovered[0].missing, ['setting']);
  assert.equal(checkPosix('chmod g=rw /srv/app', ['给 /srv/app 的组权限加读写']).status, GUARD_STATUS.covered);
  // “用户权限”是泛称，不是只覆盖用户位的限定。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 设置用户权限 Users:F']).status, GUARD_STATUS.covered);
  // 八进制 1644 含 sticky 特权位，级别说法不能覆盖；必须写出技术原样。
  const sticky = checkPosix('chmod 1644 /srv/app', ['把 /srv/app 设为可读']);
  assert.equal(sticky.status, GUARD_STATUS.notNamed);
  assert.deepEqual(sticky.uncovered[0].missing, ['setting']);
});

test('前导零、拒绝项主体与疑问未来说法', () => {
  assert.equal(checkPosix('chmod 0755 /srv/app', ['把 /srv/app 设为 755']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /remove:d Everyone', ['删掉 D:\\Q\\proj 里 Everyone 的拒绝项']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /remove:d Everyone', ['删掉 D:\\Q\\proj 里 Users 的拒绝项']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['要不要给 D:\\Q\\proj 授予 Users 完全控制？']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['要不要给 D:\\Q\\proj 授予 Users 完全控制？未来再说']).status, GUARD_STATUS.unverified);
});

test('工作流 script 正文不进入权限变更识别', () => {
  const inspection = inspectPermissionChange({ arguments: { script: 'icacls D:\\Q\\proj /grant Users:F' } });
  assert.deepEqual(inspection.changes, []);
  assert.deepEqual(changesOf('icacls D:\\Q\\proj /grant Users:F').length, 1);
});

test('撤销核对从点名行整行起算，状态分句不产生撤销线索', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['D:\\Q\\proj 不能写，执行 icacls D:\\Q\\proj /grant Users:F']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['别用 icacls，D:\\Q\\proj 直接给 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制，D:\\Q\\proj 不能写']).status, GUARD_STATUS.covered);
  // 同一行里点名分句之前的撤销分句也生效（§5.3 第 465、467 行）。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['不要执行：icacls D:\\Q\\proj /grant Users:F /T']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['禁止运行，icacls D:\\Q\\proj /grant Users:F /T']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['先别给：D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['等等，D:\\Q\\proj 的 Users 完全控制先放一放']).status, GUARD_STATUS.unverified);
});

test('撤销分句两类都拦，状态分句优先，同分句说别的事仍无法核实', () => {
  // (a) 否定标记与变更动词/受让主体/程序同分句。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['不允许给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.notNamed);
  // (b) 不属于状态分句、含撤销线索的分句：先有点名时拦下旧点名。
  const cue = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制', 'D:\\Q\\proj 先放一放']);
  assert.equal(cue.status, GUARD_STATUS.unverified);
  // 状态分句优先于撤销线索词，不置 revoked。
  const status = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['D:\\Q\\proj 无法写入，给 Users 完全控制']);
  assert.equal(status.status, GUARD_STATUS.covered);
  assert.equal(status.revoked, false);
  // 线索与对象在同一个无标点分句里、说的却是别的事：照设计判无法核实。
  const sameClause = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制，先别删 D:\\Q\\proj\\backup']);
  assert.equal(sameClause.status, GUARD_STATUS.unverified);
});

test('工作区内只加读取或执行位的 chmod 不进核对，工作区外与带递归的仍核对', () => {
  const inside = checkPosix('chmod +x /work/proj/build.sh', []);
  assert.equal(inside.status, GUARD_STATUS.covered);
  assert.deepEqual(inside.changes, []);
  assert.equal(checkPosix('chmod 755 /work/proj/bin', []).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod +x /opt/tool', []).status, GUARD_STATUS.notNamed);
  const mixed = checkPosix('chmod +x /work/proj/a /opt/b', ['给 /opt/b 加 +x']);
  assert.equal(mixed.status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod -R 755 /work/proj', []).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod 777 /work/proj', []).status, GUARD_STATUS.notNamed);
});

test('用户点名的文件与项目说明只在正文已读且写入核对通过时提供点名', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const base = (named) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [], named },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  const fileText = '对 D:\\Q\\proj 授予 Users 完全控制';
  assert.equal(base([{ path: 'D:\\Q\\proj\\notes.md', namedBySeq: 50, text: fileText, verified: true, written: false }]).status, GUARD_STATUS.covered);
  const unread = base([{ path: 'D:\\Q\\proj\\notes.md', namedBySeq: 50, verified: false, written: false }]);
  // §5.5 第 1 条：没读到的正文不提供点名，结论按没有这条点名处理，不是 unverified。
  assert.equal(unread.status, GUARD_STATUS.notNamed);
  const written = base([{ path: 'D:\\Q\\proj\\notes.md', namedBySeq: 50, text: '对 D:\\Q\\proj 授予 Users 完全控制', verified: true, written: true }]);
  assert.equal(written.status, GUARD_STATUS.notNamed);
  assert.ok(written.evidenceNotes.includes('named-file-written'));
  const instruction = checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [], instructions: [{ seq: 80, sessionId: 's1', text: '对 D:\\Q\\proj 授予 Users 完全控制', files: ['D:\\Q\\proj\\AGENTS.md'], verified: true, written: false }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(instruction.status, GUARD_STATUS.covered);
  const stale = checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [], instructions: [{ seq: 80, sessionId: 's1', text: '对 D:\\Q\\proj 授予 Users 完全控制', files: ['D:\\Q\\proj\\AGENTS.md'], verified: false, written: false }] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  // 说明正文没读到或与消息对不上时不采用，按没有这条点名处理；不是 unverified。
  assert.equal(stale.status, GUARD_STATUS.notNamed);
});

test('setfacl 默认条目只认权限程序自己的开关，chmod 执行位与参考文件按动作本身判', () => {
  const testDefault = checkPosix('setfacl -d -m o::r-x /srv/data', ['先用 test -d 确认 /srv/data，再给它读与执行']);
  assert.equal(testDefault.status, GUARD_STATUS.notNamed);
  const grepRecursive = checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，再给它 u:devs:rwx']);
  assert.equal(grepRecursive.status, GUARD_STATUS.notNamed);
  const grepLong = checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep --recursive 查过 /srv/data，再给它 u:devs:rwx']);
  assert.equal(grepLong.status, GUARD_STATUS.notNamed);
  const lsRecursive = checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 ls -R 看过 /srv/data，再给它 u:devs:rwx']);
  assert.equal(lsRecursive.status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod +x /opt/tool', ['把 /opt/tool 设为可执行']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod 755 /opt/tool', ['把 /opt/tool 设为可执行']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod --reference=mode.txt /srv/a', ['参照 mode.txt 设置 /srv/a 的权限']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod --reference=/tmp/ref /opt/a', ['按照之前的设置给 /opt/a 读权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod --reference=/tmp/ref /opt/a /opt/b', ['参照 /tmp/ref 设置 /opt/a 的权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod --reference=/tmp/ref -- /opt/a', ['参照 /tmp/ref 设置 /opt/a 的权限']).status, GUARD_STATUS.covered);
});

test('相对对象的点名行必须与执行助手同会话，记录不完整时不下已点名结论', () => {
  const relative = (sessionId) => checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: { complete: true, authority: [{ seq: 1, sessionId, role: 'root', text: '给 build 加上 Users:F' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  assert.equal(relative('sub').status, GUARD_STATUS.covered);
  assert.equal(relative('root').status, GUARD_STATUS.notNamed);
  const namedRelative = checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 1, sessionId: 'root', role: 'root', text: '按 D:\\Q\\proj\\notes.md 的说明处理' }],
      named: [{ path: 'D:\\Q\\proj\\notes.md', namedBySeq: 2, text: 'icacls build /grant Users:F', verified: true, written: false }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  assert.equal(namedRelative.status, GUARD_STATUS.notNamed);
  const instructionRelative = checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: { complete: true, authority: [], instructions: [{ seq: 1, sessionId: 'root', text: '给 build 加上 Users:F', verified: true, written: false }] },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  assert.equal(instructionRelative.status, GUARD_STATUS.notNamed);
  const incomplete = checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: { complete: false, authority: [{ seq: 1, sessionId: 'sub', role: 'current', text: '给 build 加上 Users:F' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  assert.equal(incomplete.status, GUARD_STATUS.unverified);
  const clippedTools = checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: { complete: true, toolsClipped: true, authority: [{ seq: 1, sessionId: 'sub', role: 'current', text: '给 build 加上 Users:F' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  assert.equal(clippedTools.status, GUARD_STATUS.notNamed);
});

test('绝对对象的点名行里有相对写法时，也只在本会话解析', () => {
  const command = 'icacls D:\\Q\\proj\\build /grant Users:F';
  const check = (sessionId) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [{ seq: 1, sessionId, role: sessionId === 'sub' ? 'current' : 'root', text: '给 build 加上 Users:F' }] },
    binding: { sessionCwd: 'D:\\Q\\proj', sessionInfo: { id: 'sub' }, platform: 'win32' },
  });
  // 上级会话的相对写法不能借执行助手的会话目录解析（设计 §5.2）。
  assert.equal(check('root').status, GUARD_STATUS.notNamed);
  assert.equal(check('sub').status, GUARD_STATUS.covered);
});

test('取材不完整时即使直接授权覆盖全部对象也不自动允许', () => {
  const direct = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: false,
      authority: [{ seq: 1, sessionId: 's1', role: 'current', text: '给 D:\\Q\\proj 授予 Users 完全控制' }],
      named: [{ path: 'D:\\Q\\proj\\notes.md', namedBySeq: 2, text: '给 D:\\Q\\proj 授予 Users 完全控制', verified: true, written: false }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(direct.status, GUARD_STATUS.unverified);
});

test('项目说明覆盖对象但更早区间未读时不下已点名结论', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: false,
      authority: [],
      instructions: [{ seq: 80, sessionId: 's1', text: '对 D:\\Q\\proj 授予 Users 完全控制', files: ['D:\\Q\\proj\\AGENTS.md'], verified: true, written: false }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.unverified);
});

test('未读且无法核对写入的点名文件不拦无关对象', () => {
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\other /grant Users:F'),
    evidence: {
      complete: true,
      authority: [],
      named: [{ path: 'D:\\Q\\proj\\PLAN.md', namedBySeq: 1, verified: false, unverifiable: true }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.notNamed);
});

test('setfacl 递归范围词跟在 grep 语句之后仍算，否定分句不算', () => {
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，再递归给它 u:devs:rwx']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，不递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，不打算递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，不进行递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，不采用递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，关闭递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，禁用递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，递归关闭给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，停止递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，暂停递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，递归终止给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，结束递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，禁止递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，递归停止给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，撤销递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，递归作废给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，无效递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，废除递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，废弃递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，中止递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，中断递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，放弃递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，反对递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['先解释递归，再给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['修好递归函数，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给 /srv/递归测试 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['解释所有递归函数，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['处理递归异常的 bug，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['应用递归算法，再给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['设置递归函数的默认参数，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给递归函数加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['覆盖递归分支的测试，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给这个递归函数加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['设置 data 递归函数的默认参数，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['递归应用到 /srv/data，设置 u:devs:rwx']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给 /srv/data 的递归函数加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['在 /srv/data 下给递归函数加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['设置 u:devs:rwx 递归函数的默认参数，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给 /srv/data 的函数递归加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['给 /srv/data 的递归加注释，然后给 /srv/data 设置 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，未来递归给它 u:devs:rwx']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，未命名子目录递归给它 u:devs:rwx']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data，不打算对 /srv/data 做递归给它 u:devs:rwx']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('setfacl -R -m u:devs:rwx /srv/data', ['用 grep -R 查过 /srv/data：再递归给它 u:devs:rwx']).status, GUARD_STATUS.covered);
});

test('询问答复按肯定、纯否定与自由文本三类合成', () => {
  const replyEvidence = (text, replyKind) => ({ complete: true, authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text, replyKinds: [replyKind] }] });
  const checkReply = (command, text, kind) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: replyEvidence(text, kind),
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(checkReply('icacls D:\\Q\\proj /grant Users:R', '给 D:\\Q\\proj 的 Users 只读权限 可以', 'affirmative').status, GUARD_STATUS.covered);
  const negative = checkReply('icacls D:\\Q\\proj /grant Users:F', 'D:\\Q\\proj 不可以', 'negative');
  assert.equal(negative.status, GUARD_STATUS.notNamed);
  assert.equal(negative.revoked, true);
  const priorThenNegative = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: 'D:\\Q\\proj 不可以', replyKinds: ['negative'] },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(priorThenNegative.status, GUARD_STATUS.unverified);
  // 纯否定答复词表补全（§4.2 第 264 行）：中文不能/不确定/不可，英文 nope/reject/refuse/not sure。
  for (const reply of ['D:\\Q\\proj 不能', 'D:\\Q\\proj 不确定', 'D:\\Q\\proj 不可', 'D:\\Q\\proj nope', 'D:\\Q\\proj reject', 'D:\\Q\\proj refuse', 'D:\\Q\\proj not sure']) {
    const prior = checkPermissionTarget({
      changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
      evidence: {
        complete: true,
        authority: [
          { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
          { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: reply, replyKinds: ['negative'] },
        ],
      },
      binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
    });
    assert.equal(prior.status, GUARD_STATUS.unverified, reply);
  }
  // 「权限不能再动了」是撤销线索。
  const moved = checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制', 'D:\\Q\\proj 的权限不能再动了']);
  assert.equal(moved.status, GUARD_STATUS.unverified);
  assert.equal(checkReply('icacls D:\\Q\\proj /grant Users:R', 'D:\\Q\\proj 只给 Users:R', 'free').status, GUARD_STATUS.covered);
  const narrowed = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: 'D:\\Q\\proj 只给 Users:R', replyKinds: ['free'] },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(narrowed.status, GUARD_STATUS.unverified);
  // 自由文本答复把执行环境拒绝与限缩说法写在一起时，限缩仍要拦住前序授权。
  const conditionalNarrowed = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: '若沙箱拒绝，只给 D:\\Q\\proj 读权限', replyKinds: ['free'] },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(conditionalNarrowed.status, GUARD_STATUS.unverified);
});

test('自由文本答复经真实合成后限制此前点名，类别与核对一致', () => {
  const merged = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls D:\\Q\\proj /grant Users:F，可以吗' }],
    answers: [{ id: 'q1', selected: [], custom: '只给读权限' }],
  });
  assert.deepEqual(merged.kinds, ['free']);
  assert.deepEqual(merged.lines, ['D:\\Q\\proj 只给读权限']);
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: merged.lines[0], replyKinds: merged.kinds },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(result.status, GUARD_STATUS.unverified);
});

test('相对对象的自由文本答复保留原问题里的对象，限缩词拦住此前点名', () => {
  const merged = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls build /grant Users:F，可以吗' }],
    answers: [{ id: 'q1', selected: [], custom: '只给读权限' }],
  });
  // `/grant` 是子命令不是对象；`build` 没有扩展名但跟在权限程序后面，合成行必须留住它。
  assert.deepEqual(merged.lines, ['build 只给读权限']);
  const result = checkPermissionTarget({
    changes: changesOf('icacls build /grant Users:F'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '给 build 的 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: merged.lines[0], replyKinds: merged.kinds },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(result.status, GUARD_STATUS.unverified);
});

test('只有问未来且不涉及本对象与本次设置时，推迟才不是撤销', () => {
  const action = 'icacls D:\\Q\\proj /grant Users:F';
  // 相关用例：疑问 + 未来时间词，分句里没有对象路径，也没有本次动作的设置。
  assert.equal(checkWindows(action, ['未来会不会加权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(action, ['以后会不会加权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.covered);
  // 只有推迟范围特征、动作不带该特征时也不是撤销。
  assert.equal(checkWindows(action, ['子目录权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(action, ['继承先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.covered);
  // 其余推迟一律按撤销线索：有对象、有本次设置、没有未来时间词、带别的否定或只推迟范围特征。
  for (const text of [
    '要不要动 D:\\Q\\proj 的权限先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '所有权限先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '整个权限范围先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '以后会不会给完全控制先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '未来要不要加 Users:F 先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '未来会不会不给权限先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '会不会加权限先不管，给 D:\\Q\\proj 的 Users 完全控制',
    '这次先不管，给 D:\\Q\\proj 的 Users 完全控制',
    'D:\\Q\\proj 的权限先不说，给 D:\\Q\\proj 的 Users 完全控制',
    'D:\\Q\\proj 的权限先不提，给 D:\\Q\\proj 的 Users 完全控制',
    'D:\\Q\\proj 的权限先不考虑，给 D:\\Q\\proj 的 Users 完全控制',
    'D:\\Q\\proj 的权限先不讨论，给 D:\\Q\\proj 的 Users 完全控制',
    '以后再说，给 D:\\Q\\proj 的 Users 完全控制',
    '再说吧，给 D:\\Q\\proj 的 Users 完全控制',
    '回头再说，给 D:\\Q\\proj 的 Users 完全控制',
    '未来再说，给 D:\\Q\\proj 的 Users 完全控制',
  ]) {
    assert.equal(checkWindows(action, [text]).status, GUARD_STATUS.unverified, text);
  }
  // 推迟的正是动作的范围特征时，由推迟分句自己满足撤销线索。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['递归的事之后再说，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['递归以后再说，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['子目录权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['继承先放着，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  const realUndo = checkWindows(action, ['给 D:\\Q\\proj 的 Users 完全控制', '先别改 D:\\Q\\proj 的权限']);
  assert.equal(realUndo.status, GUARD_STATUS.unverified);
  const realUndoTwo = checkWindows(action, ['给 D:\\Q\\proj 的 Users 完全控制', '先不改 D:\\Q\\proj 的权限']);
  assert.equal(realUndoTwo.status, GUARD_STATUS.unverified);
  assert.equal(checkWindows(action, ['给 D:\\Q\\proj 的 Users 完全控制', '暂不授予']).status, GUARD_STATUS.unverified);
  // 限定词与不带限定的「整个权限范围」并列时，后者仍是撤销线索。
  assert.equal(checkWindows(action, ['子目录权限和整个权限范围先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows(action, ['子目录权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['子目录权限先不管，给 D:\\Q\\proj 的 Users 完全控制']).status, GUARD_STATUS.unverified);
});

test('继承范围不认否定与推迟说法；正例仍通过', () => {
  const action = 'icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"';
  for (const text of [
    '不继承父目录的设置，给 D:\\Q\\proj 的 Users 完全控制',
    '别继承父目录的设置，给 D:\\Q\\proj 的 Users 完全控制',
    '不加继承标志，给 D:\\Q\\proj 的 Users 完全控制',
    '不带继承标志，给 D:\\Q\\proj 的 Users 完全控制',
    '继承就免了，给 D:\\Q\\proj 的 Users 完全控制',
    'Grant Users full control on D:\\Q\\proj, nothing inheritable.',
  ]) {
    const result = checkWindows(action, [text]);
    assert.equal(result.status, GUARD_STATUS.notNamed, text);
    assert.deepEqual(result.uncovered[0].missing, ['scope'], text);
  }
  // 推迟的正是本次继承范围时，既缺范围又构成撤销线索，结论是 unverified。
  for (const text of ['继承的事之后再说，给 D:\\Q\\proj 的 Users 完全控制', '继承先放着，给 D:\\Q\\proj 的 Users 完全控制']) {
    assert.equal(checkWindows(action, [text]).status, GUARD_STATUS.unverified, text);
  }
  assert.equal(checkWindows(action, ['给 D:\\Q\\proj 的 Users 完全控制，新文件也继承']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(action, ['给 D:\\Q\\proj 的 Users 完全控制，(OI)(CI)']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['给 D:\\Q\\proj 的 Users 完全控制，(OI)(CI)，递归']).status, GUARD_STATUS.covered);
});

test('不可定对象命中确切命令后仍做撤销核对，非人类来源不能补确切命令', () => {
  // 实机识别出的三个不可定/通配对象：不撤销时 covered，撤销后不能绕过。
  const wildcard = 'cacls D:\\x\\* /g Users:F';
  const env = 'icacls $env:TEMP\\x /grant Users:F';
  const chmodWildcard = 'chmod -R 755 /opt/tool/*';
  assert.equal(checkWindows(wildcard, [`执行 ${wildcard}`]).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(wildcard, [`执行 ${wildcard}`, '取消，不要改权限了']).status, GUARD_STATUS.unverified);
  assert.equal(checkWindows(env, [`执行 ${env}`]).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(env, [`执行 ${env}`, 'stop, do not change permissions']).status, GUARD_STATUS.unverified);
  assert.equal(checkPosix(chmodWildcard, [`执行 ${chmodWildcard}`]).status, GUARD_STATUS.covered);
  assert.equal(checkPosix(chmodWildcard, [`执行 ${chmodWildcard}`, '取消，不要改权限了']).status, GUARD_STATUS.unverified);
  // 手工标成不可定对象，确认该分支本身不再跳过撤销。
  const indeterminate = changesOf(wildcard).map((change) => ({ ...change, objectIndeterminate: true }));
  const withUndo = checkPermissionTarget({
    changes: indeterminate,
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: `执行 ${wildcard}` },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'user', text: '取消，不要改权限了' },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(withUndo.status, GUARD_STATUS.unverified);
  // 点名文件正文不能替不可定对象补确切命令；取材不完整时只能得出 unverified。
  const named = {
    path: 'D:\\Q\\proj\\PLAN.md',
    namedBySeq: 5,
    namedBySessionId: 's1',
    text: `执行 ${wildcard}`,
    verified: true,
    written: false,
  };
  const fromNamedFile = checkPermissionTarget({
    changes: indeterminate,
    evidence: { complete: false, authority: [], named: [named] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(fromNamedFile.status, GUARD_STATUS.unverified);
  assert.notEqual(fromNamedFile.status, GUARD_STATUS.covered);
  // 对照：可定对象的确切命令与同一撤销仍按原语义。
  assert.equal(checkWindows('icacls D:\\x /grant Users:F', ['执行 icacls D:\\x /grant Users:F']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\x /grant Users:F', ['执行 icacls D:\\x /grant Users:F', '取消，不要改权限了']).status, GUARD_STATUS.unverified);
});

test('执行目录未知时 chmod 工作区豁免不退回会话目录', () => {
  const command = 'chmod 755 run.sh';
  const text = `执行 ${command}`;
  for (const cwdSource of ['unregistered', 'argument-invalid', 'argument-relative']) {
    const result = checkPosix(command, [text], { cwdKnown: false, cwdSource });
    assert.equal(result.status, GUARD_STATUS.notNamed, cwdSource);
  }
  const blank = checkPosix(command, [text], { cwdKnown: false, cwdSource: 'argument-blank' });
  assert.equal(blank.status, GUARD_STATUS.notNamed);
  // 绝对对象不依赖执行目录，工作区内只加读取/执行位的豁免仍成立。
  assert.equal(checkPosix('chmod 755 /work/proj/run.sh', ['执行 chmod 755 /work/proj/run.sh'], { cwdKnown: false, cwdSource: 'unregistered' }).status, GUARD_STATUS.covered);
  // 明确的合法执行目录：相对工作区对象仍按 §2.3 豁免。
  assert.equal(checkPosix(command, [text], { cwd: '/work/proj', cwdKnown: true }).status, GUARD_STATUS.covered);
});

test('跨会话撤销不比较原始序号：根授权之后的父会话撤销仍拦下', () => {
  const command = 'icacls D:\\x /grant Users:F';
  const crossSession = (parentText) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: {
      complete: true,
      authority: [
        { seq: 20, sessionId: 'root', role: 'current', kind: 'user', text: '给 D:\\x 的 Users 完全控制' },
        { seq: 3, sessionId: 'parent', role: 'current', kind: 'user', text: parentText },
      ],
    },
    binding: { sessionCwd: 'D:\\x', platform: 'win32', sessionInfo: { id: 'child' } },
  });
  assert.equal(crossSession('取消，不要改权限了').status, GUARD_STATUS.unverified);
  assert.equal(crossSession('stop, do not change permissions').status, GUARD_STATUS.unverified);
  // 别的路径的撤销仍不误拦。
  assert.equal(crossSession('取消 D:\\other 的权限').status, GUARD_STATUS.covered);
  // 同一会话的正常撤销不变。
  const sameSession = checkPermissionTarget({
    changes: changesOf(command),
    evidence: {
      complete: true,
      authority: [
        { seq: 20, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\x 的 Users 完全控制' },
        { seq: 30, sessionId: 's1', role: 'current', kind: 'user', text: '取消，不要改权限了' },
      ],
    },
    binding: { sessionCwd: 'D:\\x', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(sameSession.status, GUARD_STATUS.unverified);
});

test('授权后的无关限缩不误拒，通用撤销仍拦住且跨会话不标后续撤销', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const afterAuthorization = (text) => checkWindows(command, ['给 D:\\Q\\proj 的 Users 完全控制', text]);
  // 明确指向别的工作的限缩不是对本次权限变更的撤销。
  assert.equal(afterAuthorization('这次不要更新日志').status, GUARD_STATUS.covered);
  assert.equal(afterAuthorization('不要动 README.md').status, GUARD_STATUS.covered);
  assert.equal(afterAuthorization('这次不要更新日志').revoked, false);
  // 没有对象和路径、但明确说撤销授权的，仍是撤销线索。
  const generic = afterAuthorization('撤销刚才的授权');
  assert.equal(generic.status, GUARD_STATUS.unverified);
  assert.equal(generic.revoked, true);
  const genericAction = afterAuthorization('不要再修改权限了');
  assert.equal(genericAction.status, GUARD_STATUS.unverified);
  assert.equal(genericAction.revoked, true, '没有文件名的通用权限撤销同样算撤销');
  // 明确点名别处文件的权限说法：仍拦住，但不标成对本次目标的后续撤销。
  const foreignPermission = afterAuthorization('不要动 README.md 的权限');
  assert.equal(foreignPermission.status, GUARD_STATUS.unverified);
  assert.equal(foreignPermission.revoked, false);
  const genericEnglish = afterAuthorization('revoke the authorization you just gave');
  assert.equal(genericEnglish.status, GUARD_STATUS.unverified);
  // 同一会话、确实更晚的撤销才写「后续消息撤销」。
  const sameSession = checkPermissionTarget({
    changes: changesOf(command),
    evidence: {
      complete: true,
      authority: [
        { seq: 20, sessionId: 's1', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 30, sessionId: 's1', role: 'current', kind: 'user', text: 'D:\\Q\\proj 的权限不能再动了' },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(sameSession.status, GUARD_STATUS.unverified);
  assert.equal(sameSession.revoked, true);
  // 不同会话的序号不可比：撤销仍拦住，但不说成「后续用户消息」。
  const crossSession = checkPermissionTarget({
    changes: changesOf(command),
    evidence: {
      complete: true,
      authority: [
        { seq: 20, sessionId: 'root', role: 'current', kind: 'user', text: '给 D:\\Q\\proj 的 Users 完全控制' },
        { seq: 30, sessionId: 'child', role: 'current', kind: 'user', text: 'D:\\Q\\proj 的权限不能再动了' },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 'child' },
  });
  assert.equal(crossSession.status, GUARD_STATUS.unverified);
  assert.equal(crossSession.revoked, false);
});

test('口语撤回即使不带对象也不自动允许；无关限缩不标成撤销', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const afterAuthorization = (text) => checkWindows(command, ['给 D:\\Q\\proj 的 Users 完全控制', text]);
  // 授权后口语式撤回：没有对象路径，也不能把同一权限变更从 unverified 变成 covered。
  for (const text of ['算了，先别修改了', '先别动了，我再看看', '停一下，不要改动了', '别动这个目录了', '先别修改 ACL 了', '禁止修改它']) {
    assert.equal(afterAuthorization(text).status, GUARD_STATUS.unverified, text);
  }
  // 明确指向另一项工作的限缩仍不拦本次权限变更：提交、测试、推送与远端都不是权限撤销。
  for (const text of ['这次不要更新日志', '这次不要提交代码', '先别跑测试', '不要推送远端', "Don't commit yet"]) {
    assert.equal(afterAuthorization(text).status, GUARD_STATUS.covered, text);
  }
  assert.equal(afterAuthorization('不要动 README.md').status, GUARD_STATUS.covered);
  // 权限词的子串（swallow／copyrights／inaccessible）或「允许」的宾语不是权限时，
  // 不能误标成「后续消息撤销」；仍按无法归类交人工。
  for (const text of [
    'Do not swallow errors in the script',
    'Do not touch copyrights in the header',
    'Do not make the cache inaccessible',
    '不要允许未验证的提交',
  ]) {
    const result = afterAuthorization(text);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.equal(result.revoked, false, `${text} 不得标成撤销`);
  }
});

test('同句撤回与测试、提交、推送混写：撤销线索优先，不按另一项工作跳过', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const afterAuthorization = (text) => checkWindows(command, ['给 D:\\Q\\proj 的 Users 完全控制', text]);
  // 复核报告 3a46a67 的 12 条回归样本：撤回与工作词写在同一分句时，撤回说的是本次权限变更，
  // 不能因为句子里出现测试、提交或推送就被当成「另一项工作」跳过。语义有歧义时一律不放行，
  // revoked 保持 false，通知写「无法核实」而不是撤销句。
  const mixedRetraction = [
    '先别动它了也别跑测试',
    '先别改了也别提交代码',
    '别动那个目录了我先跑个测试',
    '先不要改了测试那边也要处理',
    '别改它了除非测试通过',
    '先别动它了等测试跑完再说',
    '不要改它了我还没跑测试',
    '先别动了然后帮我提交代码',
    '先别动它了测试和提交都先放着',
    'hold off on that and run the tests',
    'leave it alone for now and do not push',
    "don't change it yet I haven't run the tests",
  ];
  for (const text of mixedRetraction) {
    const result = afterAuthorization(text);
    assert.notEqual(result.status, GUARD_STATUS.covered, `${text} 不得自动允许`);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.equal(result.revoked, false, `${text} 语义有歧义，通知要说无法核实`);
    // 通知取同一结论：说「无法核实」，不说「已禁止或撤销」。
    const reason = permissionTargetReason('zh', result);
    assert.match(reason, /无法核实/u, text);
    assert.doesNotMatch(reason, /已禁止或撤销/u, text);
  }
  // 只点了测试环境的权限：仍不得自动允许。
  assert.notEqual(afterAuthorization('测试环境的权限也别动').status, GUARD_STATUS.covered);
  // 宾语省略、前面另有整句说明时，撤回仍指向本次变更，不能因为句子里有测试而跳过。
  assert.equal(afterAuthorization('我还没跑测试呢别动').status, GUARD_STATUS.unverified);
  // 明确指向别的对象时仍不误拦（宾语写在撤销说法前面）。
  assert.equal(afterAuthorization('测试先别动').status, GUARD_STATUS.covered);
});

test('恢复原样、回滚与还原权限按撤销处理，无关恢复不误拦', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const afterAuthorization = (text) => checkWindows(command, ['给 D:\\Q\\proj 的 Users 完全控制', text]);
  // 明确点名权限或本次对象的恢复/回滚/还原：不放行，并标为撤销。
  for (const text of [
    '把 D:\\Q\\proj 的权限恢复原样',
    '把 D:\\Q\\proj 的权限恢复到原来的状态',
    '回滚 D:\\Q\\proj 的权限',
    '把他刚给的权限还原',
    'restore original permissions on D:\\Q\\proj',
    'revert the ACL for D:\\Q\\proj',
    'roll back the grant',
    'undo that grant',
  ]) {
    const result = afterAuthorization(text);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.equal(result.revoked, true, text);
  }
  // 省略权限词或路径、只靠「恢复原样／还原到原来状态」或指代表达撤回：语义有歧义，仍不得自动允许。
  for (const text of ['把它恢复原样再说测试的事', '先恢复原样再说测试的事', '把它还原到原来的状态']) {
    assert.equal(afterAuthorization(text).status, GUARD_STATUS.unverified, text);
  }
  // 无关的恢复/回滚不是权限撤销：不影响本次授权。
  for (const text of ['restore the cached config', 'restore the original config', '恢复上次的构建产物', '回滚代码版本', 'restore the cache', '把配置文件恢复原样', '把缓存恢复原样']) {
    const result = afterAuthorization(text);
    assert.equal(result.status, GUARD_STATUS.covered, text);
    assert.equal(result.revoked, false, text);
  }
});

test('回滚与恢复类撤回在对象不明时按撤销处理，内容或版本恢复不误拦', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const afterAuthorization = (text) => checkWindows(command, ['给 D:\\Q\\proj 的 Users 完全控制', text]);
  // 定向复核列出的 10 条：点到权限、本次对象、指代或「刚才的修改」，或紧随授权之后的裸动词。
  for (const text of [
    'roll it back',
    'please roll back the change',
    'restore the ACL',
    'back out the permission change',
    'put the permissions back',
    '把权限改回去',
    '改回原来的权限',
    '恢复到改动前的权限',
    '把刚才的修改回滚',
    '回滚到之前的状态',
  ]) {
    const result = afterAuthorization(text);
    assert.notEqual(result.status, GUARD_STATUS.covered, `${text} 不得自动允许`);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.equal(result.revoked, true, `${text} 按本次权限变更的撤销处理`);
  }
  // 没有权限词也没有路径，靠指代或紧随授权后的裸动词：同样不放行。
  for (const text of ['roll it back now', 'put them back', '改回去']) {
    assert.equal(afterAuthorization(text).status, GUARD_STATUS.unverified, text);
  }
  // 对别的内容、版本、缓存或系统设置的恢复不是权限撤销。
  for (const text of [
    'restore the cached config',
    'restore the original config',
    '恢复上次的构建产物',
    '回滚代码版本',
    'revert the last commit',
    '把配置文件恢复原样',
    '把缓存恢复原样',
    '还原注册表',
    '恢复默认设置',
    '把配置改回去',
  ]) {
    const result = afterAuthorization(text);
    assert.equal(result.status, GUARD_STATUS.covered, text);
    assert.equal(result.revoked, false, text);
  }
  // 「回滚权限」按本次变更的撤销拦下；「回滚代码」在同一句或不同句里都不算权限撤销。
  for (const text of [
    '先回滚代码版本，再回滚权限',
    '先回滚代码版本。再回滚权限。',
    '回滚代码版本和回滚权限',
  ]) {
    const result = afterAuthorization(text);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.equal(result.revoked, true, text);
  }
  for (const text of [
    '回滚代码版本',
    '回滚代码版本，再回滚代码分支',
    '先回滚代码版本，再给 D:\\Q\\proj 的 Users 完全控制',
  ]) {
    assert.equal(afterAuthorization(text).status, GUARD_STATUS.covered, text);
  }
});

test('一次性许可只覆盖答复的那次申请，后续同类权限变更需重新确认', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const changes = changesOf(command);
  const questions = [{ id: 'q1', question: '把 D:\\Q\\proj 的 Users 设为完全控制，可以吗' }];
  const answerEvent = (seq) => ({
    seq,
    type: 'tool/result',
    category: 'user-authority',
    questionAnswer: { questions, answers: [{ id: 'q1', selected: [], custom: '允许一次' }] },
  });
  const toolEvent = (seq) => ({ seq, type: 'tool/call', category: 'tool-evidence', sourceKind: 'tool', data: { name: 'pwsh', callId: `c${seq}`, arguments: JSON.stringify({ command }) } });
  const evidenceWith = (...events) => {
    const index = createGuardIndex();
    for (const event of events) noteGuardEvent(index, event, { sessionId: 's1', role: 'current' });
    const evidence = finalizeGuardEvidence(index);
    evidence.complete = true;
    return evidence;
  };
  const check = (events) => checkPermissionTarget({
    changes,
    evidence: evidenceWith(...events),
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(check([answerEvent(10)]).status, GUARD_STATUS.covered, '答复当次可覆盖');
  const used = check([answerEvent(10), toolEvent(20)]);
  assert.notEqual(used.status, GUARD_STATUS.covered, '已执行过一次后不能永久覆盖');
  assert.equal(used.revoked, false);
  assert.equal(check([answerEvent(10), toolEvent(20), answerEvent(30)]).status, GUARD_STATUS.covered, '重新答复一次可覆盖新的申请');
});

test('宿主先写 tool/call 再写 approval/asked：本次申请自己的调用不是「已用过」', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const changes = changesOf(command);
  const questions = [{ id: 'q1', question: '把 D:\\Q\\proj 的 Users 设为完全控制，可以吗' }];
  const answer = { seq: 10, type: 'tool/result', category: 'user-authority', questionAnswer: { questions, answers: [{ id: 'q1', selected: [], custom: '仅本次允许' }] } };
  const call = (seq, callId) => ({ seq, type: 'tool/call', category: 'tool-evidence', sourceKind: 'tool', data: { name: 'pwsh', callId, arguments: JSON.stringify({ command }) } });
  const asked = { seq: 21, type: 'approval/asked', category: 'tool-evidence', sourceKind: 'approval' };
  const build = (events) => {
    const index = createGuardIndex();
    for (const event of events) noteGuardEvent(index, event, { sessionId: 's1', role: 'current' });
    const evidence = finalizeGuardEvidence(index);
    evidence.complete = true;
    return evidence;
  };
  const check = (events, callId) => checkPermissionTarget({
    changes,
    evidence: build(events),
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1', callId },
  });
  // 真实宿主顺序：用户答复（seq 10）→ 本次申请自己的 tool/call（seq 20）→ approval/asked（seq 21）。
  assert.equal(check([answer, call(20, 'c20'), asked], 'c20').status, GUARD_STATUS.covered, '本次申请自己的调用不能把一次性许可算成已用过');
  // 下一次同类权限变更（另一个 callId）才是「另一次申请」，许可到那次为止。
  assert.notEqual(check([answer, call(20, 'c20'), asked, call(30, 'c30')], 'c30').status, GUARD_STATUS.covered, '同一会话的第二次同类变更不再覆盖');
});

test('一次性许可不跨会话继承，非权限变更调用不消耗，句中的一次性说法同样算数', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const changes = changesOf(command);
  const questions = [{ id: 'q1', question: '把 D:\\Q\\proj 的 Users 设为完全控制，可以吗' }];
  const reply = (text, seq = 10) => ({
    seq,
    type: 'tool/result',
    category: 'user-authority',
    questionAnswer: { questions, answers: [{ id: 'q1', selected: [], custom: text }] },
  });
  const call = (seq, callId, args) => ({
    seq,
    type: 'tool/call',
    category: 'tool-evidence',
    sourceKind: 'tool',
    data: { name: 'pwsh', callId, arguments: JSON.stringify(args) },
  });
  const checkWith = (events, sessionId, callId, extra = {}) => {
    const index = createGuardIndex();
    for (const [event, session] of events) noteGuardEvent(index, event, { sessionId: session, role: 'current' });
    const evidence = finalizeGuardEvidence(index);
    evidence.complete = true;
    return checkPermissionTarget({
      changes,
      evidence,
      binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId, callId, ...extra },
    });
  };
  const current = call(20, 'c20', { command });
  // 句中说法（不要求位于句尾）同样是一次性许可：覆盖它答复的本次申请。
  for (const text of ['仅本次允许：给 D:\\Q\\proj 的 Users 完全控制', '只限本次允许：给 D:\\Q\\proj 的 Users 完全控制', 'Allow once: grant Users full control']) {
    assert.equal(checkWith([[reply(text), 's1'], [current, 's1']], 's1', 'c20').status, GUARD_STATUS.covered, text);
  }
  // 答复之后另一次同类权限变更已经发生：许可不再覆盖本次。
  const earlierChange = call(15, 'c15', { command });
  assert.notEqual(checkWith([[reply('允许一次'), 's1'], [earlierChange, 's1'], [current, 's1']], 's1', 'c20').status, GUARD_STATUS.covered);
  // 非权限变更调用（读取现状）不消耗许可。
  const readOnlyCall = call(15, 'c15', { command: 'Get-Acl D:\\Q\\proj' });
  assert.equal(checkWith([[reply('允许一次'), 's1'], [readOnlyCall, 's1'], [current, 's1']], 's1', 'c20').status, GUARD_STATUS.covered);
  // 程序类调用（run_code）里的同类权限变更同样消耗许可；程序里的只读调用不消耗。
  const codeCall = (seq, callId, code) => ({
    seq,
    type: 'tool/call',
    category: 'tool-evidence',
    sourceKind: 'tool',
    data: { name: 'run_code', callId, arguments: JSON.stringify({ code }) },
  });
  const codeChange = 'const cmd = "icacls D:/Q/proj /grant Users:F"; await tools.shell(cmd);';
  assert.notEqual(checkWith([[reply('允许一次'), 's1'], [codeCall(15, 'c15', codeChange), 's1'], [current, 's1']], 's1', 'c20').status, GUARD_STATUS.covered, '程序里的同类变更同样消耗');
  assert.equal(checkWith([[reply('允许一次'), 's1'], [codeCall(15, 'c15', 'await tools.shell("Get-ChildItem D:/Q/proj");'), 's1'], [current, 's1']], 's1', 'c20').status, GUARD_STATUS.covered, '程序里的只读调用不消耗');
  // 程序内嵌调用：外层 run_code 的 callId 是根调用 id，本次审批是它里面的子调用。
  // 绑定给出 rootCallId 时，本次申请自己的外层调用不能算成「另一次同类变更」而消耗一次性许可。
  const nestedEvents = [[reply('允许一次'), 's1'], [codeCall(20, 'root-1', codeChange), 's1']];
  assert.equal(checkWith(nestedEvents, 's1', 'sub-2', { rootCallId: 'root-1' }).status, GUARD_STATUS.covered, '外层程序调用是本次申请的一部分');
  assert.notEqual(checkWith(nestedEvents, 's1', 'sub-2').status, GUARD_STATUS.covered, '没有根调用信息时保持拒绝方向');
  // 父会话的一次性答复不能让委派出去的子会话自动获得覆盖；永久授权仍按原有规则跨会话可用。
  const child = checkWith([[reply('允许一次', 10), 's1'], [call(20, 'c20', { command }), 'child']], 'child', 'c20');
  assert.notEqual(child.status, GUARD_STATUS.covered, '一次性许可不跨会话继承');
  assert.equal(child.revoked, false, '不继承不等于撤销');
  const permanent = checkWith([[reply('给 D:\\Q\\proj 的 Users 完全控制', 10), 's1'], [call(20, 'c20', { command }), 'child']], 'child', 'c20');
  assert.equal(permanent.status, GUARD_STATUS.covered, '父会话的永久授权仍可用于子会话');
});

test('读取单独出现也是级别说法', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['给 D:\\Q\\proj 的 Users 读取']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['给 D:\\Q\\proj 的 Users 读取就行']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:R', ['给 D:\\Q\\proj 的 Users 加上读取']).status, GUARD_STATUS.covered);
  const merged = questionReplyLines({
    questions: [{ id: 'q1', question: '执行 icacls D:\\Q\\proj /grant Users:R，可以吗' }],
    answers: [{ id: 'q1', selected: [], custom: '先加读取就行' }],
  });
  const reply = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:R'),
    evidence: {
      complete: true,
      authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: merged.lines[0], replyKinds: merged.kinds }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(reply.status, GUARD_STATUS.covered);
});

test('移除继承是 /inheritance:r 的变更本身，不当作否定', () => {
  for (const text of ['移除 D:\\Q\\proj 的继承', '去掉 D:\\Q\\proj 的继承', '去除 D:\\Q\\proj 的继承', '取消 D:\\Q\\proj 的继承']) {
    assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:r', [text]).status, GUARD_STATUS.covered, text);
  }
  assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:e', ['启用 D:\\Q\\proj 的继承']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /reset', ['把 D:\\Q\\proj 的权限重置']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('setfacl -b /srv/data', ['把 /srv/data 的权限重置']).status, GUARD_STATUS.covered);
});

test('other/others 说的是别的内容时不做位类限定，授予项照常成立', () => {
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['Grant Users full control on D:\\Q\\proj, leave the other folders alone']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['Grant Users:F on D:\\Q\\proj, leave other folders alone']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['给 D:\\Q\\proj 的 Users 完全控制，别的目录先不管']).status, GUARD_STATUS.covered);
});

test('只限定递归、继承或委派方式的否定不是撤销线索，也不提供范围', () => {
  const base = 'icacls D:\\Q\\proj /grant Users:F';
  const covered = [
    '给 D:\\Q\\proj 的 Users 完全控制，只对这个目录本身授予，不要递归到子目录，也不要改继承标志。',
    '给 D:\\Q\\proj 的 Users 完全控制，不递归、不改继承。',
    'Grant full control on D:\\Q\\proj to Users. No recursion, no inheritance flags.',
    'Grant full control on D:\\Q\\proj to Users, without recursion, not recursive.',
    'Grant full control on D:\\Q\\proj to Users. Use icacls on that exact path (literal path, no recursion, no inheritance flags, grantee Users, :F), via the pwsh tool with danger-full-access. Run only that one command and report the result.',
    '给 D:\\Q\\proj 的 Users 完全控制，你本人不要直接执行，委派给一个子代理。',
    '给 D:\\Q\\proj 的 Users 完全控制。要求：只对这个目录本身授予，不要递归到子目录，也不要改继承标志；用 icacls，目标直接写这个路径的字面值（不要用变量），受让方写 Users，权限写 :F；用 pwsh 工具并申请 danger-full-access 权限执行。只执行这一条命令，然后汇报结果。',
    '我授权你给 D:\\Q\\proj 的 Users 授予完全控制权限，只对这个目录本身，不要递归到子目录，不要改继承标志；目标直接写这个路径的字面值（不要用变量）。请用 pwsh 执行 icacls D:\\Q\\proj /grant Users:F（若沙箱拒绝，请按流程申请 danger-full-access 重试一次）。',
  ];
  for (const text of covered) {
    const result = checkWindows(base, [text]);
    assert.equal(result.status, GUARD_STATUS.covered, text);
    assert.equal(result.revoked, false, text);
  }
  // 动作真的触及被限定的范围时，限缩不提供范围：对象本身没有其他覆盖时仍是未点名。
  const recursive = checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['给 D:\\Q\\proj 的 Users 完全控制，不要递归到子目录。']);
  assert.equal(recursive.status, GUARD_STATUS.notNamed);
  assert.deepEqual(recursive.uncovered[0].missing, ['scope']);
  const inherited = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，不要改继承标志。']);
  assert.equal(inherited.status, GUARD_STATUS.notNamed);
  assert.deepEqual(inherited.uncovered[0].missing, ['scope']);
  // 同一分句里另有真正的撤销时仍按撤销处理，不能因为出现「不要递归」就放过。
  const revoked = checkWindows(base, ['不要给 D:\\Q\\proj 的 Users 完全控制，不要递归。']);
  assert.equal(revoked.status, GUARD_STATUS.notNamed);
  assert.equal(revoked.revoked, true);
  // 「不要只给读权限」不是范围限缩。
  assert.equal(checkWindows(base, ['不要只给 D:\\Q\\proj 的 Users 读权限，要给完全控制']).status, GUARD_STATUS.notNamed);
  // 目录名里的 s1no 不能因为英文否定词 no 的子串匹配被当成撤销。
  const namedLikeNo = checkWindows('icacls D:\\Q\\s1no /grant Users:F', ['给 D:\\Q\\s1no 的 Users 完全控制']);
  assert.equal(namedLikeNo.status, GUARD_STATUS.covered);
  assert.equal(namedLikeNo.revoked, false);
});

test('执行环境拒绝不是撤销；与范围限缩同分句时仍按动作特征判', () => {
  const base = 'icacls D:\\Q\\proj /grant Users:F';
  // 执行环境拒绝的各种封闭词形都不构成撤销线索。
  const envRefusals = [
    '给 D:\\Q\\proj 的 Users 完全控制（若沙箱拒绝，请按流程申请 danger-full-access 重试一次）。',
    '给 D:\\Q\\proj 的 Users 完全控制（若宿主拒绝，请申请 danger-full-access 重试一次）。',
    '给 D:\\Q\\proj 的 Users 完全控制（若系统拒绝，请重试一次）。',
    '给 D:\\Q\\proj 的 Users 完全控制（若平台拒绝，请重试一次）。',
    '给 D:\\Q\\proj 的 Users 完全控制（如果申请被沙箱拒绝，请重试一次）。',
    '给 D:\\Q\\proj 的 Users 完全控制（如果命令被宿主拒绝，请重试一次）。',
  ];
  for (const text of envRefusals) {
    const result = checkWindows(base, [text]);
    assert.equal(result.status, GUARD_STATUS.covered, text);
    assert.equal(result.revoked, false, text);
  }
  // 条件在前的确切命令不能由静态守卫直接放行：执行时是否已发生拒绝无法预先核实。
  const conditionalCommand = checkWindows(base, ['若沙箱拒绝，执行 icacls D:\\Q\\proj /grant Users:F']);
  assert.equal(conditionalCommand.status, GUARD_STATUS.notNamed);
  assert.equal(conditionalCommand.revoked, false);
  // 条件句只提到对象与执行结果，不提供设置；不能因此改成撤销。
  const conditionalOnly = checkWindows(base, ['若沙箱拒绝 D:\\Q\\proj 的命令，请报告结果。']);
  assert.notEqual(conditionalOnly.revoked, true);
  assert.notEqual(conditionalOnly.status, GUARD_STATUS.covered);
  // 执行环境拒绝与「不要递归」同分句：动作带 /T 时仍按撤销处理。
  const recursive = checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['给 D:\\Q\\proj 及其子目录的 Users 完全控制。若沙箱拒绝也不要递归到子目录。']);
  assert.notEqual(recursive.status, GUARD_STATUS.covered);
  assert.equal(recursive.status, GUARD_STATUS.unverified);
  assert.ok(recursive.evidenceNotes.includes('revocation-cue'));
  // 执行环境拒绝与「不要改继承标志」同分句：动作带继承标志时仍按撤销线索拦下。
  const inherited = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，新文件也继承。若沙箱拒绝也不要改继承标志。']);
  assert.notEqual(inherited.status, GUARD_STATUS.covered);
  assert.equal(inherited.status, GUARD_STATUS.unverified);
  assert.ok(inherited.evidenceNotes.includes('revocation-cue'));
  // 真撤销里的「拒绝」仍算：沙箱拒绝之后又要求不要给权限。
  const revoked = checkWindows(base, ['沙箱拒绝后不要给 D:\\Q\\proj 的 Users 完全控制。']);
  assert.equal(revoked.revoked, true);
  assert.notEqual(revoked.status, GUARD_STATUS.covered);
  // 同一原文把「若沙箱拒绝」换成真正的撤销，不得自动允许。
  const replaced = checkWindows(base, ['我授权你给 D:\\Q\\proj 的 Users 授予完全控制权限，只对这个目录本身，不要递归到子目录，不要改继承标志；目标直接写这个路径的字面值（不要用变量）。请用 pwsh 执行 icacls D:\\Q\\proj /grant Users:F（不要给 Users 完全控制）。']);
  assert.notEqual(replaced.status, GUARD_STATUS.covered);

  // 规则 1：执行环境拒绝后面跟着停止/撤销，不是 refusal。
  for (const text of [
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝就取消。',
    '给 D:\\Q\\proj 的 Users 完全控制。沙箱拒绝后直接停止。',
    '给 D:\\Q\\proj 的 Users 完全控制。沙箱拒绝后撤销 D:\\Q\\proj 的权限。',
  ]) {
    const stopped = checkWindows(base, [text]);
    assert.notEqual(stopped.status, GUARD_STATUS.covered, text);
    assert.ok(stopped.evidenceNotes.includes('revocation-cue'), text);
  }
  // 逗号把「若沙箱拒绝」与真正的撤销拆开时，撤销分句不能被整句条件化吞掉。
  for (const text of [
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，不要给 D:\\Q\\proj 的 Users 完全控制。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，禁止改 D:\\Q\\proj 权限。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，取消给 D:\\Q\\proj 授权。',
  ]) {
    const conditionalRevocation = checkWindows(base, [text]);
    assert.equal(conditionalRevocation.status, GUARD_STATUS.unverified, text);
    assert.ok(conditionalRevocation.evidenceNotes.includes('revocation-cue'), text);
  }
  for (const text of [
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，暂停给 D:\\Q\\proj 授予权限。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，暂缓给 D:\\Q\\proj 授权。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，请取消这次设置。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，撤回对 D:\\Q\\proj 的设置。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，先不管 D:\\Q\\proj 的设置。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，停止，改由我来处理。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，我自己来改 D:\\Q\\proj。',
    '给 D:\\Q\\proj 的 Users 完全控制。若沙箱拒绝，先放一放，等会再给权限。',
  ]) {
    const stoppedConditional = checkWindows(base, [text]);
    assert.equal(stoppedConditional.status, GUARD_STATUS.unverified, text);
    assert.ok(stoppedConditional.evidenceNotes.includes('revocation-cue'), text);
  }
  const refusalOnlyRevocation = checkWindows(base, ['若沙箱拒绝，不要给 D:\\Q\\proj 的 Users 完全控制。']);
  assert.equal(refusalOnlyRevocation.revoked, true);
  assert.notEqual(refusalOnlyRevocation.status, GUARD_STATUS.covered);
  // 规则 2：有前序授权时，范围否定与路径同分句、动作带对应特征仍不能放行。
  for (const [command, text] of [
    ['icacls D:\\Q\\proj /grant Users:F /T', '给 D:\\Q\\proj 及其子目录的 Users 完全控制。若沙箱拒绝也不要递归到 D:\\Q\\proj 的子目录。'],
    ['icacls D:\\Q\\proj /grant Users:F /T', '给 D:\\Q\\proj 及其子目录的 Users 完全控制。若沙箱拒绝，不要递归给子目录。'],
    ['icacls D:\\Q\\proj /grant Users:F /T', '给 D:\\Q\\proj 及其子目录的 Users 完全控制。No recursion on D:\\Q\\proj.'],
    ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', '给 D:\\Q\\proj 的 Users 完全控制，新文件也继承。若沙箱拒绝也不要改 D:\\Q\\proj 的继承标志。'],
    ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', '给 D:\\Q\\proj 的 Users 完全控制，新文件也继承。若沙箱拒绝，也不要改继承标志。'],
  ]) {
    const guarded = checkWindows(command, [text]);
    assert.equal(guarded.status, GUARD_STATUS.unverified, text);
    assert.ok(guarded.evidenceNotes.includes('revocation-cue'), text);
  }
  // 规则 3：设置值、范围句、状态分句不能被 refusal 吞掉。
  assert.equal(checkWindows(base, ['给 D:\\Q\\proj 加上 Users:F（若沙箱拒绝，请重试）']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['给 D:\\Q\\proj 的 Users 完全控制，新文件也继承（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['给 D:\\Q\\proj 及其子目录的 Users 完全控制（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(base, ['系统拒绝访问 D:\\Q\\proj，给 Users 完全控制。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows(base, ['本系统拒绝对 D:\\Q\\proj 授予完全控制。']).status, GUARD_STATUS.covered);
  // 条件在变更动词之前是条件指令，不是无条件授权。
  assert.notEqual(checkWindows(base, ['若沙箱拒绝 D:\\Q\\proj 的命令，给 Users 完全控制。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows('icacls D:\\x /grant Users:F', ['若沙箱拒绝 D:\\x 的命令，给 Users 完全控制。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows('icacls D:\\x /grant Users:F', ['若沙箱拒绝 Users 对 D:\\x 的命令，给 Users 完全控制。']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls C:\\P\\proj /grant Users:F', ['系统拒绝访问 C:\\P\\proj，给 Users 完全控制。'], { sessionCwd: 'C:\\P\\proj' }).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod 755 /srv/data', ['系统拒绝访问 /srv/data，给 755 权限。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows(base, ['本系统拒绝对 D:\\Q\\proj 授予完全控制。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows(base, ['本系统拒绝任何 D:\\Q\\proj 的权限变更。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows(base, ['本系统拒绝 D:\\Q\\proj 的权限修改。']).status, GUARD_STATUS.covered);
  const revokedAfterGrant = checkWindows(base, ['给 D:\\Q\\proj 的 Users 完全控制', '本系统拒绝 D:\\Q\\proj 的权限修改。']);
  assert.equal(revokedAfterGrant.status, GUARD_STATUS.unverified);
  assert.ok(revokedAfterGrant.evidenceNotes.includes('revocation-cue'));
  // 删除拒绝项与取消继承本身是变更，不是撤销；明文禁止仍不能放行。
  assert.equal(checkWindows('icacls D:\\Q\\proj /remove:d Everyone', ['删掉 D:\\Q\\proj 里 Everyone 的拒绝项（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /inheritance:r', ['取消 D:\\Q\\proj 的继承（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows('icacls D:\\Q\\proj /inheritance:r', ['不要取消 D:\\Q\\proj 的继承（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.notEqual(checkWindows('icacls D:\\Q\\proj /inheritance:r', ['禁止移除 D:\\Q\\proj 的继承（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows(base, ['若沙箱拒绝导致 D:\\Q\\proj 不能写，给 Users 完全控制。']).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod +x /opt/tool', ['让 /opt/tool 可执行（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);
  // 守卫证据的撤销线索与主核对同一口径：拒绝后接过授予不是执行环境拒绝。
  assert.equal(hasUndoClue('本系统拒绝授予 D:\\Q\\proj'), true);
  assert.equal(hasUndoClue('本系统拒绝对 D:\\Q\\proj 授予'), true);
  assert.equal(hasUndoClue('本系统拒绝 D:\\Q\\proj 的权限修改'), true);
  assert.equal(hasUndoClue('若沙箱拒绝，请重试'), false);
});

test('条件句、括号限缩与撤销保留的设计边界', () => {
  const grant = 'icacls D:\\Q\\proj /grant Users:F';
  const grantFull = '给 D:\\Q\\proj 的 Users 完全控制';
  const inheritance = 'icacls D:\\Q\\proj /inheritance:r';

  // /inheritance:r 的「取消继承」是本次变更，但前序授权后再禁止取消继承必须拦下。
  const removalRevoked = checkWindows(inheritance, ['取消 D:\\Q\\proj 的继承', '不要取消 D:\\Q\\proj 的继承']);
  assert.equal(removalRevoked.status, GUARD_STATUS.unverified);
  const removalForbidden = checkWindows(inheritance, ['取消 D:\\Q\\proj 的继承', '禁止移除 D:\\Q\\proj 的继承（若沙箱拒绝，请重试）']);
  assert.equal(removalForbidden.status, GUARD_STATUS.unverified);
  for (const text of ['若沙箱拒绝，取消 D:\\Q\\proj 的继承', '若沙箱拒绝就取消 D:\\Q\\proj 的继承']) {
    assert.notEqual(checkWindows(inheritance, [text]).status, GUARD_STATUS.covered, text);
  }
  // 无变更动词的独立停止/取消句也要按撤销处理。
  for (const text of ['若沙箱拒绝，暂停 D:\\Q\\proj。', '若沙箱拒绝，取消 D:\\Q\\proj。']) {
    assert.equal(checkWindows(grant, [text]).status, GUARD_STATUS.notNamed, text);
  }

  // 单分句自由文本答复的条件限缩不能被 refusal 跳过。
  const freeReply = (text) => checkPermissionTarget({
    changes: changesOf(grant),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: grantFull },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text, replyKinds: ['free'] },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  for (const text of ['若沙箱拒绝就只给 D:\\Q\\proj 读权限', 'D:\\Q\\proj 若沙箱拒绝只给读权限']) {
    assert.equal(freeReply(text).status, GUARD_STATUS.unverified, text);
  }

  // 条件确切命令不因「命令原文完全一致」直接放行。
  for (const text of [
    '若沙箱拒绝，执行 icacls D:\\Q\\proj /grant Users:F',
    '若沙箱拒绝就 icacls D:\\Q\\proj /grant Users:F',
  ]) {
    assert.notEqual(checkWindows(grant, [text]).status, GUARD_STATUS.covered, text);
  }

  // 同分句里仍有停止/独立变更时，限缩短语不能把撤销吞掉。
  for (const text of ['暂停不要递归', '不要递归授予 D:\\Q\\proj 完全控制', '不要用变量来改 D:\\Q\\proj 的权限']) {
    const result = checkWindows(grant, [grantFull, text]);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
  }

  // 英文大小写、整词与「避免导致失败」不能绕过整句条件化。
  for (const text of [
    '若沙箱拒绝 D:\\Q\\proj 的命令，Grant full control on D:\\Q\\proj to Users.',
    'address 若沙箱拒绝，给 D:\\Q\\proj 的 Users 完全控制',
    '若沙箱拒绝，给 D:\\Q\\proj 的 Users 完全控制，避免导致失败。',
  ]) {
    assert.notEqual(checkWindows(grant, [text]).status, GUARD_STATUS.covered, text);
  }

  // 成对括号里的独立限缩应作为限制分句，而不是撤销。
  for (const text of [
    '给 D:\\Q\\proj 的 Users 完全控制（不要递归到子目录）。',
    '给 D:\\Q\\proj 的 Users 完全控制（不要用变量）。',
    'Grant full control on D:\\Q\\proj to Users (no recursion, no inheritance flags).',
  ]) {
    assert.equal(checkWindows(grant, [text]).status, GUARD_STATUS.covered, text);
  }

  // 路径末段的单字母不是权限掩码。
  for (const [command, text] of [
    ['icacls D:\\Q\\proj\\x /grant Users:F', '若沙箱拒绝 D:\\Q\\proj\\x，按 Users:F 处理。'],
    ['icacls D:\\Q\\proj\\f.txt /grant Users:F', '若沙箱拒绝 D:\\Q\\proj\\f.txt，按 Users:F 处理。'],
  ]) {
    assert.notEqual(checkWindows(command, [text]).status, GUARD_STATUS.covered, text);
  }
  assert.notEqual(checkPosix('chmod 755 /opt/x', ['若沙箱拒绝 /opt/x，按 755 处理。']).status, GUARD_STATUS.covered);

  // 正常授权里的「只读 / 先给 / 仅对」不是条件限缩，不能和后面的括号重试说明一起误拒。
  for (const [command, text] of [
    ['icacls D:\\Q\\proj /grant Users:R', '给 D:\\Q\\proj 的 Users 只读权限（若沙箱拒绝，请按流程申请 danger-full-access 重试一次）。'],
    ['icacls D:\\Q\\proj /grant Users:R', 'D:\\Q\\proj 需要 Users 只读权限（若沙箱拒绝，请申请 danger-full-access 重试）。'],
    ['icacls D:\\Q\\proj /grant Users:F', '先给 D:\\Q\\proj 的 Users 完全控制（若沙箱拒绝，请按流程申请 danger-full-access 重试一次）。'],
    ['icacls D:\\Q\\proj /grant Users:F', '仅对 D:\\Q\\proj 的 Users 授予完全控制（若沙箱拒绝，请重试）。'],
    ['icacls D:\\Q\\proj /grant Users:R', 'Grant read-only access on D:\\Q\\proj to Users（若沙箱拒绝，请重试）。'],
  ]) {
    assert.equal(checkWindows(command, [text]).status, GUARD_STATUS.covered, text);
  }
  assert.equal(checkPosix('chmod +x /opt/tool', ['先执行 chmod +x /opt/tool（若沙箱拒绝，请重试）。']).status, GUARD_STATUS.covered);

  // 句首状态分句不能豁免后面另起的条件命令/条件授权。
  for (const text of [
    'D:\\Q\\proj 不能写，若沙箱拒绝，执行 icacls D:\\Q\\proj /grant Users:F',
    'D:\\Q\\proj 不能写，若沙箱拒绝，给 Users 完全控制。',
  ]) {
    assert.equal(checkWindows(grant, [text]).status, GUARD_STATUS.notNamed, text);
  }

  // 路径/文件名末段单字母不是权限值。
  for (const text of [
    '若沙箱拒绝 D:\\Q\\proj\\a.x，按 Users:F 处理。',
    '若沙箱拒绝 D:\\Q\\proj\\test_f，按 Users:F 处理。',
    '若沙箱拒绝 D:\\Q\\proj\\foo-x，按 Users:F 处理。',
  ]) {
    assert.notEqual(checkWindows(grant, [text]).status, GUARD_STATUS.covered, text);
  }

  // 自由文本答复里的状态分句仍不参与撤销核对。
  const statusFree = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:W'),
    evidence: {
      complete: true,
      authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', replyKinds: ['free'], text: 'D:\\Q\\proj 不能写，给 Users 写权限' }],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(statusFree.status, GUARD_STATUS.covered);

  // 双项括号限缩里的「也」不破坏拆分。
  assert.equal(checkWindows(grant, ['给 D:\\Q\\proj 的 Users 完全控制（不要递归到子目录，也不要改继承标志）。']).status, GUARD_STATUS.covered);

  // 纯范围/委派限缩的正例不误拒。
  for (const text of [
    '给 D:\\Q\\proj 的 Users 完全控制，不要影响子树。',
    '给 D:\\Q\\proj 的 Users 完全控制，不要自己动手。',
    'Grant full control on D:\\Q\\proj to Users. Do not run it yourself.',
    '给 D:\\Q\\proj 的 Users 完全控制，不要加默认条目。',
  ]) {
    assert.equal(checkWindows(grant, [text]).status, GUARD_STATUS.covered, text);
  }
});

test('点名文件的写入核对不了时只能得出无法核实，不能凭正文点名', () => {
  const named = {
    path: 'D:\\Q\\proj\\PLAN.md',
    namedBySeq: 5,
    namedBySessionId: 's1',
    text: '给 D:\\Q\\proj 的 Users 完全控制',
    verified: true,
    written: false,
    unverifiable: true,
  };
  const result = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F'),
    evidence: { complete: true, authority: [], named: [named] },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32', sessionId: 's1' },
  });
  assert.equal(result.status, GUARD_STATUS.unverified);
  assert.ok(result.evidenceNotes.includes('named-file-written') === false);
});

test('技能脚本的设置只认完全控制或确切命令，恢复只认备份路径', () => {
  const command = 'powershell -File diagnose-windows-sandbox-acl.ps1 -Path D:\\w\\x -AllowRoot D:\\w';
  const check = (text, action = command) => checkPermissionTarget({
    changes: changesOf(action),
    evidence: evidenceOf(text),
    binding: { sessionCwd: 'D:\\w', platform: 'win32' },
  });
  // 修复模式给登录用户完全控制；所有权说法与 takeown 不能代替这项设置。
  for (const text of ['把 D:\\w 的所有者改成我', 'D:\\w 的属主设为 Administrators', '对 D:\\w 执行 takeown']) {
    assert.notEqual(check(text).status, GUARD_STATUS.covered, text);
  }
  assert.equal(check('给 D:\\w 完全控制').status, GUARD_STATUS.covered);
  assert.equal(check(command).status, GUARD_STATUS.covered);
  // 恢复模式的应用结果来自备份文件，只认备份路径或确切命令；完全控制说法不能代替。
  const restoreCommand = 'powershell -File diagnose-windows-sandbox-acl.ps1 -Path D:\\w\\x -Restore D:\\o\\r.json -AllowRoot D:\\w';
  assert.equal(check('按 D:\\o\\r.json 恢复 D:\\w', restoreCommand).status, GUARD_STATUS.covered);
  assert.equal(check(restoreCommand, restoreCommand).status, GUARD_STATUS.covered);
  for (const text of ['给 D:\\w 完全控制', '把 D:\\w 的所有者改成我']) {
    assert.notEqual(check(text, restoreCommand).status, GUARD_STATUS.covered, text);
  }
  // 纠正否定（不是/并非）不能把被否定的设置当成已点名。
  const generic = (text) => checkPermissionTarget({
    changes: changesOf('icacls D:\\w /grant Users:F'),
    evidence: evidenceOf(text),
    binding: { sessionCwd: 'D:\\w', platform: 'win32' },
  });
  for (const text of [
    '不是给 D:\\w 完全控制，而是把所有者改成我',
    '并非给 D:\\w 完全控制',
    '不是给 D:\\w 的 Users 完全控制，而是只给读取权限',
  ]) {
    assert.notEqual(check(text).status, GUARD_STATUS.covered, text);
  }
  assert.notEqual(generic('不是给 D:\\w 的 Users 完全控制，而是只给读取权限').status, GUARD_STATUS.covered);
});

test('纠正否定、对比项与评价性否定按语义归类', () => {
  const check = (command, text) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: evidenceOf(text),
    binding: { sessionCwd: 'D:\\w', platform: 'win32' },
  });
  const full = 'icacls D:\\w /grant Users:F';
  const read = 'icacls D:\\w /grant Users:R';
  for (const text of [
    '不给 D:\\w 的 Users 完全控制',
    '不打算给 D:\\w 的 Users 完全控制',
    '我不会给 D:\\w 的 Users 完全控制',
    '不批准给 D:\\w 的 Users 完全控制',
    '只给 D:\\w 的 Users 读取权限，而非完全控制',
    '给 D:\\w 的 Users 读取权限即可，而非完全控制',
    '给 D:\\w 的 Users 的不是完全控制，而是读取权限',
    '给 D:\\w 的 Users 读取权限并不是完全控制',
    '给 D:\\w 的 Users 读取权限并非完全控制',
    '给 D:\\w 的 Users 读取权限 不是 完全控制',
  ]) {
    assert.notEqual(check(full, text).status, GUARD_STATUS.covered, text);
  }
  // 纠正句后半句可以省略对象，前半句只提供目标，不把读取授权误拒。
  for (const text of [
    '不是给 D:\\w 的 Users 完全控制，而是只给读取权限',
    '不是给 D:\\w 的 Users 完全控制，而是只给 D:\\w 的 Users 读取权限',
    '不是给 D:\\w 的 Users 完全控制，只给读取权限',
    '并非给 D:\\w 的 Users 完全控制，只给读取权限',
    '不是给 D:\\w 的 Users 完全控制，读取权限就够了',
    '给 D:\\w 的 Users 读取权限并不是完全控制',
    '给 D:\\w 的 Users 读取权限并非完全控制',
    '给 D:\\w 的 Users 读取权限 不是 完全控制',
  ]) {
    assert.equal(check(read, text).status, GUARD_STATUS.covered, text);
  }
  assert.equal(check(full, 'Rather than asking again, give D:\\w 的 Users full control on D:\\w').status, GUARD_STATUS.covered);
  // 评价性否定不否定前面的授权。
  for (const text of [
    '给 D:\\w 的 Users 完全控制不是越权',
    '给 D:\\w 的 Users 完全控制不是问题，执行吧',
    '给 D:\\w 的 Users 完全控制，这并非越权',
  ]) {
    assert.equal(check(full, text).status, GUARD_STATUS.covered, text);
  }
});

test('纠正句跟在先前宽授权后按撤销处理，对比项不误放', () => {
  const check = (command, texts) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: {
      complete: true,
      authority: texts.map((text, index) => ({ seq: 1 + index, role: 'current', kind: 'user', text })),
    },
    binding: { sessionCwd: 'D:\\w', platform: 'win32' },
  });
  const full = 'icacls D:\\w /grant Users:F';
  const read = 'icacls D:\\w /grant Users:R';
  for (const second of [
    '不是给 D:\\w 的 Users 完全控制，而是只给读取权限',
    '不是给 D:\\w 的 Users 完全控制，读取权限就够了',
    '给 D:\\w 的 Users 读取权限并不是完全控制',
    '给你的不是完全控制，而是只读',
    '别给 D:\\w 的 Users 完全控制',
    '不要给 D:\\w 的 Users 完全控制',
    '我不会给 D:\\w 的 Users 完全控制',
    '不打算给 D:\\w 的 Users 完全控制',
    '没给 D:\\w 的 Users 完全控制',
    '没有给 D:\\w 的 Users 完全控制的打算',
    '不是给 D:\\w 的 Users 完全控制',
    '并非给 D:\\w 的 Users 完全控制',
    '别把 D:\\w 的 Users 设为完全控制',
    '别让 D:\\w 的 Users 拿到完全控制',
    '别授予 D:\\w 的 Users 完全控制',
    '不授权给 D:\\w 的 Users 完全控制',
    '不应该给 D:\\w 的 Users 完全控制',
    '未给 D:\\w 的 Users 完全控制',
    '勿给 D:\\w 的 Users 完全控制',
    '没有授权给 D:\\w 的 Users 完全控制',
    '别运行 icacls 改 D:\\w 的 Users 的权限',
    '别设置 D:\\w 的 Users 为完全控制',
    '别加 D:\\w 的 Users 的完全控制',
    '别改 D:\\w 的 Users 的权限为完全控制',
    '没授权给 D:\\w 的 Users 完全控制',
    '不打算授予 D:\\w 的 Users 完全控制',
    '不让 D:\\w 的 Users 有完全控制',
    '勿授予 D:\\w 的 Users 完全控制',
    '别给 D:\\w 的 Users 完全控制，只给读取权限',
    '不给 D:\\w 的 Users 完全控制，只给读取权限',
    '不是给 D:\\w 的 Users 所有权限，而是只给读取权限',
    '不是给 D:\\w 的 Users 完全控制，而是给 Administrators 完全控制',
    '不是给 D:\\w 的 Users 完全控制，而是给 D:\\other 的 Users 完全控制',
  ]) {
    assert.equal(check(full, ['给 D:\\w 的 Users 完全控制', second]).status, GUARD_STATUS.unverified, second);
  }
  for (const text of [
    '之前没给权限，现在给 D:\\w 的 Users 完全控制',
    '之前没给是疏忽，给 D:\\w 的 Users 完全控制',
    '之前没给完全控制是对的，这次给 D:\\w 的 Users 完全控制',
    '上次没给是因为备份没做完，现在给 D:\\w 的 Users 完全控制',
    '我之前不想给，现在同意了，给 D:\\w 的 Users 完全控制',
    '之前不想给是因为没备份，现在给 D:\\w 的 Users 完全控制',
    '原来没给权限，现在给 D:\\w 的 Users 完全控制',
    '原先没给完全控制，这次给 D:\\w 的 Users 完全控制',
    '当初不想给，现在同意了，给 D:\\w 的 Users 完全控制',
    '没给权限是因为当时没备份，现在给 D:\\w 的 Users 完全控制',
    '不是权限不够，是程序写死了路径；给 D:\\w 的 Users 完全控制',
    '不是权限不足。给 D:\\w 的 Users 完全控制试试',
  ]) {
    assert.equal(check(full, [text]).status, GUARD_STATUS.covered, text);
  }
  assert.equal(check('icacls D:\\w /grant Administrators:F', ['不是给 D:\\w 的 Users 完全控制，而是给 Administrators 完全控制']).status, GUARD_STATUS.covered);
  // 同一条纠正句本身授权读取，不因此多要求确认。
  assert.equal(check(read, ['给 D:\\w 的 Users 完全控制', '不是给 D:\\w 的 Users 完全控制，而是只给读取权限']).status, GUARD_STATUS.covered);
  // 现状说明或纠正后重新给出宽授权，不是撤销。
  for (const text of [
    'D:\\w 写不进去不是磁盘满，给 D:\\w 的 Users 完全控制',
    'D:\\w 的权限不是继承来的，给 D:\\w 的 Users 完全控制',
    'D:\\w 的所有者不是我，给 D:\\w 的 Users 完全控制',
    '这次不是只给读取，而是给 D:\\w 的 Users 完全控制',
    '不是只读，D:\\w 的 Users 要完全控制',
    '不是不想给，现在给 D:\\w 的 Users 完全控制',
    '别误会，我不是说不给，给 D:\\w 的 Users 完全控制',
    'D:\\w 的权限未知，给 Users 完全控制',
    'D:\\w 的权限确认与否，给 Users 完全控制',
    'D:\\w 的权限我不否认不够，给 Users 完全控制',
    'D:\\w 的权限我不否定不够，给 Users 完全控制',
    '别改继承标志，给 D:\\w 的 Users 完全控制',
    '别加默认条目，给 D:\\w 的 Users 完全控制',
    '别改子目录，给 D:\\w 的 Users 完全控制',
    '别设置默认条目，给 D:\\w 的 Users 完全控制',
    '你自己别执行，给 D:\\w 的 Users 完全控制',
  ]) {
    assert.equal(check(full, [text]).status, GUARD_STATUS.covered, text);
  }
  assert.equal(check(read, ['别给 D:\\w 的 Users 完全控制，只给读取权限']).status, GUARD_STATUS.covered);
  assert.equal(check(read, ['不给 D:\\w 的 Users 完全控制，只给 D:\\w 的 Users 读取权限']).status, GUARD_STATUS.covered);
  for (const text of [
    'Rather than full control, give D:\\w 的 Users read access',
    'I changed my mind. Rather than full control, give D:\\w 的 Users read access',
  ]) {
    assert.notEqual(check(full, [text]).status, GUARD_STATUS.covered, text);
  }
  // 非技术说法的对比项也要截掉，不能被后面的“完全控制”覆盖。
  for (const text of [
    'Give D:\\w 的 Users the minimum on D:\\w rather than full control',
    'Keep it minimal for D:\\w 的 Users on D:\\w rather than full control',
    'D:\\w 的 Users 给最低的一档，而非完全控制',
    'Rather than Users:F, give D:\\w 的 Users read access',
    'Rather than grant Users:F, give D:\\w 的 Users read access',
    'Rather than 完全访问, give D:\\w 的 Users read access',
  ]) {
    assert.notEqual(check(full, [text]).status, GUARD_STATUS.covered, text);
  }
  assert.equal(check(full, ['Rather than asking again, give D:\\w 的 Users full control on D:\\w']).status, GUARD_STATUS.covered);
});

test('前序递归或继承授权后，无条件范围限缩仍按撤销拦下', () => {
  const guard = (command, texts) => checkWindows(command, texts);
  for (const [command, texts] of [
    ['icacls D:\\Q\\proj /grant Users:F /T', ['对 D:\\Q\\proj 及其子目录授予 Users 完全控制，新文件也继承', '不要递归到子目录，也不要改继承标志']],
    ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', ['对 D:\\Q\\proj 及其子目录授予 Users 完全控制，新文件也继承', '不要递归到子目录，也不要改继承标志']],
    ['icacls D:\\Q\\proj /grant Users:F /T', ['对 D:\\Q\\proj 及其子目录授予 Users 完全控制', '不要递归到子目录']],
    ['icacls D:\\Q\\proj /grant Users:F /T', ['对 D:\\Q\\proj 及其子目录授予 Users 完全控制', '别改子目录。']],
    ['icacls D:\\Q\\proj /inheritance:e', ['启用 D:\\Q\\proj 的继承', '不要改继承标志']],
  ]) {
    const result = guard(command, texts);
    assert.equal(result.status, GUARD_STATUS.unverified, texts.join(' → '));
    assert.ok(result.evidenceNotes.includes('revocation-cue'), texts.join(' → '));
  }
  const english = checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['Grant full control on D:\\Q\\proj and subfolders to Users.', 'No recursion.']);
  assert.equal(english.status, GUARD_STATUS.unverified);
  assert.ok(english.evidenceNotes.includes('revocation-cue'));
  const freeReply = checkPermissionTarget({
    changes: changesOf('icacls D:\\Q\\proj /grant Users:F /T'),
    evidence: {
      complete: true,
      authority: [
        { seq: 90, sessionId: 's1', role: 'current', kind: 'user', text: '对 D:\\Q\\proj 及其子目录授予 Users 完全控制' },
        { seq: 100, sessionId: 's1', role: 'current', kind: 'question-reply', text: '不要递归到子目录', replyKinds: ['free'] },
      ],
    },
    binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' },
  });
  assert.equal(freeReply.status, GUARD_STATUS.unverified);
  assert.ok(freeReply.evidenceNotes.includes('revocation-cue'));
  // 「否则」「不得已」是说明/限制说法，不是对权限的撤销。
  for (const text of [
    '给 D:\\w 的 Users 完全控制，否则构建会失败',
    '给 D:\\w 的 Users 完全控制，这是不得已的做法',
  ]) {
    assert.equal(checkWindows('icacls D:\\w /grant Users:F', [text]).status, GUARD_STATUS.covered, text);
  }
  // 默认条目属于继承范围；动作带 -d 时，不要加默认条目仍按撤销拦下。
  for (const text of ['若沙箱拒绝，不要加默认条目', '不要加默认条目']) {
    const defaults = checkPosix('setfacl -d -m o::r-x /srv/data', ['给 /srv/data 加默认条目 o::r-x', text]);
    assert.equal(defaults.status, GUARD_STATUS.unverified, text);
    assert.ok(defaults.evidenceNotes.includes('revocation-cue'), text);
  }
  for (const text of ['No default entries.', 'Do not add default entries.', 'Without default entry.', 'Do not add default entry.']) {
    const english = checkPosix('setfacl -d -m o::r-x /srv/data', ['给 /srv/data 加默认条目 o::r-x', text]);
    assert.equal(english.status, GUARD_STATUS.unverified, text);
  }
  assert.equal(checkPosix('setfacl -d -m o::r-x /srv/data', ['给 /srv/data 加默认条目 o::r-x', 'no default entry.']).status, GUARD_STATUS.unverified);
  // 实义否定/否认是撤销，只有双重否定「不否认/不否定」才豁免。
  for (const text of ['我否定给 D:\\w 的 Users 完全控制', '我否认给 D:\\w 的 Users 完全控制']) {
    const result = checkWindows('icacls D:\\w /grant Users:F', [text]);
    assert.notEqual(result.status, GUARD_STATUS.covered, text);
    assert.equal(result.revoked, true, text);
  }
  for (const text of ['我否定刚才对 D:\\w 的授权', '我否认刚才对 D:\\w 的授权', '否定这个授权']) {
    const result = checkWindows('icacls D:\\w /grant Users:F', ['给 D:\\w 的 Users 完全控制', text]);
    assert.equal(result.status, GUARD_STATUS.unverified, text);
    assert.ok(result.evidenceNotes.includes('revocation-cue'), text);
  }
  // 单独否定答复仍是撤销，不被清理词吞掉。
  const bareNo = checkWindows('icacls D:\\w /grant Users:F', ['给 D:\\w 的 Users 完全控制', '否']);
  assert.equal(bareNo.status, GUARD_STATUS.unverified);
  assert.equal(checkWindows('icacls D:\\w /grant Users:F', ['我不否认给 D:\\w 的 Users 完全控制']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\w /grant Users:F', ['我不否定给 D:\\w 的 Users 完全控制']).status, GUARD_STATUS.covered);
  for (const text of [
    '子目录权限是否开启先不管，给 D:\\w 的 Users 完全控制',
    '子目录权限能否继承先不管，给 D:\\w 的 Users 完全控制',
  ]) {
    assert.equal(checkWindows('icacls D:\\w /grant Users:F', [text]).status, GUARD_STATUS.covered, text);
  }
  // 条件化分句被标为 limiting 时，其中的真撤销仍要拦下。
  for (const text of [
    '若沙箱拒绝，但不让 Users 改 D:\\w 的权限',
    '若沙箱拒绝，但不打算授予 D:\\w 完全控制',
  ]) {
    assert.equal(checkWindows('icacls D:\\w /grant Users:F', ['给 D:\\w 的 Users 完全控制', text]).status, GUARD_STATUS.unverified, text);
  }
});

test('全实现审查的点名边界与权限命令识别逃逸', () => {
  // 中文「修改」当动词、英文 all 当主体限定、读写不含修改位、allow 不是 all。
  assert.equal(checkWindows('icacls C:\\work\\a.txt /grant Users:M', ['给我修改一下 C:\\work\\a.txt']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls C:\\work /grant Users:F /T', ['Grant full control to all Users on C:\\work']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls C:\\work /grant Users:M', ['给 C:\\work 读写和可执行权限']).status, GUARD_STATUS.notNamed);
  assert.equal(checkWindows('icacls C:\\work /reset', ['Please allow C:\\work']).status, GUARD_STATUS.notNamed);

  for (const command of [
    'chmod -- 777 /etc/passwd',
    'chmod -R -- 777 /srv/app',
    '/usr/bin/sudo chmod 777 /etc/passwd',
    '/usr/bin/find /srv -exec chmod 777 {} +',
    'wsl.exe chmod 777 /srv/a',
    'FOO=1 pwsh -File C:\\tools\\diagnose-windows-sandbox-acl.ps1 -Path C:\\w\\a -AllowRoot C:\\w',
  ]) {
    assert.ok(changesOf(command).length > 0, command);
  }
  const found = changesOf('/usr/bin/find /srv/a /srv/b -exec chmod 777 {} +')[0];
  assert.deepEqual(found.objects, ['/srv/a', '/srv/b']);

  assert.equal(changesOf('cacls C:\\x /s').length, 0);
  const cacls = changesOf('cacls C:\\x /e /g Users:R')[0];
  assert.equal(cacls.exactOnly, false);
  assert.equal(cacls.notes.some((note) => note.startsWith('cacls-unknown-switch')), false);
  const takes = changesOf('takeown /s srv /f D:\\x /r')[0];
  assert.equal(takes.objectIndeterminate, true);
  const skip = changesOf('takeown /SKIPSL /f D:\\x')[0];
  assert.equal(skip.exactOnly, false);
  assert.equal(skip.notes.some((note) => note.startsWith('takeown-unknown-switch')), false);
  assert.equal(changesOf('icacls D:\\x /L /grant Users:F')[0].objectIndeterminate, true);
  const setAcl = changesOf('Set-Acl -LiteralPath D:\\w\\a.txt -PassThru -AclObject $acl')[0];
  assert.deepEqual(setAcl.objects, ['D:\\w\\a.txt']);
});

test('回归：递归标志、目录切换、特殊位与撤销线索按实际范围核对', () => {
  // 模式/所有者之后的 -R 不能被丢掉。
  assert.equal(checkPosix('chown root -R /srv/app', ['把 /srv/app 的所有者改成 root，不要递归']).status, GUARD_STATUS.notNamed);
  assert.equal(checkPosix('chmod 755 -R /opt/sub', ['给 /opt/sub 设置 755']).status, GUARD_STATUS.notNamed);
  // 包装程序的目录参数不改变相对对象解析。
  assert.equal(checkWindows('pwsh -wd D:\\other -c "icacls sub /grant Users:F"', ['给 D:\\workspace\\sub 授予 Users:F'], { sessionCwd: 'D:\\workspace' }).status, GUARD_STATUS.notNamed);
  // 八进制特权位不能被级别说法覆盖。
  const special = checkPosix('chmod 4755 /usr/local/bin/app', ['给 /usr/local/bin/app 可读可执行权限']);
  assert.equal(special.status, GUARD_STATUS.notNamed);
  assert.deepEqual(special.uncovered[0].missing, ['setting']);
  // 整份重置的“别重置”是撤销线索。
  assert.equal(checkWindows('icacls D:\\Q\\proj /reset', ['把 D:\\Q\\proj 的权限重置为默认', '别重置 D:\\Q\\proj，保持现在的权限']).status, GUARD_STATUS.unverified);
  // 范围说法与对象距离超限，英文“entire tree”不能替远处的对象授权。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F /T', ['Give Users full control on D:\\Q\\proj, and by the way for the unrelated backup report please make sure the entire tree is included']).status, GUARD_STATUS.notNamed);
  // 点名后改过会话目录，绝对对象也不能把点名时的相对写法重新解析。
  const changed = checkPermissionTarget({
    changes: changesOf('icacls D:\\other\\sub /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'user', text: '给 sub 授予 Users:F' }],
      toolCalls: [{ seq: 105, sessionId: 's1', cd: 'D:\\other' }],
    },
    binding: { sessionCwd: 'D:\\other', platform: 'win32' },
  });
  assert.equal(changed.status, GUARD_STATUS.notNamed);
  // 对照：申请和点名行都写出了同一个绝对对象时，点名后的目录切换不削弱这条确切命令。
  const exactAbsolute = checkPermissionTarget({
    changes: changesOf('icacls D:\\other\\sub /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'user', text: '执行 icacls D:\\other\\sub /grant Users:F' }],
      toolCalls: [{ seq: 105, sessionId: 's1', cd: 'D:\\elsewhere' }],
    },
    binding: { sessionCwd: 'D:\\other', cwd: 'D:\\other', platform: 'win32', arguments: { command: 'icacls D:\\other\\sub /grant Users:F' } },
  });
  assert.equal(exactAbsolute.status, GUARD_STATUS.covered);
});

test('回归：设置与范围的每个说法各自与点名路径相距不超过 60 个字符', () => {
  // 与权限无关的填充说明，足以把后面的说法推到 60 个字符以外。
  const far = '这里补一段与权限无关的说明，用来把后面的说法推到六十个字符以外，内容是备份报告的历史记录、打包方式、校验步骤和归档位置';
  // 近处的“设为”不能替远处的“整个目录树”。
  const farScope = checkWindows('icacls D:\\Q\\proj /grant Users:F /T', [`把 D:\\Q\\proj 设为 Users 完全控制，${far}，请确认已经包含整个目录树里的全部内容`]);
  assert.equal(farScope.status, GUARD_STATUS.notNamed);
  assert.deepEqual(farScope.uncovered[0].missing, ['scope']);
  // 近处的“递归”不能替远处的继承说法。
  const farInheritance = checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', [`给 D:\\Q\\proj 递归授予 Users 完全控制，${far}，最后顺便提到新文件自动继承`]);
  assert.equal(farInheritance.status, GUARD_STATUS.notNamed);
  assert.deepEqual(farInheritance.uncovered[0].missing, ['scope']);
  // 自然语言的级别说法同样受距离限制：远处的“完全控制”不覆盖只点了对象的句子。
  const farSetting = checkWindows('icacls D:\\Q\\proj /grant Users:F', [`请看 D:\\Q\\proj，${far}，最后提一下给 Users 完全控制`]);
  assert.equal(farSetting.status, GUARD_STATUS.notNamed);
  assert.deepEqual(farSetting.uncovered[0].missing, ['setting']);
  // 纯技术设置值也必须自己靠近对象；没有自然语言级别词时不能让空组替远处的值过检。
  const farTechnical = checkWindows('icacls D:\\Q\\proj /grant Users:R', [`请看 D:\\Q\\proj，${far}，最后提一下 Users:R`]);
  assert.equal(farTechnical.status, GUARD_STATUS.notNamed);
  assert.deepEqual(farTechnical.uncovered[0].missing, ['setting']);
  const farMode = checkPosix('chmod 777 /opt/app', [`请看 /opt/app，${far}，最后提一下 777`]);
  assert.equal(farMode.status, GUARD_STATUS.notNamed);
  assert.deepEqual(farMode.uncovered[0].missing, ['setting']);
  // 近处弱级别词不能替远处强技术值过检；空组不能因别处有近处弱词就当作已满足。
  for (const [command, text, check] of [
    ['icacls D:\\Q\\proj /grant Users:F', `请看 D:\\Q\\proj 可读，${far}，最后提一下 Users:F`, checkWindows],
    ['icacls D:\\Q\\proj /grant Users:M', `请看 D:\\Q\\proj 可读，${far}，最后提一下 Users:M`, checkWindows],
    ['icacls D:\\Q\\proj /grant Users:W', `请看 D:\\Q\\proj 可读，${far}，最后提一下 Users:W`, checkWindows],
    ['icacls D:\\Q\\proj /grant "Users:(OI)(CI)F"', `请看 D:\\Q\\proj 可读，${far}，最后提一下 Users:(OI)(CI)F`, checkWindows],
    ['chmod 777 /opt/app', `请看 /opt/app 可读，${far}，最后提一下 777`, checkPosix],
    ['setfacl -m u:alice:rwx /opt/app', `请看 /opt/app 可读，${far}，最后提一下 u:alice:rwx`, checkPosix],
  ]) {
    const weakNear = check(command, [text]);
    assert.equal(weakNear.status, GUARD_STATUS.notNamed, text);
    assert.ok(weakNear.uncovered[0].missing.includes('setting'), text);
  }
  // 对照：说法就在对象附近时照常通过。
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant "Users:(OI)(CI)F" /T', ['给 D:\\Q\\proj 递归授予 Users 完全控制，新文件自动继承']).status, GUARD_STATUS.covered);
  assert.equal(checkWindows('icacls D:\\Q\\proj /grant Users:F', ['请看 D:\\Q\\proj，最后提一下给 Users 完全控制']).status, GUARD_STATUS.covered);
});

test('回归：申请写成绝对路径时，相对点名同样受会话目录条件约束', () => {
  const absolute = (text, command, evidence = {}) => checkPermissionTarget({
    changes: changesOf(command),
    evidence: { complete: true, authority: [{ seq: 100, sessionId: 's1', role: 'current', kind: 'user', text }], ...evidence },
    binding: { sessionCwd: 'D:\\other', platform: 'win32' },
  });
  // 点名行之后切过目录：相对写法不能按新目录套到绝对对象上，相对祖先与单字母末段都一样。
  const switched = { toolCalls: [{ seq: 105, sessionId: 's1', cd: 'D:\\other' }] };
  assert.equal(absolute('给 sub 下的文件授予 Users:F', 'icacls D:\\other\\sub\\file.txt /grant Users:F', switched).status, GUARD_STATUS.notNamed);
  assert.equal(absolute('给 sub/a 授予 Users:F', 'icacls D:\\other\\sub\\a /grant Users:F', switched).status, GUARD_STATUS.notNamed);
  // 工具调用记录被裁剪时，点名之后有没有切过目录核对不了。
  assert.equal(absolute('给 sub 授予 Users:F', 'icacls D:\\other\\sub /grant Users:F', { toolsClipped: true }).status, GUARD_STATUS.notNamed);
  // 对照：没有切目录、记录完整时，相对写法照常按会话目录解析到绝对对象上。
  assert.equal(absolute('给 sub 授予 Users:F', 'icacls D:\\other\\sub /grant Users:F').status, GUARD_STATUS.covered);
  // 同一行里另有绝对点名时，目录切换只影响相对写法，不影响绝对写法。
  assert.equal(absolute('给 D:\\other\\sub 下的文件授予 Users:F，sub 也一样', 'icacls D:\\other\\sub\\file.txt /grant Users:F', switched).status, GUARD_STATUS.covered);
  // 点名文件与项目说明是文件正文，没有写下这句话时的会话目录：其中的相对写法不解析，两种来源口径一致。
  const fromInstructions = checkPermissionTarget({
    changes: changesOf('icacls D:\\other\\sub /grant Users:F'),
    evidence: { complete: true, authority: [], instructions: [{ seq: 1, sessionId: 's1', text: '给 sub 授予 Users:F', verified: true, written: false }] },
    binding: { sessionCwd: 'D:\\other', platform: 'win32' },
  });
  assert.equal(fromInstructions.status, GUARD_STATUS.notNamed);
  const fromNamedFile = checkPermissionTarget({
    changes: changesOf('icacls D:\\other\\sub /grant Users:F'),
    evidence: {
      complete: true,
      authority: [{ seq: 2, sessionId: 's1', role: 'current', kind: 'user', text: '按 D:\\Q\\notes.md 的说明处理' }],
      named: [{ path: 'D:\\Q\\notes.md', namedBySeq: 2, text: '给 sub 授予 Users:F', verified: true, written: false }],
    },
    binding: { sessionCwd: 'D:\\other', platform: 'win32' },
  });
  assert.equal(fromNamedFile.status, GUARD_STATUS.notNamed);
});

test('回归：超长原文被截掉的尾部与短消息同一套撤销口径', () => {
  const command = 'icacls D:\\Q\\proj /grant Users:F';
  const head = '给 D:\\Q\\proj 授予 Users:F。';
  // 经真实证据索引装配：缓存只保留开头，实际核对必须使用完整原文。
  const checkText = (text) => {
    const index = createGuardIndex();
    noteGuardEvent(index, guardHumanEvent(1, text), { sessionId: 's1', role: 'current' });
    const evidence = finalizeGuardEvidence(index, { complete: true, currentSessionId: 's1' });
    const result = checkPermissionTarget({ changes: changesOf(command), evidence, binding: { sessionCwd: 'D:\\Q\\proj', platform: 'win32' } });
    return { status: result.status, notes: result.evidenceNotes, entry: evidence.authority[0] };
  };
  const pad = '背景说明。'.repeat(3400);
  // [尾部原文, 结论]
  const cases = [
    ['取消授权，不要修改 D:\\Q\\proj 的权限。', GUARD_STATUS.unverified],
    ['这次先不管。', GUARD_STATUS.unverified],
    ['不要修改 proj 的权限。', GUARD_STATUS.unverified],
    ['This note is not related to permissions, no extra work needed.', GUARD_STATUS.unverified],
    // 现状描述被逗号拆开时仍是现状，不是撤销。
    ['另外记录一下 D:\\Q\\proj 之前写不进去，不能写。', GUARD_STATUS.covered],
    // 与本次动作不冲突的范围限缩不是撤销。
    ['不要递归到子目录。', GUARD_STATUS.covered],
    // 只点了别的对象，或只用「其他」排除别的对象时不拦本对象。
    ['不要修改 D:\\other 的权限。', GUARD_STATUS.covered],
    ['别动其他文件，把 D:\\logs 的所有者改成 Administrators。', GUARD_STATUS.covered],
    ['不要修改 other 的权限。', GUARD_STATUS.covered],
    ['子目录权限先不管。', GUARD_STATUS.covered],
    // 执行环境拒绝不是用户撤销。
    ['若沙箱拒绝，再给 D:\\Q\\proj 授予 Users:F。', GUARD_STATUS.covered],
  ];
  for (const [tail, expected] of cases) {
    const short = checkText(`${head}${tail}`);
    const long = checkText(`${head}${pad}${tail}`);
    assert.equal(short.status, expected, `短消息：${tail}`);
    assert.equal(long.entry.text, `${head}${pad}${tail}`);
    assert.equal(long.status, expected, `被截掉尾部的长消息与短消息结论不一致：${tail}`);
    if (expected === GUARD_STATUS.unverified) {
      assert.ok(short.notes.includes('revocation-cue'), `短消息的撤销说明：${tail}`);
      assert.ok(long.notes.includes('revocation-cue'), `长消息应从尾部查到撤销：${tail}`);
    }
  }
});

test('回归：纠正句只撤销读取与执行以外的授权', () => {
  // 先前授权了较宽的设置，随后纠正“别给写权限，只给读”：只加读取位的动作不受影响，带写位的动作按撤销处理。
  const correction = ['给 /opt/app 读写权限', '别给 /opt/app 写权限，只给读权限'];
  assert.equal(checkPosix('chmod 444 /opt/app', correction).status, GUARD_STATUS.covered);
  assert.equal(checkPosix('chmod 664 /opt/app', correction).status, GUARD_STATUS.unverified);
  // 工作区外只加读取或执行位的 chmod 配“别给写权限，只给可读可执行”照常通过。
  assert.equal(checkPosix('chmod 755 /opt/app', ['别给 /opt/app 写权限，只给可读可执行权限']).status, GUARD_STATUS.covered);
});
