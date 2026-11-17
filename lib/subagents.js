/**
 * dsh-approve-for-me — 子代理覆盖（design §2.2／§12.2）。
 *
 * 委派机制给每个子会话钉死 `approval/policy=never`，审批服务在该策略下不分发
 * waterfall，插件的应答者根本看不到子代理的升权请求。本模块在 `session/created` 时把
 * **可覆盖**子会话的策略追加翻成 `ask`，让子代理升权走与主会话同一 LLM 审查。
 * 追加按事件时点的生效配置判定：`mode=off` 期间不翻（off＝请求期不新增接管；
 * 此前已翻写的策略不回撤，见 onSessionCreated 内注）。
 *
 * 身份登记（需求增补 H4，design §12.2）：覆盖命中时把根会话命中的预设名写入子会话
 * `permission/preset` 身份事件——只写身份、不动沙箱与审批两个旋钮（宿主 `set()` 会写穿
 * 旋钮、改变委派沙箱，禁止对委派子会话使用）。根会话运行中换预设时，跟随表里「仍在跟随」
 * 的子会话随根改写；用户单独改过预设的子会话不跟随。首次身份写入失败的子会话登记待写
 * 表，由登记根的下一次整值事件自动重试（design §12.2 待写登记与重试）。
 *
 * 监听器**永不抛**：`session/created` 的同步监听器抛异常会回滚宿主的会话挂载；
 * `session/event` 的跟随监听同样自接（宿主按监听器逐个承接，插件侧接线处再包一层承接）。
 * 任何失败只写审计（lib/index.js 接线处的内层 try/catch），双保险。
 *
 * @module dsh-approve-for-me/subagents
 */
import { foldPresetEvent, isActivePreset, presetNameOf } from './mode.js';

/**
 * 会话是否为委派子会话（design §2.2 按身份识别）。
 *
 * 会话头 `parentSession` 为非空字符串且 `delegationDepth` 为不小于 1 的数值即委派子会话（含 seed 式委派）。
 * 分叉会话（`isSeeded` 为真且 `delegationDepth` 为 0 或缺席）不是委派子会话，按主会话对待；
 * `delegationDepth` 非数值按缺席处理。
 * @param {object | undefined} session - 目标会话。
 * @returns {boolean} 委派子会话为真；主会话、分叉会话与其余形态为假。
 */
export function isDelegated(session) {
  const parent = session?.header?.parentSession;
  if (typeof parent !== 'string' || parent.length === 0) return false;
  const depth = session?.header?.delegationDepth;
  return typeof depth === 'number' && depth >= 1;
}

/**
 * 沿**委派边**上溯委派链，找到根会话（design §2.2）。
 *
 * 上溯只跨委派边：当前位置不是委派子会话（`isDelegated` 为假）时立即作为根返回——用户
 * 分叉按主会话处理，即使它还带 `parentSession` 分叉父标识，也不继续读到更早祖先；当前
 * 位置是委派才读取父并继续。由此分叉会话的委派子代理以该分叉会话为根；接管（`modeOf`）、
 * 状态折算（`decisionOf`）、preset 上报（`presetOf`）与 H4 跟随表登记都经 `coverDecision`
 * 共用这一根查找。循环、缺父、超深或身份冲突按不可判定（返回 `undefined`），不越界猜根。
 * 身份冲突指链上相邻两个委派会话的持久 `delegationDepth` 未严格递减：宿主构造委派子会话
 * 时钉「子深度＝父有效深度＋1」（dsh-subagent `resolveChildDepth`，持久头只作深度下限），
 * 父持久深度不小于子深度即链身份数据冲突。
 * @param {object} session - 起点会话（通常是委派子会话）。
 * @param {(id: string) => object | undefined} lookup - 按会话 id 取会话对象（活会话表）。
 * @returns {object | undefined} 根会话；链在任何一环断裂（父不在表内/不可读）或身份冲突时返回 `undefined`。
 */
export function rootOf(session, lookup) {
  const seen = new Set();
  let current = session;
  for (let hops = 0; hops < 16; hops += 1) {
    const id = typeof current?.id === 'string' ? current.id : String(hops);
    if (seen.has(id)) return undefined; // 环路保护：视为不可判定
    seen.add(id);
    if (!isDelegated(current)) return current; // 非委派（主会话/用户分叉）即委派边终点：作为根返回。
    const parent = current.header.parentSession; // isDelegated 已保证非空字符串。
    const next = typeof lookup === 'function' ? lookup(parent) : undefined;
    if (next === undefined || next === null) return undefined; // 父不在活会话表 → 链断
    const parentDepth = next?.header?.delegationDepth;
    if (typeof parentDepth === 'number' && parentDepth >= 1 && parentDepth >= current.header.delegationDepth) {
      return undefined; // 相邻委派会话深度未严格递减：身份冲突，视为不可判定
    }
    current = next;
  }
  return undefined; // 超过合理深度：视为不可判定
}

/**
 * 折最后一条 `approval/policy` 事件的策略值（与审批服务 `overrideOf` 同语义）。
 * @param {object | undefined} session - 目标会话。
 * @returns {string | undefined} `'ask' | 'never'`；无事件时 `undefined`。
 */
export function latestPolicyOf(session) {
  if (session === undefined || session === null || typeof session.snapshotEvents !== 'function') return undefined;
  let events;
  try {
    events = session.snapshotEvents();
  } catch {
    return undefined;
  }
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'approval/policy') continue;
    const policy = event.data?.policy;
    return typeof policy === 'string' ? policy : undefined;
  }
  return undefined;
}

/** 跟随传播监听的会话事件类型（design §12.2）：根会话上足以改变其预设折算的三类整值事件。 */
const FOLLOW_EVENT_TYPES = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);

/**
 * 创建子代理覆盖装配。
 * @param {object} deps - 注入点。
 * @param {() => object} deps.current - 读取当前生效配置。
 * @param {() => {current?: (session: object) => string} | undefined} [deps.permissionPresets]
 *   - 权限预设服务读取器（与 lib/mode.js 同形态；身份解析与等值档查找还使用 `names`／
 *     `specOf`／`permissionState`，见 design §12.2）。
 * @param {() => {list?: () => object[]} | undefined} [deps.sessionsOf] - sessions 服务读取器。
 * @param {(fields: object) => void} [deps.audit] - 审计入口。
 * @returns {{onSessionCreated: (session: object, phase?: string) => void, sweep: () => void,
 *   onSessionEvent: (session: object, event: object) => void,
 *   modeOf: (request: object) => 'auto' | 'off' | undefined, isDelegated: (session: object) => boolean,
 *   presetOf: (request: object) => string | undefined,
 *   decisionOf: (session: object) => {cover: boolean, preset?: string} | undefined}}
 *   装配实例；`modeOf` 对非委派会话返回 `undefined`（落回预设分支）；`decisionOf` 为
 *   状态投影用的纯判定入口（不写审计）。
 */
export function createSubagentCoverage(deps) {
  const { current, permissionPresets, sessionsOf, audit = () => {} } = deps;
  /** 审计的 skip/review 行去重记忆；随本装配实例（fiber）生命周期，不跨实例共享（测试隔离）。 */
  const written = new Set();

  /**
   * 去重记忆容量上界：键含 sessionId 而无会话结束信号，只能容量淘汰；
   * 1000 会话足够（同因首行的去重记忆量级）；超限删最旧（Set 迭代序＝插入序）。
   */
  const WRITTEN_MAX_ENTRIES = 1000;

  /**
   * 跟随表（design §12.2）：子会话 id → `{ 根会话 id, 已写名 }`。容量与去重记忆同界
   * （1000，超限删最旧，Map 迭代序＝插入序）。已写名承担「上一次改写落点名」的登记角色：
   * 跟随改写总是同步更新条目，恢复判定以它为基线。
   */
  const follow = new Map();

  /**
   * 待写表（design §12.2 待写登记与重试）：子会话 id → 根会话 id。覆盖命中而首次身份
   * 写入失败的子会话登记于此（装载补扫的补写失败同形登记）；容量与跟随表同界（1000，
   * 超限删最旧）。待写条目不占跟随条目——没有已写名基线，跟随脱离判定不适用。内存态，
   * 随插件实例存废；重新装载后按装载补扫规则重建（补写失败再登记待写）。
   */
  const pendingWrites = new Map();

  function rememberWritten(key) {
    written.add(key);
    if (written.size > WRITTEN_MAX_ENTRIES) written.delete(written.values().next().value);
  }

  /** 活会话表里按 id 找会话。 */
  const lookup = (id) => {
    try {
      const list = sessionsOf?.();
      const sessions = typeof list?.list === 'function' ? list.list() : [];
      return Array.isArray(sessions) ? sessions.find((item) => item?.id === id) : undefined;
    } catch {
      return undefined;
    }
  };

  /** 预设服务实例（读取防抛：服务缺席或读取异常返回 undefined，不外抛）。 */
  const presetService = () => {
    try {
      return permissionPresets?.();
    } catch {
      return undefined;
    }
  };

  /** 宿主目录名清单（声明顺序：配置档在前、live Auto 在后）；读不到返回空数组。 */
  const catalogNames = () => {
    const service = presetService();
    try {
      const names = service?.names;
      return Array.isArray(names) ? names : [];
    } catch {
      return [];
    }
  };

  /** 预设名是否可在宿主目录解析（design §12.2 写入规则 1 的前提；custom 与目录外名不可解析）。 */
  const resolvableName = (name) =>
    typeof name === 'string' && name.length > 0 && name !== 'custom' && catalogNames().includes(name);

  function auditSkip(sessionId, preset, reason) {
    const key = `sub|${sessionId}|${preset}`;
    if (written.has(key)) return;
    rememberWritten(key);
    audit({ phase: 'screen', action: 'skip', source: 'preset', preset, inject: 'no', reason });
  }

  function auditCover(sessionId, preset, reason) {
    const key = `sub|${sessionId}|cover`;
    if (written.has(key)) return;
    rememberWritten(key);
    audit({ phase: 'screen', action: 'review', source: 'preset', preset, inject: 'no', reason });
  }

  /**
   * 未接管 reason 的策略现状尾注：可靠读到子会话现行策略（`latestPolicyOf`）时报实际值，
   * 读不到时只说保留现有策略——不写「保持 never」式断言。已覆盖翻成 ask 的子会话在
   * 停止接管的形态下实际保留 ask（已写策略不回撤），文案不得反称 never；也不为迁就
   * 文案把 ask 回写 never（权限语义不变）。
   * @param {object} session - 委派子会话。
   * @returns {string} 策略现状尾注。
   */
  const policyNoteOf = (session) => {
    const policy = latestPolicyOf(session);
    return typeof policy === 'string' && policy.length > 0
      ? `子会话现行审批策略为 ${policy}`
      : '保留子会话现有审批策略';
  };

  /**
   * 覆盖判定：委派链根会话的预设是否命中 `trigger.presets`。
   * 未命中各分支的 reason 只陈述本次判定与子会话现行策略（可靠取得时报实际值）——
   * 「保持 never」式断言已删：该断言在已覆盖后停止接管的形态下不成立。
   * @param {object} session - 委派子会话。
   * @param {object} trigger - `trigger` 分节。
   * @returns {{cover: boolean, preset?: string, reason: string, rootId?: string}} 判定结果。
   */
  function coverDecision(session, trigger) {
    const root = rootOf(session, lookup);
    if (root === undefined) {
      // 不可达/不可判定统称根不可判定：断链、循环、超深与身份冲突都不越界猜根（design §2.2）。
      return { cover: false, reason: `委派链根会话不可达或不可判定（父不在活会话表、循环、超深或身份冲突），本次不接管，${policyNoteOf(session)}` };
    }
    const name = presetNameOf(permissionPresets, root) ?? foldPresetEvent(root);
    if (name === undefined) {
      return { cover: false, reason: `根会话权限预设不可判定，本次不接管，${policyNoteOf(session)}` };
    }
    const rootId = typeof root.id === 'string' ? root.id : undefined;
    if (!isActivePreset(name, trigger).active) {
      return { cover: false, preset: name, reason: `根会话权限预设「${name}」不在接管名单内，本次不接管，${policyNoteOf(session)}` };
    }
    return { cover: true, preset: name, rootId, reason: `根会话权限预设「${name}」命中，子会话审批策略翻为 ask` };
  }

  /**
   * 写子会话身份事件（design §12.2）：只写 `preset` 字段、不写穿旋钮；写入失败记审计、
   * 不影响策略翻写与接管（需求 H4 失败处理）。调用方负责同值不重复判定。
   * @param {object} session - 子会话。
   * @param {string} name - 待写预设名。
   * @param {string} [failNote] - 写入失败审计行的场景前缀（缺省＝首次写入措辞；待写重试
   *   传重试措辞，使失败留痕可区分场景）。
   * @returns {boolean} 是否实际追加（失败为假，失败行已写审计）。
   */
  function appendIdentity(session, name, failNote = '子会话身份事件写入失败（不影响接管与审查）') {
    try {
      session.append('permission/preset', { preset: name });
      return true;
    } catch (error) {
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'error',
        inject: 'no',
        reason: `${failNote}：${error instanceof Error ? error.message : String(error)}`,
        preset: name,
      });
      return false;
    }
  }

  /** 跟随表登记（含容量淘汰：超限删最旧）。 */
  function followRegister(childId, rootId, name) {
    follow.delete(childId);
    follow.set(childId, { rootId, name });
    if (follow.size > WRITTEN_MAX_ENTRIES) follow.delete(follow.keys().next().value);
  }

  /** 待写登记（含容量淘汰：超限删最旧，与跟随表同款治理）。 */
  function pendingRegister(childId, rootId) {
    pendingWrites.delete(childId);
    pendingWrites.set(childId, rootId);
    if (pendingWrites.size > WRITTEN_MAX_ENTRIES) pendingWrites.delete(pendingWrites.keys().next().value);
  }

  /**
   * 与子会话权限设置等值的预设档（design §12.2 等值档查找）：以子会话折叠后的
   * （沙箱，审批）二元组为键，取宿主目录声明顺序首个规格完全相等的预设名；无等值档
   * 或服务缺席返回 `undefined`。
   * @param {object} session - 子会话。
   * @returns {string | undefined} 等值档名。
   */
  function equalValuePreset(session) {
    const service = presetService();
    if (service === undefined || service === null) return undefined;
    let state;
    try {
      state = service.permissionState(session);
    } catch {
      return undefined;
    }
    const sandbox = state?.sandbox;
    const approval = state?.approval;
    if (typeof sandbox !== 'string' || typeof approval !== 'string') return undefined;
    for (const name of catalogNames()) {
      let spec;
      try {
        spec = typeof service.specOf === 'function' ? service.specOf(name) : undefined;
      } catch {
        spec = undefined;
      }
      if (spec !== undefined && spec !== null && spec.sandbox === sandbox && spec.approval === approval) {
        return name;
      }
    }
    return undefined;
  }

  /**
   * 覆盖命中后的身份登记（design §12.2 覆盖时的身份写入／装载补扫与升级补登）。
   *
   * 创建时点（phase='create'）：折叠身份（含委派捕获带入的 auto／danger-full-access）
   * 不等于待写名就追加写入，等于则不重复追加；两种都登记跟随表。
   * 补扫时点（phase='sweep'）：折叠身份缺失才补写并登记；在场且等于待写名只登记；
   * 在场但不等于待写名一律不改写、不登记——来源（委派捕获或用户单独设置）在补扫时点
   * 不可分辨，改写会破坏「用户单独改过的不跟随」。此类会话本装载周期内不再入表；
   * 重新装载后补扫按折叠身份与当时待写名重判，相等即重新入表（design §12.2 装载补扫）。
   * 待写名不可解析（custom／目录外名／服务缺席）时不写身份、不进跟随表（需求例外条款），
   * 子会话按宿主既有派生显示。
   * 身份写入失败（append 抛错）不进跟随表——条目基线必须是真实落点，否则下次根事件会把
   * 「写失败留下的旧折叠身份」误判为用户单独设置而永久脱离；失败改登记进待写表，由登记
   * 根的下一次整值事件按「待写登记与重试」处理（需求 H4 失败处理：记审计、不影响接管与
   * 审查本身）。
   * @param {object} session - 委派子会话。
   * @param {{preset?: string, rootId?: string}} decision - 覆盖判定结果。
   * @param {'create' | 'sweep'} phase - 调用时点。
   * @returns {void}
   */
  function registerIdentity(session, decision, phase) {
    const name = decision.preset;
    const childId = typeof session?.id === 'string' ? session.id : undefined;
    if (childId === undefined || decision.rootId === undefined) return;
    if (!resolvableName(name)) return; // 例外条款：不写身份、不进跟随表。
    const folded = foldPresetEvent(session);
    if (phase === 'create') {
      if (folded !== name && !appendIdentity(session, name)) {
        pendingRegister(childId, decision.rootId); // 待写：等登记根的下一次整值事件重试。
        return;
      }
      followRegister(childId, decision.rootId, name);
      return;
    }
    if (folded === undefined) {
      if (!appendIdentity(session, name)) {
        pendingRegister(childId, decision.rootId); // 补扫补写失败同形登记待写。
        return;
      }
      followRegister(childId, decision.rootId, name);
      return;
    }
    if (folded === name) {
      followRegister(childId, decision.rootId, name);
      return;
    }
    // 折叠身份在场且不等于待写名：不改写、不登记（保守选择，design §12.2 装载补扫）。
  }

  /**
   * `session/created` 监听体（也用于装载时补扫，phase 区分时点）。**永不抛**。
   * @param {object} session - 新会话。
   * @param {'create' | 'sweep'} [phase='create'] - 调用时点（装载补扫传 `'sweep'`）。
   * @returns {void}
   */
  function onSessionCreated(session, phase = 'create') {
    try {
      if (!isDelegated(session)) return;
      if ((current()?.mode ?? 'rules') === 'off') {
        // mode=off 期间不追加（design §2.2）：翻成 ask 会留下宿主人工卡而插件请求期跳过，
        // 破坏「off 期间不新增接管」的语义。off 期间创建的委派会话热启用后也不补翻
        // （补扫只在装载边界运行一次，mode 热切换不是装载边界），也不写身份。
        // 审计按子会话现行策略如实陈述——off 前已翻成 ask 的会话实际保留 ask。
        auditSkip(
          typeof session?.id === 'string' ? session.id : '-',
          'mode-off',
          `mode=off 期间不翻子会话策略，${policyNoteOf(session)}`,
        );
        return;
      }
      const trigger = current()?.trigger ?? {};
      if ((trigger.subagents ?? 'review') === 'skip') {
        auditSkip(session?.id ?? '-', 'subagent-skip', 'trigger.subagents=skip，不介入子代理审批');
        return;
      }
      // 覆盖判定先于策略翻写（design §12.2 装载补扫）：已为 ask 的委派会话（升级前已被
      // 覆盖）同样判定根命中，命中后补登身份、策略保持不重复追加；创建时点宿主必钉
      // never，该顺序只为两时点共用同一路径。
      const decision = coverDecision(session, trigger);
      if (!decision.cover) {
        auditSkip(typeof session?.id === 'string' ? session.id : '-', decision.preset ?? '-', decision.reason);
        return;
      }
      if (latestPolicyOf(session) === 'never') {
        session.append('approval/policy', { policy: 'ask' });
      }
      auditCover(typeof session?.id === 'string' ? session.id : '-', 'subagent', decision.reason);
      // 身份写入失败只记审计，不影响上面的策略翻写与接管（需求 H4 失败处理）；
      // 策略与身份相互独立，一个失败不影响另一个。
      registerIdentity(session, decision, phase);
    } catch (error) {
      // 只写审计，不外抛：外抛会回滚宿主的会话挂载。失败前已落位的改写不回撤，失败本身
      // 不追加改写（fail-closed）；文案按子会话现行策略如实陈述，不假定 never。
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'error',
        inject: 'no',
        reason: `子代理覆盖失败（${error instanceof Error ? error.message : String(error)}），${policyNoteOf(session)}`,
      });
    }
  }

  /**
   * 装载补扫：插件晚于会话创建装载（升级/HMR）时，对活表里的可覆盖委派会话补翻并补登
   * 身份（design §12.2 装载补扫与升级补登；保守规则见 registerIdentity 的补扫分支）。
   * @returns {void}
   */
  function sweep() {
    try {
      const list = sessionsOf?.();
      const sessions = typeof list?.list === 'function' ? list.list() : [];
      if (!Array.isArray(sessions)) return;
      for (const session of sessions) onSessionCreated(session, 'sweep');
    } catch (error) {
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'error',
        inject: 'no',
        reason: `子代理覆盖补扫失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /**
   * 跟随传播监听体（design §12.2，宿主 `session/event` 通道）。**永不抛**。
   *
   * 登记根会话上的 `permission/preset`、`sandbox/mode`、`approval/policy` 事件触发重派生
   * 根预设名（服务优先，事件折叠承接），与跟随条目记录的已写名相同则不动作；不同则逐条处理：
   * 1. 子会话已不在活会话表：删条目、审计一次。
   * 2. 子会话折叠身份不等于条目已写名（用户在子会话页面单独改过预设）：删条目、脱离跟随、
   *    不改写、审计一次。已写名承担需求 H4 条款 2「改写前的根预设名」的登记角色——跟随
   *    改写总是同步更新条目，条目即上一次改写的落点名；等值档改写后条目记录等值档名，
   *    恢复判定以此为基线。
   * 3. 仍在跟随：按写入规则改写——新名可在宿主目录解析时写新名；新名为 custom 或不可解析
   *    时改写为与子会话权限设置等值的预设档，无等值档不写、审计一次；改写成功后更新条目
   *    已写名，写入失败保持原基线（下次根事件按原基线重试，不把失败误判为单独设置）。
   *
   * 同一监听还处理待写条目的重试（design §12.2 待写登记与重试，见 `retryPendingWrite`）。
   * 插件对子会话的身份改写同样经 `session/event` 到达，但子会话不是登记根，不触发传播、
   * 无回路；委派多层时各层子会话都以委派链根会话为登记根，根切换一次传播到全部跟随项。
   * @param {object} session - 事件所属会话。
   * @param {object} event - 会话事件。
   * @returns {void}
   */
  function onSessionEvent(session, event) {
    try {
      if (!FOLLOW_EVENT_TYPES.has(event?.type)) return;
      const rootId = typeof session?.id === 'string' ? session.id : undefined;
      if (rootId === undefined) return;
      /** 本根会话下的跟随条目快照（处理中删除不影响本轮流转）。 */
      const entries = [];
      for (const [childId, entry] of follow) {
        if (entry.rootId === rootId) entries.push([childId, entry]);
      }
      /** 本根会话下的待写条目快照（同样按快照流转，重试中的登记变化不影响本轮）。 */
      const pendingEntries = [];
      for (const [childId, entryRootId] of pendingWrites) {
        if (entryRootId === rootId) pendingEntries.push(childId);
      }
      if (entries.length === 0 && pendingEntries.length === 0) return;
      // 重派生根预设名：服务优先（derive 含旋钮折算，能反映切到 custom 等无身份事件的
      // 形态），事件折叠承接（服务缺席时至少跟随 identity 事件）。
      const derived = presetNameOf(permissionPresets, session) ?? foldPresetEvent(session);
      if (derived === undefined) return; // 跟随与待写都按「重派生名不可判定」不动作（待写保持）。
      for (const [childId, entry] of entries) {
        if (entry.name === derived) continue; // 与已写名相同：不动作。
        const child = lookup(childId);
        if (child === undefined) {
          follow.delete(childId);
          audit({
            phase: 'screen',
            action: 'skip',
            source: 'preset',
            inject: 'no',
            reason: `跟随脱离：子会话 ${childId} 已不在活会话表`,
          });
          continue;
        }
        if (foldPresetEvent(child) !== entry.name) {
          follow.delete(childId);
          audit({
            phase: 'screen',
            action: 'skip',
            source: 'preset',
            inject: 'no',
            reason: `跟随脱离：子会话 ${childId} 预设已被单独设置，不再随根会话改写`,
          });
          continue;
        }
        if (resolvableName(derived)) {
          // 写失败保持条目原基线：下次根事件按原基线重试改写，而不是把失败轮误判成
          // 「用户单独设置」而永久脱离（需求 H4 失败处理的跟随侧语义）。
          if (appendIdentity(child, derived)) followRegister(childId, rootId, derived);
          continue;
        }
        const equalName = equalValuePreset(child);
        if (equalName === undefined) {
          audit({
            phase: 'screen',
            action: 'skip',
            source: 'preset',
            inject: 'no',
            reason: `跟随改写未执行：根预设「${derived}」不可解析且子会话 ${childId} 无等值预设档，按宿主派生显示`,
          });
          continue;
        }
        if (appendIdentity(child, equalName)) followRegister(childId, rootId, equalName); // 条目记录等值档名：恢复判定以此为基线。
      }
      // 待写条目的重试（design §12.2 待写登记与重试）：跟随条目处理完后逐条执行。
      for (const childId of pendingEntries) retryPendingWrite(childId, rootId, derived);
    } catch (error) {
      // 只写审计，不外抛：跟随传播异常不影响宿主会话挂载与事件分发（需求 H4 失败处理）。
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'error',
        inject: 'no',
        reason: `跟随传播监听异常（已自接，不影响宿主）：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /**
   * 待写条目的重试（design §12.2 待写登记与重试）：按重派生根预设名与子会话折叠身份
   * 逐条处理，不重新判定触发名单——身份跟随以根会话当前预设为准，与接管判定解耦（同
   * 跟随改写口径）。`ask` 不再追加（覆盖命中时已写），策略翻写与接管不受重试成败影响。
   * 四分支：重派生名不可判定不动作（调用方已拦）；折叠身份已等于重派生名视为已同步、
   * 删待写直接登记跟随；在场且不等于删待写不覆盖写（重试时点与装载补扫同构——在场身份
   * 要么是首次写入失败后残留的委派捕获身份、要么是用户单独设置，来源不可分辨，创建
   * 时点对捕获身份的覆写不适用于此，采用补扫的保守口径）；缺失时按跟随改写的同一规则
   * 写（可解析写重派生名，否则等值档；无等值档审计跳过、保持待写）。
   * @param {string} childId - 子会话 id。
   * @param {string} rootId - 登记根会话 id。
   * @param {string} derived - 重派生的根预设名。
   * @returns {void}
   */
  function retryPendingWrite(childId, rootId, derived) {
    const child = lookup(childId);
    if (child === undefined) {
      pendingWrites.delete(childId);
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'preset',
        inject: 'no',
        reason: `待写脱离：子会话 ${childId} 已不在活会话表`,
      });
      return;
    }
    const folded = foldPresetEvent(child);
    if (folded === derived) {
      // 已同步：删待写、直接登记跟随（已写名＝该名）——与覆盖写入的同值不追加语义一致。
      // 成功行独立落、不入 `sub|{id}|cover` 去重（覆盖时已写过该键，复用会被去重吞掉）。
      pendingWrites.delete(childId);
      followRegister(childId, rootId, derived);
      audit({
        phase: 'screen',
        action: 'review',
        source: 'preset',
        preset: derived,
        inject: 'no',
        reason: `待写重试成功：子会话 ${childId} 折叠身份已等于根预设「${derived}」，登记跟随`,
      });
      return;
    }
    if (folded !== undefined) {
      // 在场且不等于重派生名：不覆盖写、删待写（补扫的保守口径，理由见函数注释）。
      pendingWrites.delete(childId);
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'preset',
        inject: 'no',
        preset: derived,
        reason: `待写脱离：子会话 ${childId} 折叠身份在场且不等于根预设「${derived}」，不改写`,
      });
      return;
    }
    // 折叠身份缺失：按跟随改写的同一规则写。
    const name = resolvableName(derived) ? derived : equalValuePreset(child);
    if (name === undefined) {
      audit({
        phase: 'screen',
        action: 'skip',
        source: 'preset',
        inject: 'no',
        preset: derived,
        reason: `待写重试未执行：根预设「${derived}」不可解析且子会话 ${childId} 无等值预设档，保持待写`,
      });
      return;
    }
    if (appendIdentity(child, name, '待写重试失败（保持待写，等下一次根事件）')) {
      pendingWrites.delete(childId);
      // 条目已写名记本次实际写入名（等值档路径记等值档名），承担「上次成功写入名」基线。
      followRegister(childId, rootId, name);
      audit({
        phase: 'screen',
        action: 'review',
        source: 'preset',
        preset: name,
        inject: 'no',
        reason: `待写重试成功：子会话 ${childId} 身份已写为「${name}」，登记跟随`,
      });
    }
  }

  /**
   * gate 的子代理分支（lib/mode.js 的 `mode()` 首先咨询这里）。
   * @param {object} request - 审批请求。
   * @returns {'auto' | 'off' | undefined} 委派子会话返回判定；其余 `undefined`（走预设分支）。
   */
  function modeOf(request) {
    const session = request?.agent?.session;
    if (!isDelegated(session)) return undefined;
    const trigger = current()?.trigger ?? {};
    if ((trigger.subagents ?? 'review') === 'skip') {
      auditSkip(typeof session?.id === 'string' ? session.id : '-', 'subagent-skip', 'trigger.subagents=skip，不介入子代理审批');
      return 'off';
    }
    const decision = coverDecision(session, trigger);
    if (!decision.cover) {
      auditSkip(typeof session?.id === 'string' ? session.id : '-', decision.preset ?? '-', decision.reason);
      return 'off';
    }
    const key = `sub|${session.id}|mode`;
    if (!written.has(key)) {
      rememberWritten(key);
      audit({
        phase: 'screen',
        action: 'review',
        source: 'preset',
        preset: 'subagent',
        inject: 'no',
        reason: `子代理会话（根预设「${decision.preset}」命中），本次审批由插件接管`,
      });
    }
    return 'auto';
  }

  /**
   * 委派子会话命中的根会话预设名（design §8.2 `preset`：委派子代理按根会话命中名）。
   * @param {object} request - 审批请求。
   * @returns {string | undefined} 非委派会话返回 `undefined`（走主会话分支）；根不可达/不可判定时也 `undefined`。
   */
  function presetOf(request) {
    const session = request?.agent?.session;
    if (!isDelegated(session)) return undefined;
    return coverDecision(session, current()?.trigger ?? {}).preset;
  }

  /**
   * 纯判定入口（design §2.2 状态接口共用覆盖依据）：与 `modeOf` 的判定部分同次序，但
   * 不写审计、不碰去重记忆，供 bridge 状态投影等只读者使用——请求接管与状态接口由此
   * 统一到同一覆盖依据（根预设命中判定）。
   * @param {object} session - 目标会话。
   * @returns {{cover: boolean, preset?: string} | undefined} 委派子会话返回判定结果
   *   （`trigger.subagents=skip` 时 `{cover:false}`、不带 preset——该分支不解析根预设，
   *   与 `modeOf` 判 off 的短路口径对称；preset 仅根预设可判定时在场）；非委派会话
   *   （含分叉／主会话）返回 `undefined`（调用方走自身预设分支）。
   */
  function decisionOf(session) {
    if (!isDelegated(session)) return undefined;
    const trigger = current()?.trigger ?? {};
    if ((trigger.subagents ?? 'review') === 'skip') return { cover: false };
    const { cover, preset } = coverDecision(session, trigger);
    return { cover, ...(preset !== undefined ? { preset } : {}) };
  }

  return { onSessionCreated, sweep, onSessionEvent, modeOf, isDelegated, presetOf, decisionOf };
}
