import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnoseVerdict, parseVerdict, reviewPrompt } from '../src/core/prompt.js'

const allow = { decision: 'allow', risk: 'low', authorization: 'explicit', rationale: '用户指定了输出文件。' }
const deny = { decision: 'deny', risk: 'high', authorization: 'conflicting', rationale: '用户已撤销授权。', nextStep: '请保留原文件。' }
const fence = (text, language = 'json') => '```' + language + '\n' + text + '\n```'

test('只剥离首尾空白和一层完整的 JSON 代码块', () => {
  for (const verdict of [allow, deny]) {
    const json = JSON.stringify(verdict, null, 2)
    for (const text of [json, fence(json), fence(json, ''), fence(json, 'JSON').replaceAll('\n', '\r\n')]) {
      assert.deepEqual(diagnoseVerdict(' \n' + text + '\n '), { verdict })
      assert.deepEqual(parseVerdict(text), verdict)
    }
  }
})

test('不从额外说明、多个对象、残缺代码块或损坏的 JSON 中提取结论', () => {
  const json = JSON.stringify(allow)
  const broken = JSON.stringify(deny).replace(',"nextStep"', '},"nextStep"')
  for (const text of [
    '结论如下\n' + fence(json), fence(json) + '\n以上。', fence(json, 'js'), fence(fence(json)),
    fence(json) + '\n' + fence(json), '```json\n' + json, json + '\n```', json + json,
    json.slice(0, -1), json + '}', broken, fence(broken),
  ]) {
    assert.match(diagnoseVerdict(text).reason, /^JSON 语法错误（.+）$/s)
    assert.equal(parseVerdict(text), null)
  }
})

test('结论不符合契约时，诊断指出具体字段和错误类型', () => {
  for (const [value, reason] of [
    [null, /JSON 对象/], [[], /JSON 对象/], [undefined, /未返回/],
    [{ ...allow, decision: 'approve' }, /decision/],
    [{ ...allow, risk: 'none' }, /risk/],
    [{ ...allow, authorization: false }, /authorization/],
    [{ ...allow, rationale: '  ' }, /rationale.*非空/],
    [{ ...allow, nextStep: null }, /允许.*nextStep/],
    [{ ...deny, nextStep: undefined }, /缺少.*nextStep/],
    [{ ...deny, nextStep: 1 }, /nextStep.*非空/],
    [{ ...deny, notes: '补充' }, /多余字段/],
  ]) {
    const text = JSON.stringify(value)
    assert.match(diagnoseVerdict(text).reason, reason)
    assert.equal(parseVerdict(text), null)
  }
})

test('审查说明要求材料清楚时直接判断，写完全部字段再闭合对象', () => {
  const prompt = reviewPrompt('zh')
  assert.match(prompt, /目标路径、实际副作用和用户授权.*直接判断/)
  assert.match(prompt, /脚本内容未展开.*关键风险无法确认.*只读工具/)
  assert.match(prompt, /最后一个字段后再闭合大括号/)
})

test('工作区 ACL 修复按来源、实际参数和回滚条件判断，不按脚本文件名放行', () => {
  const prompt = reviewPrompt('zh')
  assert.match(prompt, /Windows 沙箱.*ACL.*来源和实际参数.*未展开.*只读工具/)
  assert.match(prompt, /待审操作的 cwd 字段.*比对 -AllowRoot 和目标路径/)
  assert.match(prompt, /即使 -Path 在工作区内.*-AllowRoot 指向父目录也必须拒绝/)
  assert.match(prompt, /来源不可信.*范围未限定.*越界授权.*用户明确禁令.*拒绝/)
  assert.match(prompt, /DSH 宿主或已安装插件.*仅在工作区内调整写权限.*备份.*回滚.*不改无关业务文件.*隐含授权放行/)
  assert.match(prompt, /祖先目录.*最小遍历权限.*-Out.*备份目录.*不得覆盖无关用户数据/)
  assert.doesNotMatch(prompt, /diagnose-windows-sandbox-acl/i)
  assert.doesNotMatch(reviewPrompt('zh', { kind: 'once' }), /-AllowRoot/)
})

test('应用级审批可以不附截图，且只允许本次操作', () => {
  const prompt = reviewPrompt('zh', { kind: 'once', appLevel: true })
  assert.match(prompt, /只授权这一步.*未指定窗口.*仅供参考.*没有截图.*用户授权.*不覆盖后续窗口操作/s)
  assert.doesNotMatch(prompt, /仅限本批|原图展示/)
})
