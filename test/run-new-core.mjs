#!/usr/bin/env node
/**
 * 可运行测试集：新审批核心 + 仍适用的旧测试。
 *
 * 旧全量 `test/*.test.mjs` 里仍有冻结退役机制的用例（送审脱敏、证据通道、授权依据、
 * 只读黑名单、预算、旧 gate/reviewer、旧 index/client 网关等）。它们不能整批删除，也不该
 * 让新核心套件无法运行；本脚本只跑经 docs/design.md §12.3/§14 分类后「保留并适配」的文件，
 * 其余文件未由本运行器执行，归类与迁移进度见 docs/issues.md。退役模块（design §12.3 处置表）
 * 已删除，其只冻结退役机制的用例随模块删除，仍保护用户结果的反例已迁入 runtime 测试。
 *
 * 等价命令（可直接复制，node:test 在单进程内运行同一组文件）：
 *   node --import ./tools/_host-hooks.mjs --test --experimental-test-isolation=none \
 *     --test-reporter=./tools/test-summary-reporter.mjs <下方 RETAINED 的相对路径...>
 *
 * 本脚本用 node:test 的编程接口跑同一组文件（isolation=none：文件共享进程，与上面命令的
 * 隔离级别一致），因此不受受限沙箱拒绝派生 Node 子进程的影响；失败或未完成时退出码为 1。
 * 运行器不持有全局等待句柄：结果流自然结束后才结算。确需等待产品 unref 计时器的测试体，
 * 由该测试自己持有有界计时器并在完成后释放，避免事件循环排空时取消后续用例。
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { run } from 'node:test';
import { inspect } from 'node:util';
import '../tools/_host-hooks.mjs';

/**
 * 保留并适配的测试文件（相对本目录）。新增文件要么在这里，要么在报告的分类清单里说明
 * 为何暂不运行；不要把已退役机制的用例重新加回。
 */
const RETAINED = [
  // 新审批核心
  'core-binding.test.mjs',
  'delegation-prompt.test.mjs',
  'core-config.test.mjs',
  'core-context.test.mjs',
  'goal-plan.test.mjs',
  'core-fs-tools.test.mjs',
  'core-retrieval-030.test.mjs',
  'core-materials-030.test.mjs',
  'core-investigation-boundary.test.mjs',
  'core-guard-lifecycle.test.mjs',
  'core-rules.test.mjs',
  // 共享盘读取开关两态（需求 3.2.2；design §4.3、§4.4、§13.3）：关闭态在访问前拒绝、开启态经宿主读取、补读与记录。
  'core-share-reads.test.mjs',
  // 用户确认后补入缺失的预设（design §11.3）：只读核对、预览、确认与取消。
  'preset-repair.test.mjs',
  // ISS-642：UNC 共享根源字符串两种写法等价（design §4.3 第 4 步、§6.1）。
  'issue-642-unc-root.test.mjs',
  // ISS-692：非本机执行的沙箱升权申请交回宿主（design §2.2 第 3 行、§2.3 第 2 条）。
  'issue-692-remote-host.test.mjs',
  // ISS-705：动作绑定与执行位置使用进入判定时的同一份记录，同键多笔执行不混合（design §2.2 第 1–2 条、§2.3）。
  'issue-705-action-binding.test.mjs',
  'core-w2-bounded.test.mjs',
  'core-w4-output.test.mjs',
  'core-w4-prompt.test.mjs',
  'core-w5-reviewer.test.mjs',
  'core-compression.test.mjs',
  'core-w5-route-stream.test.mjs',
  // 独立验证三条用户结果（需求 §1.1／§3.1.1／§3.1.2／§4.1／H7）：长会话继续、相关撤销阻止执行、
  // 审批期间消息被接收；长事件流经 gate + runtime + 真实审查器驱动。
  'longrun-user-outcomes.test.mjs',
  // design §6/§7（ISS-619/620/716）：来源覆盖区间与缺口多轮扫描、长消息全文重读、目录重读回退、
  // 代理报告缩短与 needsCompression、decisionSource plugin-note 来源标注。
  'longrun-retrieval-sources-030.test.mjs',
  // ISS-661：分页扫描按整页结算预算，段内连续、段间相接；长会话续扫不跳过撤销所在位置。
  'session-scan-contiguity.test.mjs',
  'h13-newcore-matrix.test.mjs',
  'index-integration.test.mjs',
  // 运行时集成
  'runtime-human.test.mjs',
  'runtime-records.test.mjs',
  'runtime-records-paging.test.mjs',
  'runtime-rpc.test.mjs',
  'bridge-rpc.test.mjs',
  'runtime-scheduler.test.mjs',
  'runtime-settlement.test.mjs',
  // 进程级残留登记表、停用转存路由保留位与重启用准入（design 第七/八版 §7.4）。
  'runtime-v7-stream-registry.test.mjs',
  'runtime-audit-notify.test.mjs',
  // 需求文案表解析助手（test/helpers/copy-source.mjs）的自检：文案测试在运行时读 docs/requirements.md，
  // 不保留硬编码副本；表结构被破坏时抛错让测试失败，不跳过。
  'helpers/copy-source.test.mjs',
  // 复用模块与用户结果守护（退役模块 lib/audit、scheduler、trace-store、human-channel、subagents、
  // model-output-meter 的用例已按 design §12.3 删除或迁入上面的 runtime 测试，ISS-526）
  'mode.test.mjs',
  'session-model.test.mjs',
  'session-store.test.mjs',
  'v4-source.test.mjs',
  'runtime-audit-file.test.mjs',
  // 工具与公开面检查（本仓 dev 工具，不依赖宿主实例）
  'host-admission.test.mjs',
  'host-tree.test.mjs',
  'public-surface.test.mjs',
  'check-public-surface.test.mjs',
  // 公开文档与设置页检查器：两语字段表按当前 schema、真实分组控件与保存路径、运行时记录存储核对；
  // 用真实资料的临时副本种错，不修改仓库文档。
  'check-docs.test.mjs',
  'build-dom-dump.test.mjs',
  // DEV-4：真实页面探针在目标页未到达时报未验证并以非零码退出（纯判定与替身会话，不启动浏览器）。
  'browser-shot.test.mjs',
  'client-primitives.test.mjs',
  // 'client.test.mjs' 与 'client-contract.test.mjs' 不在本运行器内，须带 --test-force-exit 单独运行
  // （package.json 的 `test`／`test:client` 只跑前者）：前者是设置页、composer 与记录视图的渲染用例；
  // 后者按 0.3.0 现行 RPC 断言客户端读取的结果字段都登记在 typert schema 里，且迁移机制
  // （MigrationState、migration-pending）确已退役。
  'typert-manifest.test.mjs',
  'path-encoding.test.mjs',
  'local-config.test.mjs',
  // H1—H3 判定单源（lib/policy.js 的 inspectHardDeny）的形态登记表与匹配矩阵；适配层与 gate 接线在
  // core-rules/core-binding/h13-newcore-matrix 验证（旧 screen 接线用例已删除，ISS-517）
  'policy-forms.test.mjs',
  'hard-block.test.mjs',
  'h13-hard-block.test.mjs',
  // H2 两档（rules.h2Mode）与删除动词命令位置识别（design §8、需求 §10 H2）：白名单/转发/两档矩阵与 gate 接线。
  'h2-modes.test.mjs',
  // ISS-655 权限变更识别（设计 §5.2）：闭集程序的形态、对象、设置与范围特征。
  'guard-permission-identification.test.mjs',
  // bundle patch 装订面；说明文案断言按需求 §6.4 定稿，基线 cordis.patch.yml 待合并更新
  'bundle-patch.test.mjs',
  // 0.3.0 r2 后端：1 页双语提示词宪章、动态附段、语言分工、危险拒绝约束句与定稿文案（design §10）。
  'backend-w4-prompt-language-030.test.mjs',
];

const here = new URL('.', import.meta.url);
const testDir = fileURLToPath(here);
const files = RETAINED.map((name) => fileURLToPath(new URL(name, here)));

console.log(`运行 ${files.length} 个保留测试文件（isolation=none，单进程）`);
const perFile = new Map();
let pass = 0;
let fail = 0;
let skipped = 0;
let runnerFailed = false;
try {
  const stream = run({ files, isolation: 'none' });
  for await (const event of stream) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    const absolute = typeof data.file === 'string' ? data.file : '';
    const key = absolute !== '' && path.isAbsolute(absolute)
      ? path.relative(testDir, absolute).replaceAll('\\', '/')
      : '(unknown)';
    const rec = perFile.get(key) ?? { pass: 0, fail: 0, skipped: 0, failures: [] };
    perFile.set(key, rec);
    if (event.type === 'test:fail') {
      rec.fail += 1;
      fail += 1;
      rec.failures.push({
        name: typeof data.name === 'string' ? data.name : '（文件级失败）',
        // node:test 的包装错误可能把真正的断言放在 cause；inspect 保留 message、stack 和实际/期望值。
        diagnostic: inspect(data.details?.error ?? data.details ?? '(无错误详情)', { depth: 6, colors: false, compact: false }),
      });
    } else if (data.skip !== undefined || data.skipped === true) {
      rec.skipped += 1;
      skipped += 1;
    } else {
      rec.pass += 1;
      pass += 1;
    }
  }
} catch (error) {
  runnerFailed = true;
  console.error('[runner] 测试结果流异常，不能认定测试完成：', inspect(error, { depth: 6, colors: false }));
}
if (pass === 0 || files.some((file) => !perFile.has(path.relative(testDir, file).replaceAll('\\', '/')))) {
  runnerFailed = true;
  console.error('[runner] 没有实际通过项或保留文件缺少结果，按未完成失败。');
}
const failed = [];
for (const [file, rec] of [...perFile].sort(([a], [b]) => a.localeCompare(b))) {
  if (rec.fail > 0) {
    failed.push(file);
    console.log(`FAIL ${file}: pass=${rec.pass} fail=${rec.fail} skipped=${rec.skipped}`);
    for (const failure of rec.failures) {
      console.log(`  ✖ ${failure.name}`);
      console.log(failure.diagnostic.split('\n').map((line) => `    ${line}`).join('\n'));
    }
  } else {
    console.log(`PASS ${file}: pass=${rec.pass} skipped=${rec.skipped}`);
  }
}
console.log(`SUMMARY pass=${pass} fail=${fail} skipped=${skipped} files=${perFile.size} failedFiles=${failed.length}`);
if (failed.length > 0) console.log(`FAILED_FILES ${failed.join(' ')}`);
if (failed.length > 0 || runnerFailed) process.exitCode = 1;
