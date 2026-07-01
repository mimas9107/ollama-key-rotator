import type { Plugin } from "@opencode-ai/plugin"

export type KeyState = { 
  ok: boolean; 
  nextAt: number; 
  consecutive: number;
  markedBadAt?: number;
  failReason?: string;
}

export type FailReason = "auth" | "quota" | "weekly" | "rate"

export type RotatorOpts = {
  keys: string[]
  rateCooldownMs?: number
  quotaCooldownMs?: number
  weeklyCooldownMs?: number
  authCooldownMs?: number
  minSwitchMs?: number
  maxCooldownMult?: number
  consecForceRotate?: number
  now?: () => number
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
  private readonly now: () => number

  state: Record<string, KeyState> = {}
  failCount: Record<string, number> = {}
  quotaFailCount: Record<string, number> = {}
  weeklyFailCount: Record<string, number> = {}
  previousKey = ""
  currentKey = ""
  lastSwitchAt = 0

  constructor(opts: RotatorOpts) {
    this.keys = opts.keys
    this.rateCooldownMs = opts.rateCooldownMs ?? 60_000
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 3_600_000  // 1 hour
    this.weeklyCooldownMs = opts.weeklyCooldownMs ?? 7 * 24 * 60 * 60 * 1000  // 7 days
    this.authCooldownMs = opts.authCooldownMs ?? 300_000  // 5 min
    this.minSwitchMs = opts.minSwitchMs ?? 20_000
    this.maxCooldownMult = opts.maxCooldownMult ?? 8
    this.consecForceRotate = opts.consecForceRotate ?? 5
    this.now = opts.now ?? Date.now
    for (const k of this.keys) {
      this.state[k] = { ok: true, nextAt: 0, consecutive: 0 }
      this.failCount[k] = 0
      this.quotaFailCount[k] = 0
      this.weeklyFailCount[k] = 0
    }
  }

  pick(): string {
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

  markBad(k: string, reason: FailReason = "rate"): number {
    if (!k) return 0
    const now = this.now()
    
    // weekly: 7 day cooldown, separate counter, never auto-revive
    if (reason === "weekly") {
      this.weeklyFailCount[k] = (this.weeklyFailCount[k] ?? 0) + 1
      const mult = Math.min(this.weeklyFailCount[k], this.maxCooldownMult)
      const ms = this.weeklyCooldownMs * mult
      this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: "weekly" }
      return ms
    }

    // quota: 1h base, separate counter (long-reset failures)
    if (reason === "quota") {
      this.quotaFailCount[k] = (this.quotaFailCount[k] ?? 0) + 1
      const mult = Math.min(this.quotaFailCount[k], this.maxCooldownMult)
      const ms = this.quotaCooldownMs * mult
      this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: "quota" }
      return ms
    }

    // auth or rate: share failCount, different base
    this.failCount[k] = (this.failCount[k] ?? 0) + 1
    const base = reason === "auth" ? this.authCooldownMs : this.rateCooldownMs
    const mult = Math.min(this.failCount[k], this.maxCooldownMult)
    const ms = base * mult
    this.state[k] = { ok: false, nextAt: now + ms, consecutive: 0, markedBadAt: now, failReason: reason }
    return ms
  }

  revive(k: string): boolean {
    const st = this.state[k]
    if (!st) return false
    // weekly 失败不自动复活（需要外部重置）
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
}

const MASK = (k: string, nextAt?: number) => {
  const base = `…${k.slice(-4)}(${k.length})`
  if (!nextAt) return base
  const mins = Math.round((nextAt - Date.now()) / 60_000)
  if (mins <= 0) return base
  return `${base}@${mins}m`
}
const LOG = process.env.OLLAMA_KEY_ROTATOR_LOG ?? "/tmp/ollama-key-rotator.log"
function dbg(...args: unknown[]) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}\n`
  Bun.write(LOG, line, { append: true }).catch(() => {})
}

function loadKeys(): string[] {
  return [
    process.env.OLLAMA_API_KEY_A,
    process.env.OLLAMA_API_KEY_B,
    process.env.OLLAMA_API_KEY_C,
    process.env.OLLAMA_API_KEY_D,
  ].filter((k): k is string => !!k)
}

export default (async () => {
  const keys = loadKeys()
  if (keys.length < 2) {
    dbg("WARN need ≥2 keys (found", keys.length, ")")
    console.warn("[ollama-key-rotator] need ≥2 keys via OLLAMA_API_KEY_A, OLLAMA_API_KEY_B")
    return {}
  }
  dbg("init OK keys=", keys.length)
  const r = new Rotator({ keys })

  return {
    event: async ({ event }: { event: { type: string; properties?: { error?: any } } }) => {
      if (event.type !== "session.error") return
      const err = event.properties?.error as
        | { name: string; data?: { providerID?: string; statusCode?: number; isRetryable?: boolean; message?: string } }
        | undefined
      if (!err) {
        dbg("event.session.error without error object")
        return
      }
      const status = err.data?.statusCode
      const msg = err.data?.message ?? ""
      dbg("session.error raw name=", err.name, "status=", status ?? "(n/a)", "msg=", msg.slice(0, 100))

      let reason: FailReason = "rate"
      if (err.name === "ProviderAuthError" || status === 401) {
        reason = "auth"
      } else if (/weekly/i.test(msg)) {
        reason = "weekly"
      } else if (/quota|Too Many|usage limit/i.test(msg)) {
        reason = "quota"
      } else if (status === 429) {
        reason = "rate"
      }

      if (reason === "rate" && status !== 429 && err.name !== "ProviderAuthError") {
        dbg("event.session.error not a key failure, skipping")
        return
      }

      const cooldown = r.markBad(r.currentKey, reason)
      const st = r.state[r.currentKey]
      dbg(
        "markBad reason=", reason, "name=", err.name, "status=", status ?? "(n/a)",
        "key_index=", r.keys.indexOf(r.currentKey), "key=", r.currentKey ? MASK(r.currentKey, st?.nextAt) : "(none)",
        "cooldown_ms=", cooldown, "nextAt=", st?.nextAt ? new Date(st.nextAt).toISOString() : "(n/a)",
      )
    },
    "chat.message": async (input: any, output: { message?: any; parts?: { type?: string; text?: string }[] }) => {
      // ponytail: fallback — scan every response for quota/key-failure text
      const providerId = input.model?.providerID
      if (providerId !== "ollama-cloud") return
      const text = (output.parts ?? []).map(p => p.text ?? "").join(" ")
      const errMsg = text.match(/(Too Many Requests|usage limit|quota|weekly limit|rate limit)/i)
      if (!errMsg) return
      const match = errMsg[1]
      let reason: FailReason = "rate"
      if (/weekly/i.test(match)) reason = "weekly"
      else if (/quota|usage limit/i.test(match)) reason = "quota"
      r.markBad(r.currentKey, reason)
      const st = r.state[r.currentKey]
      dbg(
        "markBad via chat.message reason=", reason,
        "key_index=", r.keys.indexOf(r.currentKey), "key=", r.currentKey ? MASK(r.currentKey, st?.nextAt) : "(none)",
        "matched=", match,
      )
    },
    "chat.headers": (input: any, output: { headers: Record<string, string> }) => {
      const providerId = input.model?.providerID
      if (providerId !== "ollama-cloud") {
        dbg("skip provider=", providerId ?? "(none)", "model=", input.model?.id ?? "(none)")
        return
      }
      const { key, switched, revived, consecutive } = r.use()
      const st = r.state[key]
      if (switched) dbg("switch key_index=", r.keys.indexOf(key), "key=", MASK(key, st?.nextAt))
      if (revived) dbg("key revived: index=", r.keys.indexOf(key), "key=", MASK(key))
      output.headers = { ...output.headers, Authorization: `Bearer ${key}` }
      dbg(
        "inject model=", input.model?.id ?? "(none)",
        "key_index=", r.keys.indexOf(key), "key=", MASK(key, st?.nextAt),
        "consecutive=", consecutive,
      )
    },
  }
}) satisfies Plugin
