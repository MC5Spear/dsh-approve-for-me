import path from 'node:path'

export function formatAction({ tool, args = {}, cwd = '', justification, displayReason, language }) {
  const { command, cmd, workdir, cwd: directory, ...rest } = args
  const text = command ?? cmd
  const action = { tool, cwd }
  const target = workdir ?? directory
  if (typeof target === 'string' && target) {
    const paths = cwd.startsWith('/') ? path.posix : path.win32
    const resolved = paths.resolve(cwd, target)
    if (resolved !== paths.resolve(cwd)) action.workdir = resolved
  }
  const reason = displayReason?.[language] || justification || args.justification || displayReason?.en
  // 只去掉本地申请的固定前缀。远程申请还包含目标主机和目录。
  if (reason) action.justification = reason.trim().replace(
    /^(?:允许本次操作使用 \S+ 权限|Allow this operation with \S+ permissions|escalate sandbox to [\w-]+)[:：]\s*/, '')
  for (const key of ['sandbox_permissions', 'with_escalated_permissions', 'justification']) delete rest[key]
  if (typeof text === 'string') {
    action.command = text
    if (tool === 'pwsh' || tool === 'bash') delete rest.description
  } else if (text != null) rest.command = text
  if (Object.keys(rest).length) action.params = JSON.stringify(rest)
  const line = (action.command || action.params || tool).replace(/\s+/g, ' ').trim()
  action.summary = line.length <= 160 ? line : line.slice(0, 159) + '…'
  return action
}
