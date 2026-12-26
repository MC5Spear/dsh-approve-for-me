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
  if (reason) action.justification = reason
  for (const key of ['sandbox_permissions', 'with_escalated_permissions', 'justification']) delete rest[key]
  if (typeof text === 'string') action.command = text
  else if (text != null) rest.command = text
  if (Object.keys(rest).length) action.params = JSON.stringify(rest)
  const line = (action.command || action.params || tool).replace(/\s+/g, ' ').trim()
  action.summary = line.length <= 160 ? line : line.slice(0, 159) + '…'
  return action
}
