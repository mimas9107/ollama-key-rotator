import { test, expect, describe } from "bun:test"
import { Rotator } from "../src/ollama-key-rotator.ts"

const KEYS = ["key-A-abcdef1234567890", "key-B-abcdef1234567890", "key-C-abcdef1234567890"]
const t0 = 1_700_000_000_000

function make(now = t0) {
  return new Rotator({ keys: KEYS, now: () => now })
}

describe("pick()", () => {
  test("returns first key on first call", () => {
    const r = make()
    expect(r.pick()).toBe(KEYS[0])
  })

  test("stays on current key inside minSwitchMs window", () => {
    const r = make(t0)
    r.currentKey = KEYS[1]
    r.lastSwitchAt = t0 - 5_000
    expect(r.pick()).toBe(KEYS[1])
  })

  test("rotates after minSwitchMs elapsed", () => {
    const r = make(t0)
    r.currentKey = KEYS[0]
    r.lastSwitchAt = t0 - 25_000
    r.previousKey = KEYS[1]
    expect([KEYS[0], KEYS[1], KEYS[2]]).toContain(r.pick())
  })

  test("skips the previous key when healthy alternatives exist", () => {
    const r = make(t0)
    r.currentKey = KEYS[0]
    r.previousKey = KEYS[1]
    r.lastSwitchAt = t0 - 25_000
    expect(r.pick()).not.toBe(KEYS[1])
  })

  test("falls back to earliest-revival key when all are cooling", () => {
    const r = make(t0)
    for (const k of KEYS) r.state[k] = { ok: false, nextAt: t0 + 60_000, consecutive: 0 }
    r.state[KEYS[2]].nextAt = t0 + 30_000
    r.currentKey = KEYS[0]
    r.lastSwitchAt = t0 - 25_000
    r.previousKey = KEYS[0]
    expect(r.pick()).toBe(KEYS[2])
  })

  test("skips retired keys even when healthy", () => {
    const r = make()
    r.state[KEYS[0]] = { ok: true, nextAt: 0, consecutive: 0, retired: true }
    r.currentKey = KEYS[0]
    r.lastSwitchAt = 0
    const picked = r.pick()
    expect(picked).not.toBe(KEYS[0])
    expect(KEYS).toContain(picked)
  })
})

describe("hasHealthy()", () => {
  test("true for a fresh rotator", () => {
    expect(make().hasHealthy()).toBe(true)
  })

  test("false when every key is cooling down", () => {
    const r = make(t0)
    for (const k of KEYS) r.state[k] = { ok: false, nextAt: t0 + 60_000, consecutive: 0 }
    expect(r.hasHealthy()).toBe(false)
  })

  test("true once a cooling key's nextAt has passed", () => {
    const r = make(t0)
    for (const k of KEYS) r.state[k] = { ok: false, nextAt: t0 + 60_000, consecutive: 0 }
    r.state[KEYS[0]].nextAt = t0 - 1
    expect(r.hasHealthy()).toBe(true)
  })

  test("ignores retired keys even if not cooling", () => {
    const r = make(t0)
    for (const k of KEYS) r.state[k] = { ok: false, nextAt: 0, consecutive: 0, retired: true }
    expect(r.hasHealthy()).toBe(false)
  })
})

describe("markBad()", () => {
  test("first failure -> 1x cooldown", () => {
    const r = make(t0)
    const ms = r.markBad(KEYS[0])
    expect(ms).toBe(60_000)
    expect(r.state[KEYS[0]].ok).toBe(false)
    expect(r.state[KEYS[0]].nextAt).toBe(t0 + 60_000)
  })

  test("linear backoff: 60s -> 120s -> 180s -> 240s", () => {
    const r = make(t0)
    expect(r.markBad(KEYS[0])).toBe(60_000)
    expect(r.markBad(KEYS[0])).toBe(120_000)
    expect(r.markBad(KEYS[0])).toBe(180_000)
    expect(r.markBad(KEYS[0])).toBe(240_000)
  })

  test("caps at maxCooldownMult", () => {
    const r = make(t0)
    for (let i = 0; i < 12; i++) r.markBad(KEYS[0])
    expect(r.state[KEYS[0]].nextAt - t0).toBe(60_000 * 8)
  })

  test("empty key is a no-op", () => {
    const r = make(t0)
    expect(r.markBad("")).toBe(0)
    expect(r.failCount[""]).toBeUndefined()
  })

  test("quota failure uses fixed 5h, no multiplier", () => {
    const r = make(t0)
    expect(r.markBad(KEYS[0], "quota")).toBe(18_000_000)
    expect(r.markBad(KEYS[0], "quota")).toBe(18_000_000)
    expect(r.failCount[KEYS[0]]).toBe(2)
  })

  test("auth failure uses 5min base", () => {
    const r = make(t0)
    expect(r.markBad(KEYS[0], "auth")).toBe(300_000)
    expect(r.markBad(KEYS[0], "auth")).toBe(600_000)
  })

  test("weekly failure uses fixed 7d, revives after expiry", () => {
    const r = make(t0)
    r.markBad(KEYS[0], "weekly")
    expect(r.state[KEYS[0]].nextAt - t0).toBe(7 * 24 * 60 * 60 * 1000)
    expect(r.revive(KEYS[0])).toBe(false)
    r.state[KEYS[0]].nextAt = t0 - 1
    expect(r.revive(KEYS[0])).toBe(true)
    expect(r.failCount[KEYS[0]]).toBe(0)
  })
})

describe("retire()", () => {
  test("3 consecutive auth failures trigger retire", () => {
    const r = make(t0)
    r.markBad(KEYS[0], "auth")
    expect(r.state[KEYS[0]].retired).toBeUndefined()
    r.markBad(KEYS[0], "auth")
    expect(r.state[KEYS[0]].retired).toBeUndefined()
    r.markBad(KEYS[0], "auth")
    expect(r.state[KEYS[0]].retired).toBe(true)
  })

  test("retired key does not revive", () => {
    const r = make(t0)
    r.markBad(KEYS[0], "auth")
    r.markBad(KEYS[0], "auth")
    r.markBad(KEYS[0], "auth")
    expect(r.state[KEYS[0]].retired).toBe(true)
    expect(r.revive(KEYS[0])).toBe(false)
  })

  test("rate failures do not retire regardless of count", () => {
    const r = make(t0)
    for (let i = 0; i < 10; i++) r.markBad(KEYS[0], "rate")
    expect(r.state[KEYS[0]].retired).toBeUndefined()
  })
})

describe("weeklyRequest", () => {
  test("recordSuccess increments weeklyCount", () => {
    const r = make(t0)
    r.recordSuccess(KEYS[0])
    r.recordSuccess(KEYS[0])
    expect(r.state[KEYS[0]].weeklyCount).toBe(2)
  })

  test("returns {warned:false,crited:false} below warn ratio", () => {
    const r = new Rotator({ keys: KEYS, now: () => t0, weeklyRequestCap: 10, weeklyRequestWarnRatio: 0.5, weeklyRequestCritRatio: 0.9 })
    expect(r.recordSuccess(KEYS[0])).toEqual({ warned: false, crited: false })
    expect(r.recordSuccess(KEYS[0])).toEqual({ warned: false, crited: false })
    expect(r.state[KEYS[0]].weeklyWarn).toBeFalsy()
  })

  test("returns warned once exactly at warn ratio", () => {
    const r = new Rotator({ keys: KEYS, now: () => t0, weeklyRequestCap: 10, weeklyRequestWarnRatio: 0.5, weeklyRequestCritRatio: 0.9 })
    let res: { warned: boolean; crited: boolean } | undefined
    for (let i = 0; i < 5; i++) res = r.recordSuccess(KEYS[0])
    expect(res!.warned).toBe(true)
    expect(res!.crited).toBe(false)
    expect(r.state[KEYS[0]].weeklyWarn).toBe(true)
  })

  test("returns crited at crit ratio and stays one-shot", () => {
    const r = new Rotator({ keys: KEYS, now: () => t0, weeklyRequestCap: 10, weeklyRequestWarnRatio: 0.5, weeklyRequestCritRatio: 0.9 })
    let res: { warned: boolean; crited: boolean } | undefined
    for (let i = 0; i < 9; i++) res = r.recordSuccess(KEYS[0])
    expect(res!.warned).toBe(false)
    expect(res!.crited).toBe(true)
    expect(r.recordSuccess(KEYS[0])).toEqual({ warned: false, crited: false })
    expect(r.state[KEYS[0]].weeklyCritWarn).toBe(true)
  })

  test("weekly flags and weeklyCount reset on revive", () => {
    const r = new Rotator({ keys: KEYS, now: () => t0, weeklyRequestCap: 10, weeklyRequestWarnRatio: 0.5, weeklyRequestCritRatio: 0.9 })
    for (let i = 0; i < 10; i++) r.recordSuccess(KEYS[0])
    expect(r.state[KEYS[0]].weeklyCritWarn).toBe(true)
    r.markBad(KEYS[0], "weekly")
    r.state[KEYS[0]].nextAt = t0 - 1
    r.revive(KEYS[0])
    expect(r.state[KEYS[0]].weeklyWarn).toBe(false)
    expect(r.state[KEYS[0]].weeklyCritWarn).toBe(false)
    expect(r.state[KEYS[0]].weeklyCount).toBe(0)
  })

  test("weekly flags are per-key, do not bleed to other keys", () => {
    const r = new Rotator({ keys: KEYS, now: () => t0, weeklyRequestCap: 10, weeklyRequestWarnRatio: 0.5, weeklyRequestCritRatio: 0.9 })
    for (let i = 0; i < 10; i++) r.recordSuccess(KEYS[0])
    expect(r.state[KEYS[0]].weeklyCritWarn).toBe(true)
    expect(r.state[KEYS[1]].weeklyWarn).toBeFalsy()
    expect(r.state[KEYS[2]].weeklyWarn).toBeFalsy()
  })
})

describe("use()", () => {
  test("consecutive counter increments when sticking", () => {
    let now = t0
    const r = new Rotator({ keys: KEYS, now: () => now })
    const a = r.use()
    now += 1_000
    const b = r.use()
    now += 1_000
    const c = r.use()
    expect(a.key).toBe(KEYS[0])
    expect(b.key).toBe(KEYS[0])
    expect(c.key).toBe(KEYS[0])
    expect(a.consecutive).toBe(1)
    expect(b.consecutive).toBe(2)
    expect(c.consecutive).toBe(3)
  })

  test("revive resets failCount on the picked key", () => {
    let now = t0
    const r = new Rotator({ keys: KEYS, now: () => now })
    r.markBad(KEYS[0])
    r.markBad(KEYS[0])
    expect(r.failCount[KEYS[0]]).toBe(2)
    r.state[KEYS[0]].nextAt = t0 - 1
    r.state[KEYS[1]].ok = false; r.state[KEYS[1]].nextAt = t0 + 60_000
    r.state[KEYS[2]].ok = false; r.state[KEYS[2]].nextAt = t0 + 60_000
    r.currentKey = KEYS[0]
    r.lastSwitchAt = t0
    now += 25_000
    r.use()
    expect(r.failCount[KEYS[0]]).toBe(0)
  })

  test("retired key never picked by use()", () => {
    let now = t0
    const r = new Rotator({ keys: KEYS, now: () => now })
    r.retire(KEYS[0])
    r.retire(KEYS[1])
    expect(r.state[KEYS[0]].retired).toBe(true)
    expect(r.state[KEYS[1]].retired).toBe(true)
    const u = r.use()
    expect(u.key).toBe(KEYS[2])
  })

  test("unretired key becomes available again", () => {
    const r = make(t0)
    r.retire(KEYS[0])
    r.retire(KEYS[1])
    r.unretire(KEYS[0])
    expect(r.state[KEYS[0]].retired).toBe(false)
    expect(r.state[KEYS[0]].ok).toBe(true)
    const u = r.use()
    expect(u.key).toBe(KEYS[0])
  })
})
