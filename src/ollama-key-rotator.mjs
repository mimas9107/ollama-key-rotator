import { createRequire } from "module"
const require = createRequire(import.meta.url)
const fs = require("fs")
const path = require("path")

const LOG = "/tmp/ollama-key-rotator.log"
const LOG_FD = (() => { try { return fs.openSync(LOG, "a") } catch { return -1 } })()

let initialized = false
let rotatorRef = null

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

function ensureStarted(notify) {
  if (initialized) {
    wlog("init skipped (already initialized)")
    return
  }
  initialized = true
  try {
    wlog("init starting")
    const keys = loadKeys()
    wlog("keys loaded: " + keys.length)
    if (keys.length < 2) {
      wlog("need >=2 keys, fetch not patched")
      return
    }
    const weeklyRequestCap = parseInt(process.env.OLLAMA_WEEKLY_REQUEST_CAP ?? "668", 10)
    const weeklyRequestWarnRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_WARN_RATIO ?? "0.77")
    const weeklyRequestCritRatio = parseFloat(process.env.OLLAMA_WEEKLY_REQUEST_CRIT_RATIO ?? "0.95")
    const r = new Rotator({
      keys,
      persistPath: defaultPersistPath(),
      weeklyRequestCap,
      weeklyRequestWarnRatio,
      weeklyRequestCritRatio,
    })
    rotatorRef = r

    const originalFetch = globalThis.fetch
    wlog("original fetch: " + typeof originalFetch)
    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
      if (!urlStr || !urlStr.includes("ollama.com")) {
        return originalFetch(input, init)
      }

      wlog("intercepted: " + urlStr.slice(0, 80))
      const { key } = r.use()
      wlog("injected key=" + key.slice(-4))

      const req = new Request(input, init)
      req.headers.set("Authorization", `Bearer ${key}`)

      let res = await originalFetch(req)
      wlog("response: " + res.status)

      if (res.status === 200) {
        const { warned, crited } = r.recordSuccess(key)
        if (warned) {
          wlog("weeklyWarn triggered for key=" + key.slice(-4) + " count=" + r.state[key].weeklyCount)
          const ratio = r.state[key].weeklyCount / r.weeklyRequestCap
          // ponytail: fire-and-forget，toast/appendPrompt 失敗不能中斷 response 鏈
          Promise.resolve().then(async () => {
            try {
              await notify?.toast?.("[key-rotator] " + key.slice(-8) + "(" + key.length + ") 本週用量達 " + Math.round(ratio * 100) + "%（" + r.state[key].weeklyCount + "/" + r.weeklyRequestCap + " 次），建議任務作一個段落", "warning")
              if (crited) {
                await notify?.appendPrompt?.("\n\n> [key-rotator 警示] 本 key 本週 API 用量已達警戒線（" + Math.round(ratio * 100) + "%），請盡快將目前任務收尾或切換至輕量任務。")
              }
            } catch (e) { wlog("weeklyWarn notify failed: " + (e?.message ?? e)) }
          })
        }
      }

      if (res.status === 429 || res.status === 401 || res.status === 402) {
        let reason = "rate"
        if (res.status === 401) reason = "auth"
        else if (res.status === 402) reason = "quota"
        else {
          const body = await res.clone().text().catch(() => "")
          if (/weekly/i.test(body)) reason = "weekly"
          else if (/quota|usage limit/i.test(body)) reason = "quota"
        }
        r.markBad(key, reason)
        wlog("markBad reason=" + reason + " status=" + res.status)
        const { key: key2 } = r.use()
        wlog("retry with key=" + key2.slice(-4))
        const req2 = new Request(input, init)
        req2.headers.set("Authorization", `Bearer ${key2}`)
        res = await originalFetch(req2)
        wlog("retry response: " + res.status)
      }

      return res
    }

    wlog("fetch patched OK")
  } catch (err) {
    console.error("[ollama-key-rotator] FATAL:", err?.message ?? err)
    try { fs.writeSync(LOG_FD, `[${new Date().toISOString()}] FATAL: ${err?.message ?? ""}\n`) } catch {}
  }
}

function onSessionError(event) {
  if (!event || event.type !== "session.error") return
  const err = event.properties?.error
  if (!err) return
  const status = err.data?.statusCode
  const msg = err.data?.message ?? ""
  let reason = "rate"
  if (err.name === "ProviderAuthError" || status === 401) reason = "auth"
  else if (/weekly/i.test(msg)) reason = "weekly"
  else if (/quota|Too Many|usage limit/i.test(msg)) reason = "quota"
  else if (status === 429) reason = "rate"
  if (reason === "rate" && status !== 429 && err.name !== "ProviderAuthError") return
  if (!rotatorRef) return
  rotatorRef.markBad(rotatorRef.currentKey, reason)
  wlog("markBad via event reason=" + reason)
}

// Dual-compat entrypoint:
//  - opencode 1.19.x calls server(input) and uses the returned hooks object.
//  - opencode 2.0.x reads { id } and calls setup(ctx); setup may return cleanup.
// Runtime does not need @opencode/plugin (Plugin.define is identity); the plain
// object exposes both halves so the same file loads on either major version.
export default {
  id: "ollama-key-rotator",

  async server(input) {
    const client = input?.client
    ensureStarted({
      toast: (message, variant) => client?.tui?.showToast?.({ body: { message, variant } }),
      appendPrompt: (text) => client?.tui?.appendPrompt?.({ body: { text } }),
    })
    return {
      event: async ({ event }) => onSessionError(event),
    }
  },

  async setup(ctx) {
    ensureStarted({
      toast: (message, variant) => ctx?.tui?.showToast?.({ message, variant }),
      appendPrompt: (text) => ctx?.tui?.appendPrompt?.({ text }),
    })
    const unsubs = []
    try {
      if (ctx?.event?.subscribe) {
        const u = ctx.event.subscribe((event) => onSessionError(event))
        if (typeof u === "function") unsubs.push(u)
      }
    } catch (e) { wlog("v2 event subscribe failed: " + (e?.message ?? e)) }
    return () => { for (const u of unsubs) { try { u() } catch {} } }
  },
}
