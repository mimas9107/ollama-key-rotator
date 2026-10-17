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

  // True when at least one key is usable right now (not retired and not in cooldown).
  // Used to decide whether forcing a retry can actually rotate onto a fresh key.
  hasHealthy(): boolean {
    const now = this.now()
    return this.keys.some(k => {
      const st = this.state[k]
      return !!st && !st.retired && (st.ok || now >= st.nextAt)
    })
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
const LOG = process.env.OLLAMA_KEY_ROTATOR_LOG || "/tmp/ollama-key-rotator.log"
let logFd = -1
try { logFd = requireFS().openSync(LOG, "a") } catch {}

let LOG_ENABLED = true

function wlog(msg: string) {
  if (!LOG_ENABLED) return
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (logFd >= 0) { try { requireFS().writeSync(logFd, line) } catch {} }
}

function wlogForce(msg: string) {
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
let notifyRef: UiAdapter | null = null
// sessionID -> key currently injected, so a response can be attributed to its key.
const keyBySession = new Map<string, string>()
// Physical Request objects already handled. opencode runs setup once per location and
// session hooks are location-scoped; this WeakSet guarantees a given request is rotated
// at most once even if more than one registration ever sees the same event object.
const rotatedRequests = new WeakSet<object>()

type UiAdapter = {
  toast?: (message: string, variant: string) => any
  appendPrompt?: (text: string) => any
}

function getRotator(notify?: UiAdapter): Rotator | null {
  if (notify) notifyRef = notify
  if (initialized) { wlog("init skipped (already initialized)"); return rotatorRef }
  initialized = true
  try {
    wlog("init starting")
    const keys = loadKeys()
    wlog(`keys loaded: ${keys.length}`)
    if (keys.length < 2) {
      wlog("need ≥2 keys, rotator disabled")
      return null
    }
    const weeklyRequestCap = parseInt(process.env.OLLAMA_WEEKLY_REQUEST_CAP ?? "668", 10)
    const weeklyRequestWarnRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_WARN_RATIO ?? "0.77")
    const weeklyRequestCritRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_CRIT_RATIO ?? "0.95")
    rotatorRef = new Rotator({ keys, persistPath: defaultPersistPath(), weeklyRequestCap, weeklyRequestWarnRatio, weeklyRequestCritRatio })
    return rotatorRef
  } catch (err: any) {
    console.error("[ollama-key-rotator] FATAL:", err?.message ?? err)
    try { wlogForce(`FATAL: ${err?.message ?? ""}`) } catch {}
    return null
  }
}

// Map an HTTP status (+ optional body) to a cooldown reason. Single source of truth
// for both the v1 fetch path and the v2 http.response hook.
async function classifyResponse(res: any): Promise<FailReason> {
  if (res.status === 401) return "auth"
  if (res.status === 402) return "quota"
  let body = ""
  try { body = await res.clone().text() } catch {}
  if (body) wlog(`  429 body: ${String(body).slice(0, 200).replace(/\s+/g, " ")}`)
  if (/weekly/i.test(body)) return "weekly"
  if (/quota|usage limit/i.test(body)) return "quota"
  return "rate"
}

function handleSuccess(r: Rotator | null, key: string | undefined) {
  if (!r || !key) return
  const { warned, crited } = r.recordSuccess(key)
  if (!warned) return
  const st = r.state[key]
  const ratio = (st?.weeklyCount ?? 0) / r.weeklyRequestCap
  wlog(`weeklyWarn key=${MASK(key)} count=${st?.weeklyCount ?? 0}/${r.weeklyRequestCap}`)
  // ponytail: fire-and-forget, toast/appendPrompt failure must not break the response chain
  Promise.resolve().then(async () => {
    try {
      await notifyRef?.toast?.(`[key-rotator] ${keyId(key)} 本週用量達 ${Math.round(ratio * 100)}%（${st?.weeklyCount ?? 0}/${r.weeklyRequestCap} 次），建議任務作一個段落`, "warning")
      if (crited) {
        await notifyRef?.appendPrompt?.("\n\n> [key-rotator 警示] 本 key 本週 API 用量已達警戒線（" + Math.round(ratio * 100) + "%），請盡快將目前任務收尾或切換至輕量任務。")
      }
    } catch (e: any) { wlog(`weeklyWarn notify failed: ${e?.message}`) }
  })
}

// ---- opencode 1.x: globalThis.fetch patch (v1 still routes provider calls through fetch) ----
function patchFetchV1(r: Rotator) {
  const originalFetch = globalThis.fetch
  wlog(`v1: original fetch: ${typeof originalFetch}`)
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
    if (!urlStr || !urlStr.includes("ollama.com")) {
      return originalFetch(input, init)
    }

    wlog(`v1 intercepted: ${urlStr.slice(0, 80)}`)
    const { key, switched, revived } = r.use()
    wlog(`v1 injected key=${MASK(key)}${switched ? ` SWITCHED(from ${MASK(r.previousKey)})` : ""}${revived ? " revived" : ""}`)

    const req = new Request(input, init)
    req.headers.set("Authorization", `Bearer ${key}`)

    let res = await originalFetch(req)
    wlog(`v1 response: ${res.status}`)

    if (res.status === 200) handleSuccess(r, key)

    if (res.status === 429 || res.status === 401 || res.status === 402) {
      const reason = await classifyResponse(res)
      r.markBad(key, reason)
      wlog(`v1 markBad reason=${reason} status=${res.status} key=${MASK(key)}`)
      const { key: key2 } = r.use()
      wlog(`v1 retry with key=${MASK(key2)}`)
      const req2 = new Request(input, init)
      req2.headers.set("Authorization", `Bearer ${key2}`)
      res = await originalFetch(req2)
      wlog(`v1 retry response: ${res.status}`)
      if (res.status === 200) handleSuccess(r, key2)
    }

    return res
  }) as typeof fetch
  wlog("v1 fetch patched OK")
}

// ---- opencode 2.x: session hooks over the native provider HTTP path ----
async function registerV2Hooks(ctx: any): Promise<any[]> {
  if (!ctx?.session?.hook) { wlog("v2: ctx.session.hook unavailable, hooks not registered"); return [] }
  const r = rotatorRef
  if (!r) { wlog("v2: no rotator, hooks not registered"); return [] }
  // NOTE: no module-level "already registered" guard. opencode calls setup once per
  // location and session hooks are location-scoped, so every location must register
  // its own hooks. A global guard silently starved every location after the first.
  const regs: any[] = []

  // Inject a rotated key on every request the ollama-cloud provider sends.
  regs.push(await ctx.session.hook("http.request", (event: any) => {
    try {
      const req = event?.request
      const url = req?.url ?? ""
      if (!url.includes("ollama.com")) return
      if (rotatedRequests.has(req)) return
      rotatedRequests.add(req)
      const rr = rotatorRef
      if (!rr) return
      const { key, switched, revived } = rr.use()
      req.headers.set("Authorization", `Bearer ${key}`)
      keyBySession.set(event.sessionID, key)
      wlog(`http.request kind=${event.kind} key=${MASK(key)}${switched ? ` SWITCHED(from ${MASK(rr.previousKey)})` : ""}${revived ? " revived" : ""}`)
    } catch (e: any) { wlog(`http.request hook error: ${e?.message ?? e}`) }
  }))

  // Observe the response: record weekly usage on success, mark the key on failure.
  regs.push(await ctx.session.hook("http.response", async (event: any) => {
    try {
      const res = event?.response
      if (!res) return
      const url = res.url ?? ""
      const key = keyBySession.get(event.sessionID)
      if (!url.includes("ollama.com") && !key) return
      const status = res.status
      wlog(`http.response status=${status} kind=${event.kind} key=${key ? MASK(key) : "?"}`)
      if (status === 200) { handleSuccess(rotatorRef, key); return }
      if ((status === 429 || status === 401 || status === 402) && key && rotatorRef) {
        const reason = await classifyResponse(res)
        rotatorRef.markBad(key, reason)
        wlog(`markBad reason=${reason} status=${status} key=${MASK(key)}`)
      }
    } catch (e: any) { wlog(`http.response hook error: ${e?.message ?? e}`) }
  }))

  // Force a quick retry on a failing key; the next attempt re-runs http.request and
  // therefore rotates onto a different key. Skip when no healthy key remains.
  regs.push(await ctx.session.hook("retry", (event: any) => {
    try {
      if (event?.model?.providerID !== "ollama-cloud") return
      const status = event?.error?.status
      if (status !== 429 && status !== 401 && status !== 402) return
      const rr = rotatorRef
      if (!rr) return
      if (!rr.hasHealthy()) { wlog(`retry: no healthy key left (status=${status})`); return }
      event.decision = { retry: true, delay: 0 }
      wlog(`retry forced status=${status} attempt=${event.attempt}`)
    } catch (e: any) { wlog(`retry hook error: ${e?.message ?? e}`) }
  }))

  wlog(`v2 hooks registered (loc=${ctx?.location?.directory ?? "?"}): http.request/http.response/retry`)
  return regs
}

function subscribeEvents(ctx: any): Array<() => void> {
  const unsubs: Array<() => void> = []
  try {
    if (ctx?.event?.subscribe) {
      // v2 exposes the event stream as an AsyncIterable; abort it during cleanup.
      const controller = new AbortController()
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            onSessionError(event)
          }
        } catch (e: any) { wlog(`v2 event stream error: ${e?.message ?? e}`) }
      })()
      unsubs.push(() => controller.abort())
    }
  } catch (e: any) { wlog(`v2 event subscribe failed: ${e?.message ?? e}`) }
  return unsubs
}

// Diagnostics only. Key marking is driven by the http.response hook to avoid the
// double-counting that occurred when both paths marked the same failure.
function onSessionError(event: any) {
  if (!event || event.type !== "session.error") return
  const err = event.properties?.error
  if (!err) return
  const status = err.data?.statusCode
  const msg = err.data?.message ?? ""
  wlog(`session.error name=${err.name} status=${status} msg=${String(msg).slice(0, 200)}`)
}

// Dual-compat entrypoint: opencode 1.x calls server(input); opencode 2.x reads
// { id } and calls setup(ctx). Same file, either major version.
export default {
  id: "ollama-key-rotator",

  async server(input: any) {
    const client = input?.client
    const r = getRotator({
      toast: (message: string, variant: string) => client?.tui?.showToast?.({ body: { message, variant } }),
      appendPrompt: (text: string) => client?.tui?.appendPrompt?.({ body: { text } }),
    })
    if (r) patchFetchV1(r)
    return { event: async ({ event }: any) => onSessionError(event) }
  },

  async setup(ctx: any) {
    getRotator({
      toast: (message: string, variant: string) => ctx?.tui?.showToast?.({ message, variant }),
      appendPrompt: (text: string) => ctx?.tui?.appendPrompt?.({ text }),
    })
    const regs = await registerV2Hooks(ctx)
    const unsubs = subscribeEvents(ctx)
    return () => {
      for (const reg of regs) { try { reg?.dispose?.() } catch {} }
      for (const u of unsubs) { try { u() } catch {} }
    }
  },
}
