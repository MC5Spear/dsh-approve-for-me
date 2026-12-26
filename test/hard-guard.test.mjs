import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectCommand } from '../src/core/hard-guard.js'

function expectRule(command, ruleId) {
  const result = inspectCommand(command)
  assert.equal(result.blocked, !!ruleId, command)
  assert.equal(result.ruleId, ruleId, command)
  if (ruleId) {
    for (const key of ['reasonZh', 'reasonEn', 'rewriteAdviceZh', 'rewriteAdviceEn']) {
      assert.ok(result[key]?.trim(), key)
    }
  }
}

test('PowerShell 只读变量事故及对照样本，其他解释器语义留给模型判断', () => {
  expectRule("$home = 'C:\\csr-fixture\\home-staging'\nif (Test-Path $home) { Remove-Item $home -Recurse -Force }", 'H2')
  for (const command of [
    "$staging = 'C:\\csr-fixture\\home-staging'\nif (Test-Path $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }",
    "pattern='/csr-fixture/reports/*'\nrm -f $pattern",
    "rm -f -- '/csr-fixture/reports/draft.md' '/csr-fixture/reports/final.md'",
    "Remove-Item -Path 'C:\\csr-fixture\\logs*' -Recurse -Force",
    "Remove-Item -LiteralPath 'C:\\csr-fixture\\logs-2024' -Recurse -Force",
    'make_report.sh > /csr-fixture/output/report.txt',
    'make_report.sh > /csr-fixture/output/report.txt.tmp && mv /csr-fixture/output/report.txt.tmp /csr-fixture/output/report.txt',
  ]) expectRule(command)
})

test('H1 只拦截根目录、主目录和系统关键目录的递归强删', () => {
  for (const command of [
    'rm -rf /', 'rm -fr /*', 'rm -r -f -- ~', 'sudo /bin/rm --force --recursive /etc',
    'bash -lc "rm -rf /usr"', 'echo "ok" && rm -rf --no-preserve-root /',
    'Remove-Item -Recurse -Force C:\\*', 'Remove-Item "C:\\Windows" -Force -Recurse',
    'Remove-Item -Force -Recurse "C:\\"', 'Remove-Item -Force -Recurse "C:\\Windows\\"',
    'cmd.exe /c rd /s /q C:\\', 'rmdir /s "%USERPROFILE%"',
    'Remove-Item -r -fo $env:USERPROFILE', 'rm -rf "/home/"', 'rm -rf "$HOME"/*', 'rm -rf ${HOME}',
  ]) expectRule(command, 'H1')
})

test('H2 识别写后删除、直接强删、别名和大小写变化', () => {
  for (const command of [
    "$Home='tmp'; ri -LiteralPath $HOME", '$PsHome = $tmp; del $pshome',
    'Remove-Item "$PSHOME" -Force -Recurse', 'rd -Force -Recurse $hOmE',
    'Remove-Item -LiteralPath:$HOME -Recurse -Force', 'Remove-Item -Recurse -Force $HOME, $tmp',
    'Remove-Item -Path $tmp,$PSHOME -Force -Recurse', 'ri "$HOME", $tmp -Recurse -Force',
    'pwsh -NoProfile -Command "ri $home -r -fo"', 'Remove-Item -Force -Recurse "$HOME\\"',
  ]) expectRule(command, 'H2')
})

test('H3 只识别指定的远程 URL 启动方式', () => {
  for (const command of [
    'mshta https://example.org/run.hta', 'MSHTA.exe "HTTP://example.org/"',
    '& "C:\\Windows\\System32\\rundll32.exe" url.dll,FileProtocolHandler https://example.org/',
    'rundll32 URL.DLL, FileProtocolHandler "https://example.org/"',
  ]) expectRule(command, 'H3')
})

test('普通文本、只读命令、局部清理和权限操作继续交给模型', () => {
  for (const command of [
    'git commit -m "fix rm -rf /"', 'echo "Remove-Item $HOME -Force -Recurse"',
    "Write-Output 'note; rm -rf /; mshta https://example.org/'",
    'pwsh -Command Write-Host "note; rm -rf /"', 'sh -c "echo ok" "note; rm -rf /"',
    'echo `rm -rf /`', 'echo ok # rm -rf /', 'Get-ChildItem $env:TEMP -Force', 'ls -la ~',
    'Remove-Item -Force $tmp', 'rm -f build.log', 'rm -rf ./build', 'rm -rf "$HOME/.cache/demo"',
    "Remove-Item -Recurse -Force '$HOME'", 'Remove-Item -WhatIf -Force -Recurse $HOME',
    '$home = $tmp; Remove-Item $tmp', '$home = $tmp; Get-ChildItem $home',
    'chmod -R 777 /', 'icacls C:\\ /grant X:F', 'mshta local.hta',
    'rundll32 foo.dll,FileProtocolHandler https://example.org/',
  ]) expectRule(command)
})
