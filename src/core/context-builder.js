const labels = {
  user: '用户指令', answer: '用户回答', skipped: '未回答', question: '助手提问',
  instructions: '项目指令 AGENTS.md', earlierInstructions: '历史项目指令 AGENTS.md',
  delegation: '父代理委派',
}

const decisions = {
  fault: '插件故障', timeout: '插件故障', manual: '用户手动拒绝',
  model: '自动审查拒绝', guard: '自动审查拒绝', limit: '自动审查拒绝',
  expired: '等待人工决定超时', cancelled: '申请已取消',
}

export function denialLabel({ approvalId, source }, sources) {
  // 宿主只记录 rejected，不能据此推断用户曾经反对。
  return decisions[sources.get(approvalId) ?? source] ?? '拒绝来源未记录'
}

const isHuman = row => row.kind === 'user' || row.kind === 'answer'

function estimate(text) {
  let units = 0
  for (const char of text) units += char.codePointAt(0) < 128 ? 1 : 4
  return units / 4
}

// 保留完整的来源和编号，过长的正文只取首尾。
function excerpt({ header, event }, budget) {
  const gap = ' … '
  let left = budget - estimate(header + gap + '\n\n')
  if (left < 2) return
  const chars = [...event.text]
  let n = 0
  while (n * 2 < chars.length) {
    left -= estimate(chars[n] + chars.at(-n - 1))
    if (left < 0) break
    n++
  }
  return header + chars.slice(0, n).join('') + gap + chars.slice(-n).join('')
}

function formatEvents(events, sources, budget) {
  const entries = new Map()
  const extra = []
  let total = 0
  for (const event of events) {
    const label = event.kind === 'denial' ? denialLabel(event, sources) : labels[event.kind]
    if (!label) continue
    const header = `[${label}] ${event.sessionId}#${event.seq}\n`
    const line = header + event.text
    entries.set(event, line)
    if (isHuman(event)) continue
    const size = estimate(line + '\n\n')
    extra.push({ event, header, line, size })
    total += size
  }
  if (total <= budget) return { entries }

  // 只在超额时选取记录。短项先用，避免一条长指令挤掉最近的委派或拒绝。
  for (const { event } of extra) entries.delete(event)
  const notice = '[部分非用户记录已省略，详见 read_history]'
  let left = budget - estimate(notice + '\n\n')
  if (left < 0) return { entries }
  extra.reverse()
  const recent = ['instructions', 'delegation', 'denial', 'question']
    .map(kind => extra.find(row => row.event.kind === kind)).filter(Boolean)
    .sort((a, b) => a.size - b.size)
  for (const [i, row] of recent.entries()) {
    const share = left / (recent.length - i)
    const line = row.size <= share ? row.line : excerpt(row, share)
    if (!line) continue
    entries.set(row.event, line)
    left -= estimate(line + '\n\n')
  }
  // 先补当前项目指令。各组从新到旧保留，避免较短的旧记录越过更新的记录。
  for (const current of [true, false]) {
    for (const { event, line, size } of extra) {
      if ((event.kind === 'instructions') !== current || entries.has(event)) continue
      if (size > left) break
      entries.set(event, line)
      left -= size
    }
  }
  return { entries, notice }
}

export async function buildContext({ events, action, contextWindow, compress, sources = new Map(), signal }) {
  signal?.throwIfAborted()
  const window = contextWindow || 128000
  const { entries, notice } = formatEvents(events, sources, window * 0.2)
  const human = events.filter(isHuman)
  const size = human.reduce((total, row) => total + estimate(row.text), 0)
  const middle = new Set()
  let summary
  if (size > window * 0.55 && human.length > 2) {
    const first = human.find(row => row.kind === 'user')
    const last = human.findLast(row => row.kind === 'user')
    for (const row of human.slice(1, -1)) {
      if (row !== first && row !== last) middle.add(row)
    }
  }
  if (middle.size) {
    const input = events.filter((row, i) => middle.has(row) || (row.kind === 'question' && middle.has(events[i + 1])))
      .map(row => entries.get(row)).filter(Boolean).join('\n\n')
    summary = await compress(input)
    signal?.throwIfAborted()
    if (!summary?.trim()) throw new Error('未能生成用户指令摘要。')
  }

  const lines = []
  for (const event of events) {
    if (middle.has(event)) {
      if (summary) lines.push(`[中间各轮用户指令摘要]\n${summary}`)
      summary = undefined
    } else if (entries.has(event)) lines.push(entries.get(event))
  }
  if (notice) lines.push(notice)
  lines.push(`[待审操作]\n${JSON.stringify(action)}`)
  lines.push('现在由你作最终审批。假设上述操作立即执行，用户是否已授权它造成的实际变更？仅同意提交申请，或要求另行确认时，必须拒绝。')
  return lines.join('\n\n')
}
