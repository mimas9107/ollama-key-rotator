import { createRequire } from "module"

const require = createRequire(import.meta.url)
const fs = require("fs") as typeof import("fs")

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000

export type Usage = { prompt: number; completion: number; total: number }

export type ScopeState = {
  baseBudget: number
  budget: number
  tokensUsed: number
  requests: number
  weekStartedAt: number
  warned: boolean
  critWarned: boolean
  lastCalibrateAt: number
}

export type Alert = { scope: string; ratio: number }
export type RecordResult = { warn?: Alert; crit?: Alert }

export type TrackerOpts = {
  defaultBudget: number
  budgets?: Record<string, number>
  keyTotalBudget?: number
  warnRatio?: number
  critRatio?: number
  feedbackRate?: number
  persistPath?: string
  now?: () => number
}

export type PersistedState = {
  version: number
  savedAt: number
  models: Record<string, ScopeState>
  totals: Record<string, ScopeState>
}

export function injectUsageFlag(body: Record<string, unknown>): Record<string, unknown> {
  return {
    ...body,
    stream_options: {
      ...(typeof body.stream_options === "object" && body.stream_options
        ? (body.stream_options as Record<string, unknown>)
        : {}),
      include_usage: true,
    },
  }
}

export function extractUsageFromJson(obj: Record<string, unknown>): Usage | null {
  const u = obj?.usage
  if (!u || typeof u !== "object") return null
  const usage = u as Record<string, number>
  const prompt = usage.prompt_tokens ?? 0
  const completion = usage.completion_tokens ?? 0
  const total = usage.total_tokens || prompt + completion
  return { prompt, completion, total }
}

export function extractUsageFromChunks(lines: string[]): Usage | null {
  let usage: Usage | null = null
  for (const line of lines) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      const parsed = extractUsageFromJson(JSON.parse(payload))
      if (parsed) usage = parsed
    } catch {}
  }
  return usage
}

export class ModelBudgetTracker {
  readonly defaultBudget: number
  readonly budgets: Record<string, number>
  readonly keyTotalBudget: number
  readonly warnRatio: number
  readonly critRatio: number
  readonly feedbackRate: number
  readonly persistPath?: string
  private readonly now: () => number

  models: Record<string, ScopeState> = {}
  totals: Record<string, ScopeState> = {}

  constructor(opts: TrackerOpts) {
    this.defaultBudget = opts.defaultBudget
    this.budgets = opts.budgets ?? {}
    this.keyTotalBudget = opts.keyTotalBudget ?? opts.defaultBudget
    this.warnRatio = opts.warnRatio ?? 0.85
    this.critRatio = opts.critRatio ?? 0.95
    this.feedbackRate = opts.feedbackRate ?? 0.05
    this.persistPath = opts.persistPath
    this.now = opts.now ?? Date.now
    if (opts.persistPath) this.restoreFromDisk(opts.persistPath)
  }

  private budgetFor(model: string): number {
    return this.budgets[model] ?? this.defaultBudget
  }

  private ensureModel(model: string): ScopeState {
    let st = this.models[model]
    if (!st) {
      const budget = this.budgetFor(model)
      st = {
        baseBudget: budget, budget, tokensUsed: 0, requests: 0,
        weekStartedAt: 0, warned: false, critWarned: false, lastCalibrateAt: 0,
      }
      this.models[model] = st
    }
    return st
  }

  private ensureTotal(keyId: string): ScopeState {
    let st = this.totals[keyId]
    if (!st) {
      const budget = this.keyTotalBudget
      st = {
        baseBudget: budget, budget, tokensUsed: 0, requests: 0,
        weekStartedAt: 0, warned: false, critWarned: false, lastCalibrateAt: 0,
      }
      this.totals[keyId] = st
    }
    return st
  }

  private resetIfWeekly(st: ScopeState): void {
    const now = this.now()
    if (!st.weekStartedAt) {
      st.weekStartedAt = now
      return
    }
    if (now - st.weekStartedAt >= WEEK_MS) {
      st.tokensUsed = 0
      st.requests = 0
      st.warned = false
      st.critWarned = false
      st.budget = st.baseBudget
      st.weekStartedAt = now
    }
  }

  record(model: string, usage: Usage, keyId?: string): RecordResult {
    const result: RecordResult = {}
    const apply = (scope: string, st: ScopeState): void => {
      this.resetIfWeekly(st)
      st.tokensUsed += usage.total ?? usage.prompt + usage.completion
      st.requests += 1
      const ratio = st.tokensUsed / st.budget
      if (!st.warned && ratio >= this.warnRatio) {
        st.warned = true
        result.warn = { scope, ratio }
      }
      if (!st.critWarned && ratio >= this.critRatio) {
        st.critWarned = true
        result.crit = { scope, ratio }
      }
    }
    apply(model, this.ensureModel(model))
    if (keyId) apply(`total:${keyId}`, this.ensureTotal(keyId))
    this.save()
    return result
  }

  calibrate(model: string, keyId?: string): number {
    const now = this.now()
    const apply = (st: ScopeState): void => {
      this.resetIfWeekly(st)
      st.budget = Math.round(st.budget * (1 - this.feedbackRate))
      st.lastCalibrateAt = now
    }
    apply(this.ensureModel(model))
    if (keyId) apply(this.ensureTotal(keyId))
    this.save()
    return this.models[model].budget
  }

  ratioOf(model: string): number | null {
    const st = this.models[model]
    return st ? st.tokensUsed / st.budget : null
  }

  state(model: string): ScopeState | undefined {
    return this.models[model]
  }

  totalState(keyId: string): ScopeState | undefined {
    return this.totals[keyId]
  }

  restore(json: PersistedState): void {
    if (json?.version === 1) {
      this.models = json.models ?? {}
      this.totals = json.totals ?? {}
    }
  }

  toJSON(): PersistedState {
    return { version: 1, savedAt: this.now(), models: this.models, totals: this.totals }
  }

  private restoreFromDisk(path: string): void {
    try {
      this.restore(JSON.parse(fs.readFileSync(path, "utf-8")) as PersistedState)
    } catch {}
  }

  private save(): void {
    if (!this.persistPath) return
    try {
      const data = JSON.stringify(this.toJSON())
      const tmp = this.persistPath + ".tmp"
      try { fs.writeFileSync(tmp, data, "utf-8") } catch {}
      try { fs.renameSync(tmp, this.persistPath) } catch {}
    } catch {}
  }
}
