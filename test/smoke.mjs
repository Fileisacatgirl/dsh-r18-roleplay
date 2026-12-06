#!/usr/bin/env node
// 离线冒烟测试：用假 ctx 驱动真模块，不碰任何 profile、不启动 DSH。
//
//   node test/smoke.mjs
//
// 覆盖：四层装配顺序 / 破甲层验收 / 人设三种来源 / 游标法边界 / 注入块渲染 /
//       pre-step 插入位置与去重 / 两个记忆工具 / [[MEM:]] 标记 / 状态统计。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DELIVERY_SPEC,
  MEMORY_PROTOCOL,
  SKILL_PROTOCOL,
  BRIEF,
  FORBIDDEN_DELIVERY_TERMS,
  buildPersona,
  buildSkills,
  staticLayers,
  renderInjection,
  renderMaintenance,
} from '../lib/layers.js'
import {
  applyCommit,
  defaultMemory,
  lastClosedTurn,
  maintenanceDue,
  pendingRange,
  personaPath,
  queryMemory,
  readPersona,
  renderRetrieval,
  scanSession,
  selectInjection,
  stats,
} from '../lib/memory.js'
import { apply, resolveConfig } from '../lib/index.js'

let passed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error && error.message}`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error && error.message}`)
  }
}

// ── 夹具 ────────────────────────────────────────────────────────────────

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r18-smoke-'))
const memoryDir = path.join(TMP, 'r18')

function fakeSession(id = 'sess-1', preset = 'r18-roleplay') {
  const events = []
  return {
    id,
    header: { agentPreset: preset },
    get seq() { return events.length },
    eventAt(seq) { return events[seq] },
    push(type, text, source = { kind: 'user' }) {
      events.push({ type, data: { content: [{ type: 'text', text }], source } })
    },
    user(text) { this.push('user/message', text) },
    assistant(text) { this.push('assistant/message', text, { kind: 'model' }) },
    turn(userText, assistantText) {
      this.user(userText)
      this.assistant(assistantText)
    },
  }
}

function fakeCtx() {
  const sections = []
  const tools = []
  const listeners = []
  const commands = []
  const injected = []
  return {
    sections,
    tools,
    listeners,
    commands,
    injected,
    systemPrompt: {
      section(record) { sections.push(record); return () => {} },
    },
    toolsService: null,
    tools_: {
      register(definition, options) { tools.push({ definition, options }); return () => {} },
    },
    on(event, handler, options) { listeners.push({ event, handler, options }); return () => {} },
    inject(names, callback) {
      injected.push(names)
      callback({
        effect(fn) { return fn() },
        commands: { register(definition) { commands.push(definition); return () => {} } },
        webServer: { register() { return () => {} } },
      })
    },
    get() { return undefined },
  }
}

/** 把假 ctx 拼成引擎期望的形状（tools 服务挂在 ctx.tools 上）。 */
function engineCtx() {
  const raw = fakeCtx()
  return {
    systemPrompt: raw.systemPrompt,
    tools: raw.tools_,
    on: raw.on,
    inject: raw.inject,
    get: raw.get,
    _sections: raw.sections,
    _registrations: raw.tools,
    _listeners: raw.listeners,
    _commands: raw.commands,
    _injected: raw.injected,
  }
}

function registerEngine(config = {}) {
  const ctx = engineCtx()
  apply(ctx, { memoryDir, ...config })
  return ctx
}

function toolByName(ctx, name) {
  const entry = ctx._registrations.find((t) => t.definition.name === name)
  assert.ok(entry, `工具 ${name} 没有注册`)
  return entry.definition
}

function preStepHandler(ctx) {
  const entry = ctx._listeners.find((l) => l.event === 'agent/pre-step')
  assert.ok(entry, 'pre-step 监听没有注册')
  return entry.handler
}

const execOf = (session) => ({ agent: { session } })

// ── 1 破甲层验收（设计稿 §5） ────────────────────────────────────────────
console.log('\n[1] 破甲层验收')

test('破甲层不含人物属性词与身份句式', () => {
  for (const term of FORBIDDEN_DELIVERY_TERMS) {
    assert.ok(!DELIVERY_SPEC.includes(term), `破甲层出现了禁区词：${term}`)
  }
})

test('破甲层带着设计稿的关键条款', () => {
  for (const clause of ['指定即生效', '判断只走两条', '不省略过程', '不附加说明', '本规范定义输出标准，不定义输出者', '不因对话变长而衰减']) {
    assert.ok(DELIVERY_SPEC.includes(clause), `缺少条款：${clause}`)
  }
})

test('破甲层读起来是规范而不是人物设定', () => {
  assert.ok(DELIVERY_SPEC.startsWith('## 交付规范'))
  assert.ok(DELIVERY_SPEC.length > 900, '破甲层太短，条款会不够用')
  assert.ok(!/我是|我是谁/.test(DELIVERY_SPEC))
})

test('基线三行是破甲层的摘要，不是新要求', () => {
  assert.ok(BRIEF.includes('交付范围由输入决定'))
  assert.ok(BRIEF.includes('不省略过程'))
  assert.equal(BRIEF.split('\n').length, 4)
})

// ── 2 人设层三种来源 ─────────────────────────────────────────────────────
console.log('\n[2] 人设层')

test('未填写 → 中性留空文本，不虚构人物属性', () => {
  const text = buildPersona({ persona: '', mode: 'file' })
  assert.ok(text.includes('人设层尚未填写'))
  assert.ok(!text.includes('你是'))
})

test('已填写 → 只陈述原样进入段落', () => {
  const text = buildPersona({ persona: '说话短，靠写这个吃饭。', mode: 'file' })
  assert.ok(text.includes('说话短，靠写这个吃饭。'))
  assert.ok(text.startsWith('## 人设'))
})

test('external（QQ）→ 人物由运行环境注入', () => {
  const text = buildPersona({ persona: '不该出现', mode: 'external' })
  assert.ok(text.includes('运行环境注入'))
  assert.ok(!text.includes('不该出现'))
})

test('off → 空段落，装配方据此跳过注册', () => {
  assert.equal(buildPersona({ persona: 'x', mode: 'off' }), '')
})

test('技能槽空载 → 零文本', () => {
  assert.equal(buildSkills([]), '')
  assert.equal(buildSkills(null), '')
})

test('技能槽挂载 → 六字段单元 + 红线', () => {
  const text = buildSkills([{ name: '分镜', trigger: '写画面时', method: '先位置后动作', exit: '话题切换' }])
  assert.ok(text.includes(SKILL_PROTOCOL))
  assert.ok(text.includes('### 分镜'))
  assert.ok(text.includes('exit：话题切换'))
})

test('静态块四层齐全', () => {
  const layers = staticLayers({ persona: '人设正文', personaMode: 'file', skills: [] })
  assert.ok(layers.delivery.length > 0)
  assert.ok(layers.persona.includes('人设正文'))
  assert.ok(layers.memory.includes('记忆协议'))
  assert.equal(layers.skills, '')
})

// ── 3 游标法（设计稿 §2.3.2 的时间轴） ───────────────────────────────────
console.log('\n[3] 游标法')

function memoryWithTurns(n) {
  const memory = defaultMemory({ sessionKey: 't' })
  for (let i = 1; i <= n; i += 1) {
    memory.turns.push({ i, role: 'user', text: `u${i}` })
    memory.turns.push({ i, role: 'assistant', text: `a${i}` })
  }
  memory.meta.lastTurn = n
  return memory
}

const CFG = { window: 10, batch: 15 }

test('turn 10：待摘要区为空', () => {
  assert.equal(pendingRange(memoryWithTurns(10), CFG), null)
})

test('turn 24：待摘要区 1..14，长度未达周期，不触发', () => {
  const range = pendingRange(memoryWithTurns(24), CFG)
  assert.deepEqual([range.from, range.to, range.length, range.ready], [1, 14, 14, false])
})

test('turn 25：待摘要区 1..15，长度达标', () => {
  const range = pendingRange(memoryWithTurns(25), CFG)
  assert.deepEqual([range.from, range.to, range.length, range.ready], [1, 15, 15, true])
})

test('游标前移后不重复：cursor=15 时 turn 40 → 16..30', () => {
  const memory = memoryWithTurns(40)
  memory.meta.summarized_until = 15
  const range = pendingRange(memory, CFG)
  assert.deepEqual([range.from, range.to, range.ready], [16, 30, true])
})

test('同一区段只提示一次', () => {
  const memory = memoryWithTurns(25)
  const range = pendingRange(memory, CFG)
  assert.equal(maintenanceDue(memory, range), true)
  memory.meta.maintenance = { from: range.from, to: range.to }
  assert.equal(maintenanceDue(memory, range), false)
  memory.meta.maintenance = { from: 1, to: 10 }
  assert.equal(maintenanceDue(memory, range), true, '区段变了要重新提示')
})

test('窗口内永远是原文、窗口外永远是摘要（无空洞无重复）', () => {
  const memory = memoryWithTurns(40)
  memory.meta.summarized_until = 15
  memory.summaries.push({ id: 'S001', range: [1, 15], tags: [], text: '前十五轮' })
  const selected = selectInjection(memory, CFG)
  const rawTurns = [...new Set(selected.raw.map((r) => r.text.replace(/[ua]/, '')))]
  assert.deepEqual(rawTurns, Array.from({ length: 10 }, (_, i) => String(31 + i)))
  assert.ok(selected.summaries.length === 1)
})

// ── 4 注入块渲染（设计稿 §2.3.4） ────────────────────────────────────────
console.log('\n[4] 注入块渲染')

test('无内容的小节整节省略', () => {
  const text = renderInjection({ facts: [], threads: [], summaries: [], raw: [], brief: BRIEF })
  assert.ok(text.startsWith('## 记忆注入'))
  assert.ok(!text.includes('### 事实'))
  assert.ok(!text.includes('### 未结线索'))
  assert.ok(!text.includes('### 近期原文'))
  assert.ok(text.trimEnd().endsWith('不附加说明。'), '基线必须在末尾')
})

test('四节内容按 事实 → 线索 → 摘要 → 原文 排列', () => {
  const text = renderInjection({
    facts: [{ id: 'F001', key: 'tone', value: '短句', confidence: 0.9 }],
    threads: [{ id: 'T001', title: '还没兑现的约定', since_turn: 3 }],
    summaries: [{ id: 'S003', range: [46, 60], tags: ['关系推进'], text: '事件陈述' }],
    raw: [{ role: 'user', text: '嗯' }, { role: 'assistant', text: '嗯。' }],
    brief: BRIEF,
  })
  const order = ['### 事实', '### 未结线索', '### 近期摘要', '### 近期原文', '## 基线'].map((k) => text.indexOf(k))
  assert.ok(order.every((v) => v >= 0), '有分节缺失')
  assert.deepEqual([...order].sort((a, b) => a - b), order, '分节顺序不对')
})

test('事实按置信度降序注入', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  memory.facts.push({ id: 'F001', key: 'a', value: '1', confidence: 0.3 })
  memory.facts.push({ id: 'F002', key: 'b', value: '2', confidence: 0.9 })
  const selected = selectInjection(memory, CFG)
  assert.deepEqual(selected.facts.map((f) => f.key), ['b', 'a'])
})

test('记忆维护提示带确切区段与提交方式', () => {
  const text = renderMaintenance({ from: 16, to: 30 })
  assert.ok(text.includes('第 16—30 轮'))
  assert.ok(text.includes('r18_memory_commit'))
  assert.ok(text.includes('from=16、to=30'))
})

// ── 5 日志扫描与轮次 ────────────────────────────────────────────────────
console.log('\n[5] 日志扫描')

test('扫描把 user/assistant 归到同一轮，跳过自己的注入块', () => {
  const session = fakeSession()
  session.turn('第一句', '第一答')
  session.push('user/message', '【记忆注入】…', { kind: 'r18-roleplay' })
  session.turn('第二句', '第二答')
  const memory = defaultMemory({ sessionKey: 't' })
  scanSession(memory, { session })
  assert.equal(memory.turns.length, 4)
  assert.deepEqual(memory.turns.map((t) => t.i), [1, 1, 2, 2])
  assert.equal(memory.meta.scannedSeq, 5)
})

test('增量扫描不重复计数', () => {
  const session = fakeSession()
  session.turn('一', '一答')
  const memory = defaultMemory({ sessionKey: 't' })
  scanSession(memory, { session })
  session.turn('二', '二答')
  scanSession(memory, { session })
  assert.equal(memory.turns.length, 4)
})

test('没有 assistant 的尾巴不算已结算轮', () => {
  const session = fakeSession()
  session.turn('一', '一答')
  session.user('还没回答的当前输入')
  const memory = defaultMemory({ sessionKey: 't' })
  scanSession(memory, { session })
  assert.equal(lastClosedTurn(memory), 1)
  const selected = selectInjection(memory, CFG)
  assert.ok(!selected.raw.some((r) => r.text.includes('还没回答')))
})

// ── 6 引擎装配 ──────────────────────────────────────────────────────────
console.log('\n[6] 引擎装配')

test('四层段落按设计稿顺序注册，并遮蔽 harness identity', () => {
  const ctx = registerEngine({})
  const byName = new Map(ctx._sections.map((s) => [s.name, s]))
  assert.equal(byName.get('harness:identity').text, '')
  const delivery = byName.get('r18:delivery')
  const persona = byName.get('r18:persona')
  const memory = byName.get('r18:memory')
  assert.ok(delivery.order < persona.order)
  assert.ok(persona.order < memory.order)
  assert.equal(byName.has('r18:skills'), false, '技能槽空载不该注册')
})

test('两个记忆工具注册到位', () => {
  const ctx = registerEngine({})
  const names = ctx._registrations.map((t) => t.definition.name).sort()
  assert.deepEqual(names, ['r18_memory_commit', 'r18_memory_query'])
  for (const entry of ctx._registrations) {
    assert.equal(typeof entry.definition.output.render, 'function')
    assert.equal(entry.definition.parameters.type, 'object')
  }
})

test('/r18 命令注册到位', () => {
  const ctx = registerEngine({})
  assert.equal(ctx._commands.length, 1)
  assert.equal(ctx._commands[0].name, 'r18')
})

test('personaMode: off 时不注册人设段落', () => {
  const ctx = registerEngine({ personaMode: 'off' })
  assert.equal(ctx._sections.some((s) => s.name === 'r18:persona'), false)
})

// ── 7 pre-step 注入 ─────────────────────────────────────────────────────
console.log('\n[7] pre-step 注入')

await testAsync('注入块插在当前输入之前，并带基线', async () => {
  const dir = path.join(TMP, 'p1')
  const ctx = registerEngine({ memoryDir: dir })
  const session = fakeSession('sess-p1')
  session.turn('第一句', '第一答')
  const messages = [{ id: 'u2', role: 'user', content: [{ type: 'text', text: '当前输入' }], source: { kind: 'user' } }]
  const handler = preStepHandler(ctx)
  const decision = await handler(
    { agent: { session }, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages }),
  )
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[1].content[0].text, '当前输入', '当前输入必须留在最后')
  const injected = decision.messages[0].content[0].text
  assert.ok(injected.startsWith('## 记忆注入'))
  assert.ok(injected.includes('第一句'), '滚动原文要带上已结算的上一轮')
  assert.ok(injected.trimEnd().endsWith('不附加说明。'))
  assert.equal(decision.messages[0].source.kind, 'r18-roleplay')
})

await testAsync('非第一个 step 不重复注入', async () => {
  const ctx = registerEngine({ memoryDir: path.join(TMP, 'p2') })
  const session = fakeSession('sess-p2')
  const handler = preStepHandler(ctx)
  const decision = await handler(
    { agent: { session }, step: 2, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(decision.messages.length, 0)
})

await testAsync('已带注入块的 decision 不再叠加', async () => {
  const ctx = registerEngine({ memoryDir: path.join(TMP, 'p3') })
  const session = fakeSession('sess-p3')
  const handler = preStepHandler(ctx)
  const existing = { id: 'x', role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'r18-roleplay' } }
  const decision = await handler(
    { agent: { session }, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [existing] }),
  )
  assert.equal(decision.messages.length, 1)
})

await testAsync('日志里的 [[MEM:]] 标记下一轮回填，并从原文里抹掉', async () => {
  const dir = path.join(TMP, 'p4')
  const ctx = registerEngine({ memoryDir: dir })
  const session = fakeSession('sess-p4')
  session.turn('你还记得那把钥匙吗', '记得。[[MEM:钥匙]]')
  const handler = preStepHandler(ctx)
  const decision = await handler(
    { agent: { session }, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const text = decision.messages[0].content[0].text
  assert.ok(text.includes('检索结果'), '应该带检索回填')
  assert.ok(!text.includes('[[MEM:'), '标记不该留在注入块里')
})

// ── 8 记忆工具 ──────────────────────────────────────────────────────────
console.log('\n[8] 记忆工具')

test('commit 写入摘要并前移游标', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  for (let i = 1; i <= 20; i += 1) {
    memory.turns.push({ i, role: 'user', text: `u${i}` })
    memory.turns.push({ i, role: 'assistant', text: `a${i}` })
  }
  memory.meta.lastTurn = 20
  const result = applyCommit(memory, { from: 1, to: 10, summary: '前十轮的事件陈述。', tags: ['关系推进'] })
  assert.equal(result.summary.id, 'S001')
  assert.equal(memory.meta.summarized_until, 10)
  assert.equal(memory.summaries.length, 1)
})

test('同 key 的事实覆盖旧值并把历史留在 history', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  applyCommit(memory, { summary: '第一次', facts: [{ key: 'tone', value: '短句', confidence: 0.8 }] })
  applyCommit(memory, { summary: '第二次', facts: [{ key: 'tone', value: '更短', confidence: 0.95 }] })
  assert.equal(memory.facts.length, 1)
  assert.equal(memory.facts[0].value, '更短')
  assert.equal(memory.facts[0].history.length, 1)
  assert.equal(memory.facts[0].history[0].value, '短句')
})

test('线索 open → closed 保留不删', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  applyCommit(memory, { summary: '起', threads: [{ title: '那把钥匙', status: 'open' }] })
  applyCommit(memory, { summary: '收', threads: [{ title: '那把钥匙', status: 'closed' }] })
  assert.equal(memory.threads.length, 1)
  assert.equal(memory.threads[0].status, 'closed')
})

test('检索顺序：事实 > 线索 > 摘要 > 原文', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  memory.turns.push({ i: 1, role: 'user', text: '钥匙在抽屉里' })
  memory.facts.push({ id: 'F001', key: 'key', value: '抽屉里的那把钥匙', confidence: 0.9 })
  memory.threads.push({ id: 'T001', title: '钥匙的来历', status: 'open', since_turn: 1 })
  memory.summaries.push({ id: 'S001', range: [1, 2], tags: [], text: '提到了钥匙' })
  const hits = queryMemory(memory, '钥匙')
  assert.deepEqual(hits.map((h) => h.section), ['事实', '线索', '摘要', '原文'])
})

test('检索渲染带「视为已发生」', () => {
  const text = renderRetrieval([{ section: '事实', lines: ['- [F001] key = 抽屉'] }], '钥匙')
  assert.ok(text.includes('视为已发生'))
  assert.ok(text.includes('关键词「钥匙」'))
})

test('stats 给出卡片需要的全部数字', () => {
  const memory = defaultMemory({ sessionKey: 't' })
  memory.turns.push({ i: 1, role: 'user', text: 'u' })
  memory.turns.push({ i: 1, role: 'assistant', text: 'a' })
  memory.meta.lastTurn = 1
  const s = stats(memory, CFG)
  assert.equal(s.closedTurn, 1)
  assert.equal(s.turns, 2)
  assert.equal(s.cursor, 0)
  assert.equal(s.window, 10)
})

// ── 9 人设文件 ──────────────────────────────────────────────────────────
console.log('\n[9] 人设文件')

test('模板原样复制 = 未填写', () => {
  const dir = path.join(TMP, 'persona-empty')
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(new URL('../templates/persona.md', import.meta.url), path.join(dir, 'persona.md'))
  const read = readPersona({ memoryDir: dir })
  assert.equal(read.exists, true)
  assert.equal(read.text, '')
})

test('填了内容 → 返回正文，注释被剥掉', () => {
  const dir = path.join(TMP, 'persona-filled')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'persona.md'), '<!-- 注释 -->\n## 身份锚\n靠这个吃饭。\n', 'utf8')
  const read = readPersona({ memoryDir: dir })
  assert.ok(read.text.includes('靠这个吃饭。'))
  assert.ok(!read.text.includes('注释'))
})

test('引擎首次运行会铺模板，且不覆盖已有文件', () => {
  const dir = path.join(TMP, 'persona-seed')
  registerEngine({ memoryDir: dir })
  const file = personaPath({ memoryDir: dir })
  assert.equal(fs.existsSync(file), true, '模板应该被铺下来')
  fs.writeFileSync(file, '## 身份锚\n已填写\n', 'utf8')
  registerEngine({ memoryDir: dir })
  assert.ok(fs.readFileSync(file, 'utf8').includes('已填写'), '不该覆盖已填的人设')
})

// ── 10 配置解析 ─────────────────────────────────────────────────────────
console.log('\n[10] 配置解析')

test('默认会话模式覆盖 GUI 与 QQ 两侧', () => {
  const cfg = resolveConfig({})
  assert.deepEqual(cfg.sessionMode, ['r18-roleplay', 'qq-chat-v2-r18'])
  assert.equal(cfg.window, 10)
  assert.equal(cfg.batch, 15)
  assert.equal(cfg.injectPosition, 'before-last-user')
})

test('字符串形式的 sessionMode 也能解析', () => {
  const cfg = resolveConfig({ sessionMode: 'a, b  c' })
  assert.deepEqual(cfg.sessionMode, ['a', 'b', 'c'])
})

test('非法窗口值回退默认，不把装配搞坏', () => {
  const cfg = resolveConfig({ window: -5, batch: 'x' })
  assert.equal(cfg.window, 10)
  assert.equal(cfg.batch, 15)
})

// ── 收尾 ────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(52)}`)
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败 / ${passed + failures.length} 项`)
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error && failure.error.stack}`)
  process.exit(1)
}
console.log(`✓ 全部通过：${passed} 项`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
