const mode = 'auto-approve'
const spec = {
  sandbox: 'workspace-write',
  approval: 'ask',
  name: '自动审批',
  description: '保留工作区沙箱，由独立模型审查超出沙箱范围的操作。',
}

export function checkAutoApproveMode(ctx) {
  return ctx.permissionPresets?.names.includes(mode) ?? false
}

function addMode(current, service) {
  // 未显式配置时沿用宿主的默认表。官方自动审查由宿主动态注册。
  const rows = current.presets ? Object.entries(current.presets) : service.names
    .filter(name => name !== 'auto')
    .map(name => [name, service.resolve(name)])
  if (rows.some(([name]) => name === mode)) return current

  // DSH 优先匹配首个同策略条目，保留已有会话的选择。
  const index = rows.findIndex(([name]) => name === 'workspace-write')
  rows.splice(index < 0 ? rows.length : index + 1, 0, [mode, { ...spec }])
  return { ...current, presets: Object.fromEntries(rows) }
}

export async function repairAutoApproveMode(ctx) {
  if (checkAutoApproveMode(ctx)) return { ok: true, message: '已提供「自动审批」访问模式。' }
  if (!ctx.configEditor || !ctx.permissionPresets) {
    return { ok: false, message: '请先启用 DSH 的配置编辑和访问模式服务。' }
  }
  try {
    const entry = ctx.configEditor.entries().find(({ options }) =>
      options.id === 'permission' && options.name === '@deepseek-ai/dsh-permission-presets')
    if (!entry) return { ok: false, message: '找不到访问模式配置，请检查 permission 行。' }
    await ctx.configEditor.edit(entry, current => addMode(current, ctx.permissionPresets))
    return checkAutoApproveMode(ctx)
      ? { ok: true, message: '已补入「自动审批」访问模式。' }
      : { ok: false, message: '访问模式尚未生效，请刷新后查看当前配置。' }
  } catch {
    return { ok: false, message: '无法保存访问模式，请检查当前配置是否可写，再刷新重试。' }
  }
}
