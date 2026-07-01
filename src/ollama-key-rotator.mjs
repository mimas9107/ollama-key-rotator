// ollama-key-rotator — OpenCode plugin.
// Intercepts fetch to ollama.com and rotates API keys on 429/401/402.

import { createRequire } from "module"
const require = createRequire(import.meta.url)
const fs = require("fs")
const LOG_FD = (() => { try { return fs.openSync("/tmp/ollama-key-rotator.log", "a") } catch { return -1 } })()

function wlog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { process.stderr.write("[ollama-key-rotator] " + msg + "\n") } catch {}
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

class Rotator {
  keys = []
  rateCooldownMs = 60_000
  quotaCooldownMs = 3_600_000
  weeklyCooldownMs = 7 * 24 * 60 * 60 * 1000
  authCooldownMs = 300_000
  minSwitchMs = 20_000
  maxCooldownMult = 8
  consecForceRotate = 5
  now = Date.now

  state = {}
  failCount = {}
  quotaFailCount = {}
  weeklyFailCount = {}
  previousKey = ""
  currentKey = ""
  lastSwitchAt = 0

  constructor(opts) {
    Object.assign(this, opts)
    this.now = opts.now || Date.now
    for (const k of this.keys) {
      this.state[k] = { ok: true, nextAt: 0, consecutive: 0 }
      this.failCount[k] = 0
      this.quotaFailCount[k] = 0
      this.weeklyFailCount[k] = 0
    }
  }

  pick() {
    const now = this.now()
    if (this.currentKey && this.state[this.currentKey].ok && now - this.lastSwitchAt < this.minSwitchMs) {
      return this.currentKey
    }
    const healthy = this.keys.filter(
      k => k !== this.previousKey && (this.state[k].ok || now >= this.state[k].nextAt),
    )
    if (healthy.length) {
      healthy.sort((a, b) => this.state[a].consecutive - this.state[b].consecutive)
      return healthy[0]
    }
    const any = this.keys.filter(k => this.state[k].ok || now >= this.state[k].nextAt)
    if (any.length) return any[0]
    return this.keys.reduce((a, b) => (this.state[a].nextAt < this.state[b].nextAt ? a : b))
  }

  markBad(k, reason = "rate") {
    if (!k) return 0
    const now = this.now()
    if (reason === "weekly") {
      this.weeklyFailCount[k] = (this.weeklyFailCount[k] ?? 0) + 1
      const mult = Math.min(this.weeklyFailCount[k], this.maxCooldownMult)
      const ms = this.weeklyCooldownMs * mult
      this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: "weekly" }
      return ms
    }
    if (reason === "quota") {
      this.quotaFailCount[k] = (this.quotaFailCount[k] ?? 0) + 1
      const mult = Math.min(this.quotaFailCount[k], this.maxCooldownMult)
      const ms = this.quotaCooldownMs * mult
      this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: "quota" }
      return ms
    }
    this.failCount[k] = (this.failCount[k] ?? 0) + 1
    const base = reason === "auth" ? this.authCooldownMs : this.rateCooldownMs
    const mult = Math.min(this.failCount[k], this.maxCooldownMult)
    const ms = base * mult
    this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: reason }
    return ms
  }

  revive(k) {
    const st = this.state[k]
    if (!st) return false
    if (st.failReason === "weekly") return false
    if (this.now() >= st.nextAt && !st.ok) {
      st.ok = true
      st.consecutive = 0
      st.failReason = undefined
      this.failCount[k] = 0
      this.quotaFailCount[k] = 0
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
}

function loadKeys() {
  return [
    process.env.OLLAMA_API_KEY_A,
    process.env.OLLAMA_API_KEY_B,
    process.env.OLLAMA_API_KEY_C,
    process.env.OLLAMA_API_KEY_D,
  ].filter(Boolean)
}

const LOG = "/tmp/ollama-key-rotator.log"

function wlog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { process.stderr.write("[ollama-key-rotator] " + msg + "\n") } catch {}
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

export default async () => {
  try {
    wlog("init starting")
    const keys = loadKeys()
    wlog("keys loaded: " + keys.length)
    if (keys.length < 2) {
      wlog("need >=2 keys, returning empty hooks")
      return {}
    }
    const r = new Rotator({ keys })

    const originalFetch = globalThis.fetch
    wlog("original fetch: " + typeof originalFetch)
    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
      if (!urlStr || !urlStr.includes("ollama.com")) {
        return originalFetch(input, init)
      }

      wlog("intercepted: " + urlStr.slice(0, 80))

      // ponytail: extract key, inject into request
      const { key } = r.use()
      wlog("injected key=" + key.slice(-4))

      const req = new Request(input, init)
      req.headers.set("Authorization", `Bearer ${key}`)

      let res = await originalFetch(req)
      wlog("response: " + res.status)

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

    return {
      event: async ({ event }) => {
        if (event.type !== "session.error") return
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
        r.markBad(r.currentKey, reason)
        wlog("markBad via event reason=" + reason)
      },
    }
  } catch (err) {
    console.error("[ollama-key-rotator] FATAL:", err?.message ?? err)
    try { fs.writeSync(LOG_FD, `[${new Date().toISOString()}] FATAL: ${err?.message ?? ""}\n`) } catch {}
    return {}
  }
}
