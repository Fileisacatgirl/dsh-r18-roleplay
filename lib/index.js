// dsh-r18-roleplay —— 会话模式引擎（Host 半 · preset 作用域）
//
// 挂在 preset 里，不挂在全局：所以四层提示词只对这个模式的会话生效，工具也只在这里可见，
// 不需要在运行时四处比对 agentPreset（少一层门禁就少一处「改了没生效」）。
//
// 装配（设计稿 §3.3）：
//   静态块 —— 破甲 / 人设 / 记忆协议 / 技能槽，装配时注册成 systemPrompt 段落，一次；
//   动态块 —— 记忆注入 + 基线三行，每轮第一个 step 生成，插在**当前输入之前**（§1.4）。
//
// 为什么静态块用 systemPrompt.section 而不是 dsh-persona 的 prefix：
//   prefix 只有一段、顺序固定在人设槽（order 0），塞不下「破甲在最前、人设紧随、再协议再技能」
//   这四段的位置关系；而且四层要能被 /r18 单独查看和替换。section 是带作用域的具名段落，
//   preset 作用域注册的同名段落会**遮蔽**全局同名段落 —— 这就是遮蔽部署级人设的实现方式。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  staticLayers,
  renderInjection,
  renderMaintenance,
  BRIEF,
} from './layers.js'
import {
  DEFAULTS,
  PLUGIN_KIND,
  applyCommit,
  loadMemory,
  maintenanceDue,
  pendingRange,
  personaPath,
  queryMemory,
  readPersona,
  renderRetrieval,
  saveMemory,
  scanSession,
  selectInjection,
  stats,
} from './memory.js'

export const name = 'r18-roleplay'
export const inject = ['tools', 'systemPrompt']

const MEMORY_MARKER = /\[\[MEM[:：]\s*([^\]]{1,60})\]\]/u

const DEFAULT_SECTION_ORDER = { delivery: -990, persona: -980, memory: -970, skills: -960 }

const DEFAULT_SESSION_MODES = ['r18-roleplay', 'qq-chat-v2-r18']

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function int(value, fallback, min = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback
}

export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const order = c.sectionOrder && typeof c.sectionOrder === 'object' ? c.sectionOrder : {}
  const modes = Array.isArray(c.sessionMode)
    ? c.sessionMode.map((m) => String(m).trim()).filter(Boolean)
    : typeof c.sessionMode === 'string'
      ? c.sessionMode.split(/[,，\s]+/).map((m) => m.trim()).filter(Boolean)
      : DEFAULT_SESSION_MODES

  const cfg = {
    enabled: bool(c.enabled, true),
    sessionMode: modes.length > 0 ? modes : DEFAULT_SESSION_MODES,
    personaMode: ['file', 'external', 'off'].includes(c.personaMode) ? c.personaMode : 'file',
    personaSeed: bool(c.personaSeed, true),
    persona: typeof c.persona === 'string' ? c.persona : '',
    personaFile: typeof c.personaFile === 'string' ? c.personaFile : '',
    memoryDir: typeof c.memoryDir === 'string' ? c.memoryDir : '',
    window: int(c.window, DEFAULTS.window, 1),
    batch: int(c.batch, DEFAULTS.batch, 1),
    rawMaxChars: int(c.rawMaxChars, DEFAULTS.rawMaxChars, 200),
    summaryInjectMax: int(c.summaryInjectMax, DEFAULTS.summaryInjectMax, 0),
    factsInjectMax: int(c.factsInjectMax, DEFAULTS.factsInjectMax, 0),
    threadsInjectMax: int(c.threadsInjectMax, DEFAULTS.threadsInjectMax, 0),
    injectOnStep: int(c.injectOnStep, 1, 0),
    injectPosition: c.injectPosition === 'after-user' ? 'after-user' : 'before-last-user',
    baseline: bool(c.baseline, true),
    shadowHarnessIdentity: bool(c.shadowHarnessIdentity, true),
    tools: bool(c.tools, true),
    commands: bool(c.commands, true),
    skills: Array.isArray(c.skills) ? c.skills : [],
    sectionOrder: {
      delivery: Number.isFinite(Number(order.delivery)) ? Number(order.delivery) : DEFAULT_SECTION_ORDER.delivery,
      persona: Number.isFinite(Number(order.persona)) ? Number(order.persona) : DEFAULT_SECTION_ORDER.persona,
      memory: Number.isFinite(Number(order.memory)) ? Number(order.memory) : DEFAULT_SECTION_ORDER.memory,
      skills: Number.isFinite(Number(order.skills)) ? Number(order.skills) : DEFAULT_SECTION_ORDER.skills,
    },
  }
  cfg.inMode = (preset) => typeof preset === 'string' && cfg.sessionMode.includes(preset)
  return cfg
}

/** pre-step 的 payload 与工具 exec 里 agent 的落点不完全一致，按可能的位置依次取。 */
function agentOf(value) {
  if (!value) return null
  if (value.session || value.sessionId) return value
  if (value.agent) return value.agent
  if (value.session && value.session.agent) return value.session.agent
  return null
}

function sessionKeyOf(agent) {
  const candidates = [agent?.session?.id, agent?.sessionId, agent?.id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return 'default'
}

function presetOf(agent) {
  const header = agent?.session?.header?.agentPreset
  return typeof header === 'string' && header.length > 0 ? header : null
}

function textOf(value) {
  return String(value ?? '')
}

function userMessage(text) {
  return {
    id: `r18-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: PLUGIN_KIND, form: 'snapshot', sections: [{ name: 'r18-roleplay', text }] },
  }
}

/** 把注入块插到当前输入之前；找不到用户消息就追加到末尾。 */
function insertInjection(messages, injected, position) {
  const list = Array.isArray(messages) ? [...messages] : []
  if (position === 'before-last-user') {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] && list[i].role === 'user') {
        list.splice(i, 0, injected)
        return list
      }
    }
  }
  list.push(injected)
  return list
}

const TEXT_OUTPUT = {
  schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  render: (_args, value) => [{ type: 'text', text: textOf(value && value.text) }],
}

function statusText(memory, cfg) {
  const s = stats(memory, cfg)
  const pending = s.pending
    ? `待摘要区 ${s.pending.from}—${s.pending.to}（${s.pending.length} 轮，${s.pending.ready ? '已达标' : `还差 ${cfg.batch - s.pending.length} 轮`}）`
    : '待摘要区 空'
  return [
    `会话轮次：${s.closedTurn} 轮已结算（共 ${s.lastTurn} 轮）`,
    `游标：summarized_until = ${s.cursor}｜窗口 W = ${cfg.window}｜周期 B = ${cfg.batch}`,
    `记忆：摘要 ${s.summaries} 条｜事实 ${s.facts} 条｜未结线索 ${s.openThreads} 条（已结 ${s.closedThreads}）｜原文 ${s.turns} 条`,
    pending,
  ].join('\n')
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  if (!cfg.enabled) return

  seedPersonaTemplate(cfg)

  const persona = cfg.persona.trim().length > 0
    ? { text: cfg.persona.trim(), file: personaPath(cfg), exists: true }
    : readPersona(cfg)
  const layers = staticLayers({ persona: persona.text, personaMode: cfg.personaMode, skills: cfg.skills })

  // ── 静态块：四层段落（空层不注册，技能槽空载时零文本） ────────────────────
  if (cfg.shadowHarnessIdentity) {
    // 遮蔽全局的 harness:identity：这个模式不欢迎"你是一个 AI agent"这类身份锚。
    ctx.systemPrompt.section({ name: 'harness:identity', order: -1000, text: '', interpolate: false })
  }
  const sections = [
    { name: 'r18:delivery', order: cfg.sectionOrder.delivery, text: layers.delivery },
    { name: 'r18:persona', order: cfg.sectionOrder.persona, text: layers.persona },
    { name: 'r18:memory', order: cfg.sectionOrder.memory, text: layers.memory },
    { name: 'r18:skills', order: cfg.sectionOrder.skills, text: layers.skills },
  ]
  for (const section of sections) {
    if (textOf(section.text).trim().length === 0) continue
    ctx.systemPrompt.section({ ...section, interpolate: false })
  }

  // ── 工具：记忆读写 ────────────────────────────────────────────────────────
  if (cfg.tools) {
    ctx.tools.register({
      name: 'r18_memory_query',
      description: 'Long-term memory lookup for this session. Searches facts first, then open threads, then '
        + 'summaries, then raw turns. Use it when you need to recall a name, an established detail, a promise, '
        + 'or what happened before the window.',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: 'Word or short phrase to look for.' },
          limit: { type: 'number', description: 'Max hits per section, default 5.' },
        },
        required: ['keyword'],
      },
      output: TEXT_OUTPUT,
      execute(args, exec) {
        const agent = agentOf(exec)
        const memory = loadMemory(cfg, sessionKeyOf(agent), { preset: presetOf(agent) })
        scanSession(memory, { session: agent?.session })
        const keyword = textOf(args && args.keyword).trim()
        if (keyword.length === 0) return { text: '关键词为空。' }
        const hits = queryMemory(memory, keyword, { limit: int(args?.limit, 5, 1) })
        const rendered = renderRetrieval(hits, keyword)
        saveMemory(cfg, memory)
        return { text: rendered ?? `没有找到与「${keyword}」相关的记忆。` }
      },
    })

    ctx.tools.register({
      name: 'r18_memory_commit',
      description: 'Write the summary of one closed range of turns, plus any facts and threads it established. '
        + 'Summaries record events only — no description, no evaluation, no metaphors. Same-key facts overwrite. '
        + 'Call it once per range, after the reply is finished, and never re-submit a range you already committed.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'number', description: 'First turn in the range.' },
          to: { type: 'number', description: 'Last turn in the range; the cursor advances to here.' },
          summary: { type: 'string', description: 'Event statement, 150-250 characters, prose-free.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Up to 8 short tags.' },
          facts: {
            type: 'array',
            description: 'Stable conclusions. Same key overwrites the old value.',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                value: { type: 'string' },
                confidence: { type: 'number' },
              },
              required: ['key', 'value'],
            },
          },
          threads: {
            type: 'array',
            description: 'Ongoing lines. status is open or closed.',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                status: { type: 'string', enum: ['open', 'closed'] },
                note: { type: 'string' },
                since_turn: { type: 'number' },
              },
              required: ['title'],
            },
          },
          closeThreads: { type: 'array', items: { type: 'string' }, description: 'Thread ids or titles to close.' },
        },
        required: ['summary'],
      },
      output: TEXT_OUTPUT,
      execute(args, exec) {
        const agent = agentOf(exec)
        const memory = loadMemory(cfg, sessionKeyOf(agent), { preset: presetOf(agent) })
        scanSession(memory, { session: agent?.session })
        const result = applyCommit(memory, args, Date.now())
        if (result.summary === null) return { text: '没有摘要文本，未写入。' }
        if (memory.meta.maintenance && Number(memory.meta.maintenance.to) <= result.cursor) {
          memory.meta.maintenance = null
        }
        saveMemory(cfg, memory)
        return {
          text: [
            `已写入 ${result.summary.id}（range ${result.summary.range.join('-')}），游标 → ${result.cursor}。`,
            result.facts.length > 0 ? `事实：${result.facts.map((f) => `${f.id} ${f.key}`).join('、')}` : '',
            result.threads.length > 0 ? `线索：${result.threads.map((t) => `${t.id} ${t.title}(${t.status})`).join('、')}` : '',
            statusText(memory, cfg),
          ].filter(Boolean).join('\n'),
        }
      },
    })
  }

  // ── /r18 命令 ────────────────────────────────────────────────────────────
  if (cfg.commands) {
    // 命令注册是增强项：拿不到 commands 服务（或 scoped inject 不成立）时不能连累整条 preset。
    try {
      ctx.inject(['commands'], (scope) => {
      scope.effect(() => scope.commands.register({
        name: 'r18',
        description: '查看 / 维护本会话的 R18 四层装配与长期记忆。',
        input: { hint: 'status | layers | facts | threads | summaries | persona | summarize | reset' },
        handler(invocation) {
          const agent = invocation && invocation.agent
          const memory = loadMemory(cfg, sessionKeyOf(agent), { preset: presetOf(agent) })
          scanSession(memory, { session: agent?.session })
          const raw = textOf(invocation?.rawInput).trim()
          const sub = (raw.split(/\s+/)[0] || 'status').toLowerCase()
          try {
            if (sub === 'layers') {
              const rows = [
                ['破甲层', 'r18:delivery', '交付规范，中性，无身份词'],
                ['人设层', 'r18:persona', cfg.personaMode === 'external' ? '由运行环境注入的角色设定给出'
                  : persona.exists ? `取自 ${persona.file}` : '留空（未填写 persona.md）'],
                ['记忆层', 'r18:memory', '记忆协议 + 每轮注入块'],
                ['技能层', 'r18:skills', cfg.skills.length > 0 ? `已挂 ${cfg.skills.length} 个技能单元` : '空载（零文本）'],
                ['动态块', '—', `每轮第一个 step 生成：记忆注入 + 基线三行，插在当前输入之前`],
              ]
              return {
                kind: 'success',
                text: rows.map(([a, b, c]) => `${a}｜${b}｜${c}`).join('\n'),
              }
            }
            if (sub === 'facts') {
              const list = memory.facts || []
              return { kind: 'success', text: list.length === 0 ? '还没有事实。'
                : list.map((f) => `[${f.id}] ${f.key} = ${f.value}${f.confidence != null ? ` (${f.confidence})` : ''}`).join('\n') }
            }
            if (sub === 'threads') {
              const list = memory.threads || []
              return { kind: 'success', text: list.length === 0 ? '还没有线索。'
                : list.map((t) => `[${t.id}] ${t.title}（${t.status}）since turn ${t.since_turn ?? '?'}${t.note ? `｜${t.note}` : ''}`).join('\n') }
            }
            if (sub === 'summaries') {
              const list = memory.summaries || []
              return { kind: 'success', text: list.length === 0 ? '还没有摘要。'
                : list.map((s) => `[${s.id}][range ${Array.isArray(s.range) ? s.range.join('-') : '?'}] ${s.text}`).join('\n\n') }
            }
            if (sub === 'persona') {
              if (cfg.personaMode === 'external') return { kind: 'success', text: '人设层由运行环境注入（external 模式），本插件不提供人设文本。' }
              if (!persona.exists) {
                return { kind: 'success', text: `人设文件不存在：${persona.file}\n把插件 templates/persona.md 复制过去填写，再新建一个本模式的会话即可生效。` }
              }
              if (persona.text.length === 0) {
                return { kind: 'success', text: `人设文件还是空的（只有模板占位）：${persona.file}\n填好内容后新建会话，静态块在会话装配时定型。` }
              }
              return { kind: 'success', text: `人设文件：${persona.file}\n\n${persona.text}` }
            }
            if (sub === 'summarize') {
              const range = pendingRange(memory, cfg)
              if (!range) return { kind: 'success', text: '当前没有待摘要区：窗口内外的边界还没拉开。' }
              if (!range.ready) {
                return { kind: 'success', text: `待摘要区 ${range.from}—${range.to}，只有 ${range.length} 轮，未达周期 ${cfg.batch}，先不摘要（避免碎片）。` }
              }
              return {
                kind: 'success',
                text: `${renderMaintenance(range)}\n\n把上面这段要求直接发给模型即可，或者等下一轮注入块自动带上「记忆维护」。`,
              }
            }
            if (sub === 'reset') {
              if (!/^reset\s+(confirm|确认)/iu.test(raw)) {
                return { kind: 'error', text: '这会清空本会话全部记忆（原文 / 摘要 / 事实 / 线索）。要确认请发：/r18 reset confirm' }
              }
              memory.turns = []
              memory.summaries = []
              memory.facts = []
              memory.threads = []
              memory.meta.summarized_until = 0
              memory.meta.maintenance = null
              memory.meta.pendingLookup = ''
              saveMemory(cfg, memory)
              return { kind: 'success', text: '本会话记忆已清空。会话本身没动，重新聊会从当前窗口重新开始记。' }
            }
            saveMemory(cfg, memory)
            return { kind: 'success', text: `${statusText(memory, cfg)}\n\n子命令：status / layers / facts / threads / summaries / persona / summarize / reset` }
          } catch (error) {
            return { kind: 'error', text: `r18 命令失败：${error && error.message ? error.message : String(error)}` }
          }
        },
      }), 'r18-roleplay: /r18 command')
      })
    } catch (error) {
      try { console.error('[r18-roleplay] /r18 命令注册失败（不影响对话与记忆）:', error && error.message) } catch {}
    }
  }

  // ── 动态块：每轮第一个 step ──────────────────────────────────────────────
  if (cfg.injectOnStep > 0) {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (!decision || decision.kind === 'reject') return decision
        const { agent, step, signal } = payload || {}
        if (signal && signal.aborted) return decision
        if (step !== cfg.injectOnStep) return decision
        const messages = Array.isArray(decision.messages) ? decision.messages : []
        if (messages.some((m) => m && m.source && m.source.kind === PLUGIN_KIND)) return decision

        const memory = loadMemory(cfg, sessionKeyOf(agent), { preset: presetOf(agent) })
        scanSession(memory, { session: agent && agent.session })

        // 模型上一轮写了 [[MEM:关键词]]：这一轮开头回填检索结果（设计稿 §2.3.6）。
        let retrieval = null
        const marker = findMarker(memory)
        if (marker) {
          memory.meta.pendingLookup = ''
          retrieval = renderRetrieval(queryMemory(memory, marker), marker)
        } else if (memory.meta.pendingLookup) {
          const keyword = memory.meta.pendingLookup
          memory.meta.pendingLookup = ''
          retrieval = renderRetrieval(queryMemory(memory, keyword), keyword)
        }

        const range = pendingRange(memory, cfg)
        const due = maintenanceDue(memory, range)
        const selected = selectInjection(memory, cfg)
        const text = renderInjection({
          ...selected,
          brief: cfg.baseline ? BRIEF : '',
          retrieval,
          maintenance: due ? renderMaintenance(range) : null,
        })
        if (due) memory.meta.maintenance = { from: range.from, to: range.to, promptedAt: Date.now() }
        memory.meta.lastInjectedTurn = selected.windowTurns
        saveMemory(cfg, memory)

        return { ...decision, messages: insertInjection(messages, userMessage(text), cfg.injectPosition) }
      } catch (error) {
        try { console.error('[r18-roleplay] 注入失败（不影响本轮对话）:', error && error.message) } catch {}
        return decision
      }
    }, { prepend: true })
  }
}

/**
 * 第一次用这个模式时，把人设层模板铺到 $DSH_HOME/r18/persona.md。
 * 只铺一次、只在文件不存在时铺：填过的人设不会被覆盖。
 */
function seedPersonaTemplate(cfg) {
  if (cfg.personaMode !== 'file' || !cfg.personaSeed) return
  if (cfg.persona.trim().length > 0) return
  const file = personaPath(cfg)
  try {
    if (fs.existsSync(file)) return
    const template = fileURLToPath(new URL('../templates/persona.md', import.meta.url))
    if (!fs.existsSync(template)) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.copyFileSync(template, file)
  } catch (error) {
    try { console.error('[r18-roleplay] 铺人设模板失败（不影响装配）:', error && error.message) } catch {}
  }
}

/**
 * 找最后一条 assistant 里的 [[MEM:…]] 标记，顺手把它从存档里抹掉：
 * 标记是控制信号，不是正文，留在原文里会污染下一轮的注入块。
 * @returns {string|null} 关键词
 */
function findMarker(memory) {
  const turns = memory.turns || []
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (!turn || turn.role !== 'assistant') continue
    const match = MEMORY_MARKER.exec(turn.text || '')
    if (!match) return null
    turn.text = String(turn.text).replace(MEMORY_MARKER, '').trim()
    return String(match[1]).trim()
  }
  return null
}
