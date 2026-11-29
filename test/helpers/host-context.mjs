// host-context.mjs — 按宿主 rc.5 实测形态构造「调用主体核验」所用的上下文替身。
//
// 宿主 Cordis 4.0.x：本插件没有把 `connection` 列入 inject，按属性读取（`ctx.connection`）会抛
// `cannot get property "connection" without inject`；`ctx.get(name)` 才是读取未注入服务的入口。
// 替身保持相同的读写行为——实现若退回属性读取，用到本助手的用例会带着宿主的报错原文变红。

/**
 * 给已有的上下文替身装上宿主读取入口：之后 `ctx.get('connection')` 返回给定的服务替身
 * （其余名字仍交给原有的 `get`）。真接线用例的 ctx 由装配环境持有、用例中途还会换调用 peer，
 * 用本助手就地改装。
 * @param {object} ctx - 上下文替身。
 * @param {object | undefined} connection - `connection` 服务替身；没有服务传 `undefined`。
 * @returns {object} 同一个 ctx。
 */
export function exposeHostConnection(ctx, connection) {
  const base = typeof ctx.get === 'function' ? ctx.get.bind(ctx) : () => undefined;
  ctx.get = (name) => (name === 'connection' ? connection : base(name));
  return ctx;
}

/**
 * 新建只能经 `get` 读到 `connection` 服务的上下文替身。
 * @param {object} [shape] - 上下文的其余属性（invocation、llm、原有的 get 等）与 `connection`。
 * @returns {object} 上下文替身。
 */
export function hostCtx(shape = {}) {
  const { connection, ...rest } = shape;
  return exposeHostConnection({
    ...rest,
    get connection() {
      throw new Error('cannot get property "connection" without inject');
    },
    set connection(_value) {
      throw new Error('cannot set property "connection" without provide');
    },
  }, connection);
}

/**
 * rc.5 实测形状的宿主 Peer：36 位 UUID `id`、主体 `principal.kind`、交互许可与中止信号。
 * 浏览器承载为 `kind="owner"`、`interactions="answer"`；API 凭据换得的承载同为 owner，
 * 但 `interactions` 缺省为 `"none"`，且是另建的 Peer（`id` 不同）。
 * @param {{kind?: string, interactions?: string, id?: string}} [options] - 主体、交互许可与标识。
 * @returns {object} Peer 替身。
 */
export function hostPeer(options = {}) {
  const id = options.id ?? globalThis.crypto.randomUUID();
  const controller = new AbortController();
  return Object.freeze({
    id,
    principal: Object.freeze({ kind: options.kind ?? 'owner' }),
    interactions: options.interactions ?? 'answer',
    signal: controller.signal,
    scope: {},
    abort: () => controller.abort(),
  });
}
