const labels = {
  user: '用户指令', answer: '用户回答', skipped: '未回答', question: '助手提问',
  instructions: '项目指令 AGENTS.md', earlierInstructions: '历史项目指令 AGENTS.md',
  delegation: '父代理委派', goalStatus: '目标状态',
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

const isHuman = row => row.kind === 'user' || row.kind === 'answer' || row.kind === 'goalStatus'
const heading = (event, label = labels[event.kind]) => `[${label}] ${event.sessionId}#${event.seq}\n`

export function estimate(text) {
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
    if (isHuman(event)) continue
    const label = event.kind === 'denial' ? denialLabel(event, sources) : labels[event.kind]
    if (!label) continue
    const header = heading(event, label)
    const line = header + event.text
    entries.set(event, line)
    const size = estimate(line + '\n\n')
    extra.push({ event, header, line, size })
    total += size
  }
  if (total <= budget) return { entries }

  // 只在超额时选取记录。短项先用，避免一条长指令挤掉最近的委派或拒绝。
  entries.clear()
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

function questionForAnswer(question, entries, summarizing, budget) {
  if (entries.has(question)) return entries.get(question)
  if (!summarizing) return '[提问已省略，请用 read_history 回查]'
  // 摘要时不能调用回查工具。提问即使未入选首轮材料，也要让摘要模型知道回答的对象。
  const header = heading(question)
  const line = header + question.text
  if (estimate(line) <= budget) return line
  return excerpt({ header, event: question }, budget) ?? '[提问已省略，不能据此推断授权]'
}

function* summaryBatches(rows, budget) {
  const separatorSize = estimate('\n\n')
  let batch = ''
  let used = 0
  for (const { header, text } of rows) {
    const line = header + text
    const size = estimate(line)
    if (batch && used + separatorSize + size > budget) {
      yield batch
      batch = ''
      used = 0
    }
    if (size <= budget) {
      used += size + (batch ? separatorSize : 0)
      batch += (batch ? '\n\n' : '') + line
      continue
    }

    // 单条回答也可能超过一批。每段都保留来源和对应提问，避免拆开字符。
    const available = budget - estimate(header)
    if (available < 1) throw new Error('用户指令的来源和提问超过了摘要窗口。')
    let part = ''
    for (const char of text) {
      const cost = estimate(char)
      if (used + cost > available) {
        yield header + part
        part = ''
        used = 0
      }
      part += char
      used += cost
    }
    batch = header + part
    used += estimate(header)
  }
  if (batch) yield batch
}

export async function buildContext({ events, action, contextWindow, compress, sources = new Map(), signal }) {
  signal?.throwIfAborted()
  const window = contextWindow || 64_000
  const { entries, notice } = formatEvents(events, sources, window * 0.2)
  const human = events.filter(isHuman)
  const size = human.reduce((total, row) => total + estimate(row.text), 0)
  const middle = new Set()
  if (size > window * 0.55 && human.length > 2) {
    const first = human.find(row => row.kind === 'user')
    const last = human.findLast(row => row.kind === 'user')
    for (const row of human.slice(1, -1)) {
      if (!row.pending && row !== first && row !== last) middle.add(row)
    }
  }
  const lines = []
  const groups = []
  let group, inboxStart
  for (const [i, event] of events.entries()) {
    if (event.pending) inboxStart ??= lines.length
    if (event.kind === 'question' && events[i + 1]?.kind === 'answer') continue
    if (!isHuman(event)) {
      if (entries.has(event)) lines.push(entries.get(event))
      continue
    }
    const previous = events[i - 1]
    const question = event.kind === 'answer' && previous?.kind === 'question'
      ? questionForAnswer(previous, entries, middle.has(event), window * 0.2) : ''
    const header = (question ? question + '\n\n' : '') + heading(event)
    if (!middle.has(event)) {
      lines.push(header + event.text)
      group = undefined
      continue
    }
    // 保留的原话隔开两段摘要，避免把后来的回答挪到先前的指令之前。
    if (!group) {
      group = { index: lines.length, rows: [] }
      groups.push(group)
      lines.push('')
    }
    group.rows.push({ header, text: event.text })
  }
  if (notice) lines.splice(inboxStart ?? lines.length, 0, notice)
  lines.push(`[待审操作]\n${JSON.stringify(action)}`)
  lines.push('现在由你作最终审批。假设上述操作立即执行，用户是否已授权它造成的实际变更？仅同意提交申请，或要求另行确认时，必须拒绝。')
  if (middle.size) {
    const summarize = async input => {
      const result = await compress(input)
      signal?.throwIfAborted()
      if (!result?.trim()) throw new Error('未能生成用户指令摘要。')
      return result
    }
    const label = '[中间各轮用户指令摘要]\n'
    let inputSize = 0, summarySize = 0, candidate
    for (const { index, rows } of groups) {
      const parts = []
      for (const batch of summaryBatches(rows, Math.floor(window * 0.42))) {
        inputSize += estimate(batch)
        parts.push(await summarize(batch))
      }
      const summary = parts.join('\n\n')
      const length = estimate(summary)
      summarySize += length
      lines[index] = label + summary
      if (parts.length > 1 && length <= window * 0.78 && length > (candidate?.length ?? 0)) {
        candidate = { index, summary, length }
      }
    }
    if (summarySize >= inputSize) throw new Error('用户指令摘要未能缩短原文。')
    // 只合并一次，优先处理占用窗口最多、能在一次请求中放下的连续摘要。
    if (candidate && estimate(lines.join('\n\n')) > window * 0.78) {
      const merged = await summarize(candidate.summary)
      if (estimate(merged) >= candidate.length) throw new Error('合并摘要未能缩短原文。')
      lines[candidate.index] = label + merged
    }
  }
  const context = lines.join('\n\n')
  if (estimate(context) > window * 0.85) throw new Error('审查材料超过了模型的安全窗口。')
  return context
}
