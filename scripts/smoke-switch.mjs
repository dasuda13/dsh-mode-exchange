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
  const presets = [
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
  const agent = {
    id: options.sessionId ?? 'session-aaaa1111',
    ctx: {
      tools: layer.tools,
      effect: () => () => {},
      on: () => () => {},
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
    systemPrompt: { section() { return () => {} } },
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
  return { ctx, agent }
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

let failed = 0
for (const item of checks) {
  if (!item.ok) failed += 1
  process.stdout.write(`${item.ok ? '  [ok]  ' : '  [FAIL]'} ${item.name}${item.detail ? `  — ${item.detail}` : ''}\n`)
}
process.stdout.write(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${checks.length} 项）\n`)
process.exitCode = failed === 0 ? 0 : 1
