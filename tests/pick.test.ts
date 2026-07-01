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

  test("quota failure uses 1h base, separate counter", () => {
    const r = make(t0)
    expect(r.markBad(KEYS[0], "quota")).toBe(3_600_000)
    expect(r.markBad(KEYS[0], "quota")).toBe(7_200_000)
    expect(r.quotaFailCount[KEYS[0]]).toBe(2)
    expect(r.failCount[KEYS[0]]).toBe(0)
  })

  test("auth failure uses 5min base", () => {
    const r = make(t0)
    expect(r.markBad(KEYS[0], "auth")).toBe(300_000)
    expect(r.markBad(KEYS[0], "auth")).toBe(600_000)
  })

  test("weekly failure uses 7d base, never revived", () => {
    const r = make(t0)
    r.markBad(KEYS[0], "weekly")
    expect(r.state[KEYS[0]].nextAt - t0).toBe(7 * 24 * 60 * 60 * 1000)
    expect(r.revive(KEYS[0])).toBe(false)
  })

  test("quota key revives after cooldown expires", () => {
    const r = make(t0)
    r.markBad(KEYS[0], "quota")
    expect(r.revive(KEYS[0])).toBe(false)
    r.state[KEYS[0]].nextAt = t0 - 1
    expect(r.revive(KEYS[0])).toBe(true)
    expect(r.quotaFailCount[KEYS[0]]).toBe(0)
  })

test("counters are independent per reason", () => {
  const r = make(t0)
  r.markBad(KEYS[0], "rate")
  r.markBad(KEYS[0], "rate")
  r.markBad(KEYS[0], "quota")
  r.markBad(KEYS[0], "auth")
  r.markBad(KEYS[0], "weekly")
  expect(r.failCount[KEYS[0]]).toBe(3)  // rate + auth share this counter
  expect(r.quotaFailCount[KEYS[0]]).toBe(1)
  expect(r.weeklyFailCount[KEYS[0]]).toBe(1)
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
})
