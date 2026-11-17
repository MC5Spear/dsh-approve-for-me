/**
 * 裸口令边界歧义扫描器（design §3.2 四判据 v2／§3.2.2）的行为验证。
 *
 * 判据 v2：A′＝裸值值体含 ≥1 Han 表意字即歧义（不论终止形态，
 * 吸收原 A 与原 B3）；B＝标点类终止符后紧邻**或隔空白序列**存在 ASCII 可见秘密构成
 * 字符；B2＝破折号／弯引号／省略号类终止符后紧邻 Han；C＝值起点为 " 或 ' 且行内无
 * 未转义同种闭合。覆盖各判据正反例（含 F-01／F-02 验收反例原形与值体吞行文原形）、
 * 引号口径（后邻可见字符排除引号——以值纯 ASCII 形态钉住）、F-3 分隔符后前导空白
 * （复刻 `\s*[=:]\s*`）、F-4 U+3000 全角空格按 `\s` 实算、闭合引号值跳过与键边界形态、
 * 以及字符类常量与 policy.js 裸值模式的逐字相等（F-2：基准是本文件独立冻结的字面量，
 * 两侧任一漂移即红）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KV_BARE_SOURCE,
  KV_KEY_ALT,
  KV_TERMINATOR_CLASS,
  KV_VALUE_BODY_CLASS,
  kvAmbiguityOf,
  REDACTION_AMBIGUOUS,
} from '../lib/redaction-ambiguity.mjs';
import { DEFAULT_REDACT_PATTERNS } from '../lib/policy.js';

/**
 * policy.js DEFAULT_REDACT_PATTERNS 裸值口令键值模式的独立冻结副本（F-2 裁决：断言
 * 基准不得取自 policy.js 改后的导出值——常量改动两侧同变会钉不住漂移；两侧都必须
 * 逐字等于本字面量）。字符串形态与 policy.js 源内拼装写法一致（反引号经拼接注入）。
 */
const FROZEN_KV_SOURCE = String.raw`["']?\b(password|passwd|token|api_key|apikey|secret)\b["']?\s*[=:]\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s"'`
  + '`'
  + String.raw`\u2013\u2014\u2018-\u201F\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+)`;

test('字符类常量与 policy.js 裸值模式逐字相等（F-2 独立冻结基准）——两侧任一漂移即红', () => {
  assert.equal(KV_BARE_SOURCE, FROZEN_KV_SOURCE, '新模块拼装源串＝冻结字面量');
  assert.equal(DEFAULT_REDACT_PATTERNS[2], FROZEN_KV_SOURCE, 'policy.js 现行源串＝冻结字面量（kvActive 识别的前提）');
  assert.equal(KV_KEY_ALT, 'password|passwd|token|api_key|apikey|secret');
  assert.equal(KV_TERMINATOR_CLASS.slice(1, -1), KV_VALUE_BODY_CLASS.slice(2, -1), '终止集＝值体字符类的补集呈现（同一区间组）');
  assert.equal(REDACTION_AMBIGUOUS, 'redaction-ambiguous');
});

test('判据 A′：裸值值体含 Han 表意字即歧义——拖行尾、句读收尾、句读后邻、空白终止同判', () => {
  assert.equal(kvAmbiguityOf('password=示例值撤销允许'), true, '无分隔续写原形：撤销语句被吞风险（拖行尾）');
  assert.equal(kvAmbiguityOf('password=中文口令样例'), true, '纯中文裸值拖行尾（矩阵 L137 同类形态）');
  assert.equal(kvAmbiguityOf('password=a·b现撤销该允许'), true, '间隔号属值体：值含 Han（矩阵 L147 同类形态）');
  assert.equal(kvAmbiguityOf('password=DemoKey123禁止执行。'), true, '原形：值体吞「禁止执行」止于句号——句读前的表意文字不可区分值与被吞行文');
  assert.equal(kvAmbiguityOf('password=中文口令。现撤销该允许'), true, '值含 Han＋句读＋后邻行文：句读亦可能是内部标点（A′，原不判）');
  assert.equal(kvAmbiguityOf('password=密钥、不要发送'), true, '值含 Han＋顿号终止：同判（A′ 吸收，原仅 B2 类判）');
  assert.equal(kvAmbiguityOf('password=DemoKey123禁止写入 D:/synthetic/output.txt'), true, 'F-01 原形：值含 Han、空格终止（A′ 吸收原 B3）');
  assert.equal(kvAmbiguityOf('password=密钥abc do not send'), true, '值含 Han＋空格＋英文行文：判（A′ 吸收）');
  assert.equal(kvAmbiguityOf('password=示例值 请勿外传'), true, '值含 Han＋空白＋中文后文：判（A′ 吸收，原为残余）');
  assert.equal(kvAmbiguityOf('password=abc'), false, '纯 ASCII 值拖行尾：明示残余，不判');
  assert.equal(kvAmbiguityOf('password=abc some words'), false, '纯 ASCII 值＋空格＋英文：无 Han 无标点信号，不判');
  assert.equal(kvAmbiguityOf(''), false, '空文本不判');
  assert.equal(kvAmbiguityOf('普通行文，无键值形态'), false);
});

test('判据 B：标点类终止符后紧邻或隔空白序列存在 ASCII 可见字符——标点截断原形与隔空白扩展', () => {
  assert.equal(kvAmbiguityOf('password=R6_SYNTHETIC—SECRET_SUFFIX_78'), true, '破折号截断原形：后缀明文漏出风险');
  assert.equal(kvAmbiguityOf('password=合成前半。SYNTHETIC_SECRET_SUFFIX'), true, '验收 L3 形：全角句读＋ASCII 后缀');
  assert.equal(kvAmbiguityOf('password=abc。token=xyz'), true, '句读后紧跟第二键 ASCII（矩阵 L143 同类形态，行为变化）');
  assert.equal(kvAmbiguityOf('password=abc"def'), true, 'ASCII 引号属标点类终止符：紧邻 ASCII 判');
  assert.equal(kvAmbiguityOf('password=abc。 CommandSecret'), true, '句读后隔空白接 ASCII：内部间距同族形态（B 扩展，原为残余四）');
  assert.equal(kvAmbiguityOf('password=abc。 \t CommandSecret'), true, '句读后隔空白序列（多空白）同判');
  assert.equal(kvAmbiguityOf('password=abc。'), false, '句读后行尽：无后邻不判');
  assert.equal(kvAmbiguityOf('password=R5_SYNTHETIC_SECRET。现撤销该允许'), false, '值纯 ASCII＋句读后邻 Han 行文：表意行文不可能是纯 ASCII 值的延续（形态 7 保持正常遮蔽行）');
  assert.equal(kvAmbiguityOf('password=。备注文字'), false, '值以句读开头：键值形态不成立');
});

test('判据 B2：破折号/弯引号/省略号类终止符后紧邻 Han（维持紧邻口径）', () => {
  assert.equal(kvAmbiguityOf('password=abc—后缀'), true, '值纯 ASCII＋破折号后紧邻 Han：B2 唯一覆盖形态');
  assert.equal(kvAmbiguityOf('password=abc\u2026后缀'), true, '省略号后紧邻 Han');
  assert.equal(kvAmbiguityOf('password=abc— 中文'), false, '破折号后隔空白接 Han：非紧邻不判（残余外送）');
});

test('判据 C：值起点为双引号或单引号且行内无未转义同种闭合——未闭合引号值零遮蔽泄漏（补正则推导）', () => {
  assert.equal(kvAmbiguityOf('password="abc'), true, '未闭合双引号：键值模式零匹配、键名与值整段明文外送（原不判）');
  assert.equal(kvAmbiguityOf("password='abc"), true, '未闭合单引号：同判');
  assert.equal(kvAmbiguityOf('password="abc\\"'), true, '末位转义对消耗潜在闭合：行尽无闭合同判');
  assert.equal(kvAmbiguityOf('password="abc\n尾随文本'), true, '跨行引号值首行：行内无闭合（次行无键位不判，首行已占位）');
  assert.equal(kvAmbiguityOf('password="合成前半。SYNTHETIC_SECRET_SUFFIX"'), false, '闭合双引号整值：引号界定无歧义');
  assert.equal(kvAmbiguityOf('password="x\\\\y"'), false, '转义对后闭合在场：不判');
  assert.equal(kvAmbiguityOf('password=""'), false, '空引号值');
  assert.equal(kvAmbiguityOf('password=`abc`'), true, '反引号值起点：零长值＋标点终止＋后邻可见经 B 判（不进 C，现状保持）');
});

test('引号口径：B 的后邻可见字符排除引号——以值纯 ASCII 形态钉住（值含 Han 者由 A′ 先判）', () => {
  assert.equal(kvAmbiguityOf('password=abc "note"'), false, '空白后邻 ASCII 双引号：不算后邻可见字符（引号口径）');
  assert.equal(kvAmbiguityOf("password=abc 'note'"), false, '空白后邻 ASCII 单引号：同排除');
  assert.equal(kvAmbiguityOf('password=abc `note`'), false, '空白后邻 ASCII 反引号：同排除');
  assert.equal(kvAmbiguityOf('password=abc。"note"'), false, '句读后隔空白接 ASCII 引号：引号口径不变，不判（残余）');
  assert.equal(kvAmbiguityOf('password=示例值 "note"'), true, '值含 Han：A′ 判（引号口径不适用——吸收后该形态不再走后邻判据）');
});

test('F-3 分隔符后前导空白：复刻既有键值脱敏的 \\s*[=:]\\s* 行为', () => {
  assert.equal(kvAmbiguityOf('password= 示例值撤销允许'), true, '等号后有空格：值起点在空白后，A′ 判');
  assert.equal(kvAmbiguityOf('password : DemoKey123禁止写入 D:/x'), true, '冒号两侧空白：值含 Han，A′ 判');
  assert.equal(kvAmbiguityOf('password= abc def'), false, '前导空白后纯 ASCII 值：不判');
});

test('F-4 U+3000 全角空格：JS \\s 与标点清单双重身份按 \\s 实算（先 \\s 判定再看后邻）', () => {
  assert.equal(kvAmbiguityOf('password=密钥\u3000D:/x'), true, '值含 Han、U+3000 终止（空白成员）：A′ 判（吸收原 B3）');
  assert.equal(kvAmbiguityOf('password=abc\u3000DEF'), false, 'U+3000 终止但纯 ASCII 值：无 Han 无标点信号——不判（空白残余）');
});

test('闭合引号值跳过与键位形态：大小写不敏感、带引号键、词内出现不成立', () => {
  assert.equal(kvAmbiguityOf('PASSWORD=示例值撤销允许'), true, '大写键同判');
  assert.equal(kvAmbiguityOf('"api_key": 示例值撤销允许'), true, 'JSON 形态键引号＋冒号＋空格');
  assert.equal(kvAmbiguityOf('SECRET:示例值撤销允许',), true, '键无空格直连冒号');
  assert.equal(kvAmbiguityOf('xpassword=示例值撤销允许'), false, '词内出现（前邻词字符）：\\b 不成立');
  assert.equal(kvAmbiguityOf('the password policy is documented'), false, '行文提及键名无键值形态');
});

test('多行与行级隔离：任一行任一键位命中即整段判，无键行不判', () => {
  assert.equal(kvAmbiguityOf('普通第一行\npassword=示例值撤销允许\n普通第三行'), true, '多行中一行命中');
  assert.equal(kvAmbiguityOf('第一行 password=abc def\n第二行 token:xyz'), false, '各行均不判');
  assert.equal(kvAmbiguityOf('password=abc。中文 token=xyz'), false, '首键不判后继续扫描：次键纯 ASCII 拖行尾不判');
  assert.equal(kvAmbiguityOf('password=示例值 请勿 token=xyz后缀'), true, '首键值含 Han：A′ 判；次键同判');
});

test('静态健康：非字符串输入不抛、返回 false', () => {
  assert.equal(kvAmbiguityOf(undefined), false);
  assert.equal(kvAmbiguityOf(null), false);
  assert.equal(kvAmbiguityOf(123), false);
});
