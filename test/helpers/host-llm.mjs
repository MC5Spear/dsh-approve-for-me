// 测试替身的 `dsh-llm` `prepareCall` 形态（rc.1–rc.4 真实行为的最小模拟）：
// 捕获模型元数据、只接受受支持的显式推理强度、为未指定项模拟 `maxTokens`/默认强度物化，
// 原样提供 `config`/`adapterDefaults`/`context`/`retryPolicy`，并保证一次性句柄只派发一次。
//
// 说明：真实宿主每个适配器注册有自己的 `retryPolicy` 对象；替身在 `llm` 没有自有 `retryPolicy` 属性时使用
// 同一稳定对象，测试可设置或重新赋值 `llm.retryPolicy` 模拟注册替换或无法确认注册。
export function attachHostPrepareCall(llm) {
  if (llm === null || llm === undefined || typeof llm !== 'object') return llm;
  if (typeof llm.prepareCall === 'function') return llm;
  const stableRetryPolicy = {};
  llm.prepareCall = async function prepareCall(config, signal, configure) {
    if (signal?.aborted === true) throw Object.assign(new Error('prepared call aborted'), { code: 'ABORTED' });
    const infoBase = await llm.resolveModelInfo(config.provider, config.model, signal);
    if (signal?.aborted === true) throw Object.assign(new Error('prepared call aborted'), { code: 'ABORTED' });
    const info = { ...(infoBase ?? {}), provider: infoBase?.provider ?? config.provider, id: infoBase?.id ?? config.model };
    const controls = {};
    for (const key of ['reasoningEffort', 'maxTokens', 'temperature', 'stop']) {
      if (config[key] !== undefined) controls[key] = config[key];
    }
    let chosen = config;
    if (typeof configure === 'function') {
      const returned = configure(Object.freeze({ ...controls }), Object.freeze({ ...info, ...(info.context ? { context: Object.freeze({ ...info.context }) } : {}), ...(info.reasoning ? { reasoning: Object.freeze({ ...info.reasoning, efforts: Object.freeze((info.reasoning.efforts ?? []).map((entry) => Object.freeze({ ...entry }))) }) } : {}) }));
      chosen = { ...(returned ?? {}), provider: config.provider, model: config.model };
    }
    const efforts = Array.isArray(info.reasoning?.efforts) ? info.reasoning.efforts : [];
    const proposed = { provider: chosen.provider, model: chosen.model };
    for (const key of ['maxTokens', 'temperature', 'stop']) {
      if (chosen[key] !== undefined) proposed[key] = chosen[key];
    }
    const adapterDefaults = {};
    if (chosen.reasoningEffort !== undefined) {
      if (!efforts.some((entry) => entry?.id === chosen.reasoningEffort)) {
        throw Object.assign(new Error(`unsupported reasoning effort: ${String(chosen.reasoningEffort)}`), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      }
      proposed.reasoningEffort = chosen.reasoningEffort;
    } else if (info.reasoning?.defaultEffort !== undefined) {
      if (!efforts.some((entry) => entry?.id === info.reasoning.defaultEffort)) {
        throw Object.assign(new Error(`unsupported default reasoning effort: ${String(info.reasoning.defaultEffort)}`), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      }
      proposed.reasoningEffort = info.reasoning.defaultEffort;
      adapterDefaults.reasoningEffort = true;
    }
    if (proposed.maxTokens === undefined && info.defaultMaxTokens !== undefined) {
      proposed.maxTokens = info.defaultMaxTokens;
      adapterDefaults.maxTokens = true;
    }
    const resolvedConfig = Object.freeze(proposed);
    const context = info.context === undefined ? undefined : Object.freeze({ ...info.context });
    const retryPolicy = Object.hasOwn(llm, 'retryPolicy') ? llm.retryPolicy : stableRetryPolicy;
    let dispatched = false;
    return Object.freeze({
      config: resolvedConfig,
      retryPolicy,
      adapterDefaults: Object.freeze(adapterDefaults),
      ...(context === undefined ? {} : { context }),
      stream(options) {
        if (dispatched) throw Object.assign(new Error('a prepared LLM call can only be dispatched once'), { code: 'INVALID_PREPARED_CALL' });
        dispatched = true;
        return llm.stream(options);
      },
    });
  };
  return llm;
}
