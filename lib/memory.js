// 记忆层引擎 —— 设计稿 §2.3 的落地：三层结构（L1 滚动原文 / L2 分块摘要 / L3 facts+threads）、
// 游标法（summarized_until）、注入装配、检索、提交。
//
// 两条硬约束写在最前面，后面所有代码都为它们服务：
//   1. 只有**已经滚出窗口**的内容才进摘要 —— 窗口内永远是原文，窗口外永远是摘要，无空洞、无重复。
//   2. 记忆库是纯数据 + 纯函数；读写由调用方负责（引擎里是同步 读→改→写，不留内存长期状态）。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const MEMORY_VERSION = '2.0'

/** 插件在会话日志里写的合成消息用这个 kind 标记，扫描时必须跳过，否则会自我观察。 */
export const PLUGIN_KIND = 'r18-roleplay'

export const DEFAULTS = {
  window: 10,
  batch: 15,
  rawMaxChars: 4500,
  summaryInjectMax: 3,
  factsInjectMax: 40,
  threadsInjectMax: 20,
  firstBatch: 0,
}

const MAX_TURNS = 4000
const MAX_TEXT = 20000

export function resolveMemoryDir(config = {}) {
  if (typeof config.memoryDir === 'string' && config.memoryDir.trim().length > 0) {
    return path.resolve(config.memoryDir.trim())
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'r18')
}

export function memoryPath(config = {}, sessionKey = 'default') {
  const dir = resolveMemoryDir(config)
  const safe = String(sessionKey || 'default').replace(/[^\w.-]/g, '_').slice(0, 120)
  return path.join(dir, 'memory', `${safe}.json`)
}

export function defaultMemory({ sessionKey = 'default', preset = null, now = Date.now() } = {}) {
  return {
    meta: {
      version: MEMORY_VERSION,
      persona_id: '',
      sessionKey,
      preset,
      createdAt: now,
      updatedAt: now,
      scannedSeq: 0,
      summarized_until: 0,
      lastTurn: 0,
      maintenance: null,
      pendingLookup: '',
      lastInjectedTurn: 0,
    },
    turns: [],
    summaries: [],
    facts: [],
    threads: [],
  }
}

/** 读记忆库。文件不存在或损坏时给一份空的默认结构，不抛错（会话还要继续）。 */
export function loadMemory(config = {}, sessionKey = 'default', { preset = null, now = Date.now() } = {}) {
  const base = defaultMemory({ sessionKey, preset, now })
  const file = memoryPath(config, sessionKey)
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return base
  }
  if (!raw || typeof raw !== 'object') return base
  return {
    meta: { ...base.meta, ...(raw.meta && typeof raw.meta === 'object' ? raw.meta : {}) },
    turns: Array.isArray(raw.turns) ? raw.turns : [],
    summaries: Array.isArray(raw.summaries) ? raw.summaries : [],
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    threads: Array.isArray(raw.threads) ? raw.threads : [],
  }
}

/** 原子落盘：先写临时文件再 rename，写一半崩掉不会毁掉旧记忆。 */
export function saveMemory(config = {}, memory) {
  const file = memoryPath(config, memory?.meta?.sessionKey ?? 'default')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    memory.meta.updatedAt = Date.now()
    if (Array.isArray(memory.turns) && memory.turns.length > MAX_TURNS) {
      memory.turns = memory.turns.slice(-MAX_TURNS)
    }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(memory, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (error) {
    try { console.error('[r18-roleplay] 记忆落盘失败:', error && error.message) } catch {}
    return false
  }
}

// ── 会话日志扫描（L1 的来源） ─────────────────────────────────────────────

/** 从一条消息里取纯文本；非文本块（图片、文件）不计入记忆。 */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function readEvent(session, seq) {
  try {
    if (typeof session.eventAt === 'function') return session.eventAt(seq)
  } catch { /* 事件可能已被压缩掉 */ }
  try {
    const list = typeof session.snapshotEvents === 'function' ? session.snapshotEvents(seq, seq + 1) : null
    return Array.isArray(list) && list.length > 0 ? list[0] : null
  } catch {
    return null
  }
}

/**
 * 增量扫描会话日志，把新的对话追加进 turns。
 * 只追加**已结算**的轮：一条 user 之后必须有 assistant，才算这一轮发生完。
 * @returns {number} 新追加的条目数
 */
export function scanSession(memory, { session, now = Date.now() } = {}) {
  if (!memory || !session) return 0
  const end = Number(session.seq)
  if (!Number.isSafeInteger(end)) return 0
  if (!memory.meta) memory.meta = defaultMemory().meta
  let from = Number.isSafeInteger(memory.meta.scannedSeq) ? memory.meta.scannedSeq : 0
  if (from > end) from = 0

  let added = 0
  for (let seq = from; seq < end; seq += 1) {
    const ev = readEvent(session, seq)
    if (!ev || typeof ev.type !== 'string') continue
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue
    const data = ev.data || {}
    const source = data.source || {}
    // 本插件自己写的注入块不算对话。
    if (source && (source.kind === PLUGIN_KIND)) continue
    const text = textOfContent(data.content).trim()
    if (text.length === 0) continue
    const clipped = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text
    if (ev.type === 'user/message') {
      memory.meta.lastTurn = Number(memory.meta.lastTurn || 0) + 1
      memory.turns.push({ i: memory.meta.lastTurn, role: 'user', text: clipped, ts: new Date(now).toISOString() })
    } else {
      const turn = Number(memory.meta.lastTurn || 0)
      if (turn <= 0) continue
      memory.turns.push({ i: turn, role: 'assistant', text: clipped, ts: new Date(now).toISOString() })
    }
    added += 1
  }
  memory.meta.scannedSeq = end
  return added
}

/** 最后一轮「已经有人回」的轮次号；没有则 0。 */
export function lastClosedTurn(memory) {
  const turns = Array.isArray(memory?.turns) ? memory.turns : []
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i] && turns[i].role === 'assistant') return Number(turns[i].i) || 0
  }
  return 0
}

// ── 游标法（设计稿 §2.3.2） ───────────────────────────────────────────────

/**
 * 待摘要区 = [summarized_until + 1, 当前轮 - W]。
 * 长度不足 B 时不触发，避免碎片摘要。
 */
export function pendingRange(memory, { window = DEFAULTS.window, batch = DEFAULTS.batch } = {}) {
  const closed = lastClosedTurn(memory)
  const cursor = Number(memory?.meta?.summarized_until) || 0
  const from = cursor + 1
  const to = closed - window
  if (to < from) return null
  const length = to - from + 1
  return { from, to, length, ready: length >= batch }
}

/** 该区段是否已经提示过模型；同一区段只提示一次，避免每轮催。 */
export function maintenanceDue(memory, range) {
  if (!range || !range.ready) return false
  const pending = memory?.meta?.maintenance
  if (!pending || typeof pending !== 'object') return true
  return Number(pending.to) !== range.to
}

// ── 注入装配（设计稿 §2.3.4） ─────────────────────────────────────────────

/** 取注入用的四节素材：facts 按置信度降序、threads 只取 open、摘要倒序取最近 N 条、原文取窗口内。 */
export function selectInjection(memory, options = {}) {
  const cfg = { ...DEFAULTS, ...options }
  const facts = [...(memory.facts || [])]
    .sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0))
    .slice(0, cfg.factsInjectMax)
  const threads = (memory.threads || [])
    .filter((t) => t && t.status !== 'closed')
    .slice(0, cfg.threadsInjectMax)
  const summaries = [...(memory.summaries || [])].slice(-cfg.summaryInjectMax)

  const closed = lastClosedTurn(memory)
  const from = Math.max(1, closed - cfg.window + 1)
  const windowTurns = (memory.turns || []).filter((t) => t && Number(t.i) >= from && Number(t.i) <= closed)

  // 按轮聚合成「user：… / assistant：…」，再按预算从最旧的开始丢。
  const byTurn = new Map()
  for (const turn of windowTurns) {
    const key = Number(turn.i)
    if (!byTurn.has(key)) byTurn.set(key, [])
    byTurn.get(key).push(turn)
  }
  let raw = []
  for (const [, list] of [...byTurn.entries()].sort((a, b) => a[0] - b[0])) {
    for (const turn of list) raw.push({ role: turn.role, text: turn.text })
  }
  let budget = cfg.rawMaxChars
  const kept = []
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const item = raw[i]
    const size = String(item.text).length
    if (size > budget) {
      if (kept.length === 0) kept.unshift({ role: item.role, text: String(item.text).slice(0, Math.max(0, budget)) + '…' })
      break
    }
    budget -= size
    kept.unshift(item)
  }
  raw = kept

  return { facts, threads, summaries, raw, windowTurns: closed }
}

// ── 检索（设计稿 §2.3.6） ─────────────────────────────────────────────────

function hit(text, keyword) {
  return String(text ?? '').toLowerCase().includes(keyword)
}

/**
 * 检索顺序：facts > threads > summaries > turns。
 * @returns {{section: string, lines: string[]}[]} 命中的分节，供回填时按原样渲染
 */
export function queryMemory(memory, keyword, { limit = 5 } = {}) {
  const kw = String(keyword ?? '').trim().toLowerCase()
  if (kw.length === 0) return []
  const out = []

  const facts = (memory.facts || []).filter((f) => hit(f.key, kw) || hit(f.value, kw)).slice(0, limit)
  if (facts.length > 0) {
    out.push({
      section: '事实',
      lines: facts.map((f) => `- [${f.id}] ${f.key} = ${f.value}${f.confidence != null ? ` (${f.confidence})` : ''}`),
    })
  }
  const threads = (memory.threads || []).filter((t) => hit(t.title, kw) || hit(t.note, kw)).slice(0, limit)
  if (threads.length > 0) {
    out.push({
      section: '线索',
      lines: threads.map((t) => `- [${t.id}] ${t.title}（${t.status || 'open'}，since turn ${t.since_turn ?? '?'}）${t.note ? `｜${t.note}` : ''}`),
    })
  }
  const summaries = (memory.summaries || [])
    .filter((s) => hit(s.text, kw) || (Array.isArray(s.tags) && s.tags.some((tag) => hit(tag, kw))))
    .slice(-limit)
  if (summaries.length > 0) {
    out.push({
      section: '摘要',
      lines: summaries.map((s) => `- [${s.id}][range ${Array.isArray(s.range) ? s.range.join('-') : '?'}] ${s.text}`),
    })
  }
  const turns = (memory.turns || []).filter((t) => hit(t.text, kw)).slice(-limit)
  if (turns.length > 0) {
    out.push({
      section: '原文',
      lines: turns.map((t) => `- [turn ${t.i}] ${t.role === 'assistant' ? 'assistant' : 'user'}：${t.text}`),
    })
  }
  return out
}

/** 把检索结果渲染成回填文本（带「视为已发生」的标注）。 */
export function renderRetrieval(hits, keyword) {
  if (!Array.isArray(hits) || hits.length === 0) return null
  const body = hits.map((hitGroup) => `**${hitGroup.section}**\n${hitGroup.lines.join('\n')}`).join('\n\n')
  return `关键词「${keyword}」的检索结果。以下为检索结果，视为已发生。\n\n${body}`
}

// ── 提交（模型侧写入） ────────────────────────────────────────────────────

function nextId(list, prefix) {
  let max = 0
  for (const item of list) {
    const m = /^[A-Z](\d+)$/.exec(String(item?.id ?? ''))
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`
}

/**
 * 应用一次摘要提交：写摘要、覆盖 facts、upsert threads、前移游标。
 * 任何字段非法都只跳过该字段，不整条丢弃（写完的东西不能因为一个坏字段蒸发）。
 */
export function applyCommit(memory, args = {}, now = Date.now()) {
  const a = args && typeof args === 'object' ? args : {}
  const iso = new Date(now).toISOString()
  const summaryText = String(a.summary ?? '').trim()
  const from = Number.isSafeInteger(Number(a.from)) ? Number(a.from) : null
  const to = Number.isSafeInteger(Number(a.to)) ? Number(a.to) : null
  const result = { summary: null, facts: [], threads: [], cursor: Number(memory.meta.summarized_until) || 0 }

  if (summaryText.length > 0) {
    const range = from != null && to != null ? [from, to] : [Number(memory.meta.summarized_until) + 1, lastClosedTurn(memory)]
    const summary = {
      id: nextId(memory.summaries, 'S'),
      range,
      ts: iso,
      tags: Array.isArray(a.tags) ? a.tags.map(String).slice(0, 8) : [],
      text: summaryText,
    }
    memory.summaries.push(summary)
    result.summary = summary
    if (to != null && to > result.cursor) {
      memory.meta.summarized_until = to
      result.cursor = to
    }
  }

  if (Array.isArray(a.facts)) {
    for (const input of a.facts.slice(0, 24)) {
      const key = String(input?.key ?? '').trim()
      const value = String(input?.value ?? '').trim()
      if (key.length === 0 || value.length === 0) continue
      const confidence = Number.isFinite(Number(input?.confidence)) ? Number(input.confidence) : 0.9
      const existing = memory.facts.find((f) => f.key === key)
      if (existing) {
        if (!Array.isArray(existing.history)) existing.history = []
        existing.history.push({ value: existing.value, ts: existing.ts })
        existing.value = value
        existing.confidence = confidence
        existing.ts = iso
        if (a.summary) existing.source = result.summary?.id ?? existing.source
        result.facts.push(existing)
      } else {
        const fact = {
          id: nextId(memory.facts, 'F'),
          key,
          value,
          confidence,
          source: result.summary?.id ?? '',
          history: [],
          ts: iso,
        }
        memory.facts.push(fact)
        result.facts.push(fact)
      }
    }
  }

  if (Array.isArray(a.threads)) {
    for (const input of a.threads.slice(0, 24)) {
      const title = String(input?.title ?? '').trim()
      if (title.length === 0) continue
      const status = input?.status === 'closed' ? 'closed' : 'open'
      const existing = memory.threads.find((t) => t.title === title)
      if (existing) {
        existing.status = status
        if (input.note !== undefined) existing.note = String(input.note)
        existing.ts = iso
        result.threads.push(existing)
      } else {
        const thread = {
          id: nextId(memory.threads, 'T'),
          title,
          status,
          since_turn: Number.isSafeInteger(Number(input?.since_turn)) ? Number(input.since_turn) : lastClosedTurn(memory),
          note: String(input?.note ?? ''),
          ts: iso,
        }
        memory.threads.push(thread)
        result.threads.push(thread)
      }
    }
  }

  if (Array.isArray(a.closeThreads)) {
    for (const ref of a.closeThreads.slice(0, 24)) {
      const key = String(ref ?? '').trim()
      const thread = memory.threads.find((t) => t.id === key || t.title === key)
      if (thread) {
        thread.status = 'closed'
        thread.ts = iso
        result.threads.push(thread)
      }
    }
  }

  return result
}

// ── 统计（卡片与 /r18 status 共用） ───────────────────────────────────────

export function stats(memory, options = {}) {
  const cfg = { ...DEFAULTS, ...options }
  const range = pendingRange(memory, cfg)
  return {
    turns: Array.isArray(memory.turns) ? memory.turns.length : 0,
    lastTurn: Number(memory.meta?.lastTurn) || 0,
    closedTurn: lastClosedTurn(memory),
    cursor: Number(memory.meta?.summarized_until) || 0,
    summaries: Array.isArray(memory.summaries) ? memory.summaries.length : 0,
    facts: Array.isArray(memory.facts) ? memory.facts.length : 0,
    openThreads: (memory.threads || []).filter((t) => t && t.status !== 'closed').length,
    closedThreads: (memory.threads || []).filter((t) => t && t.status === 'closed').length,
    pending: range,
    window: cfg.window,
    batch: cfg.batch,
  }
}

/** 人设文件路径；personaMode=file 时引擎从这里取人设层。 */
export function personaPath(config = {}) {
  if (typeof config.personaFile === 'string' && config.personaFile.trim().length > 0) {
    return path.resolve(config.personaFile.trim())
  }
  return path.join(resolveMemoryDir(config), 'persona.md')
}

/**
 * 读人设文件。
 *
 * 「填写过」的判定：去掉 HTML 注释、标题行、空行与 {{占位}} 之后还剩实质内容。
 * 于是「把模板原样复制过去但没填」= 未填写，人设层走中性的留空文本，而不是把
 * 一堆占位符喂给模型。填了内容之后返回整份文件（保留标题结构），只去掉注释。
 */
export function readPersona(config = {}) {
  const file = personaPath(config)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { text: '', file, exists: false }
  }
  const stripped = text.replace(/<!--[\s\S]*?-->/g, '')
  const meaningful = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^#{1,6}\s/.test(line))
    .filter((line) => !/^[-*]?\s*\{\{.*\}\}$/.test(line))
  return { text: meaningful.length > 0 ? stripped.trim() : '', file, exists: true }
}
