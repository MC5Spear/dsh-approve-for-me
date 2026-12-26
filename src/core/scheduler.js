export function createScheduler(getLimits) {
  const running = new Set()
  const waiting = new Set()
  const deciding = new Set()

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
    for (const job of waiting) {
      if (running.size < (limits.max ?? Infinity) && canStart(job, limits)) {
        waiting.delete(job)
        running.add(job)
        job.start()
      } else {
        if (job.ahead !== ahead) job.onQueue?.(ahead)
        job.ahead = ahead++
      }
    }
  }

  function run({ taskKey, model, signal, onQueue, decision }, work) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const job = { taskKey, model, onQueue, start }
      const abort = () => finish(reject, signal.reason)

      function finish(settle, result) {
        const started = running.delete(job)
        if (!started && !waiting.delete(job)) return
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
      waiting.add(job)
      refresh()
    })
  }

  return { run, refresh, stats: () => ({ running: running.size, queued: waiting.size }) }
}
