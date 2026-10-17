import { createRequire } from "module"
const require = createRequire(import.meta.url)
const fs = require("fs")
const path = require("path")

const LOG = process.env.OLLAMA_KEY_ROTATOR_LOG || "/tmp/ollama-key-rotator.log"
const LOG_FD = (() => { try { return fs.openSync(LOG, "a") } catch { return -1 } })()

let initialized = false
let rotatorRef = null
let notifyRef = null
// sessionID -> key currently injected, so a response can be attributed to its key.
const keyBySession = new Map()
// Physical Request objects already handled. opencode runs setup once per location and
// session hooks are location-scoped; this WeakSet guarantees a given request is rotated
// at most once even if more than one registration ever sees the same event object.
const rotatedRequests = new WeakSet()

function wlog(msg) {
  if (!LOG_ENABLED) return
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

function keyId(k) {
  return k.slice(-8) + "(" + k.length + ")"
}

function loadPersistedState(persistPath) {
  try {
    const raw = fs.readFileSync(persistPath, "utf-8")
    const parsed = JSON.parse(raw)
    if (parsed && parsed.version === 1) {
      if (parsed.logEnabled !== undefined) {
        LOG_ENABLED = parsed.logEnabled
        wlogForce("logEnabled from state: " + LOG_ENABLED)
      }
      if (parsed.keys) return parsed.keys
    }
    return {}
  } catch { return {} }
}

let LOG_ENABLED = true
function wlogForce(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

function defaultPersistPath() {
  return process.env.OLLAMA_KEY_ROTATOR_STATE ||
    path.join(require("os").homedir(), ".config", "opencode", "ollama-key-rotator-state.json")
}

class Rotator {
  keys = []
  rateCooldownMs = 60_000
  quotaCooldownMs = 18_000_000
  weeklyCooldownMs = 7 * 24 * 60 * 60 * 1000
  authCooldownMs = 300_000
  minSwitchMs = 20_000
  maxCooldownMult = 8
  consecForceRotate = 5
  retireThreshold = 3
  retireDurationMs = 24 * 60 * 60 * 1000
  weeklyRequestCap = 668
  weeklyRequestWarnRatio = 0.77
  weeklyRequestCritRatio = 0.95
  now = Date.now
  persistPath = ""

  state = {}
  failCount = {}
  previousKey = ""
  currentKey = ""
  lastSwitchAt = 0

  constructor(opts) {
    Object.assign(this, opts)
    this.now = opts.now || Date.now

    const persisted = this.persistPath ? loadPersistedState(this.persistPath) : {}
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

  pick() {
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

  hasHealthy() {
    const now = this.now()
    return this.keys.some(k => {
      const st = this.state[k]
      return !!st && !st.retired && (st.ok || now >= st.nextAt)
    })
  }

  markBad(k, reason = "rate") {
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

  retire(k) {
    if (!k || !this.state[k]) return
    this.state[k].ok = false
    this.state[k].retired = true
    this.state[k].failReason = "auth"
    delete this.state[k].nextAt
    this.save()
  }

  unretire(k) {
    if (!k || !this.state[k]) return
    this.state[k].retired = false
    this.state[k].ok = true
    this.state[k].consecutive = 0
    this.state[k].failReason = undefined
    this.failCount[k] = 0
    this.save()
  }

  recordSuccess(k) {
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

  revive(k) {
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

  use() {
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

  save() {
    if (!this.persistPath) return
    try {
      const keys = {}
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
      const data = JSON.stringify({
        version: 1,
        savedAt: this.now(),
        logEnabled: LOG_ENABLED,
        keys
      })
      const tmp = this.persistPath + ".tmp"
      try { fs.writeFileSync(tmp, data, "utf-8") } catch {}
      try { fs.renameSync(tmp, this.persistPath) } catch {}
    } catch {}
  }
}

function loadKeys() {
  const keys = Object.entries(process.env)
    .filter(([k]) => k.startsWith("OLLAMA_API_KEY_"))
    .map(([, v]) => v)
    .filter(Boolean)
  if (keys.length) return keys
  try {
    const f = process.env.OLLAMA_KEY_ROTATOR_KEYS ||
      path.join(require("os").homedir(), ".config", "opencode", "ollama-keys.json")
    return JSON.parse(fs.readFileSync(f, "utf-8"))
  } catch {}
  return []
}

function getRotator(notify) {
  if (notify) notifyRef = notify
  if (initialized) {
    wlog("init skipped (already initialized)")
    return rotatorRef
  }
  initialized = true
  try {
    wlog("init starting")
    const keys = loadKeys()
    wlog("keys loaded: " + keys.length)
    if (keys.length < 2) {
      wlog("need >=2 keys, rotator disabled")
      return null
    }
    const weeklyRequestCap = parseInt(process.env.OLLAMA_WEEKLY_REQUEST_CAP ?? "668", 10)
    const weeklyRequestWarnRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_WARN_RATIO ?? "0.77")
    const weeklyRequestCritRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_CRIT_RATIO ?? "0.95")
    rotatorRef = new Rotator({
      keys,
      persistPath: defaultPersistPath(),
      weeklyRequestCap,
      weeklyRequestWarnRatio,
      weeklyRequestCritRatio,
    })
    return rotatorRef
  } catch (err) {
    console.error("[ollama-key-rotator] FATAL:", err?.message ?? err)
    try { wlogForce("FATAL: " + (err?.message ?? "")) } catch {}
    return null
  }
}

// Map an HTTP status (+ optional body) to a cooldown reason. Single source of truth
// for both the v1 fetch path and the v2 http.response hook.
async function classifyResponse(res) {
  if (res.status === 401) return "auth"
  if (res.status === 402) return "quota"
  let body = ""
  try { body = await res.clone().text() } catch {}
  if (body) wlog("  429 body: " + String(body).slice(0, 200).replace(/\s+/g, " "))
  if (/weekly/i.test(body)) return "weekly"
  if (/quota|usage limit/i.test(body)) return "quota"
  return "rate"
}

function handleSuccess(r, key) {
  if (!r || !key) return
  const { warned, crited } = r.recordSuccess(key)
  if (!warned) return
  const st = r.state[key]
  const ratio = (st?.weeklyCount ?? 0) / r.weeklyRequestCap
  wlog("weeklyWarn key=" + key.slice(-4) + " count=" + (st?.weeklyCount ?? 0) + "/" + r.weeklyRequestCap)
  // ponytail: fire-and-forget，toast/appendPrompt 失敗不能中斷 response 鏈
  Promise.resolve().then(async () => {
    try {
      await notifyRef?.toast?.("[key-rotator] " + keyId(key) + " 本週用量達 " + Math.round(ratio * 100) + "%（" + (st?.weeklyCount ?? 0) + "/" + r.weeklyRequestCap + " 次），建議任務作一個段落", "warning")
      if (crited) {
        await notifyRef?.appendPrompt?.("\n\n> [key-rotator 警示] 本 key 本週 API 用量已達警戒線（" + Math.round(ratio * 100) + "%），請盡快將目前任務收尾或切換至輕量任務。")
      }
    } catch (e) { wlog("weeklyWarn notify failed: " + (e?.message ?? e)) }
  })
}

// ---- opencode 1.x: globalThis.fetch patch (v1 still routes provider calls through fetch) ----
function patchFetchV1(r) {
  const originalFetch = globalThis.fetch
  wlog("v1: original fetch: " + typeof originalFetch)
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
    if (!urlStr || !urlStr.includes("ollama.com")) {
      return originalFetch(input, init)
    }

    wlog("v1 intercepted: " + urlStr.slice(0, 80))
    const { key, switched, revived } = r.use()
    wlog("v1 injected key=" + key.slice(-4) + (switched ? " SWITCHED(from " + r.previousKey.slice(-4) + ")" : "") + (revived ? " revived" : ""))

    const req = new Request(input, init)
    req.headers.set("Authorization", `Bearer ${key}`)

    let res = await originalFetch(req)
    wlog("v1 response: " + res.status)

    if (res.status === 200) handleSuccess(r, key)

    if (res.status === 429 || res.status === 401 || res.status === 402) {
      const reason = await classifyResponse(res)
      r.markBad(key, reason)
      wlog("v1 markBad reason=" + reason + " status=" + res.status + " key=" + key.slice(-4))
      const { key: key2 } = r.use()
      wlog("v1 retry with key=" + key2.slice(-4))
      const req2 = new Request(input, init)
      req2.headers.set("Authorization", `Bearer ${key2}`)
      res = await originalFetch(req2)
      wlog("v1 retry response: " + res.status)
      if (res.status === 200) handleSuccess(r, key2)
    }

    return res
  }
  wlog("v1 fetch patched OK")
}

// ---- opencode 2.x: session hooks over the native provider HTTP path ----
async function registerV2Hooks(ctx) {
  if (!ctx?.session?.hook) { wlog("v2: ctx.session.hook unavailable, hooks not registered"); return [] }
  const r = rotatorRef
  if (!r) { wlog("v2: no rotator, hooks not registered"); return [] }
  // NOTE: no module-level "already registered" guard. opencode calls setup once per
  // location and session hooks are location-scoped, so every location must register
  // its own hooks. A global guard silently starved every location after the first.
  const regs = []

  // Inject a rotated key on every request the ollama-cloud provider sends.
  regs.push(await ctx.session.hook("http.request", (event) => {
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
      wlog("http.request kind=" + event.kind + " key=" + key.slice(-4) + (switched ? " SWITCHED(from " + rr.previousKey.slice(-4) + ")" : "") + (revived ? " revived" : ""))
    } catch (e) { wlog("http.request hook error: " + (e?.message ?? e)) }
  }))

  // Observe the response: record weekly usage on success, mark the key on failure.
  regs.push(await ctx.session.hook("http.response", async (event) => {
    try {
      const res = event?.response
      if (!res) return
      const url = res.url ?? ""
      const key = keyBySession.get(event.sessionID)
      if (!url.includes("ollama.com") && !key) return
      const status = res.status
      wlog("http.response status=" + status + " kind=" + event.kind + " key=" + (key ? key.slice(-4) : "?"))
      if (status === 200) { handleSuccess(rotatorRef, key); return }
      if ((status === 429 || status === 401 || status === 402) && key && rotatorRef) {
        const reason = await classifyResponse(res)
        rotatorRef.markBad(key, reason)
        wlog("markBad reason=" + reason + " status=" + status + " key=" + key.slice(-4))
      }
    } catch (e) { wlog("http.response hook error: " + (e?.message ?? e)) }
  }))

  // Force a quick retry on a failing key; the next attempt re-runs http.request and
  // therefore rotates onto a different key. Skip when no healthy key remains.
  regs.push(await ctx.session.hook("retry", (event) => {
    try {
      if (event?.model?.providerID !== "ollama-cloud") return
      const status = event?.error?.status
      if (status !== 429 && status !== 401 && status !== 402) return
      const rr = rotatorRef
      if (!rr) return
      if (!rr.hasHealthy()) { wlog("retry: no healthy key left (status=" + status + ")"); return }
      event.decision = { retry: true, delay: 0 }
      wlog("retry forced status=" + status + " attempt=" + event.attempt)
    } catch (e) { wlog("retry hook error: " + (e?.message ?? e)) }
  }))

  wlog("v2 hooks registered (loc=" + (ctx?.location?.directory ?? "?") + "): http.request/http.response/retry")
  return regs
}

function subscribeEvents(ctx) {
  const unsubs = []
  try {
    if (ctx?.event?.subscribe) {
      // v2 exposes the event stream as an AsyncIterable; abort it during cleanup.
      const controller = new AbortController()
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            onSessionError(event)
          }
        } catch (e) { wlog("v2 event stream error: " + (e?.message ?? e)) }
      })()
      unsubs.push(() => controller.abort())
    }
  } catch (e) { wlog("v2 event subscribe failed: " + (e?.message ?? e)) }
  return unsubs
}

// Diagnostics only. Key marking is driven by the http.response hook to avoid the
// double-counting that occurred when both paths marked the same failure.
function onSessionError(event) {
  if (!event || event.type !== "session.error") return
  const err = event.properties?.error
  if (!err) return
  const status = err.data?.statusCode
  const msg = err.data?.message ?? ""
  wlog("session.error name=" + err.name + " status=" + status + " msg=" + String(msg).slice(0, 200))
}

// Dual-compat entrypoint:
//  - opencode 1.x calls server(input) and uses the returned hooks object.
//  - opencode 2.x reads { id } and calls setup(ctx); setup may return cleanup.
// v2 provider calls no longer pass through globalThis.fetch, so v2 uses session
// hooks (http.request/http.response/retry) while v1 keeps the fetch patch.
export default {
  id: "ollama-key-rotator",

  async server(input) {
    const client = input?.client
    const r = getRotator({
      toast: (message, variant) => client?.tui?.showToast?.({ body: { message, variant } }),
      appendPrompt: (text) => client?.tui?.appendPrompt?.({ body: { text } }),
    })
    if (r) patchFetchV1(r)
    return {
      event: async ({ event }) => onSessionError(event),
    }
  },

  async setup(ctx) {
    getRotator({
      toast: (message, variant) => ctx?.tui?.showToast?.({ message, variant }),
      appendPrompt: (text) => ctx?.tui?.appendPrompt?.({ text }),
    })
    const regs = await registerV2Hooks(ctx)
    const unsubs = subscribeEvents(ctx)
    return () => {
      for (const reg of regs) { try { reg?.dispose?.() } catch {} }
      for (const u of unsubs) { try { u() } catch {} }
    }
  },
}
