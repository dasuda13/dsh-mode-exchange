/**
 * 运行时模式切换（FR-1 ~ FR-6）。
 *
 * 为什么不能真的改 preset：宿主把「模式」定义为会话启动时凝固的插件组合，
 * `agentPresets.select()` 只对首轮之前的空白会话生效，`recompose()` 要求 blank Agent。
 * 已产生历史消息的会话无法重新装配。因此这里做的是「软切换」，用三条真实生效的通道
 * 把会话在运行期重构成目标模式的行为：
 *
 *   1. 工具层 —— `agent.ctx.tools.restrict({ deny })`：agent 作用域的限制会与
 *      祖先层（preset 层）的注册求交，被 deny 的工具从 schema 声明与 dispatch 两侧
 *      同时消失，而 preset 自己的注册层不受影响。这是「卸载模式专属工具」的真实实现。
 *      `agent.ctx.tools.register(def)` 用于补挂目标模式有、当前没有的工具（真挂载）。
 *   2. 提示词层 —— `agent.ctx.on('system-prompt/assemble', ...)` 是作用域内的
 *      waterfall。它拿到完整装配结果后，把旧模式的 section 整段摘掉、换成目标模式的
 *      说明，这就是「替换对应系统提示词」的真实实现（不是往末尾追加一句话）。
 *   3. 兜底层 —— guard.js 的会话级拒绝表，保证限制即便在某宿主版本上失效也不会越权。
 *
 * 作用域：全部注册都挂在 `agent.ctx` 上，随 Agent 生命周期 unwind，
 * 不会写全局 profile，也不会影响其它会话（FR-3）。
 */
import { createLogger } from './util.js'
import { addDeny, clearDeny, deniedNames } from './guard.js'
import * as snapshot from './snapshot.js'
import { listModes, resolveMode } from './modes.js'
import { isArchived, liveAgent, serviceOf, sessionHeader, sessionTitleOf } from './services.js'

/** 本插件自己注册的 section 名，判断「哪些 section 属于当前模式」时要排除。 */
const OWN_SECTION = 'mode-exchange.active'

/** 宿主为 PTC 程序入口保留的工具名：带它的工具集走的是 PTC 执行通道。 */
const RUN_CODE = 'run_code'

/** @typedef {{ names: Set<string>, definitions: Map<string, any>, whens: Map<string, any>, potential: Set<string>, available: boolean, reason: string }} Toolset */

/** @type {Map<string, { text: string, drop: Set<string> | null, dispose: () => void }>} */
const active = new Map()

/**
 * 判定一个会话是否允许切换模式（FR-5）。
 * @param {any} ctx
 * @param {string} sessionId
 * @returns {Promise<{ ok: true, agent: any } | { ok: false, reason: string }>}
 */
export async function checkSwitchable(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, reason: '没有选中会话。请先在左侧选择一个会话再切换模式。' }
  }
  const header = await sessionHeader(ctx, sessionId)
  if (header === undefined) {
    return { ok: false, reason: `会话 ${sessionId} 不存在或尚未落盘，无法切换模式。` }
  }
  if (isArchived(ctx, sessionId)) {
    return {
      ok: false,
      reason: '该会话已归档（只读）。归档会话不能改变运行期行为；请先取消归档，或改用 /migrate-session 迁移到新会话。',
    }
  }
  if (typeof header.origin === 'string' && header.origin === 'subagent') {
    return { ok: false, reason: '这是子代理会话，模式由父会话决定，不能单独切换。' }
  }
  const agent = liveAgent(ctx, sessionId)
  if (agent === undefined) {
    return {
      ok: false,
      reason: '该会话当前没有活着的 Agent（已结束或未启动），无法改变其运行期行为。'
        + '请先在该会话里发一条消息让它启动，或使用 /migrate-session 以目标模式重建会话。',
    }
  }
  if (typeof agent.ctx?.effect !== 'function') {
    return { ok: false, reason: '该 Agent 没有提供作用域上下文，插件无法在其上注册能力。' }
  }
  return { ok: true, agent }
}

/**
 * 读不到工具集时返回 available=false 的空集，而不是假装「该模式没有工具」：
 * 调用方据此降级为只换提示词，绝不能把当前工具全当成多余的 deny 掉。
 * @param {boolean} [available]
 * @param {string} [reason]
 * @returns {Toolset}
 */
function emptyToolset(available = false, reason = '') {
  return { names: new Set(), definitions: new Map(), whens: new Map(), potential: new Set(), available, reason }
}

/**
 * 读出一个 scope 可见的工具定义列表。
 *
 * DSH 0.3.0 起 `tools.definitions(scope)` / `tools.view(scope)` 已被移除，
 * 替代面是 `tools.getAll(scope)`（返回 ToolDefinition[]）与 `tools.names(scope)`。
 * 优先用 getAll；老宿主仍回落到 definitions。两者都没有时抛错，由调用方降级。
 * @param {any} tools
 * @param {any} scope
 */
function readToolList(tools, scope) {
  if (typeof tools?.getAll === 'function') return tools.getAll(scope)
  if (typeof tools?.definitions === 'function') return tools.definitions(scope)
  throw new Error('当前宿主的 tools 服务没有提供 getAll/definitions，无法枚举工具')
}

/**
 * 把 `tools.definitions(scope)` 的返回值规范化成「名字集合 + 定义表 + 条件表」。
 *
 * 宿主 0.2.2 起 `definitions()` 返回的是 `readonly ToolDefinition[]`（**数组**）。
 * 早期版本可能是 Map 或普通对象，所以三种形状都要接住。数组这一支必须用
 * `definition.name` 取名：若按 `Object.entries` 遍历数组，拿到的是 "0"、"1"、"2"
 * 这种下标，于是「目标模式有、当前没有」永远算成空集 —— 补挂分支一次都不会执行，
 * 自定义预设里新增的工具就永远挂不上（这就是「没法加载自定义预设的新工具」的成因）。
 *
 * @param {any} tools
 * @param {any} scope Agent 或 preset 的 scope key
 * @returns {Toolset}
 */
function collectToolset(tools, scope) {
  const result = emptyToolset()
  const raw = readToolList(tools, scope)
  if (Array.isArray(raw)) {
    for (const definition of raw) {
      const name = definition?.name
      if (typeof name !== 'string' || name.length === 0) continue
      result.names.add(name)
      result.definitions.set(name, definition)
    }
  } else if (raw instanceof Map) {
    for (const [name, definition] of raw.entries()) {
      result.names.add(name)
      result.definitions.set(name, definition)
    }
  } else if (raw !== null && typeof raw === 'object') {
    for (const [name, definition] of Object.entries(raw)) {
      result.names.add(name)
      result.definitions.set(name, definition)
    }
  } else {
    throw new Error('工具列表的返回格式不可识别（既不是数组也不是映射）')
  }
  result.available = true
  // DSH 0.3.0 起有些工具是按 Agent 动态提供的（例如 tool-web 的 web_search / web_fetch：
  // 它以 agent 对象为 key 记可见性，预设的 scope key 不是 Agent，getAll(lease.key) 读不到）。
  // `names(scope).known` 会给出这个作用域「可能提供」的全部名字：own 层的 register 加上
  // 继承层（global/祖先）的名字，其中 include 进来的注册表按无作用域视图列出（含动态工具名）。
  // 没列进 getAll 的 known 名字记到 potential：它们只是此刻没对目标 scope 放开，
  // 不能因此把当前会话里已经可见的同名工具当成多余去 deny。老宿主没有 names → 空集。
  // 但 0.3.0-rc.3 的 chat 预设用 root 的 allow 名单（web_search / web_fetch）做裁剪：
  // 被 allow 挡掉的名字在 layers 里仍然可见（tools.visible(scope) 能读到），只是不进 getAll。
  // 这类名字是目标预设明确不要的静态工具，不能当作 potential 留下来，否则切到 chat 时
  // read / write / bash 等一个都卸不掉。只有 layers 里本来就看不见、仅出现在 known 里的名字
  // 才是可能由 Agent 动态提供的工具；宿主没有 visible() 时退回旧行为。
  let layerVisible = null
  if (typeof tools.visible === 'function') {
    try {
      const view = tools.visible(scope)
      const names = new Set()
      if (view instanceof Map) {
        for (const [key, definition] of view.entries()) {
          const name = typeof key === 'string' ? key : definition?.name
          if (typeof name === 'string' && name.length > 0) names.add(name)
        }
      } else if (Array.isArray(view)) {
        for (const definition of view) {
          if (typeof definition?.name === 'string' && definition.name.length > 0) names.add(definition.name)
        }
      } else if (view !== null && typeof view === 'object') {
        for (const key of Object.keys(view)) if (key.length > 0) names.add(key)
      }
      layerVisible = names
    } catch {
      layerVisible = null
    }
  }
  if (typeof tools.names === 'function') {
    try {
      const known = tools.names(scope)?.known
      if (known instanceof Set || Array.isArray(known)) {
        for (const name of known) {
          if (typeof name === 'string' && name.length > 0 && !result.names.has(name) && !layerVisible?.has(name)) result.potential.add(name)
        }
      }
    } catch {
      // 拿不到 known 就只按可见名判断
    }
  }
  // 注册时要带上 `when`：宿主在 `executable()` 里把「没有 when」当作无条件可见，
  // 条件型工具丢了 when 就会在本会话里变成一直可用。
  // 这个字段只在老宿主的 view(scope) 上有；0.3.0 没有 when 门控，直接跳过。
  if (typeof tools.view === 'function') {
    try {
      const registrations = tools.view(scope)?.registrations
      if (registrations instanceof Map) {
        for (const [name, registration] of registrations.entries()) {
          if (registration?.when !== undefined) result.whens.set(name, registration.when)
        }
      }
    } catch {
      // 取不到条件就退化为无条件注册
    }
  }
  return result
}

/**
 * 求某个模式会拥有的工具集。
 *
 * 用 `agentPresets.acquireScope(modeId)` 拿到该 preset 的装配 scope，
 * 再用 `tools.definitions(scope)` 读出它对模型可见的全部工具。
 *
 * @param {any} ctx
 * @param {string} modeId
 * @returns {Promise<Toolset>}
 */
export async function toolsetOfMode(ctx, modeId) {
  const presets = serviceOf(ctx, 'agentPresets')
  const tools = serviceOf(ctx, 'tools')
  if (typeof presets?.acquireScope !== 'function') {
    return emptyToolset(false, '当前宿主没有提供 agentPresets.acquireScope，无法读取目标模式的工具集')
  }
  if (typeof tools?.getAll !== 'function' && typeof tools?.definitions !== 'function') {
    return emptyToolset(false, '当前宿主的 tools 服务没有提供 getAll/definitions，无法读取目标模式的工具集')
  }
  let lease
  try {
    lease = await presets.acquireScope(modeId)
  } catch (error) {
    return emptyToolset(false, `取得模式「${modeId}」的装配作用域失败：${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return collectToolset(tools, lease.key)
  } catch (error) {
    return emptyToolset(false, `读取模式「${modeId}」的工具集失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    try {
      await lease?.[Symbol.asyncDispose]?.()
    } catch {
      // 释放失败不影响结论
    }
  }
}

/**
 * 求某个 Agent 当前可见的工具集。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Toolset}
 */
function currentToolsetOf(ctx, agent) {
  const tools = serviceOf(ctx, 'tools')
  if (typeof tools?.getAll !== 'function' && typeof tools?.definitions !== 'function') {
    return emptyToolset(false, '当前宿主的 tools 服务没有提供 getAll/definitions，无法读取当前会话的工具集')
  }
  try {
    return collectToolset(tools, agent)
  } catch (error) {
    // 取不到就返回不可用的空集，调用方会退化为「只做提示词切换」
    return emptyToolset(false, `读取当前会话的工具集失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 求某个 Agent 当前可见的工具名集合。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Set<string>}
 */
export function currentToolsOf(ctx, agent) {
  return currentToolsetOf(ctx, agent).names
}

/**
 * 求「这个作用域真的能 restrict 的名字」。
 *
 * 宿主 `tools.names(scope).restrictable`（0.2.x 是 `view(scope).restrictableNames`）
 * 只包含从全局层与祖先层继承来的名字，
 * **不含本作用域自己 register 的**。上一轮补挂进来的工具如果进了 deny 名单，
 * `tools.restrict()` 会整体抛 `names unknown global tool`，一条都限制不上。
 * 取不到名单时返回 null，调用方沿用旧行为。
 *
 * @param {any} tools
 * @param {any} scope
 * @returns {Set<string> | null}
 */
function restrictableOf(tools, scope) {
  if (typeof tools?.names === 'function') {
    try {
      const names = tools.names(scope)?.restrictable
      if (names instanceof Set) return names
    } catch {
      // 落到老宿主的 view 路径
    }
  }
  if (typeof tools?.view === 'function') {
    try {
      const names = tools.view(scope)?.restrictableNames
      return names instanceof Set ? names : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * 生成目标模式的系统提示词 section 文本。
 * @param {string} modeId
 * @param {string} modeName
 * @param {readonly string[]} unavailable 本模式下已被卸载的工具
 * @param {readonly string[]} attached 本模式下额外挂载的工具
 * @param {readonly { name: string, reason: string }[]} [attachFailed] 尝试补挂但失败的工具
 * @param {string} [warning] 未能调整工具集时的原因（此时只替换了提示词）
 * @returns {string}
 */
function buildPrompt(modeId, modeName, unavailable, attached, attachFailed = [], warning = '') {
  const lines = [
    `当前会话已被用户在运行期切换到 「${modeName}」 模式（id: ${modeId}）。`,
    '',
    '该模式下的工作方式：',
    `- 你现在按 ${modeName} 模式的约定工作，不要沿用会话早期其它模式的假设。`,
  ]
  if (unavailable.length > 0) {
    lines.push(`- 以下工具已从本会话的工具集中移除，调用它们会失败：${unavailable.join('、')}。`)
    lines.push('- 需要其中某个能力时，告诉用户用 /switch-mode --revert 回退，或改用 /migrate-session 以该模式重建会话。')
  }
  if (attached.length > 0) {
    lines.push(`- 以下工具为本模式新增挂载：${attached.join('、')}。`)
  }
  if (typeof warning === 'string' && warning.length > 0) {
    lines.push(`- 注意：${warning}。本次只替换了系统提示词，工具集没有变更，不要假定上面列出的工具增减已经生效。`)
    lines.push(`- 需要目标模式的完整工具集时，请提示用户用 /migrate-session --mode ${modeId} 重建会话。`)
  }
  if (Array.isArray(attachFailed) && attachFailed.length > 0) {
    lines.push(`- 以下工具属于本模式，但依赖它自己的私有服务、未能挂到本会话：${attachFailed.map(item => item?.name).filter(Boolean).join('、')}。`)
    lines.push('- 需要这些工具时，请提示用户用 /migrate-session 以该模式重建会话。')
  }
  lines.push('')
  lines.push('这是运行期软切换：底层插件组合没有重新装配，因此若发现行为与预期不符，请以工具集与本文为准，并提示用户可回退。')
  return lines.join('\n')
}

/**
 * 在 agent 作用域内安装提示词替换。
 * @param {any} agent
 * @param {string} sessionId
 * @param {() => string} textOf
 * @returns {{ dispose: () => void, state: { drop: Set<string> | null } }}
 */
function installPromptSwap(agent, sessionId, textOf) {
  const state = { drop: null }
  const dispose = agent.ctx.effect(() => {
    const prompt = serviceOf(agent.ctx, 'systemPrompt')
    if (prompt === undefined || typeof prompt.assemble !== 'function') {
      // 退路：没有 waterfall 通道时，退化为追加一个高序号 section（软切换的弱化形态）
      return undefined
    }
    return agent.ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const result = await next()
      try {
        const mine = {
          name: OWN_SECTION,
          text: textOf(),
          interpolate: false,
        }
        if (state.drop === null) {
          // 第一次装配时把「除本插件之外的所有 section」认定为旧模式的提示词，
          // 记住并整段摘除。这样不需要知道旧模式的 section 命名。
          state.drop = new Set(
            (result.sections ?? [])
              .map(section => section?.name)
              .filter(name => typeof name === 'string' && name !== OWN_SECTION),
          )
        }
        const kept = (result.sections ?? []).filter(section => !state.drop.has(section?.name))
        kept.push(mine)
        return { ...result, sections: kept }
      } catch {
        return result
      }
    })
  }, `mode-exchange.prompt[${sessionId}]`)
  return { dispose, state }
}

/**
 * 执行一次切换。
 *
 * @param {any} ctx
 * @param {{
 *   sessionId: string,
 *   modeId: string,
 *   config: import('../../types/index.d.ts').ModeExchangeConfig,
 *   capabilities: import('../../types/index.d.ts').Capabilities,
 * }} input
 * @returns {Promise<{ ok: true, snapshot: import('../../types/index.d.ts').SwitchSnapshot, notice: string }
 *   | { ok: false, reason: string }>}
 */
export async function switchMode(ctx, input) {
  const logger = createLogger(ctx)
  const { sessionId, modeId, capabilities } = input

  const gate = await checkSwitchable(ctx, sessionId)
  if (!gate.ok) return { ok: false, reason: gate.reason }
  const agent = gate.agent

  const resolved = await resolveMode(ctx, modeId)
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  const target = resolved.mode

  const before = await currentModeOf(ctx, sessionId)

  // 先读工具集、做 PTC 判定，再动任何状态：拒绝时不能把会话上已有的软切换拆掉。
  const desired = await toolsetOfMode(ctx, modeId)
  const pre = currentToolsetOf(ctx, agent)
  const targetIsPtc = desired.available && desired.names.has(RUN_CODE)
  const currentIsPtc = pre.available && pre.names.has(RUN_CODE)
  if (desired.available && pre.available && targetIsPtc !== currentIsPtc) {
    // PTC 模式的可见工具由 PtcToolRegistry 这个 root 给出（只有 run_code），
    // 原生工具藏在程序内的 bindings 里；软切换改不了 root 与程序内绑定。
    const ptcName = targetIsPtc ? target.name : '当前'
    return {
      ok: false,
      reason: `「${ptcName}」模式通过 PTC 程序入口 ${RUN_CODE} 调用工具，工具集由执行通道单独装配；运行期软切换换不了执行通道，无法真正切换。请用 /migrate-session --mode ${target.id} 以目标模式重建会话；本次未改动会话状态。`,
    }
  }

  // 先撤掉同一会话上已有的软切换，保证重复执行是幂等的（不叠加）。
  await revertMemory(sessionId)

  // 撤掉旧内存态后再读一次当前可见工具集（上一次补挂的工具已随 dispose 移除）。
  const live = currentToolsetOf(ctx, agent)
  const present = live.names

  // 为什么要有 warning：宿主读不到工具集、或读到空集时，绝不能把「空」当成
  // 「目标模式没有工具」去 deny 当前所有工具。此时只换提示词并把原因写清楚。
  let warning = ''
  if (targetIsPtc && currentIsPtc) {
    warning = `当前模式与目标模式都经由 PTC 程序入口 ${RUN_CODE} 调用工具，程序内可用的工具绑定由当前装配决定，软切换无法替换，保持不变`
  } else if (!desired.available) {
    warning = desired.reason || '无法读取目标模式的工具集'
  } else if (!live.available) {
    warning = live.reason || '无法读取当前会话的工具集'
  } else if (desired.names.size === 0 && desired.potential.size === 0) {
    warning = `模式「${target.name}」没有列出任何可见工具（可能是预设未暴露工具或作用域不匹配），无法判断与当前工具集的差异，为避免误卸载，不改动工具集`
  }

  /** @type {string[]} */
  const attached = []
  /** @type {string[]} */
  const denied = []
  /** @type {Array<{ name: string, reason: string }>} */
  const attachFailed = []
  /** @type {Array<() => void>} */
  const disposers = []
  let scoped = false

  if (warning === '') {
    // potential 里的名字是目标预设可能提供、但此刻没对它的 scope 列出的动态工具：
    // 当前会话已经可见的这类工具不算「多余」，不能 deny。
    const unavailable = [...present].filter(name => !desired.names.has(name) && !desired.potential.has(name)).sort()
    const missing = [...desired.names].filter(name => !present.has(name)).sort()
    // 目标预设可能提供、但此刻当前会话也没开放的动态工具：定义只在 Agent 自己的视图里，
    // 软切换拿不到定义也没法代为挂载，如实告诉用户而不是假装已经挂上。
    const deferred = [...desired.potential].filter(name => !present.has(name)).sort()
    for (const name of deferred) {
      attachFailed.push({
        name,
        reason: '该工具由目标预设按 Agent 动态提供（如联网工具按模型提供方就绪），软切换拿不到它的定义、无法代为挂载；就绪时由宿主自行放开，需要完整工具集请用 /migrate-session 重建会话',
      })
    }

    const tools = serviceOf(ctx, 'tools')
    // deny 只能点名「继承来的」工具：agent 作用域自己 register 的名字不在
    // restrictable 名单里（0.3.0 是 tools.names(scope).restrictable），混进 deny 会让 restrict() 整体抛错、
    // 一条都限制不上（上一轮补挂的工具就属于这一类）。
    const restrictable = restrictableOf(tools, agent)
    const unloadable = restrictable === null
      ? unavailable
      : unavailable.filter(name => restrictable.has(name))
    const unloadSkipped = restrictable === null
      ? []
      : unavailable.filter(name => !restrictable.has(name))
    if (unloadSkipped.length > 0) {
      logger.debug(`以下工具由本作用域自行注册，无法用 restrict 卸载，跳过：${unloadSkipped.join(', ')}`)
    }

    // ① 卸载：agent 作用域的限制会与 preset 层注册求交。
    if (capabilities.scopedRestrict && unloadable.length > 0) {
      try {
        const dispose = agent.ctx.tools.restrict({ deny: unloadable })
        disposers.push(typeof dispose === 'function' ? dispose : () => {})
        denied.push(...unloadable)
        scoped = true
      } catch (error) {
        logger.warn(`作用域限制失败，退化为会话级 guard：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // ② 挂载：目标模式有、当前没有的工具，用其定义在 agent 作用域补挂。
    //    老宿主（0.2.x）有 when 门控：没有 when 会被当作无条件可见，条件型工具必须带上；
    //    0.3.0 的 register 只收定义本身，没有 when 概念（whens 为空）。
    if (capabilities.scopedRestrict && missing.length > 0) {
      for (const name of missing) {
        const definition = desired.definitions.get(name)
        if (definition === undefined) continue
        const when = desired.whens.get(name)
        try {
          const dispose = when === undefined
            ? agent.ctx.tools.register(definition)
            : agent.ctx.tools.register(definition, { when })
          disposers.push(typeof dispose === 'function' ? dispose : () => {})
          attached.push(name)
          scoped = true
        } catch (error) {
          // 该工具可能依赖目标模式的私有服务，挂不上就记下来、继续挂其余工具
          attachFailed.push({
            name,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }

    // ③ 兜底：作用域限制成功时，把真正卸载掉的清单登记到会话级 guard。
    addDeny(
      sessionId,
      [...denied],
      `工具「%s」在当前模式下已被卸载。当前会话处于软切换后的「${target.name}」模式；`
        + '如需该工具，请用 /switch-mode --revert 回退。',
    )
  }

  // ④ 提示词替换。
  const prompt = installPromptSwap(
    agent,
    sessionId,
    () => buildPrompt(target.id, target.name, denied, attached, attachFailed, warning),
  )
  disposers.push(prompt.dispose)

  const record = {
    sessionId,
    fromMode: before,
    toMode: target.id,
    at: Date.now(),
    denied,
    attached,
    attachFailed,
    scoped,
    ...(warning === '' ? {} : { warning }),
  }
  active.set(sessionId, {
    text: buildPrompt(target.id, target.name, denied, attached, attachFailed, warning),
    drop: prompt.state.drop,
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // 卸载失败不应阻断回退
        }
      }
    },
  })
  await snapshot.put(record)
  logger.info(
    `会话 ${sessionId} 软切换：${before ?? '(未知)'} → ${target.id}`
      + `（deny ${denied.length} / attach ${attached.length} / 挂载失败 ${attachFailed.length} / warning ${warning === '' ? '无' : warning}）`,
  )

  if (warning !== '') {
    const notice = `已把系统提示词切换到「${target.name}」模式，但工具集没有变更：${warning}。`
      + `需要目标模式的完整工具集时，请用 /migrate-session --mode ${target.id} 重建会话。撤销请用 /switch-mode --revert。`
    return { ok: true, snapshot: record, notice }
  }

  const notice = `已切换至「${target.name}」模式，工具集已变更。`
    + (denied.length > 0 ? `已卸载 ${denied.length} 个工具。` : '')
    + (attached.length > 0 ? `已新增挂载 ${attached.length} 个工具。` : '')
    + (attachFailed.length > 0
      ? `有 ${attachFailed.length} 个工具挂载失败：${attachFailed.map(item => item.name).join('、')}。`
      : '')
    + (denied.length === 0 && attached.length === 0 && attachFailed.length === 0
      ? '（该模式与当前工具集一致，仅提示词已调整。）'
      : '')
    + '撤销请用 /switch-mode --revert。'
  return { ok: true, snapshot: record, notice }
}

/**
 * 回退到切换前的模式状态（FR-4）。
 * @param {any} ctx
 * @param {{ sessionId: string }} input
 * @returns {Promise<{ ok: true, restoredMode: string | null, notice: string } | { ok: false, reason: string }>}
 */
export async function revertMode(ctx, input) {
  const { sessionId } = input
  const record = snapshot.get(sessionId)
  if (record === undefined) {
    return { ok: false, reason: '当前会话没有可回退的模式切换记录。' }
  }
  const gate = await checkSwitchable(ctx, sessionId)
  if (!gate.ok) {
    // Agent 已结束：注册随 Agent 一起消失了，只需清台账。
    await revertMemory(sessionId)
    await snapshot.remove(sessionId)
    clearDeny(sessionId)
    return {
      ok: true,
      restoredMode: record.fromMode,
      notice: `该会话的 Agent 已结束，运行期限制随之释放；已清除切换记录（原模式：${record.fromMode ?? '未知'}）。`,
    }
  }
  await revertMemory(sessionId)
  await snapshot.remove(sessionId)
  clearDeny(sessionId)
  const name = record.fromMode ?? '原模式'
  return {
    ok: true,
    restoredMode: record.fromMode,
    notice: `已回退至切换前的状态（${name}）。工具集与系统提示词已恢复。`,
  }
}

/**
 * 撤销内存中的软切换（不碰落盘快照）。
 * @param {string} sessionId
 * @returns {Promise<void>}
 */
async function revertMemory(sessionId) {
  const state = active.get(sessionId)
  if (state === undefined) return
  active.delete(sessionId)
  state.dispose()
}

/**
 * 读会话当前生效的模式。
 * @param {any} ctx
 * @param {string} sessionId
 * @returns {Promise<string | null>}
 */
export async function currentModeOf(ctx, sessionId) {
  try {
    const presets = serviceOf(ctx, 'agentPresets')
    if (typeof presets?.presetForSession === 'function') {
      const header = await sessionHeader(ctx, sessionId)
      const value = presets.presetForSession(header ?? sessionId)
      if (typeof value === 'string' && value.length > 0) return value
    }
  } catch {
    // 退到 header 上的记录
  }
  const header = await sessionHeader(ctx, sessionId)
  if (typeof header?.agentPreset === 'string' && header.agentPreset.length > 0) return header.agentPreset
  return null
}

/**
 * 组装一个会话的切换状态视图（面板与设置页共用，FR-13）。
 * @param {any} ctx
 * @param {string | null} sessionId
 * @param {import('../../types/index.d.ts').ModeExchangeConfig} config
 * @param {import('../../types/index.d.ts').Capabilities} capabilities
 * @returns {Promise<import('../../types/index.d.ts').SwitchState>}
 */
export async function switchState(ctx, sessionId, config, capabilities) {
  const modes = await listModes(ctx)
  if (sessionId === null || sessionId.length === 0) {
    return {
      sessionId: null,
      currentMode: null,
      switchable: false,
      blockedReason: '还没有选中会话。',
      switched: false,
      modes,
      config,
      capabilities,
    }
  }
  const current = await currentModeOf(ctx, sessionId)
  const gate = await checkSwitchable(ctx, sessionId)
  const record = snapshot.get(sessionId)
  return {
    sessionId,
    currentMode: current,
    switchable: gate.ok,
    ...(gate.ok ? {} : { blockedReason: gate.reason }),
    switched: record !== undefined,
    ...(record === undefined ? {} : { snapshot: record }),
    modes,
    config,
    capabilities,
  }
}

/**
 * 插件启动时重建运行期状态（R10：改配置会让 apply 重建，内存态必须从磁盘恢复）。
 *
 * 注意：作用域级注册随 Agent 存活，本插件重建后拿不到旧的 disposer；
 * 因此这里只重建「会话级 guard 表」与「提示词声明」，保证拦截与提示仍然有效。
 * 面板会据 snapshot 显示「已切换（重启后仍生效）」，回退时清表即可恢复。
 *
 * @param {any} ctx
 * @param {import('../../types/index.d.ts').Capabilities} capabilities
 * @returns {Promise<{ restored: number }>}
 */
export async function restore(ctx, capabilities) {
  const logger = createLogger(ctx)
  const records = snapshot.all()
  let restored = 0
  for (const record of records) {
    const gate = await checkSwitchable(ctx, record.sessionId).catch(() => ({ ok: false }))
    if (!gate.ok) continue
    try {
      if (record.denied.length > 0) {
        addDeny(
          record.sessionId,
          deniedNames(record.sessionId).length > 0 ? deniedNames(record.sessionId) : record.denied,
          `工具「%s」在当前模式下已被卸载（插件重启后仍生效）。请用 /switch-mode --revert 回退。`,
        )
      }
      const prompt = installPromptSwap(
        gate.agent,
        record.sessionId,
        () => buildPrompt(record.toMode, record.toMode, record.denied, record.attached, record.attachFailed, record.warning ?? ''),
      )
      active.set(record.sessionId, {
        text: buildPrompt(record.toMode, record.toMode, record.denied, record.attached, record.attachFailed, record.warning ?? ''),
        drop: prompt.state.drop,
        dispose: prompt.dispose,
      })
      restored += 1
    } catch (error) {
      logger.warn(`恢复会话 ${record.sessionId} 的切换状态失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (restored > 0) logger.info(`已恢复 ${restored} 个会话的切换状态`)
  return { restored }
}

/**
 * 仅供诊断：当前处于软切换状态的会话。
 * @returns {readonly string[]}
 */
export function activeSessions() {
  return [...active.keys()]
}

/**
 * 会话标题（迁移报告与确认框用）。
 * @param {any} ctx
 * @param {string} sessionId
 * @returns {Promise<string>}
 */
export async function displayTitle(ctx, sessionId) {
  const title = await sessionTitleOf(ctx, sessionId)
  if (title !== undefined) return title
  return `未命名会话（${String(sessionId).slice(-8)}）`
}
