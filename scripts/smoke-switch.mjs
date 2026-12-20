// 软切换工具层冒烟：直接测 switch.js 的 toolset 解析与 switchMode 主体。
//
// 回归目标（0.1.11）：宿主 tools.definitions(scope) 返回的是 **ToolDefinition[] 数组**，
// 早期实现按 Map/对象遍历，把 "0","1","2" 当成工具名 —— 于是「目标模式有、当前没有」
// 永远算成空集，自定义预设里新增的工具一条也挂不上（issue: 没法加载自定义预设的新工具）。
// 用法：node scripts/smoke-switch.mjs
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = new URL('../src/host/', import.meta.url).href
const switchMod = await import(`${base}switch.js`)
const snapshot = await import(`${base}snapshot.js`)
const guard = await import(`${base}guard.js`)

const checks = []
const check = (name, ok, detail = '') => checks.push({ name, ok, detail })
const capabilities = {
  seedCreate: true,
  scopedRestrict: true,
  scopedPrompt: true,
  teamSwitch: true,
  attachSession: true,
  notes: [],
}

// ---------------------------------------------------------------- 假宿主工具层
// 按宿主的真实语义建模：
//   · `view(scope)` 的 scope 是 scope key；
//   · 目标模式的 preset 层是一个 key，当前 Agent 自己的层是另一个 key；
//   · Agent 的层链 = [preset, agent]，所以 preset 层的名字「继承可见且可 restrict」，
//     Agent 自己 register 的名字只在 visible 里、**不进 restrictableNames**；
//   · `definitions(scope)` 返回 **数组**（0.2.2 起的真实形状）。
function makeTool(name, extra = {}) {
  return {
    name,
    description: `${name} 工具`,
    output: { schema: { type: 'object' }, render: () => null },
    ...extra,
  }
}

/**
 * @param {{
 *   globalNames?: string[],
 *   presetTools?: any[],
 *   ownTools?: any[],
 *   targetTools?: any[],
 *   whens?: Record<string, any>,
 * }} options
 */
function makeToolLayer(options = {}) {
  const globalNames = options.globalNames ?? ['read', 'write']
  const presetTools = options.presetTools ?? []
  const ownTools = options.ownTools ?? []
  const targetTools = options.targetTools ?? []
  const whens = options.whens ?? {}
  const presetKey = { layer: 'preset' }
  const agentKey = { layer: 'agent' }
  const targetKey = { layer: 'target' }
  const sinks = { restricted: [], registered: [], registerOptions: [], guards: [] }

  const byName = (list) => {
    const map = new Map()
    for (const definition of list) map.set(definition.name, definition)
    return map
  }
  const registrationsOf = (visible) => {
    const registrations = new Map()
    for (const name of visible.keys()) {
      registrations.set(name, whens[name] === undefined ? {} : { when: whens[name] })
    }
    return registrations
  }
  const base = () => new Map(globalNames.map(name => [name, makeTool(name)]))

  function viewOf(scope) {
    if (scope === targetKey) {
      const visible = base()
      for (const [name, definition] of byName(targetTools)) visible.set(name, definition)
      return { visible, registrations: registrationsOf(visible), restrictableNames: new Set(visible.keys()) }
    }
    if (scope === presetKey) {
      const visible = base()
      for (const [name, definition] of byName(presetTools)) visible.set(name, definition)
      return { visible, registrations: registrationsOf(visible), restrictableNames: new Set(visible.keys()) }
    }
    // Agent 自己的作用域：继承 preset 层 + 自己的注册
    const inherited = base()
    for (const [name, definition] of byName(presetTools)) inherited.set(name, definition)
    const own = byName(ownTools)
    for (const name of own.keys()) inherited.delete(name)
    const restrictableNames = new Set(inherited.keys())
    const visible = new Map(inherited)
    for (const [name, definition] of own) visible.set(name, definition)
    return { visible, registrations: registrationsOf(visible), restrictableNames }
  }

  const tools = {
    definitions(scope) {
      return [...viewOf(scope).visible.values()]
    },
    view(scope) {
      return viewOf(scope)
    },
    restrict(filter) {
      const known = viewOf(agentKey).restrictableNames
      const unknown = [...(filter.allow ?? []), ...(filter.deny ?? [])].filter(name => !known.has(name))
      if (unknown.length > 0) {
        throw new Error(`tools.restrict() names unknown global tool "${unknown[0]}"; known global tools: ${[...known].join(', ')}`)
      }
      sinks.restricted.push([...(filter.deny ?? [])])
      return () => {}
    },
    register(definition, registerOptions) {
      sinks.registered.push(definition.name)
      sinks.registerOptions.push(registerOptions)
      return () => {}
    },
    guard(fn) { sinks.guards.push(fn); return () => {} },
    get(name) { return viewOf(agentKey).visible.get(name) },
  }

  return { tools, sinks, presetKey, agentKey, targetKey }
}

// ---------------------------------------------------------------- 假 ctx
function makeCtx(layer, options = {}) {
  const presets = options.presets ?? [
    { id: 'standard', name: 'Standard', description: '标准模式', isDefault: true },
    { id: 'ptc', name: 'PTC', description: 'PTC 模式' },
  ]
  const presetsService = {
    async list() { return presets },
    get defaultId() { return 'standard' },
    presetForSession() { return 'standard' },
    async resolve(id) { return presets.find(row => row.id === id) },
    async acquireScope(id) {
      if (options.acquireFails === true) throw new Error('mock: acquireScope 失败')
      return { key: layer.targetKey, async [Symbol.asyncDispose]() {} }
    },
    async mount() {},
  }
  const services = {}
  const promptHandlers = []
  const agent = {
    id: options.sessionId ?? 'session-aaaa1111',
    ctx: {
      tools: layer.tools,
      effect: (callback) => { const dispose = callback(); return typeof dispose === 'function' ? dispose : () => {} },
      on: (event, handler) => {
        if (options.capturePrompt === true && event === 'system-prompt/assemble') {
          promptHandlers.push(handler)
          return () => { const index = promptHandlers.indexOf(handler); if (index >= 0) promptHandlers.splice(index, 1) }
        }
        return () => {}
      },
      get: (name) => services[name],
    },
  }
  Object.assign(services, {
    tools: layer.tools,
    agentPresets: presetsService,
    agents: { get: () => agent, async create() { return { agent, dispose: async () => {} } } },
    sessionQuery: { async readSession() { throw new Error('mock: no session') } },
    sessionPersistence: {
      async stat(sessionId) {
        return { header: { id: sessionId, origin: 'user', agentPreset: 'standard', createdAt: 1 } }
      },
      async open() { throw new Error('mock: no session') },
    },
    systemPrompt: { section() { return () => {} }, async assemble() { return { sections: [] } } },
    agentTeams: { async setEnabled() {}, isEnabled() { return false } },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionTitle: { get() { return undefined } },
  })
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
    fiber: { entry: { id: 'mode-exchange' } },
    get(name) { return services[name] },
    effect(callback) { const dispose = callback(); return () => { try { dispose?.() } catch { /* ignore */ } } },
    on() { return () => {} },
    ...services,
  }
  return { ctx, agent, promptHandlers }
}

// ---------------------------------------------------------------- 1. 数组契约
{
  const layer = makeToolLayer({
    presetTools: [makeTool('standard_tool')],
    ownTools: [makeTool('read'), makeTool('write')],
    targetTools: [makeTool('ptc_new_tool'), makeTool('ptc_second')],
  })
  const { ctx } = makeCtx(layer, { sessionId: 'session-s1-00000001' })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('toolsetOfMode 认得数组返回：拿到真实工具名',
    desired.names.has('ptc_new_tool') && desired.names.has('ptc_second'),
    [...desired.names].join(','))
  check('toolsetOfMode 不会把下标当成工具名',
    !desired.names.has('0') && !desired.names.has('1'),
    [...desired.names].join(','))
}

// ---------------------------------------------------------------- 2. switchMode 补挂
{
  const layer = makeToolLayer({
    presetTools: [],
    ownTools: [makeTool('read'), makeTool('write')],
    targetTools: [makeTool('ptc_new_tool'), makeTool('ptc_second'), makeTool('read')],
    whens: { ptc_second: () => true },
  })
  const sessionId = 'session-s2-00000002'
  const { ctx } = makeCtx(layer, { sessionId })
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('switchMode 成功', result.ok === true, result.ok ? '' : result.reason)
  const names = layer.sinks.registered
  check('补挂了目标模式的新工具', names.includes('ptc_new_tool') && names.includes('ptc_second'), names.join(','))
  check('不重复挂当前会话已有的 read', !names.includes('read'), names.join(','))
  const idx = names.indexOf('ptc_second')
  check('条件型工具带上了 when', idx >= 0 && typeof layer.sinks.registerOptions[idx]?.when === 'function',
    JSON.stringify(idx >= 0 ? layer.sinks.registerOptions[idx] : null))
  const firstIdx = names.indexOf('ptc_new_tool')
  check('无条件工具不强塞 when',
    firstIdx >= 0 && (layer.sinks.registerOptions[firstIdx] === undefined || layer.sinks.registerOptions[firstIdx].when === undefined),
    JSON.stringify(firstIdx >= 0 ? layer.sinks.registerOptions[firstIdx] : null))
  check('快照记录了 attached',
    Array.isArray(result.snapshot?.attached) && result.snapshot.attached.includes('ptc_new_tool'),
    JSON.stringify(result.snapshot?.attached))
  check('通知里提到新增挂载', result.notice.includes('新增挂载'), result.notice)
  check('guard 表未被写入空 deny', guard.deniedNames(sessionId).length === 0, JSON.stringify(guard.deniedNames(sessionId)))
  check('卸载名单为空（目标模式不缺工具）', layer.sinks.restricted.every(list => list.length === 0),
    JSON.stringify(layer.sinks.restricted))
}

// ---------------------------------------------------------------- 3. 卸载路径（restrict + guard）
{
  // 当前会话在 standard：preset 层有 standard_only；目标模式 ptc 只有 read/write
  const layer = makeToolLayer({
    presetTools: [makeTool('standard_only')],
    ownTools: [makeTool('read'), makeTool('write')],
    targetTools: [makeTool('read'), makeTool('write')],
  })
  const sessionId = 'session-s3-00000003'
  const { ctx } = makeCtx(layer, { sessionId })
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('卸载路径切换成功', result.ok === true, result.ok ? '' : result.reason)
  check('restrict 收到了要卸载的工具名',
    layer.sinks.restricted.length === 1 && layer.sinks.restricted[0].includes('standard_only'),
    JSON.stringify(layer.sinks.restricted))
  check('restrict 的 deny 不含下标',
    layer.sinks.restricted.every(list => list.every(name => !/^\d+$/.test(name))),
    JSON.stringify(layer.sinks.restricted))
  check('guard 兜底表登记了被卸载的工具', guard.deniedNames(sessionId).includes('standard_only'),
    JSON.stringify(guard.deniedNames(sessionId)))
  await switchMod.revertMode(ctx, { sessionId })
  check('回退后 guard 表清空', guard.deniedNames(sessionId).length === 0, JSON.stringify(guard.deniedNames(sessionId)))
}

// ---------------------------------------------------------------- 4. 上一轮补挂的工具不参与下一次 deny
{
  // own 层里有 mounted_by_us（上一轮补挂进来的）；它不在 restrictableNames 里，
  // 若被塞进 deny 会让 restrict() 整体抛 unknown。
  const layer = makeToolLayer({
    presetTools: [],
    ownTools: [makeTool('read'), makeTool('write'), makeTool('mounted_by_us')],
    targetTools: [makeTool('read'), makeTool('write')],
  })
  const sessionId = 'session-s4-00000004'
  const { ctx } = makeCtx(layer, { sessionId })
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('自身注册的工具不会让 restrict 抛错', result.ok === true, result.ok ? '' : result.reason)
  check('跳过项没有进 deny 名单',
    layer.sinks.restricted.every(list => !list.includes('mounted_by_us')),
    JSON.stringify(layer.sinks.restricted))
}

// ---------------------------------------------------------------- 5. 补挂失败要可见
{
  const layer = makeToolLayer({
    presetTools: [],
    ownTools: [makeTool('read'), makeTool('write')],
    targetTools: [makeTool('ptc_private_tool')],
  })
  const originalRegister = layer.tools.register
  layer.tools.register = (definition, options) => {
    if (definition.name === 'ptc_private_tool') throw new Error('缺少该模式私有的 codec 服务')
    return originalRegister(definition, options)
  }
  const sessionId = 'session-s5-00000005'
  const { ctx } = makeCtx(layer, { sessionId })
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('单个工具挂载失败不影响整体切换', result.ok === true, result.ok ? '' : result.reason)
  check('失败名单进快照',
    Array.isArray(result.snapshot?.attachFailed)
      && result.snapshot.attachFailed.length === 1
      && result.snapshot.attachFailed[0].name === 'ptc_private_tool',
    JSON.stringify(result.snapshot?.attachFailed))
  check('失败原因进快照', String(result.snapshot?.attachFailed?.[0]?.reason).includes('codec'),
    JSON.stringify(result.snapshot?.attachFailed?.[0]))
  check('通知告知挂载失败', result.notice.includes('挂载失败'), result.notice)
}

// ---------------------------------------------------------------- 6. 旧宿主（无 view）兼容
{
  const layer = makeToolLayer({
    presetTools: [],
    ownTools: [makeTool('read'), makeTool('write')],
    targetTools: [makeTool('ptc_new_tool')],
  })
  delete layer.tools.view
  const sessionId = 'session-s6-00000006'
  const { ctx } = makeCtx(layer, { sessionId })
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('没有 view() 的宿主也能补挂',
    result.ok === true && layer.sinks.registered.includes('ptc_new_tool'),
    JSON.stringify(layer.sinks.registered))
}

// ---------------------------------------------------------------- 7. 快照落盘往返带 attachFailed
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-me-switch-'))
  try {
    const file = join(dir, 'state', 'switches.json')
    await snapshot.init(file)
    await snapshot.put({
      sessionId: 'session-s7-00000007',
      fromMode: 'standard',
      toMode: 'ptc',
      at: 1,
      denied: ['standard_only'],
      attached: ['ptc_new_tool'],
      attachFailed: [{ name: 'ptc_private_tool', reason: '缺少 codec' }],
      scoped: true,
    })
    const raw = await readFile(file, 'utf8')
    check('attachFailed 写进了 switches.json', raw.includes('ptc_private_tool'), raw.slice(0, 100))
    await snapshot.init(file)
    const back = snapshot.get('session-s7-00000007')
    check('attachFailed 能读回来', back?.attachFailed?.[0]?.name === 'ptc_private_tool', JSON.stringify(back?.attachFailed))
    check('attachFailed 的原因能读回来', back?.attachFailed?.[0]?.reason === '缺少 codec', JSON.stringify(back?.attachFailed?.[0]))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ================================================================ DSH 0.3.0-rc.2 形状的假宿主
// 0.3.0 起 tools.definitions()/tools.view() 已移除，替代面是：
//   · getAll(scope)               → ToolDefinition[]（scope 可以是 preset lease.key，也可以是 agent 对象）
//   · names(scope)                → { restrictable: Set, known: Set }
//       restrictable = 继承层（global + 祖先 preset）的名字，不含本作用域 own register 的
//       known        = restrictable + own 层名字；include 进来的按 Agent 动态注册表
//                      （AgentToolRegistry，如 tool-web 的 web_search/web_fetch）在无作用域
//                      视图里列出名字，但只有对某个 Agent added 过才在 getAll(agent) 里出现。
//   · restrict({ deny })          → 名字里有保留的 run_code 会整体抛错；返回 disposer
//   · register(definition)        → 只收一个参数（旧 when 门控已不存在）；返回 disposer
//   · 没有 view()、没有 when、没有 tools.guard（guard 由插件自己 installGuard 挂上）
function makeModernToolLayer(options = {}) {
  const globalTools = options.globalTools ?? [makeTool('read'), makeTool('write')]
  const presetTools = options.presetTools ?? []
  const targetTools = options.targetTools ?? []
  const dynamic = options.dynamic ?? []
  const targetIncludesDynamic = options.targetIncludesDynamic !== false
  // DSH 0.3.0-rc.3 的 chat 预设用 dsh-tool-registry-native 的 allow 名单裁剪 root：
  // 这里模拟的是 root.getAll(scope) 的结果，不是 layers 本身的可见性（见下方 visible()）。
  const rootAllow = Array.isArray(options.rootAllow) ? new Set(options.rootAllow) : null
  const targetKey = { layer: 'target-0.3.0' }
  const ptcDef = makeTool('run_code')
  const globalMap = new Map(globalTools.map(tool => [tool.name, tool]))
  const presetMap = new Map(presetTools.map(tool => [tool.name, tool]))
  const targetMap = new Map(targetTools.map(tool => [tool.name, tool]))
  const dynamicMap = new Map(dynamic.map(item => [item.name, makeTool(item.name)]))
  const dynamicVisible = new Set(dynamic.filter(item => item.visibleOnAgent !== false).map(item => item.name))
  // 当前 Agent 自己 register 进来的（补挂）工具
  const agentOwn = new Map()
  // 每次 restrict 的一条记录（deny 名字数组）；dispose 时移除
  const restrictions = []
  const sinks = { restricted: [], registered: [], registerOptions: [] }
  let currentIsPtc = options.currentIsPtc === true
  let targetIsPtc = options.targetIsPtc === true
  // ---- 根注册表模型（0.3.0 ToolsService + NativeToolRegistry + PtcToolRegistry）
  // layer 层 = global + preset ± restrict ± own register，再叠加按 Agent 动态可见的注册表。
  const layerList = () => {
    const visible = new Map()
    for (const [name, def] of [...globalMap, ...presetMap]) visible.set(name, def)
    for (const name of dynamicVisible) visible.set(name, dynamicMap.get(name))
    for (const restriction of restrictions) for (const name of restriction.deny) visible.delete(name)
    for (const [name, def] of agentOwn) visible.set(name, def)
    return [...visible.values()]
  }
  const layerGet = name => layerList().find(def => def.name === name)
  const nativeTargetList = () => {
    const listed = [...new Map([...globalMap, ...targetMap]).values()]
    return rootAllow === null ? listed : listed.filter(tool => rootAllow.has(tool.name))
  }
  const makePtcRoot = (bindings) => {
    const root = {
      get(name) { return name === 'run_code' ? ptcDef : undefined },
      getAll() { return [ptcDef] },
      bindings,
      declaredBy(toolStep) { return toolStep?.declarations?.some(d => d === ptcDef || d?.name === 'run_code') === true },
      renderSdk(toolStep) {
        const names = root.bindings(toolStep?.agent).map(def => def.name)
        return 'declare const tools: { ' + names.join('; ') + ' }'
      },
    }
    return root
  }
  // 目标 PTC 根的 bindingEntries 里 include 了目标 preset 作用域的 ToolsService.registrations：
  // 用目标 lease.key 看是目标层的静态工具，用 Agent 看则是 Agent 自己的 layer 层。
  const targetPtcRoot = makePtcRoot(scope => scope === targetKey ? [...globalMap.values(), ...targetMap.values()] : layerList())
  const currentPtcRoot = makePtcRoot(() => layerList())
  const nativeRoot = {
    get(name, scope) { return scope === targetKey ? nativeTargetList().find(def => def.name === name) : layerGet(name) },
    getAll(scope) { return scope === targetKey ? nativeTargetList() : layerList() },
  }
  const registrations = { get: (name) => layerGet(name), getAll: () => layerList() }
  let installedRoot
  const targetRootFor = () => targetIsPtc ? targetPtcRoot : nativeRoot
  const currentRootFor = () => currentIsPtc ? currentPtcRoot : nativeRoot
  const tools = {
    getAll(scope) {
      if (options.getAllThrows === true) throw new Error('mock: no root registry')
      if (options.badReturn === true) return undefined
      if (scope === targetKey) return targetRootFor().getAll(scope)
      if (installedRoot !== undefined) return installedRoot.getAll(scope)
      return currentRootFor().getAll(scope)
    },
    get(name, scope) {
      if (scope === targetKey) return targetRootFor().get(name, scope)
      if (installedRoot !== undefined) return installedRoot.get(name, scope)
      return currentRootFor().get(name, scope)
    },
    selectBaseRoot(scope) {
      if (scope === targetKey) return targetRootFor()
      return installedRoot ?? currentRootFor()
    },
    setRoot(router) {
      if (installedRoot !== undefined) throw new Error('Only one root tool registry may be installed in each scope')
      installedRoot = router
      const remove = router.include?.(registrations)
      return () => { if (typeof remove === 'function') remove(); installedRoot = undefined }
    },
    notifyChange() { sinks.notified = (sinks.notified ?? 0) + 1 },
    // 0.3.0 的 layer 级可见视图：只列 preset/global 层里注册的名字（含被 root allow 挡掉的），
    // 不含 AgentToolRegistry 这类按 Agent 动态提供的名字。rc.3 的 chat 预设里
    // visible(lease.key) 是 read/write/bash/cua，而 getAll(lease.key) 只剩 allow 名单内的工具。
    visible(scope) {
      if (options.visibleThrows === true) throw new Error('mock: visible unavailable')
      if (scope === targetKey) return new Map([...globalMap, ...targetMap])
      const visible = new Map()
      for (const [name, def] of [...globalMap, ...presetMap]) visible.set(name, def)
      for (const restriction of restrictions) for (const name of restriction.deny) visible.delete(name)
      for (const [name, def] of agentOwn) visible.set(name, def)
      return visible
    },
    names(scope) {
      if (scope === targetKey) {
        const restrictable = new Set(globalMap.keys())
        const known = new Set([
          ...restrictable,
          ...targetMap.keys(),
          ...(targetIncludesDynamic ? dynamicMap.keys() : []),
        ])
        return { restrictable, known }
      }
      const restrictable = new Set([...globalMap.keys(), ...presetMap.keys(), ...dynamicMap.keys()])
      const known = new Set([...restrictable, ...agentOwn.keys()])
      return { restrictable, known }
    },
    restrict(filter) {
      if (filter?.allow === undefined && filter?.deny === undefined) throw new Error('tools.restrict() no-op')
      const names = [...(filter?.allow ?? []), ...(filter?.deny ?? [])]
      if (names.includes('run_code')) {
        throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"; restrict the tools programs call instead')
      }
      const restrictable = tools.names(undefined).restrictable
      const unknown = (filter?.allow ?? []).filter(name => !restrictable.has(name))
      if (unknown.length > 0) throw new Error('tools.restrict() names unknown inherited tool "' + unknown[0] + '"')
      const restriction = { deny: [...(filter?.deny ?? [])] }
      restrictions.push(restriction)
      sinks.restricted.push(restriction.deny)
      return () => {
        const index = restrictions.indexOf(restriction)
        if (index >= 0) restrictions.splice(index, 1)
      }
    },
    register(definition, ...rest) {
      if (definition?.name === 'run_code') {
        throw new Error('mock: 不能注册 Host 保留的工具名 run_code')
      }
      if (agentOwn.has(definition.name)) throw new Error('mock: 工具已注册 ' + definition.name)
      sinks.registered.push(definition.name)
      sinks.registerOptions.push(rest[0])
      agentOwn.set(definition.name, definition)
      return () => { agentOwn.delete(definition.name) }
    },
  }
  return {
    tools,
    sinks,
    targetKey,
    agentOwn,
    restrictions,
    nativeRoot,
    targetPtcRoot,
    currentPtcRoot,
    get installedRoot() { return installedRoot },
    // 从当前生效的根看程序内绑定（PTC 模式下 = 目标 PTC 根的 bindings(agent)）。
    effectiveBindings(scope = undefined) {
      const root = installedRoot ?? currentRootFor()
      // mode-exchange 安装的 router 本身不提供 bindings：按它当前委托的根取程序内绑定。
      const bindingRoot = root.mode === 'ptc' ? root.ptcRoot : root.mode === 'original' ? root.originalRoot : root
      return bindingRoot?.bindings ? bindingRoot.bindings(scope).map(def => def.name) : []
    },
    isPtc: (scope) => tools.getAll(scope).some(tool => tool.name === 'run_code'),
    visibleNames: (scope = undefined) => tools.getAll(scope).map(tool => tool.name),
    setTargetIsPtc(value) { targetIsPtc = value === true },
    setCurrentIsPtc(value) { currentIsPtc = value === true },
  }
}

// ---------------------------------------------------------------- 8. 0.3.0：getAll 读出目标 preset 的工具并补挂
{
  const layer = makeModernToolLayer({
    presetTools: [makeTool('standard_only')],
    targetTools: [makeTool('ptc_new_tool'), makeTool('ptc_second')],
  })
  const sessionId = 'session-m8-00000008'
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('0.3.0 getAll：目标工具集可用', desired.available === true, desired.reason)
  check('0.3.0 getAll：读出目标 preset 的新工具',
    desired.names.has('ptc_new_tool') && desired.names.has('ptc_second') && desired.names.has('read'),
    [...desired.names].join(','))
  check('0.3.0 getAll：目标 preset 的 own 工具不被记成 potential',
    desired.potential.size === 0, [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('0.3.0 软切换成功', result.ok === true, result.reason ?? '')
  check('0.3.0 补挂了两个新工具',
    result.ok && JSON.stringify(layer.sinks.registered.slice().sort()) === JSON.stringify(['ptc_new_tool', 'ptc_second']),
    JSON.stringify(layer.sinks.registered))
  check('0.3.0 register 只传定义本身（不再传 when 选项）',
    layer.sinks.registerOptions.length === 2 && layer.sinks.registerOptions.every(item => item === undefined),
    JSON.stringify(layer.sinks.registerOptions))
  check('0.3.0 restrict 真卸载了 standard_only',
    layer.sinks.restricted.length === 1 && layer.sinks.restricted[0].includes('standard_only'),
    JSON.stringify(layer.sinks.restricted))
  check('0.3.0 卸载后 standard_only 不可见、新工具可见',
    !layer.visibleNames().includes('standard_only') && layer.visibleNames().includes('ptc_new_tool')
      && layer.visibleNames().includes('ptc_second'),
    layer.visibleNames().join(','))
  check('0.3.0 没把已补挂的 own 工具再写进 deny',
    result.ok && !result.snapshot.denied.includes('ptc_new_tool') && result.snapshot.attached.length === 2,
    JSON.stringify(result.snapshot?.denied))
  check('0.3.0 guard 兜底表登记 standard_only', guard.deniedNames(sessionId).includes('standard_only'),
    JSON.stringify(guard.deniedNames(sessionId)))
  const back = await switchMod.revertMode(ctx, { sessionId })
  check('0.3.0 回退后恢复 standard_only、新工具消失',
    back.ok === true && layer.visibleNames().includes('standard_only')
      && !layer.visibleNames().includes('ptc_new_tool'),
    layer.visibleNames().join(','))
  check('0.3.0 回退后 guard 表清空', back.ok === true && guard.deniedNames(sessionId).length === 0,
    JSON.stringify(guard.deniedNames(sessionId)))
}

// ---------------------------------------------------------------- 9. 0.3.0：chat 动态枚举 + 按 Agent 动态提供的工具不误 deny
{
  const layer = makeModernToolLayer({
    presetTools: [makeTool('standard_only')],
    targetTools: [],
    dynamic: [{ name: 'web_search' }, { name: 'web_fetch' }],
  })
  const sessionId = 'session-m9-00000009'
  const presets = [
    { id: 'standard', name: 'Standard', description: '标准模式', isDefault: true },
    { id: 'chat', name: '聊天', description: '对话模式', order: 2 },
    { id: 'ptc', name: 'PTC', description: 'PTC 模式' },
  ]
  const { ctx } = makeCtx(layer, { sessionId, presets })
  const state = await switchMod.switchState(ctx, sessionId, {}, capabilities)
  check('chat 预设自然出现在模式列表里（无硬编码）',
    state.modes.some(mode => mode.id === 'chat' && mode.name === '聊天'),
    JSON.stringify(state.modes.map(mode => mode.id)))
  const desired = await switchMod.toolsetOfMode(ctx, 'chat')
  check('chat 工具集可用，静态部分只含 global',
    desired.available === true && desired.names.has('read') && !desired.names.has('web_search'),
    [...desired.names].join(','))
  check('chat 的动态工具记在 potential 里', desired.potential.has('web_search') && desired.potential.has('web_fetch'),
    [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'chat', capabilities })
  check('切到 chat 成功且不降级', result.ok === true && !('warning' in result.snapshot),
    result.reason ?? result.snapshot?.warning ?? '')
  check('切到 chat 不把动态提供的 web 工具误 deny',
    layer.sinks.restricted.every(list => !list.includes('web_search') && !list.includes('web_fetch'))
      && result.ok && !result.snapshot.denied.includes('web_search') && !result.snapshot.denied.includes('web_fetch'),
    JSON.stringify(layer.sinks.restricted))
  check('切到 chat 后 standard_only 被卸载', result.ok && result.snapshot.denied.includes('standard_only')
    && !layer.visibleNames().includes('standard_only'), layer.visibleNames().join(','))
  check('切到 chat 后 web 工具仍可见，也未尝试 register 它们',
    layer.visibleNames().includes('web_search') && layer.visibleNames().includes('web_fetch')
      && !layer.sinks.registered.includes('web_search'),
    layer.visibleNames().join(','))
  check('chat 切换没有 attachFailed 噪声', result.ok && result.snapshot.attachFailed.length === 0
    && result.snapshot.attached.length === 0, JSON.stringify(result.snapshot?.attachFailed))
}

// ---------------------------------------------------------------- 10. chat 的动态工具尚未就绪：如实报告，不假装已挂
{
  const layer = makeModernToolLayer({
    presetTools: [makeTool('fs_read')],
    targetTools: [],
    dynamic: [{ name: 'web_search', visibleOnAgent: false }, { name: 'web_fetch', visibleOnAgent: false }],
  })
  const sessionId = 'session-m10-00000010'
  const { ctx } = makeCtx(layer, { sessionId })
  check('动态工具未就绪时 getAll(agent) 里确实没有 web_*',
    !layer.visibleNames().includes('web_search') && !layer.visibleNames().includes('web_fetch'),
    layer.visibleNames().join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('动态工具未就绪时切换仍成功', result.ok === true, result.reason ?? '')
  const failed = result.ok ? result.snapshot.attachFailed.map(item => item.name).sort() : []
  check('未就绪的动态工具进 attachFailed（不静默、也不 deny）',
    JSON.stringify(failed) === JSON.stringify(['web_fetch', 'web_search']), JSON.stringify(failed))
  check('未就绪时 attached 为空、denied 只有 fs_read',
    result.ok && result.snapshot.attached.length === 0
      && JSON.stringify(result.snapshot.denied) === JSON.stringify(['fs_read']),
    result.ok ? JSON.stringify(result.snapshot) : '')
  check('attachFailed 带的原因指向 /migrate-session 重建',
    result.ok && result.snapshot.attachFailed.every(item => item.reason.includes('/migrate-session')),
    result.ok ? result.snapshot.attachFailed[0]?.reason ?? '' : '')
  check('notice 如实说挂载失败并点名工具',
    result.ok && result.notice.includes('挂载失败') && result.notice.includes('web_search')
      && result.notice.includes('web_fetch'), result.ok ? result.notice : '')
}

// ---------------------------------------------------------------- 11. chat → 静态模式：动态工具不在目标工具集里就不再可用
{
  const layer = makeModernToolLayer({
    presetTools: [],
    targetTools: [makeTool('standard_only'), makeTool('fs_read')],
    dynamic: [{ name: 'web_search' }, { name: 'web_fetch' }],
    // 目标预设不挂 tool-web：它的 known 里也就不含 web_*
    targetIncludesDynamic: false,
  })
  const sessionId = 'session-m11-00000011'
  const { ctx } = makeCtx(layer, { sessionId })
  check('前提：当前会话能看到 web 动态工具',
    layer.visibleNames().includes('web_search') && layer.visibleNames().includes('web_fetch'),
    layer.visibleNames().join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('chat→静态：切成功', result.ok === true, result.reason ?? '')
  check('chat→静态：补挂两个目标工具',
    result.ok && JSON.stringify(result.snapshot.attached.slice().sort()) === JSON.stringify(['fs_read', 'standard_only']),
    result.ok ? JSON.stringify(result.snapshot.attached) : '')
  check('chat→静态：目标不含动态工具则卸载 web_*',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['web_fetch', 'web_search'])
      && !layer.visibleNames().includes('web_search') && !layer.visibleNames().includes('web_fetch'),
    result.ok ? JSON.stringify(result.snapshot.denied) : '')
}

// ---------------------------------------------------------------- 11b. chat → minimal（目标预设不含 web）：dynamic 仍在 known 里但不该被保护
{
  const layer = makeModernToolLayer({
    presetTools: [],
    targetTools: [makeTool('fs_read')],
    dynamic: [{ name: 'web_search' }, { name: 'web_fetch' }],
    targetIncludesDynamic: false,
  })
  const sessionId = 'session-m11b-00000011'
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('目标 known 不含动态名字时 potential 为空', desired.available === true && desired.potential.size === 0,
    [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('chat→不含 web 的静态预设：卸载 web_* 并补挂 fs_read',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['web_fetch', 'web_search'])
      && JSON.stringify(result.snapshot.attached) === JSON.stringify(['fs_read'])
      && !layer.visibleNames().includes('web_search') && !layer.visibleNames().includes('web_fetch'),
    result.ok ? JSON.stringify(result.snapshot) : (result.reason ?? ''))
}

// ---------------------------------------------------------------- 12. native → PTC：切换执行通道路由，不销毁会话
{
  const sessionId = 'session-m12-00000012'
  const layer = makeModernToolLayer({
    presetTools: [makeTool('standard_only')],
    targetTools: [],
    targetIsPtc: true,
  })
  const { ctx, agent, promptHandlers } = makeCtx(layer, { sessionId, capturePrompt: true })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('0.3.0：PTC 目标作用域 getAll 只返回 run_code',
    desired.available === true && desired.names.size === 1 && desired.names.has('run_code'),
    [...desired.names].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('native→PTC 成功并记录执行通道', result.ok === true && result.snapshot.scoped === true,
    result.ok ? JSON.stringify(result.snapshot) : result.reason)
  check('native→PTC：附加 run_code 入口、卸载标准层工具',
    result.ok && JSON.stringify(result.snapshot.attached) === JSON.stringify(['run_code'])
      && JSON.stringify(result.snapshot.denied) === JSON.stringify(['standard_only']),
    result.ok ? JSON.stringify(result.snapshot) : '')
  check('native→PTC：Agent 作用域根只暴露 run_code',
    JSON.stringify(layer.visibleNames(agent)) === JSON.stringify(['run_code'])
      && layer.installedRoot !== undefined && layer.installedRoot !== layer.targetPtcRoot,
    layer.visibleNames(agent).join(','))
  check('native→PTC：程序内绑定为目标 PTC 的 read/write，不含被卸载工具',
    JSON.stringify(layer.effectiveBindings(agent).slice().sort()) === JSON.stringify(['read', 'write']),
    layer.effectiveBindings(agent).join(','))
  check('native→PTC：guard 拦截被卸载工具而不是 run_code',
    JSON.stringify(guard.deniedNames(sessionId)) === JSON.stringify(['standard_only'])
      && guard.deniedNames(sessionId).includes('standard_only'),
    guard.deniedNames(sessionId).join(','))
  check('native→PTC：只 restrict 可卸载的继承层工具', layer.sinks.restricted.length === 1
    && JSON.stringify(layer.sinks.restricted[0]) === JSON.stringify(['standard_only']), JSON.stringify(layer.sinks.restricted))
  const oldAssembly = { sections: [{ name: 'preset.standard', text: 'old standard prompt' }, { name: 'tools', text: 'old tools' }] }
  check('native→PTC：提示词接管已安装', promptHandlers.length === 1, String(promptHandlers.length))
  const assembled = promptHandlers.length === 1
    ? await promptHandlers[0](oldAssembly, { toolStep: { agent, declarations: [layer.targetPtcRoot.get('run_code')] } }, () => Promise.resolve(oldAssembly))
    : oldAssembly
  const assembledText = assembled.sections.map(section => section.text).join('\n')
  check('native→PTC：提示词追加 PTC 入口约束与 SDK 绑定',
    assembled.sections.length === 1 && assembled.sections[0].name === 'mode-exchange.active'
      && assembledText.includes('run_code') && assembledText.includes('only tool you can call directly')
      && assembledText.includes('declare const tools: { read; write }')
      && !assembledText.includes('old standard prompt'),
    assembledText)
  const reverted = await switchMod.revertMode(ctx, { sessionId })
  check('native→PTC→回退：恢复原根与 guard', reverted.ok === true
    && JSON.stringify(layer.visibleNames(agent).slice().sort()) === JSON.stringify(['read', 'standard_only', 'write'])
    && guard.deniedNames(sessionId).length === 0 && promptHandlers.length === 0,
    layer.visibleNames(agent).join(',') + ' guard=' + guard.deniedNames(sessionId).join(',') + ' handlers=' + promptHandlers.length)
}

// ---------------------------------------------------------------- 12b. PTC → native：卸载入口并把绑定工具还原为可直接调用
{
  const sessionId = 'session-m12b-00000012'
  const layer = makeModernToolLayer({
    presetTools: [makeTool('standard_only'), makeTool('ptc_only_tool')],
    targetTools: [makeTool('standard_only')],
    currentIsPtc: true,
  })
  const { ctx, agent, promptHandlers } = makeCtx(layer, { sessionId, capturePrompt: true })
  check('前提：PTC 会话根只有 run_code、程序内绑定含 preset 工具',
    JSON.stringify(layer.visibleNames(agent)) === JSON.stringify(['run_code'])
      && layer.effectiveBindings(agent).includes('ptc_only_tool'), layer.effectiveBindings(agent).join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'standard', capabilities })
  check('PTC→native 成功并记录执行通道', result.ok === true && result.snapshot.scoped === true,
    result.ok ? JSON.stringify(result.snapshot) : result.reason)
  check('PTC→native：guard 拦截 run_code 与被卸载的绑定工具',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['ptc_only_tool', 'run_code'])
      && JSON.stringify(guard.deniedNames(sessionId).slice().sort()) === JSON.stringify(['ptc_only_tool', 'run_code']),
    result.ok ? JSON.stringify(result.snapshot.denied) : '')
  check('PTC→native：Agent 根恢复原生工具、run_code 不再可见',
    JSON.stringify(layer.visibleNames(agent).slice().sort()) === JSON.stringify(['read', 'standard_only', 'write'])
      && layer.effectiveBindings(agent).length === 0,
    layer.visibleNames(agent).join(','))
  check('PTC→native：restrict 只点名 ptc_only_tool，不点名保留入口 run_code',
    layer.sinks.restricted.length === 1 && JSON.stringify(layer.sinks.restricted[0]) === JSON.stringify(['ptc_only_tool']),
    JSON.stringify(layer.sinks.restricted))
  const oldAssembly = { sections: [{ name: 'preset.ptc', text: 'old ptc prompt' }] }
  const assembled = promptHandlers.length === 1
    ? await promptHandlers[0](oldAssembly, { toolStep: undefined }, () => Promise.resolve(oldAssembly))
    : oldAssembly
  const assembledText = assembled.sections.map(section => section.text).join('\n')
  check('PTC→native：提示词不再追加 PTC SDK 约束',
    promptHandlers.length === 1 && !assembledText.includes('only tool you can call directly')
      && !assembledText.includes('declare const tools') && !assembledText.includes('old ptc prompt'),
    assembledText)
  const reverted = await switchMod.revertMode(ctx, { sessionId })
  check('PTC→native→回退：原 PTC 根与程序内绑定全部恢复', reverted.ok === true
    && JSON.stringify(layer.visibleNames(agent)) === JSON.stringify(['run_code'])
    && JSON.stringify(layer.effectiveBindings(agent).slice().sort()) === JSON.stringify(['ptc_only_tool', 'read', 'standard_only', 'write'])
    && guard.deniedNames(sessionId).length === 0 && promptHandlers.length === 0,
    layer.visibleNames(agent).join(',') + ' bindings=' + layer.effectiveBindings(agent).join(',') + ' guard=' + guard.deniedNames(sessionId).join(','))
}

// ---------------------------------------------------------------- 12c. 已有软切换状态再切真实 PTC：旧挂载先还原，再按目标绑定重建
{
  const sessionId = 'session-m12c-00000012'
  const layer = makeModernToolLayer({
    presetTools: [makeTool('standard_only')],
    targetTools: [makeTool('ptc_new_tool')],
  })
  const { ctx, agent, promptHandlers } = makeCtx(layer, { sessionId, capturePrompt: true })
  const first = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('前提：先完成一次普通软切换', first.ok === true, first.reason ?? '')
  const beforeRecord = JSON.stringify(snapshot.get(sessionId))
  layer.setTargetIsPtc(true)
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('先软切换过 → 再切真实 PTC 成功', result.ok === true && result.snapshot.scoped === true,
    result.ok ? JSON.stringify(result.snapshot) : result.reason)
  check('旧快照被新快照替换（不是原样保留旧记录）',
    JSON.stringify(snapshot.get(sessionId)) !== beforeRecord && result.ok && result.snapshot.toMode === 'ptc',
    JSON.stringify(snapshot.get(sessionId)))
  check('PTC 绑定工具 + run_code 都记为新增，标准层工具被卸载',
    result.ok && JSON.stringify(result.snapshot.attached.slice().sort()) === JSON.stringify(['ptc_new_tool', 'run_code'])
      && JSON.stringify(result.snapshot.denied) === JSON.stringify(['standard_only']),
    result.ok ? JSON.stringify(result.snapshot) : '')
  check('真实 PTC 根生效后程序内绑定含 read/write/ptc_new_tool，层里不再残留 standard_only',
    JSON.stringify(layer.visibleNames(agent)) === JSON.stringify(['run_code'])
      && JSON.stringify(layer.effectiveBindings(agent).slice().sort()) === JSON.stringify(['ptc_new_tool', 'read', 'write'])
      && !layer.tools.visible(agent).has('standard_only') && !layer.tools.visible(agent).has('ptc_only_tool'),
    layer.effectiveBindings(agent).join(',') + ' layer=' + [...layer.tools.visible(agent).keys()].join(','))
  check('PTC 新 guard 只拦 standard_only；提示词换成 PTC 且 SDK 含新绑定',
    JSON.stringify(guard.deniedNames(sessionId)) === JSON.stringify(['standard_only']) && promptHandlers.length === 1,
    guard.deniedNames(sessionId).join(',') + ' handlers=' + promptHandlers.length)
  const oldAssembly = { sections: [{ name: 'mode.standard', text: 'standard text' }] }
  const assembled = promptHandlers.length === 1
    ? await promptHandlers[0](oldAssembly, { toolStep: { agent, declarations: [layer.targetPtcRoot.get('run_code')] } }, () => Promise.resolve(oldAssembly))
    : oldAssembly
  const assembledText = assembled.sections.map(section => section.text).join('\n')
  check('PTC SDK 按当前 layer 渲染出 ptc_new_tool',
    assembledText.includes('declare const tools: { read; write; ptc_new_tool }')
      && assembledText.includes('only tool you can call directly'), assembledText)
  const reverted = await switchMod.revertMode(ctx, { sessionId })
  check('回退后回到最初的 native 根（只撤掉本次新挂载）', reverted.ok === true
    && JSON.stringify(layer.visibleNames(agent).slice().sort()) === JSON.stringify(['read', 'standard_only', 'write'])
    && guard.deniedNames(sessionId).length === 0 && promptHandlers.length === 0,
    layer.visibleNames(agent).join(',') + ' guard=' + guard.deniedNames(sessionId).join(','))
}

// ---------------------------------------------------------------- 13. 宿主读不到工具集：降级为只换提示词，绝不误 deny
{
  const sessionId = 'session-m13-00000013'
  const layer = makeModernToolLayer({ getAllThrows: true })
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('getAll 抛错 → 目标工具集 available=false 且带原因',
    desired.available === false && desired.reason.includes('no root registry'), desired.reason)
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('读不到工具集时切换仍 ok（只换提示词）', result.ok === true, result.reason ?? '')
  check('降级快照写入了 warning 且来自读取失败原因',
    result.ok && typeof result.snapshot.warning === 'string' && result.snapshot.warning.includes('no root registry'),
    result.ok ? String(result.snapshot.warning) : '')
  check('降级时不 restrict、不 register',
    layer.sinks.restricted.length === 0 && layer.sinks.registered.length === 0,
    JSON.stringify(layer.sinks))
  check('降级时 denied/attached/attachFailed 为空、scoped=false',
    result.ok && result.snapshot.denied.length === 0 && result.snapshot.attached.length === 0
      && result.snapshot.attachFailed.length === 0 && result.snapshot.scoped === false,
    result.ok ? JSON.stringify(result.snapshot) : '')
  check('降级 notice 讲清工具集没有变更并指向 /migrate-session',
    result.ok && result.notice.includes('工具集没有变更') && result.notice.includes('/migrate-session --mode ptc')
      && result.notice.includes('/switch-mode --revert'),
    result.ok ? result.notice : '')
  check('降级时 guard 表为空（没有误卸载）', guard.deniedNames(sessionId).length === 0,
    JSON.stringify(guard.deniedNames(sessionId)))
  check('降级后可正常回退', (await switchMod.revertMode(ctx, { sessionId })).ok === true)
}

// ---------------------------------------------------------------- 13b. getAll 返回无法识别的形状 → 同样降级
{
  const sessionId = 'session-m13b-00000013'
  const layer = makeModernToolLayer({ badReturn: true })
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('getAll 返回 undefined → available=false 且原因说明格式不可识别',
    desired.available === false && desired.reason.includes('不可识别'), desired.reason)
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('格式不可识别时也只换提示词、不误 deny/register',
    result.ok === true && typeof result.snapshot.warning === 'string'
      && layer.sinks.restricted.length === 0 && layer.sinks.registered.length === 0
      && result.snapshot.denied.length === 0,
    result.ok ? String(result.snapshot.warning) : (result.reason ?? ''))
  await switchMod.revertMode(ctx, { sessionId })
}

// ---------------------------------------------------------------- 13c. 0.3.0 宿主上既不提供 getAll 也不提供 definitions → 降级
{
  const sessionId = 'session-m13c-00000013'
  const layer = makeModernToolLayer({})
  delete layer.tools.getAll
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('没有任何工具枚举接口 → available=false、原因含 getAll/definitions',
    desired.available === false && desired.reason.includes('getAll/definitions'), desired.reason)
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'ptc', capabilities })
  check('没有枚举接口时只换提示词并给 warning',
    result.ok === true && typeof result.snapshot.warning === 'string'
      && result.snapshot.warning.includes('getAll/definitions')
      && layer.sinks.restricted.length === 0 && layer.sinks.registered.length === 0,
    result.ok ? String(result.snapshot.warning) : (result.reason ?? ''))
  await switchMod.revertMode(ctx, { sessionId })
}

// ---------------------------------------------------------------- 13d. 0.3.0 warning 快照落盘往返
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-me-switch-'))
  try {
    const file = join(dir, 'state', 'switches.json')
    await snapshot.init(file)
    await snapshot.put({
      sessionId: 'session-m13d-00000013',
      fromMode: 'standard',
      toMode: 'chat',
      at: 1,
      denied: [],
      attached: [],
      attachFailed: [],
      scoped: false,
      warning: '读取模式「chat」的工具集失败：mock: no root registry',
    })
    const raw = await readFile(file, 'utf8')
    check('warning 写进了 switches.json', raw.includes('no root registry'), raw.slice(0, 120))
    await snapshot.init(file)
    const back = snapshot.get('session-m13d-00000013')
    check('warning 能读回来', back?.warning === '读取模式「chat」的工具集失败：mock: no root registry',
      JSON.stringify(back?.warning))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ================================================================ DSH 0.3.0-rc.3：chat 预设用 root allow 裁剪
// rc.3 的 chat.patch.yml 挂上 @deepseek-ai/dsh-tool-registry-native，allow=[web_search, web_fetch]。
// 它只过滤 root.getAll(scope)，不会从 layers 里删掉继承工具：tools.visible(leaseKey) 仍能读到
// read/write/bash/cua，names(leaseKey).known 也仍含这些名字。旧 collectToolset 把 known 里
// 不在 getAll 的名字全当 potential，于是切到 chat 时这些工具一个也卸不掉。
const rc3Presets = [
  { id: 'standard', name: 'Standard', description: '标准模式', isDefault: true },
  { id: 'chat', name: '聊天', description: '对话模式', order: 2 },
  { id: 'ptc', name: 'PTC', description: 'PTC 模式' },
]

// ---------------------------------------------------------------- 14. rc.3 静态 web 工具 + 受限 root
{
  const layer = makeModernToolLayer({
    globalTools: [makeTool('read'), makeTool('write'), makeTool('bash'), makeTool('cua')],
    presetTools: [makeTool('standard_only')],
    targetTools: [makeTool('web_search'), makeTool('web_fetch')],
    rootAllow: ['web_search', 'web_fetch'],
  })
  const sessionId = 'session-m14-00000014'
  const { ctx } = makeCtx(layer, { sessionId, presets: rc3Presets })
  check('rc.3 mock 前提：getAll(chat) 被 allow 裁剪到只剩 web_search/web_fetch',
    JSON.stringify(layer.tools.getAll(layer.targetKey).map(tool => tool.name).sort()) === JSON.stringify(['web_fetch', 'web_search']),
    layer.tools.getAll(layer.targetKey).map(tool => tool.name).join(','))
  check('rc.3 mock 前提：visible(chat) 仍能读到 layers 里被 allow 挡掉的继承工具',
    ['read', 'write', 'bash', 'cua'].every(name => layer.tools.visible(layer.targetKey).has(name))
      && layer.tools.visible(layer.targetKey).has('web_search'),
    [...layer.tools.visible(layer.targetKey).keys()].join(','))
  const desired = await switchMod.toolsetOfMode(ctx, 'chat')
  check('rc.3 静态受限 root：目标 names 只保留 allow 名单内的工具',
    desired.available === true && JSON.stringify([...desired.names].sort()) === JSON.stringify(['web_fetch', 'web_search']),
    [...desired.names].join(','))
  check('rc.3 静态受限 root：被 allow 挡掉的静态继承工具不再进 potential',
    desired.potential.size === 0, [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'chat', capabilities })
  check('rc.3 静态受限 root：切到 chat 成功且不降级', result.ok === true && !('warning' in result.snapshot),
    result.ok ? String(result.snapshot.warning ?? '') : result.reason)
  check('rc.3 静态受限 root：read/write/bash/cua 和原标准模式工具全部计入 deny',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['bash', 'cua', 'read', 'standard_only', 'write']),
    result.ok ? JSON.stringify(result.snapshot.denied) : '')
  check('rc.3 静态受限 root：补挂 allow 名单内的两个 web 工具',
    result.ok && JSON.stringify(result.snapshot.attached.slice().sort()) === JSON.stringify(['web_fetch', 'web_search'])
      && result.snapshot.attachFailed.length === 0,
    result.ok ? JSON.stringify({ attached: result.snapshot.attached, failed: result.snapshot.attachFailed }) : '')
  check('rc.3 静态受限 root：切换后可见工具只剩 web_search/web_fetch',
    JSON.stringify(layer.visibleNames().slice().sort()) === JSON.stringify(['web_fetch', 'web_search']),
    layer.visibleNames().join(','))
  check('rc.3 静态受限 root：guard 兜底表登记了真实卸载的工具',
    JSON.stringify(guard.deniedNames(sessionId).slice().sort()) === JSON.stringify(['bash', 'cua', 'read', 'standard_only', 'write']),
    JSON.stringify(guard.deniedNames(sessionId)))
  const back = await switchMod.revertMode(ctx, { sessionId })
  check('rc.3 静态受限 root：回退后原工具全部恢复、web 工具移除',
    back.ok === true
      && JSON.stringify(layer.visibleNames().slice().sort()) === JSON.stringify(['bash', 'cua', 'read', 'standard_only', 'write']),
    layer.visibleNames().join(','))
  check('rc.3 静态受限 root：回退后 guard 表清空', back.ok === true && guard.deniedNames(sessionId).length === 0,
    JSON.stringify(guard.deniedNames(sessionId)))
}

// ---------------------------------------------------------------- 15. rc.3 真实形态：chat 只 allow 按 Agent 动态提供的 web 工具
// 对应 .verify/rc3-runtime/harness4.mjs 的真实行为：web 工具在 AgentToolRegistry 里，不是静态层注册；
// getAll(chatLeaseKey)=[]，visible(chatLeaseKey)=[read,write,bash,cua]，known 里还有 web_search/web_fetch。
{
  const layer = makeModernToolLayer({
    globalTools: [makeTool('read'), makeTool('write'), makeTool('bash'), makeTool('cua')],
    presetTools: [makeTool('standard_only')],
    targetTools: [],
    dynamic: [{ name: 'web_search' }, { name: 'web_fetch' }],
    rootAllow: ['web_search', 'web_fetch'],
  })
  const sessionId = 'session-m15-00000015'
  const { ctx } = makeCtx(layer, { sessionId, presets: rc3Presets })
  check('rc.3 动态前提：getAll(chat) 为空、visible(chat) 只有静态继承工具、known 含动态 web 名',
    layer.tools.getAll(layer.targetKey).length === 0
      && JSON.stringify([...layer.tools.visible(layer.targetKey).keys()].sort()) === JSON.stringify(['bash', 'cua', 'read', 'write'])
      && ['web_search', 'web_fetch'].every(name => layer.tools.names(layer.targetKey).known.has(name)),
    JSON.stringify({ listed: layer.tools.getAll(layer.targetKey).map(tool => tool.name), known: [...layer.tools.names(layer.targetKey).known] }))
  const desired = await switchMod.toolsetOfMode(ctx, 'chat')
  check('rc.3 动态 chat：desired.available=true 但静态 names 为空（不误判为读不到工具集）',
    desired.available === true && desired.names.size === 0,
    [...desired.names].join(','))
  check('rc.3 动态 chat：potential 只含按 Agent 动态提供的 web_search/web_fetch',
    JSON.stringify([...desired.potential].sort()) === JSON.stringify(['web_fetch', 'web_search']),
    [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'chat', capabilities })
  check('rc.3 动态 chat：切到 chat 成功且不降级为仅提示词',
    result.ok === true && !('warning' in result.snapshot),
    result.ok ? String(result.snapshot.warning ?? '') : result.reason)
  check('rc.3 动态 chat：静态继承工具与原 standard_only 全部被卸载',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['bash', 'cua', 'read', 'standard_only', 'write']),
    result.ok ? JSON.stringify(result.snapshot.denied) : '')
  check('rc.3 动态 chat：不把动态 web 工具写进 deny/restrict',
    result.ok && !result.snapshot.denied.includes('web_search') && !result.snapshot.denied.includes('web_fetch')
      && layer.sinks.restricted.every(list => !list.includes('web_search') && !list.includes('web_fetch')),
    JSON.stringify(layer.sinks.restricted))
  check('rc.3 动态 chat：web 工具仍可见，也不尝试 register 它们',
    layer.visibleNames().includes('web_search') && layer.visibleNames().includes('web_fetch')
      && layer.sinks.registered.length === 0 && result.ok && result.snapshot.attachFailed.length === 0,
    JSON.stringify({ visible: layer.visibleNames(), registered: layer.sinks.registered }))
  check('rc.3 动态 chat：切换后静态工具已不可见',
    ['read', 'write', 'bash', 'cua', 'standard_only'].every(name => !layer.visibleNames().includes(name)),
    layer.visibleNames().join(','))
  const back = await switchMod.revertMode(ctx, { sessionId })
  check('rc.3 动态 chat：回退后静态工具恢复、web 动态工具仍在',
    back.ok === true && ['read', 'write', 'bash', 'cua', 'standard_only', 'web_search', 'web_fetch'].every(name => layer.visibleNames().includes(name)),
    layer.visibleNames().join(','))
  check('rc.3 动态 chat：回退后 guard 表清空', back.ok === true && guard.deniedNames(sessionId).length === 0,
    JSON.stringify(guard.deniedNames(sessionId)))
}

// ---------------------------------------------------------------- 16. rc.3 动态 chat 工具尚未就绪：静态工具照常收紧，web 工具如实报未挂载
{
  const layer = makeModernToolLayer({
    globalTools: [makeTool('read'), makeTool('write'), makeTool('bash'), makeTool('cua')],
    presetTools: [makeTool('standard_only')],
    targetTools: [],
    dynamic: [{ name: 'web_search', visibleOnAgent: false }, { name: 'web_fetch', visibleOnAgent: false }],
    rootAllow: ['web_search', 'web_fetch'],
  })
  const sessionId = 'session-m16-00000016'
  const { ctx } = makeCtx(layer, { sessionId, presets: rc3Presets })
  const desired = await switchMod.toolsetOfMode(ctx, 'chat')
  check('rc.3 动态未就绪：potential 仍只含 web_search/web_fetch',
    desired.available === true && JSON.stringify([...desired.potential].sort()) === JSON.stringify(['web_fetch', 'web_search']),
    [...desired.potential].join(','))
  const result = await switchMod.switchMode(ctx, { sessionId, modeId: 'chat', capabilities })
  check('rc.3 动态未就绪：切换成功且不降级', result.ok === true && !('warning' in result.snapshot),
    result.ok ? String(result.snapshot.warning ?? '') : result.reason)
  check('rc.3 动态未就绪：静态工具被卸载、web 工具未假装挂载',
    result.ok && JSON.stringify(result.snapshot.denied.slice().sort()) === JSON.stringify(['bash', 'cua', 'read', 'standard_only', 'write'])
      && result.snapshot.attached.length === 0 && layer.sinks.registered.length === 0,
    result.ok ? JSON.stringify({ denied: result.snapshot.denied, attached: result.snapshot.attached }) : '')
  check('rc.3 动态未就绪：attachFailed 诚实列出两个 web 工具',
    result.ok && JSON.stringify(result.snapshot.attachFailed.map(item => item.name).sort()) === JSON.stringify(['web_fetch', 'web_search']),
    result.ok ? JSON.stringify(result.snapshot.attachFailed.map(item => item.name)) : '')
  check('rc.3 动态未就绪：notice 明确说挂载失败并点名 web_search/web_fetch',
    result.ok && result.notice.includes('挂载失败') && result.notice.includes('web_search') && result.notice.includes('web_fetch'),
    result.ok ? result.notice : '')
  check('rc.3 动态未就绪：当前静态工具已不可见',
    ['read', 'write', 'bash', 'cua', 'standard_only'].every(name => !layer.visibleNames().includes(name)),
    layer.visibleNames().join(','))
  await switchMod.revertMode(ctx, { sessionId })
}

// ---------------------------------------------------------------- 17. rc.2 及更老的 0.3.0 宿主没有 visible()：保留旧 potential 逻辑
{
  const layer = makeModernToolLayer({
    targetTools: [makeTool('ptc_new_tool')],
    dynamic: [{ name: 'web_search' }],
  })
  delete layer.tools.visible
  const sessionId = 'session-m17-00000017'
  const { ctx } = makeCtx(layer, { sessionId })
  const desired = await switchMod.toolsetOfMode(ctx, 'ptc')
  check('宿主无 visible()：仍能读出目标工具',
    desired.available === true && desired.names.has('ptc_new_tool') && desired.names.has('read'),
    [...desired.names].join(','))
  check('宿主无 visible()：known 里不在 getAll 的动态名仍进 potential',
    JSON.stringify([...desired.potential]) === JSON.stringify(['web_search']),
    [...desired.potential].join(','))
}

let failed = 0
for (const item of checks) {
  if (!item.ok) failed += 1
  process.stdout.write(`${item.ok ? '  [ok]  ' : '  [FAIL]'} ${item.name}${item.detail ? `  — ${item.detail}` : ''}\n`)
}
process.stdout.write(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${checks.length} 项）\n`)
process.exitCode = failed === 0 ? 0 : 1
