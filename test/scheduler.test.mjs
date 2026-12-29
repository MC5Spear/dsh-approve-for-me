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

test('main requests keep FIFO within their root’s queue positions without moving other roots', async () => {
  const scheduler = createScheduler(() => ({ max: 1, models: [] }))
  const gate = Promise.withResolvers()
  const starts = [], positions = {}
  const submit = (name, taskKey, priority = false) => scheduler.run({
    taskKey, priority, onQueue: ahead => { positions[name] = ahead },
  }, () => {
    starts.push(name)
    if (name === 'running') return gate.promise
  })
  const jobs = [submit('running', 'a'), submit('a1', 'a'), submit('b1', 'b'), submit('a2', 'a'),
    submit('c1', 'c'), submit('a3', 'a'), submit('main1', 'a', true)]
  assert.deepEqual(starts, ['running'])
  assert.deepEqual(positions, { main1: 0, b1: 1, a1: 2, c1: 3, a2: 4, a3: 5 })
  jobs.push(submit('main2', 'a', true))
  assert.deepEqual(positions, { main1: 0, b1: 1, main2: 2, c1: 3, a1: 4, a2: 5, a3: 6 })
  gate.resolve()
  await Promise.all(jobs)
  assert.deepEqual(starts, ['running', 'main1', 'b1', 'main2', 'c1', 'a1', 'a2', 'a3'])
})

test('a freed parallel slot goes to the main session and queued cancellation keeps the new order', async () => {
  const scheduler = createScheduler(() => ({ allowParallelTask: true, perTaskMax: 2, models: [] }))
  const starts = [], positions = []
  const cancel = new AbortController()
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers())
  const jobs = gates.map((gate, i) => scheduler.run({
    taskKey: 'root', priority: i === 4, signal: i === 2 ? cancel.signal : undefined,
    onQueue: ahead => { if (i === 3) positions.push(ahead) },
  }, () => {
    starts.push(i)
    return gate.promise
  }))
  assert.deepEqual(starts, [0, 1])
  cancel.abort()
  await assert.rejects(jobs[2], { name: 'AbortError' })
  gates[0].resolve()
  await jobs[0]
  assert.deepEqual(starts, [0, 1, 4])
  assert.deepEqual(positions, [1, 2, 1, 0])
  assert.deepEqual(scheduler.stats(), { running: 2, queued: 1 })
  for (const gate of gates) gate.resolve()
  await Promise.all([jobs[1], jobs[3], jobs[4]])
  assert.deepEqual(starts, [0, 1, 4, 3])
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
