import test from 'node:test'
import assert from 'node:assert/strict'
import { createScheduler } from '../src/core/scheduler.js'

test('FIFO skips blocked tasks and models, then resumes them in order', async () => {
  const scheduler = createScheduler(() => ({ max: 2, models: [{ model: 'p/a', max: 1 }] }))
  const starts = []
  const jobs = ['a', 'b', 'a', 'b', 'b'].map((name, i) => {
    const gate = Promise.withResolvers()
    const done = scheduler.run({ taskKey: i < 2 ? 'root' : i, model: 'p/' + name }, () => {
      starts.push(i)
      return gate.promise
    })
    return async () => { gate.resolve(i); assert.equal(await done, i) }
  })
  assert.deepEqual(starts, [0, 3])
  assert.deepEqual(scheduler.stats(), { running: 2, queued: 3 })
  await jobs[0]()
  assert.deepEqual(starts, [0, 3, 1])
  await jobs[3]()
  assert.deepEqual(starts, [0, 3, 1, 2])
  await jobs[1]()
  assert.deepEqual(starts, [0, 3, 1, 2, 4])
  await Promise.all([jobs[2](), jobs[4]()])
  assert.deepEqual(scheduler.stats(), { running: 0, queued: 0 })
})

test('raising limits starts eligible work immediately and still caps parallel siblings', async () => {
  const limits = { max: 1, models: [], allowParallelTask: false, perTaskMax: 2 }
  const scheduler = createScheduler(() => limits)
  const gate = Promise.withResolvers()
  const jobs = ['root', 'root', 'root', 'other'].map(taskKey =>
    scheduler.run({ taskKey, model: 'p/a' }, () => gate.promise))
  limits.max = null
  scheduler.refresh()
  assert.deepEqual(scheduler.stats(), { running: 2, queued: 2 })
  limits.allowParallelTask = true
  scheduler.refresh()
  assert.deepEqual(scheduler.stats(), { running: 3, queued: 1 })
  gate.resolve()
  await Promise.all(jobs)
})

test('cancelling queued and running work updates positions and frees slots synchronously', async () => {
  const scheduler = createScheduler(() => ({ max: 1, models: [] }))
  const running = new AbortController()
  const queued = new AbortController()
  const positions = []
  const first = scheduler.run({ signal: running.signal }, () => new Promise(() => {}))
  const second = scheduler.run({ signal: queued.signal }, () => assert.fail('cancelled job started'))
  const third = scheduler.run({ onQueue: n => positions.push(n) }, () => 42)
  queued.abort()
  assert.deepEqual(positions, [1, 0])
  running.abort()
  assert.deepEqual(scheduler.stats(), { running: 1, queued: 0 })
  await Promise.all([assert.rejects(first, { name: 'AbortError' }), assert.rejects(second, { name: 'AbortError' })])
  assert.equal(await third, 42)
  await assert.rejects(scheduler.run({ signal: queued.signal }, assert.fail), { name: 'AbortError' })
  await assert.rejects(scheduler.run({}, () => { throw Error('failed') }), /failed/)
  assert.deepEqual(scheduler.stats(), { running: 0, queued: 0 })
})
