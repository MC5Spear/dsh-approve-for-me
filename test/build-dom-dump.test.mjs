import assert from 'node:assert/strict';
import test from 'node:test';
// import 即无 CLI 副作用：若主守卫缺失，本文件的测试运行参数会触发 usage 抛错、整个文件变红。
import { sanitizeDumpText } from '../tools/build-dom-dump.mjs';

const REPLACED = 'file:<本机临时打包路径>/dsh-approve-for-me-';

test('脱敏正则接受连字符版本：rc 线标识整串保留（夹具实证形态）', () => {
  const line = 'file:C:\\Users\\ci\\Downloads\\dsh-approve-for-me-0.2.2+dsh.0.2.1-rc.tgz';
  assert.equal(sanitizeDumpText(line), `${REPLACED}0.2.2+dsh.0.2.1-rc.tgz`);
});

test('脱敏正则回归：纯点、加号版本仍替换且 $1 保留', () => {
  const line = 'file:D:\\work\\out\\dsh-approve-for-me-1.2.3+build.7.tgz';
  assert.equal(sanitizeDumpText(line), `${REPLACED}1.2.3+build.7.tgz`);
});

test('同一段文本多处 tgz 引用全部替换', () => {
  const text = 'file:C:\\a\\dsh-approve-for-me-0.2.2+dsh.0.2.1-rc.tgz 与 file:C:\\b\\dsh-approve-for-me-1.2.3.tgz';
  assert.equal(sanitizeDumpText(text), `${REPLACED}0.2.2+dsh.0.2.1-rc.tgz 与 ${REPLACED}1.2.3.tgz`);
});

test('范围边界：非 file: 前缀的同尾缀路径不误写', () => {
  const bare = 'C:\\Users\\ci\\Downloads\\dsh-approve-for-me-0.2.2+dsh.0.2.1-rc.tgz';
  const posix = '/tmp/out/dsh-approve-for-me-1.2.3.tgz';
  assert.equal(sanitizeDumpText(bare), bare);
  assert.equal(sanitizeDumpText(posix), posix);
});

test('已占位文本保持幂等（不重复改写）', () => {
  const plain = `共 1 条 ${REPLACED}0.2.2+dsh.0.2.1-rc.tgz`;
  assert.equal(sanitizeDumpText(plain), plain);
});

test('无关文本原样返回', () => {
  assert.equal(sanitizeDumpText('读取中… 未找到该记录'), '读取中… 未找到该记录');
});

test('其余本机路径形态：非 tgz 的本机绝对装载路径折叠为占位（夹具实证形态）', () => {
  // 临时实例经 junction 装载时宿主渲染 `file:<盘>:\…\packed\package`——不含 tgz 尾缀，
  // 由第二条路径正则折叠；公共面检查（check-public-surface 的 dev-root 判据）依赖这一层。
  const line = 'file:C:\\evidence\\tmp\\fixture-recapture\\packed\\package';
  assert.equal(sanitizeDumpText(line), 'file:<本机装载路径>');
});

test('路径折叠不吞 tgz 形态的版本占位：tgz 优先、其余路径随后', () => {
  const text = 'file:C:\\a\\dsh-approve-for-me-1.2.3.tgz 与 file:D:\\mount\\package';
  assert.equal(sanitizeDumpText(text), `${REPLACED}1.2.3.tgz 与 file:<本机装载路径>`);
});
