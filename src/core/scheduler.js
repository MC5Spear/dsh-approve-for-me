export function createScheduler(getLimits) {
  const running = new Set()
  const waiting = []
  const deciding = new Set()

  function enqueue(next) {
    // 主会话只占用同一任务的排队位置，子代理依次后移，其他任务的位置不变。
    if (next.priority) {
      for (const [index, job] of waiting.entries()) {
        if (job.taskKey !== next.taskKey || job.priority) continue
        waiting[index] = next
        next = job
      }
    }
    waiting.push(next)
  }

  function canStart(job, limits) {
    const taskMax = limits.allowParallelTask ? limits.perTaskMax : 1
    const modelMax = limits.models.find(rule => rule.model === job.model)?.max ?? Infinity
    let taskCount = 0
    let modelCount = 0
    for (const active of deciding) {
      if (active.taskKey === job.taskKey && ++taskCount >= taskMax) return false
    }
    for (const active of running) {
      if (active.taskKey === job.taskKey && ++taskCount >= taskMax) return false
      if (active.model === job.model && ++modelCount >= modelMax) return false
    }
    return true
  }

  function refresh() {
    const limits = getLimits()
    let ahead = 0
    while (ahead < waiting.length) {
      const job = waiting[ahead]
      if (running.size < (limits.max ?? Infinity) && canStart(job, limits)) {
        waiting.splice(ahead, 1)
        running.add(job)
        job.start()
      } else {
        if (job.ahead !== ahead) job.onQueue?.(ahead)
        job.ahead = ahead++
      }
    }
  }

  function run({ taskKey, model, signal, onQueue, decision, priority = false }, work) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const job = { taskKey, model, onQueue, start, priority }
      const abort = () => finish(reject, signal.reason)

      function finish(settle, result) {
        const started = running.delete(job)
        if (!started) {
          const index = waiting.indexOf(job)
          if (index < 0) return
          waiting.splice(index, 1)
        }
        signal?.removeEventListener('abort', abort)
        // 等待人工决定只占用本任务的名额，其他任务可以继续调用同一模型。
        if (started && decision) {
          deciding.add(job)
          decision.then(() => { deciding.delete(job); refresh() })
        }
        settle(result)
        refresh()
      }

      function start() {
        Promise.try(work).then(
          result => finish(resolve, result),
          error => finish(reject, error),
        )
      }

      signal?.addEventListener('abort', abort, { once: true })
      enqueue(job)
      refresh()
    })
  }

  return { run, refresh, stats: () => ({ running: running.size, queued: waiting.length }) }
}
