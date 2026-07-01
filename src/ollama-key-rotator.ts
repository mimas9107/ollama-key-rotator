import type { Plugin } from "@opencode-ai/plugin"

export type KeyState = { ok: boolean; nextAt: number; consecutive: number }

export type RotatorOpts = {
  keys: string[]
  cooldownMs?: number
  minSwitchMs?: number
  maxCooldownMult?: number
  consecForceRotate?: number
  now?: () => number
}

export class Rotator {
  readonly keys: string[]
  readonly cooldownMs: number
  readonly minSwitchMs: number
  readonly maxCooldownMult: number
  readonly consecForceRotate: number
  private readonly now: () => number

  state: Record<string, KeyState> = {}
  failCount: Record<string, number> = {}
  previousKey = ""
  currentKey = ""
  lastSwitchAt = 0

  constructor(opts: RotatorOpts) {
    this.keys = opts.keys
    this.cooldownMs = opts.cooldownMs ?? 60_000
    this.minSwitchMs = opts.minSwitchMs ?? 20_000
    this.maxCooldownMult = opts.maxCooldownMult ?? 8
    this.consecForceRotate = opts.consecForceRotate ?? 5
    this.now = opts.now ?? Date.now
    for (const k of this.keys) {
      this.state[k] = { ok: true, nextAt: 0, consecutive: 0 }
      this.failCount[k] = 0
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

  markBad(k: string): number {
    if (!k) return 0
    this.failCount[k] = (this.failCount[k] ?? 0) + 1
    const mult = Math.min(this.failCount[k], this.maxCooldownMult)
    const ms = this.cooldownMs * mult
    this.state[k] = { ok: false, nextAt: this.now() + ms, consecutive: 0 }
    return ms
  }

  revive(k: string): boolean {
    const st = this.state[k]
    if (!st) return false
    if (this.now() >= st.nextAt && !st.ok) {
      st.ok = true
      st.consecutive = 0
      this.failCount[k] = 0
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

const MASK = (k: string) => `…${k.slice(-4)}(${k.length})`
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
      let bad = err.name === "ProviderAuthError" || status === 401 || status === 429
      // ponytail: catch quota/rate-limit wording when type is UnknownError or anything else
      if (!bad && (msg.includes("quota") || msg.includes("Too Many") || msg.includes("rate limit") || msg.includes("usage limit"))) {
        bad = true
        dbg("markBad via message match name=", err.name, "msg=", msg.slice(0, 80))
      }
      if (!bad) {
        dbg("event.session.error unmatched name=", err.name, "status=", status ?? "(n/a)")
        return
      }
      const cooldown = r.markBad(r.currentKey)
      dbg(
        "markBad via event name=", err.name, "status=", status ?? "(n/a)",
        "key_index=", r.keys.indexOf(r.currentKey), "key=", r.currentKey ? MASK(r.currentKey) : "(none)",
        "cooldown_ms=", cooldown,
      )
    },
    "chat.headers": (input: any, output: { headers: Record<string, string> }) => {
      const providerId = input.model?.providerID
      if (providerId !== "ollama-cloud") {
        dbg("skip provider=", providerId ?? "(none)", "model=", input.model?.id ?? "(none)")
        return
      }
      const { key, switched, revived, consecutive } = r.use()
      if (switched) dbg("switch key_index=", r.keys.indexOf(key), "key=", MASK(key))
      if (revived) dbg("key revived: index=", r.keys.indexOf(key), "key=", MASK(key))
      output.headers = { ...output.headers, Authorization: `Bearer ${key}` }
      dbg(
        "inject model=", input.model?.id ?? "(none)",
        "key_index=", r.keys.indexOf(key), "key=", MASK(key),
        "consecutive=", consecutive,
      )
    },
  }
}) satisfies Plugin
