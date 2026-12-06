// dsh-r18-roleplay —— Host 半边：小卡片的只读路由 + 装配诊断。
//
// 为什么单独一条全局行：webServer 是宿主服务，路由只该注册一次；引擎那半挂在各 preset 里，
// 每个会话一份实例，放它那儿注册同一个路径会互相踩。
//
// 这里不推算任何东西：卡片要的统计全部来自同一份记忆文件（memory.js 的 stats），
// 「这个会话在不在本模式」直接问 sessions 服务里那个会话自己记的 agentPreset。

import fs from 'node:fs'
import path from 'node:path'

import { loadMemory, resolveMemoryDir, stats } from './memory.js'

export const name = 'r18-roleplay-host'
export const inject = []

const ROUTE = '/dsh-r18'

const DEFAULT_SESSION_MODES = ['r18-roleplay', 'qq-chat-v2-r18']

function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const modes = Array.isArray(c.sessionMode)
    ? c.sessionMode.map((m) => String(m).trim()).filter(Boolean)
    : typeof c.sessionMode === 'string'
      ? c.sessionMode.split(/[,，\s]+/).map((m) => m.trim()).filter(Boolean)
      : DEFAULT_SESSION_MODES
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : true,
    sessionMode: modes.length > 0 ? modes : DEFAULT_SESSION_MODES,
    memoryDir: typeof c.memoryDir === 'string' ? c.memoryDir : '',
    personaFile: typeof c.personaFile === 'string' ? c.personaFile : '',
    window: Number(c.window) > 0 ? Math.floor(Number(c.window)) : 10,
    batch: Number(c.batch) > 0 ? Math.floor(Number(c.batch)) : 15,
    diag: typeof c.diag === 'boolean' ? c.diag : true,
  }
}

/** 只接受本机回环请求：卡片是页面自己发的，别人不该借它读会话状态。 */
function isLoopback(req) {
  const raw = req.socket && req.socket.remoteAddress
  if (!raw) return true
  return /^(127\.|::1$|::ffff:127\.)/.test(String(raw))
}

function presetOfSession(session) {
  const fromHeader = session?.header?.agentPreset
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  try {
    const events = session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev && ev.type === 'agent-preset/selected' && typeof ev.data?.agentPreset === 'string') {
        return ev.data.agentPreset
      }
    }
  } catch { /* 会话可能还没起来 */ }
  return null
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  if (!cfg.enabled) return
  const inMode = (preset) => typeof preset === 'string' && cfg.sessionMode.includes(preset)

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: async (req, res) => {
        const send = (status, payload) => {
          try {
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          } catch { /* 连接可能已断 */ }
        }
        try {
          if (!isLoopback(req)) return send(403, { ok: false, error: 'loopback only' })
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (req.method !== 'GET' || url.pathname !== `${ROUTE}/state`) {
            return send(404, { ok: false, error: 'unknown route' })
          }
          const sessionId = url.searchParams.get('id') || ''
          if (!sessionId) return send(200, { ok: true, active: false })

          let preset = null
          try {
            const session = ctx.get('sessions')?.get?.(sessionId)
            if (session !== undefined) preset = presetOfSession(session)
          } catch { /* 会话可能还没起来 */ }
          if (!inMode(preset)) return send(200, { ok: true, active: false })

          const memory = loadMemory(cfg, sessionId, { preset })
          const s = stats(memory, cfg)
          return send(200, {
            ok: true,
            active: true,
            preset,
            layers: { delivery: true, persona: true, memory: true, skills: false },
            state: {
              closedTurn: s.closedTurn,
              cursor: s.cursor,
              summaries: s.summaries,
              facts: s.facts,
              openThreads: s.openThreads,
              turns: s.turns,
              window: s.window,
              batch: s.batch,
              pending: s.pending,
            },
          })
        } catch (error) {
          send(500, { ok: false, error: String(error && error.message ? error.message : error) })
        }
      },
    }), 'r18-roleplay: card route')
  })

  // 诊断：哪些 preset 真的活着（broken 必须为 null）。「新建会话看不到模式」只能靠它定位，
  // 宿主不会把装配错误落盘。写在记忆目录旁，和 /r18 命令、卡片同源。
  if (cfg.diag) {
    try {
      const registry = ctx.get('agentPresets')
      if (registry && typeof registry.compositionInventory === 'function') {
        Promise.resolve(registry.compositionInventory()).then((rows) => {
          const dir = resolveMemoryDir(cfg)
          const file = path.join(dir, 'diag.json')
          fs.mkdirSync(dir, { recursive: true })
          const presets = (Array.isArray(rows) ? rows : []).map((row) => ({
            id: row && row.id,
            name: row && row.name,
            broken: row && row.broken ? String(row.broken).slice(0, 400) : null,
            rows: Array.isArray(row && row.rows) ? row.rows.length : 0,
          }))
          fs.writeFileSync(file, JSON.stringify({ at: Date.now(), sessionMode: cfg.sessionMode, presets }, null, 2), 'utf8')
        }).catch(() => {})
      }
    } catch { /* 没有这个服务就算了 */ }
  }
}
