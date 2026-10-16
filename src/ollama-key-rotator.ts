export type KeyState = {
  ok: boolean;
  nextAt: number;
  consecutive: number;
  markedBadAt?: number;
  failReason?: string;
  retired?: boolean;
  weeklyWarn?: boolean;
  weeklyCritWarn?: boolean;
  weeklyCount?: number;
}

export type FailReason = "auth" | "quota" | "weekly" | "rate"

export type PersistedKeyState = {
  ok: boolean
  nextAt: number
  consecutive: number
  markedBadAt?: number
  failReason?: string
  retired?: boolean
  failCount: number
  weeklyCount?: number
  weeklyWarn?: boolean
  weeklyCritWarn?: boolean
}

export type RotatorOpts = {
  keys: string[]
  rateCooldownMs?: number
  quotaCooldownMs?: number
  weeklyCooldownMs?: number
  authCooldownMs?: number
  minSwitchMs?: number
  maxCooldownMult?: number
  consecForceRotate?: number
  retireThreshold?: number
  retireDurationMs?: number
  weeklyRequestCap?: number
  weeklyRequestWarnRatio?: number
  weeklyRequestCritRatio?: number
  persistPath?: string
  now?: () => number
}

function keyId(k: string): string {
  return `${k.slice(-8)}(${k.length})`
}

export class Rotator {
  readonly keys: string[]
  readonly rateCooldownMs: number
  readonly quotaCooldownMs: number
  readonly weeklyCooldownMs: number
  readonly authCooldownMs: number
  readonly minSwitchMs: number
  readonly maxCooldownMult: number
  readonly consecForceRotate: number
  readonly retireThreshold: number
  readonly retireDurationMs: number
  readonly weeklyRequestCap: number
  readonly weeklyRequestWarnRatio: number
  readonly weeklyRequestCritRatio: number
  readonly persistPath?: string
  private readonly now: () => number

  state: Record<string, KeyState> = {}
  failCount: Record<string, number> = {}
  previousKey = ""
  currentKey = ""
  lastSwitchAt = 0

  constructor(opts: RotatorOpts) {
    this.keys = opts.keys
    this.rateCooldownMs = opts.rateCooldownMs ?? 60_000
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 18_000_000
    this.weeklyCooldownMs = opts.weeklyCooldownMs ?? 7 * 24 * 60 * 60 * 1000
    this.authCooldownMs = opts.authCooldownMs ?? 300_000
    this.minSwitchMs = opts.minSwitchMs ?? 20_000
    this.maxCooldownMult = opts.maxCooldownMult ?? 8
    this.consecForceRotate = opts.consecForceRotate ?? 5
    this.retireThreshold = opts.retireThreshold ?? 3
    this.retireDurationMs = opts.retireDurationMs ?? 24 * 60 * 60 * 1000
    this.weeklyRequestCap = opts.weeklyRequestCap ?? 668
    this.weeklyRequestWarnRatio = opts.weeklyRequestWarnRatio ?? 0.77
    this.weeklyRequestCritRatio = opts.weeklyRequestCritRatio ?? 0.95
    this.persistPath = opts.persistPath
    this.now = opts.now ?? Date.now

    const persisted = opts.persistPath ? loadPersistedState(opts.persistPath) : {}
    for (const k of this.keys) {
      const id = keyId(k)
      const saved = persisted[id]
      if (saved) {
        const now = this.now()
        if (saved.retired && saved.markedBadAt && (now - saved.markedBadAt) >= this.retireDurationMs) {
          saved.retired = false
          saved.failCount = 0
        }
        this.state[k] = {
          ok: saved.ok,
          nextAt: saved.nextAt,
          consecutive: saved.consecutive,
          markedBadAt: saved.markedBadAt,
          failReason: saved.failReason,
          retired: saved.retired,
          weeklyWarn: saved.weeklyWarn,
          weeklyCritWarn: saved.weeklyCritWarn,
          weeklyCount: saved.weeklyCount ?? 0,
        }
        this.failCount[k] = saved.failCount
      } else {
        this.state[k] = { ok: true, nextAt: 0, consecutive: 0, weeklyCount: 0 }
        this.failCount[k] = 0
      }
    }
  }

  pick(): string {
    const now = this.now()
    if (this.currentKey && this.state[this.currentKey].ok && !this.state[this.currentKey].retired && now - this.lastSwitchAt < this.minSwitchMs) {
      return this.currentKey
    }
    const healthy = this.keys.filter(
      k => k !== this.previousKey && !this.state[k].retired && (this.state[k].ok || now >= this.state[k].nextAt),
    )
    if (healthy.length) {
      healthy.sort((a, b) => this.state[a].consecutive - this.state[b].consecutive)
      return healthy[0]
    }
    const any = this.keys.filter(k => !this.state[k].retired && (this.state[k].ok || now >= this.state[k].nextAt))
    if (any.length) return any[0]
    return this.keys.reduce((a, b) => (this.state[a].nextAt < this.state[b].nextAt ? a : b))
  }

  markBad(k: string, reason: FailReason = "rate"): number {
    if (!k || !this.state[k]) return 0
    const now = this.now()

    if (reason === "weekly") {
      this.state[k] = {
        ok: false, nextAt: now + this.weeklyCooldownMs,
        consecutive: 0, markedBadAt: now, failReason: "weekly",
      }
      this.failCount[k] = (this.failCount[k] ?? 0) + 1
      this.save()
      return this.weeklyCooldownMs
    }

    if (reason === "quota") {
      this.state[k] = {
        ok: false, nextAt: now + this.quotaCooldownMs,
        consecutive: 0, markedBadAt: now, failReason: "quota",
      }
      this.failCount[k] = (this.failCount[k] ?? 0) + 1
      this.save()
      return this.quotaCooldownMs
    }

    this.failCount[k] = (this.failCount[k] ?? 0) + 1
    const base = reason === "auth" ? this.authCooldownMs : this.rateCooldownMs
    const mult = Math.min(this.failCount[k], this.maxCooldownMult)
    const ms = base * mult
    this.state[k] = {
      ok: false, nextAt: now + ms,
      consecutive: 0, markedBadAt: now, failReason: reason,
    }

    if (reason === "auth" && this.failCount[k] >= this.retireThreshold) {
      this.retire(k)
    } else {
      this.save()
    }
    return ms
  }

  retire(k: string): void {
    if (!k || !this.state[k]) return
    this.state[k].ok = false
    this.state[k].retired = true
    this.state[k].failReason = "auth"
    delete (this.state[k] as any).nextAt
    this.save()
  }

  unretire(k: string): void {
    if (!k || !this.state[k]) return
    this.state[k].retired = false
    this.state[k].ok = true
    this.state[k].consecutive = 0
    this.state[k].failReason = undefined
    this.failCount[k] = 0
    this.save()
  }

  // 回傳 { warned, crited } 對應是否首次跨 warn/crit 比率（呼叫端據此 fire toast/appendPrompt）
  recordSuccess(k: string): { warned: boolean; crited: boolean } {
    const st = this.state[k]
    if (!st) return { warned: false, crited: false }
    st.weeklyCount = (st.weeklyCount ?? 0) + 1
    const ratio = this.weeklyRequestCap > 0 ? st.weeklyCount / this.weeklyRequestCap : 0
    let warned = false
    let crited = false
    if (!st.weeklyWarn && ratio >= this.weeklyRequestWarnRatio) {
      st.weeklyWarn = true
      warned = true
    }
    if (!st.weeklyCritWarn && ratio >= this.weeklyRequestCritRatio) {
      st.weeklyCritWarn = true
      crited = true
    }
    this.save()
    return { warned, crited }
  }

  revive(k: string): boolean {
    const st = this.state[k]
    if (!st) return false
    if (st.retired) return false
    if (this.now() >= st.nextAt && !st.ok) {
      st.ok = true
      st.consecutive = 0
      st.failReason = undefined
      st.weeklyWarn = false
      st.weeklyCritWarn = false
      st.weeklyCount = 0
      this.failCount[k] = 0
      this.save()
      return true
    }
    return false
  }

  use(): { key: string; switched: boolean; revived: boolean; consecutive: number } {
    const now = this.now()
    this.previousKey = this.currentKey
    this.currentKey = this.pick()
    const switched = this.currentKey !== this.previousKey
    if (switched) this.lastSwitchAt = now
    const revived = this.revive(this.currentKey)
    const st = this.state[this.currentKey]
    st.consecutive++
    if (st.consecutive >= this.consecForceRotate && this.keys.length > 1) {
      st.consecutive = 0
    }
    return { key: this.currentKey, switched, revived, consecutive: st.consecutive }
  }

  private save(): void {
    if (!this.persistPath) return
    try {
      const keys: Record<string, PersistedKeyState> = {}
      for (const k of this.keys) {
        const st = this.state[k]
        if (!st) continue
        keys[keyId(k)] = {
          ok: st.ok,
          nextAt: st.nextAt,
          consecutive: st.consecutive,
          markedBadAt: st.markedBadAt,
          failReason: st.failReason,
          retired: st.retired,
          failCount: this.failCount[k] ?? 0,
          weeklyWarn: st.weeklyWarn,
          weeklyCritWarn: st.weeklyCritWarn,
          weeklyCount: st.weeklyCount ?? 0,
        }
      }
      const data = JSON.stringify({ version: 1, savedAt: this.now(), logEnabled: LOG_ENABLED, keys })
      const tmp = this.persistPath + ".tmp"
      try { requireFS().writeFileSync(tmp, data, "utf-8") } catch {}
      try { requireFS().renameSync(tmp, this.persistPath) } catch {}
    } catch {}
  }
}

function loadPersistedState(path: string): Record<string, PersistedKeyState> {
  try {
    const raw = requireFS().readFileSync(path, "utf-8")
    const parsed = JSON.parse(raw)
    if (parsed?.version === 1) {
      if (parsed.logEnabled !== undefined) {
        LOG_ENABLED = parsed.logEnabled
      }
      if (parsed.keys) return parsed.keys as Record<string, PersistedKeyState>
    }
    return {}
  } catch {
    return {}
  }
}

function requireFS() {
  const { createRequire } = require("module") as any
  return createRequire(import.meta.url)("fs") as typeof import("fs")
}

const MASK = (k: string) => `…${k.slice(-4)}(${k.length})`
const LOG = "/tmp/ollama-key-rotator.log"
let logFd = -1
try { logFd = requireFS().openSync(LOG, "a") } catch {}

let LOG_ENABLED = true

function wlog(msg: string) {
  if (!LOG_ENABLED) return
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (logFd >= 0) { try { requireFS().writeSync(logFd, line) } catch {} }
}

function loadKeys(): string[] {
  const keys = Object.entries(process.env)
    .filter(([k]) => k.startsWith("OLLAMA_API_KEY_"))
    .map(([, v]) => v as string)
    .filter(Boolean)
  if (keys.length) return keys
  try {
    const f = process.env.OLLAMA_KEY_ROTATOR_KEYS ||
      require("path").join(require("os").homedir(), ".config", "opencode", "ollama-keys.json")
    return JSON.parse(requireFS().readFileSync(f, "utf-8")) as string[]
  } catch {}
  return []
}

function defaultPersistPath(): string {
  return process.env.OLLAMA_KEY_ROTATOR_STATE || require("path").join(
    require("os").homedir(),
    ".config",
    "opencode",
    "ollama-key-rotator-state.json",
  )
}

let initialized = false
let rotatorRef: Rotator | null = null

type UiAdapter = {
  toast?: (message: string, variant: string) => any
  appendPrompt?: (text: string) => any
}

function ensureStarted(notify: UiAdapter) {
  if (initialized) return
  initialized = true
  try {
    wlog("init starting")
    const keys = loadKeys()
    wlog(`keys loaded: ${keys.length}`)
    if (keys.length < 2) {
      wlog("need ≥2 keys, fetch not patched")
      return
    }
    const weeklyRequestCap = parseInt(process.env.OLLAMA_WEEKLY_REQUEST_CAP ?? "668", 10)
    const weeklyRequestWarnRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_WARN_RATIO ?? "0.77")
    const weeklyRequestCritRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_CRIT_RATIO ?? "0.95")
    const r = new Rotator({ keys, persistPath: defaultPersistPath(), weeklyRequestCap, weeklyRequestWarnRatio, weeklyRequestCritRatio })
    rotatorRef = r

    const originalFetch = globalThis.fetch
    wlog(`original fetch: ${typeof originalFetch}`)
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
      if (!urlStr || !urlStr.includes("ollama.com")) {
        return originalFetch(input, init)
      }

      wlog(`intercepted: ${urlStr.slice(0, 80)}`)
      const { key } = r.use()
      init = { ...init, headers: { ...init?.headers, Authorization: `Bearer ${key}` } }
      wlog(`injected key=${key.slice(-4)}`)

      const res = await originalFetch(input, init)
      wlog(`response: ${res.status}`)

      if (res.status === 200) {
        const { warned, crited } = r.recordSuccess(key)
        if (warned) {
          wlog(`weeklyWarn triggered for key=${MASK(key)} count=${r.state[key].weeklyCount}`)
          const ratio = (r.state[key]?.weeklyCount ?? 0) / r.weeklyRequestCap
          // ponytail: fire-and-forget, toast/appendPrompt failure must not break the response chain
          Promise.resolve().then(async () => {
            try {
              await notify?.toast?.(`[key-rotator] ${keyId(key)} 本週用量達 ${Math.round(ratio * 100)}%（${r.state[key].weeklyCount}/${r.weeklyRequestCap} 次），建議任務作一個段落`, "warning")
              if (crited) {
                await notify?.appendPrompt?.("\n\n> [key-rotator 警示] 本 key 本週 API 用量已達警戒線（" + Math.round(ratio * 100) + "%），請盡快將目前任務收尾或切換至輕量任務。")
              }
            } catch (e: any) { wlog(`weeklyWarn notify failed: ${e?.message}`) }
          })
        }
      }

      if (res.status === 429 || res.status === 401 || res.status === 402) {
        let reason: FailReason = "rate"
        if (res.status === 401) reason = "auth"
        else if (res.status === 402) reason = "quota"
        else {
          const body = await res.clone().text().catch(() => "")
          if (/weekly/i.test(body)) reason = "weekly"
          else if (/quota|usage limit/i.test(body)) reason = "quota"
        }
        r.markBad(key, reason)
        wlog(`markBad reason=${reason} status=${res.status}`)
        const { key: key2 } = r.use()
        init.headers = { ...init.headers, Authorization: `Bearer ${key2}` }
        wlog(`retry with key=${key2.slice(-4)}`)
        return originalFetch(input, init)
      }

      return res
    }) as typeof fetch
    wlog("fetch patched OK")
  } catch (err: any) {
    console.error("[ollama-key-rotator] FATAL:", err?.message ?? err)
    try { wlog(`FATAL: ${err?.message ?? ""}`) } catch {}
  }
}

function onSessionError(event: any) {
  if (!event || event.type !== "session.error") return
  const err = event.properties?.error
  if (!err) return
  const status = err.data?.statusCode
  const msg = err.data?.message ?? ""
  let reason: FailReason = "rate"
  if (err.name === "ProviderAuthError" || status === 401) reason = "auth"
  else if (msg.includes("weekly")) reason = "weekly"
  else if (/quota|Too Many|usage limit/i.test(msg)) reason = "quota"
  else if (status === 429) reason = "rate"
  if (reason === "rate" && status !== 429 && err.name !== "ProviderAuthError") return
  if (!rotatorRef) return
  rotatorRef.markBad(rotatorRef.currentKey, reason)
  wlog(`markBad via event reason=${reason}`)
}

// Dual-compat entrypoint: opencode 1.19.x calls server() and uses its hooks;
// opencode 2.0.x reads { id } and calls setup(ctx). Same file, either version.
export default {
  id: "ollama-key-rotator",

  async server(input: any) {
    const client = input?.client
    ensureStarted({
      toast: (message: string, variant: string) => client?.tui?.showToast?.({ body: { message, variant } }),
      appendPrompt: (text: string) => client?.tui?.appendPrompt?.({ body: { text } }),
    })
    return { event: async ({ event }: any) => onSessionError(event) }
  },

  async setup(ctx: any) {
    ensureStarted({
      toast: (message: string, variant: string) => ctx?.tui?.showToast?.({ message, variant }),
      appendPrompt: (text: string) => ctx?.tui?.appendPrompt?.({ text }),
    })
    const unsubs: Array<() => void> = []
    try {
      if (ctx?.event?.subscribe) {
        const u = ctx.event.subscribe((event: any) => onSessionError(event))
        if (typeof u === "function") unsubs.push(u)
      }
    } catch (e: any) { wlog(`v2 event subscribe failed: ${e?.message ?? e}`) }
    return () => { for (const u of unsubs) { try { u() } catch {} } }
  },
}
