import { test, expect, describe } from "bun:test"
import {
  ModelBudgetTracker, injectUsageFlag,
  extractUsageFromJson, extractUsageFromChunks, WEEK_MS,
} from "../src/ollama-model-budget-monitor.ts"

const t0 = 1_700_000_000_000
const K1 = "key-A-abcdef1234567890"
const K2 = "key-B-abcdef1234567890"

function make(opts: Record<string, unknown> = {}) {
  return new ModelBudgetTracker({ defaultBudget: 1000, now: () => t0, ...opts } as never)
}

describe("injectUsageFlag", () => {
  test("preserves original fields and adds stream_options.include_usage", () => {
    const body = { model: "minimax-m2.5", stream: true, messages: [{ role: "user", content: "hi" }] }
    const out = injectUsageFlag(body)
    expect(out.model).toBe("minimax-m2.5")
    expect(out.stream).toBe(true)
    expect(out.messages).toEqual(body.messages)
    expect(out.stream_options).toEqual({ include_usage: true })
    expect(body).not.toHaveProperty("stream_options")
  })

  test("merges with existing stream_options", () => {
    const out = injectUsageFlag({ stream: true, stream_options: { other: 1 } })
    expect(out.stream_options).toEqual({ other: 1, include_usage: true })
  })
})

describe("extractUsageFromJson", () => {
  test("extracts prompt/completion/total", () => {
    expect(extractUsageFromJson({ usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }))
      .toEqual({ prompt: 10, completion: 20, total: 30 })
  })

  test("falls back to prompt+completion when total missing", () => {
    expect(extractUsageFromJson({ usage: { prompt_tokens: 10, completion_tokens: 20 } }))
      .toEqual({ prompt: 10, completion: 20, total: 30 })
  })

  test("falls back to prompt+completion when total_tokens is 0 (ollama minimax-m3 quirk)", () => {
    expect(extractUsageFromJson({ usage: { prompt_tokens: 0, completion_tokens: 23, total_tokens: 0 } }))
      .toEqual({ prompt: 0, completion: 23, total: 23 })
  })

  test("returns null when no usage", () => {
    expect(extractUsageFromJson({ choices: [] })).toBeNull()
  })
})

describe("extractUsageFromChunks", () => {
  const chunk = (usage: unknown) => `data: ${JSON.stringify({ choices: [], usage })}`

  test("returns last usage chunk across multiple chunks", () => {
    const lines = [
      `data: ${JSON.stringify({ choices: [{ text: "a" }] })}`,
      chunk({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }),
      chunk({ prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 }),
      "data: [DONE]",
    ]
    expect(extractUsageFromChunks(lines)).toEqual({ prompt: 5, completion: 6, total: 11 })
  })

  test("returns null when no chunk carries usage", () => {
    const lines = [`data: ${JSON.stringify({ choices: [{ text: "a" }] })}`, "data: [DONE]"]
    expect(extractUsageFromChunks(lines)).toBeNull()
  })
})

describe("record()", () => {
  test("accumulates tokens and requests with correct ratio", () => {
    const t = make()
    const r1 = t.record("m1", { prompt: 100, completion: 100, total: 200 })
    const r2 = t.record("m1", { prompt: 100, completion: 100, total: 300 })
    expect(r1.warn).toBeUndefined()
    expect(r1.crit).toBeUndefined()
    expect(r2.warn).toBeUndefined()
    expect(t.state("m1")!.tokensUsed).toBe(500)
    expect(t.state("m1")!.requests).toBe(2)
    expect(t.ratioOf("m1")).toBe(0.5)
  })

  test("warn is one-shot", () => {
    const t = make({ warnRatio: 0.5 })
    const r1 = t.record("m1", { prompt: 0, completion: 0, total: 600 })
    expect(r1.warn).toEqual({ scope: "m1", ratio: 0.6 })
    const r2 = t.record("m1", { prompt: 0, completion: 0, total: 600 })
    expect(r2.warn).toBeUndefined()
    expect(t.state("m1")!.warned).toBe(true)
  })

  test("crit one-shot and skips warn when jumping straight over", () => {
    const t = make({ warnRatio: 0.85, critRatio: 0.5 })
    const r = t.record("m1", { prompt: 0, completion: 0, total: 600 })
    expect(r.warn).toBeUndefined()
    expect(r.crit).toEqual({ scope: "m1", ratio: 0.6 })
    const r2 = t.record("m1", { prompt: 0, completion: 0, total: 600 })
    expect(r2.crit).toBeUndefined()
  })
})

describe("calibrate()", () => {
  test("reduces model and total:<keyId> to 95%, repeated calls keep shrinking", () => {
    const t = make({ feedbackRate: 0.05 })
    expect(t.calibrate("m1", K1)).toBe(950)
    expect(t.state("m1")!.budget).toBe(950)
    expect(t.totalState(K1)!.budget).toBe(950)
    expect(t.calibrate("m1", K1)).toBe(903)
    expect(t.state("m1")!.lastCalibrateAt).toBe(t0)
  })
})

describe("weekly reset", () => {
  test("zeroes usage, restores budget, clears warned flags", () => {
    let now = t0
    const t = make({ warnRatio: 0.5, now: () => now })
    t.record("m1", { prompt: 0, completion: 0, total: 600 })
    t.calibrate("m1", K1)
    expect(t.state("m1")!.warned).toBe(true)
    expect(t.state("m1")!.budget).toBe(950)
    now = t0 + WEEK_MS + 1
    const r = t.record("m1", { prompt: 0, completion: 0, total: 100 })
    expect(r.warn).toBeUndefined()
    expect(t.state("m1")!.tokensUsed).toBe(100)
    expect(t.state("m1")!.budget).toBe(1000)
    expect(t.state("m1")!.warned).toBe(false)
    expect(t.state("m1")!.requests).toBe(1)
  })

  test("model and per-key totals reset independently", () => {
    let now = t0
    const t = make({ now: () => now })
    t.record("m1", { prompt: 0, completion: 0, total: 500 }, K1)
    t.record("m1", { prompt: 0, completion: 0, total: 500 }, K2)
    now = t0 + WEEK_MS + 1
    t.record("m2", { prompt: 0, completion: 0, total: 200 }, K1)
    expect(t.totalState(K1)!.tokensUsed).toBe(200)
    expect(t.totalState(K2)!.tokensUsed).toBe(500)
    expect(t.state("m1")!.tokensUsed).toBe(1000)
    expect(t.state("m2")!.tokensUsed).toBe(200)
  })
})

describe("budgets map", () => {
  test("model not in budgets map uses defaultBudget", () => {
    const t = make({ budgets: { m1: 5000 } })
    t.record("m1", { prompt: 0, completion: 0, total: 1 })
    t.record("m2", { prompt: 0, completion: 0, total: 1 })
    expect(t.state("m1")!.budget).toBe(5000)
    expect(t.state("m2")!.budget).toBe(1000)
  })

  test("total:<keyId> uses keyTotalBudget", () => {
    const t = make({ keyTotalBudget: 9999 })
    t.record("m1", { prompt: 0, completion: 0, total: 100 }, K1)
    expect(t.totalState(K1)!.baseBudget).toBe(9999)
  })
})

describe("per-key totals", () => {
  test("keys accumulate independently and trigger waterlines independently", () => {
    const t = make({ warnRatio: 0.5 })
    const r1 = t.record("m1", { prompt: 0, completion: 0, total: 600 }, K1)
    const r2 = t.record("m1", { prompt: 0, completion: 0, total: 100 }, K2)
    expect(r1.warn).toEqual({ scope: `total:${K1}`, ratio: 0.6 })
    expect(r2.warn).toBeUndefined()
    expect(t.totalState(K1)!.warned).toBe(true)
    expect(t.totalState(K2)!.warned).toBe(false)
    expect(t.totalState(K1)!.tokensUsed).toBe(600)
    expect(t.totalState(K2)!.tokensUsed).toBe(100)
  })
})
