#!/usr/bin/env node
// 长对话灌水测试：60 轮，验证游标法在真实时序下不空洞、不重复、注入块不膨胀。
//
//   node test/soak.mjs
//
// 与 smoke.mjs 的区别：smoke 验单点边界，这里验连续 60 轮跑下来的不变量。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig } from '../lib/index.js'
import { loadMemory, saveMemory, stats, pendingRange } from '../lib/memory.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r18-soak-'))
const memoryDir = path.join(TMP, 'r18')
const TOTAL_TURNS = 60

function fakeSession() {
  const events = []
  return {
    id: 'soak-session',
    header: { agentPreset: 'r18-roleplay' },
    get seq() { return events.length },
    eventAt(seq) { return events[seq] },
    turn(user, assistant) {
      events.push({ type: 'user/message', data: { content: [{ type: 'text', text: user }], source: { kind: 'user' } } })
      events.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: assistant }], source: { kind: 'model' } } })
    },
  }
}

function engineCtx() {
  const sections = []
  const tools = []
  const listeners = []
  const commands = []
  return {
    sections, tools, listeners, commands,
    systemPrompt: { section: (record) => { sections.push(record); return () => {} } },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    on: (event, handler) => { listeners.push({ event, handler }); return () => {} },
    inject: (_names, cb) => cb({ effect: (fn) => fn(), commands: { register: (def) => { commands.push(def); return () => {} } } }),
    get: () => undefined,
    _sections: sections,
    _tools: tools,
    _listeners: listeners,
  }
}

const ctx = engineCtx()
apply(ctx, { memoryDir, window: 10, batch: 15 })
const preStep = ctx._listeners.find((l) => l.event === 'agent/pre-step').handler
const commit = ctx._tools.find((t) => t.name === 'r18_memory_commit')

const cfg = resolveConfig({ memoryDir, window: 10, batch: 15 })
const session = fakeSession()
const agent = { session }

const injectionSizes = []
const maintenanceHits = []

for (let turn = 1; turn <= TOTAL_TURNS; turn += 1) {
  session.turn(`第${turn}轮：他说了一句很短的话。`, `第${turn}轮：她回了一句更短的话，嗯。`)

  const decision = await preStep(
    { agent, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [{ id: `u${turn}`, role: 'user', content: [{ type: 'text', text: `第${turn}轮` }], source: { kind: 'user' } }] }),
  )
  const injected = decision.messages[0].content[0].text
  injectionSizes.push(injected.length)

  // 不变量 1：基线永远在末尾
  assert.ok(injected.trimEnd().endsWith('不附加说明。'), `第 ${turn} 轮：基线不在末尾`)

  // 不变量 2：当前输入永远是最后一条消息
  assert.equal(decision.messages[decision.messages.length - 1].content[0].text, `第${turn}轮`)

  // 不变量 3：窗口内原文始终可读（轮次足够之后）
  if (turn > 2) {
    assert.ok(injected.includes(`第${turn - 1}轮`), `第 ${turn} 轮：上一轮原文不在注入块里`)
  }

  // 模拟模型看到「记忆维护」就提交该区段
  const maintenance = /未摘要区段：第 (\d+)—(\d+) 轮/u.exec(injected)
  if (maintenance) {
    const from = Number(maintenance[1])
    const to = Number(maintenance[2])
    maintenanceHits.push({ turn, from, to })
    const result = commit.execute({ from, to, summary: `第 ${from}—${to} 轮的事件陈述。`, tags: ['推进'] }, { agent })
    assert.ok(result.text.includes('已写入'), `第 ${turn} 轮：提交失败 ${result.text}`)
  }
}

// ── 收尾核对 ──────────────────────────────────────────────────────────────
const memory = loadMemory(cfg, 'soak-session')
const s = stats(memory, cfg)

console.log(`\n60 轮跑完：`)
console.log(`  摘要 ${s.summaries} 条｜游标 ${s.cursor}｜已结算 ${s.closedTurn} 轮｜原文 ${s.turns} 条`)
console.log(`  记忆维护提示触发了 ${maintenanceHits.length} 次：` + maintenanceHits.map((h) => `${h.from}-${h.to}@turn${h.turn}`).join('、'))
console.log(`  注入块长度：min ${Math.min(...injectionSizes)}｜max ${Math.max(...injectionSizes)}｜末轮 ${injectionSizes.at(-1)}`)

// 不变量 4：摘要区段连续、无重叠、无空洞
const ranges = memory.summaries.map((x) => x.range)
let expectedStart = 1
for (const [from, to] of ranges) {
  assert.equal(from, expectedStart, `摘要区段不连续：期望从 ${expectedStart} 开始，实际 ${from}`)
  assert.ok(to > from, `区段倒挂：${from}-${to}`)
  expectedStart = to + 1
}

// 不变量 5：游标 == 最后一个摘要的终点，且不超过「已结算轮 − 窗口」
assert.equal(s.cursor, expectedStart - 1, '游标与摘要区段不对应')
assert.ok(s.cursor <= s.closedTurn - cfg.window, `游标越界：cursor ${s.cursor} > closed ${s.closedTurn} − W ${cfg.window}`)

// 不变量 6：注入块不随轮次膨胀（有上限）
assert.ok(Math.max(...injectionSizes) < 12000, `注入块膨胀到 ${Math.max(...injectionSizes)} 字`)

// 不变量 7：60 轮收尾时，剩下的是「不足一个周期」的尾巴，还没到摘要点
const range = pendingRange(memory, cfg)
assert.ok(range === null || range.ready === false, `60 轮后出现了已达标却没摘要的区段：${range && `${range.from}-${range.to}`}`)
assert.equal(range === null ? s.cursor : range.from, s.cursor + 1, '窗口与游标之间出现空洞')

console.log('\n✓ 60 轮灌水全部不变量成立：区段连续无空洞、游标不越界、注入块有上限、基线始终在末尾')
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
