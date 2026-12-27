// 程序内的 cua 可能只在该程序的注册表中可见。沿用本次定义和调用作用域，
// 补截仍经过宿主的审批、工具限制、取消检查和结果处理。
export async function captureCua(ctx, Pipeline, exec, callId, signal) {
  signal.throwIfAborted()
  const { agent, definition, parent, toolStep, schema, rootCallId } = exec
  const { appHandle, windowId } = exec.arguments.params
  if (!definition || exec.name !== 'cua' || !appHandle || !windowId) return
  const pipeline = new Pipeline(ctx, {
    get: (name, scope) => name === 'cua' && scope === agent ? definition : undefined,
  })
  const prepared = await pipeline.prepare({
    name: 'cua', callId, rootCallId, agent, parent, toolStep, schema, signal,
    arguments: { method: 'screenshot', params: { appHandle, windowId } },
  })
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  return pipeline.complete(prepared.exec, outcome)
}
