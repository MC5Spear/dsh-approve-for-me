const labels = {
  user: '用户指令', answer: '用户回答', skipped: '未回答', question: '助手提问',
  instructions: '项目指令 AGENTS.md', earlierInstructions: '历史项目指令 AGENTS.md',
  delegation: '父代理委派', agent: '其他代理消息',
}

const decisions = {
  fault: '插件故障', timeout: '插件故障', manual: '用户手动拒绝',
  model: '自动审查拒绝', guard: '自动审查拒绝', limit: '自动审查拒绝',
  expired: '等待人工决定超时', cancelled: '申请已取消',
}

function describe(event, sources) {
  const { sessionId, seq, kind, text, approvalId, source } = event
  // 宿主只记录 rejected，不能据此推断用户曾经反对。
  const label = kind === 'denial'
    ? decisions[sources.get(approvalId) ?? source] ?? '拒绝来源未记录'
    : labels[kind]
  return label && `[${label}] ${sessionId}#${seq}\n${text}`
}

// 粗估纯用户文本的长度。为系统提示、待审操作、工具结果和模型回答留出其余窗口。
function estimate(text) {
  let units = 0
  for (const char of text) units += char.codePointAt(0) < 128 ? 1 : 4
  return units / 4
}

export async function buildContext({ events, action, contextWindow, compress, sources = new Map(), signal }) {
  signal?.throwIfAborted()
  const human = events.filter(e => e.kind === 'user' || e.kind === 'answer')
  const size = human.reduce((total, row) => total + estimate(row.text), 0)
  const budget = (contextWindow || 128000) * 0.55
  const middle = new Set()
  let summary
  if (size > budget && human.length > 2) {
    const first = human.find(row => row.kind === 'user')
    const last = human.findLast(row => row.kind === 'user')
    for (const row of human.slice(1, -1)) {
      if (row !== first && row !== last) middle.add(row)
    }
  }
  if (middle.size) {
    const input = events.filter((row, i) => middle.has(row) || (row.kind === 'question' && middle.has(events[i + 1])))
      .map(row => describe(row, sources)).join('\n\n')
    summary = await compress(input)
    signal?.throwIfAborted()
    if (!summary?.trim()) throw new Error('未能生成用户指令摘要。')
  }

  const lines = []
  for (const event of events) {
    if (middle.has(event)) {
      if (summary) lines.push(`[中间各轮用户指令摘要]\n${summary}`)
      summary = undefined
    } else {
      const entry = describe(event, sources)
      if (entry) lines.push(entry)
    }
  }
  lines.push(`[待审操作]\n${JSON.stringify(action)}`)
  lines.push('现在由你作最终审批。假设上述操作立即执行，用户是否已授权它造成的实际变更？仅同意提交申请，或要求另行确认时，必须拒绝。')
  return lines.join('\n\n')
}
