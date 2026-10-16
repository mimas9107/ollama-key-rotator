import { createRequire } from "module"
const require = createRequire(import.meta.url)
const fs = require("fs")
const path = require("path")
const os = require("os")

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const LOG = process.env.OLLAMA_MODEL_BUDGET_LOG || "/tmp/ollama-model-budget-monitor.log"
const LOG_FD = (() => { try { return fs.openSync(LOG, "a") } catch { return -1 } })()

let LOG_ENABLED = true

function wlog(msg) {
  if (!LOG_ENABLED) return
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

function wlogForce(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  if (LOG_FD >= 0) { try { fs.writeSync(LOG_FD, line) } catch {} }
}

function defaultPersistPath() {
  return process.env.OLLAMA_MODEL_BUDGET_STATE ||
    path.join(os.homedir(), ".config", "opencode", "ollama-model-budget-state.json")
}

function loadBudgets() {
  const out = {}
  for (const pair of (process.env.OLLAMA_MODEL_BUDGETS ?? "").split(",")) {
    const [model, budget] = pair.split(":").map(s => s.trim())
    if (model) {
      const n = parseInt(budget, 10)
      if (!isNaN(n)) out[model] = n
    }
  }
  return out
}

function maskKey(authHeader) {
  if (!authHeader) return ""
  const m = /^Bearer\s+(\S+)/.exec(authHeader)
  if (!m) return ""
  const k = m[1]
  return k.slice(-8) + "(" + k.length + ")"
}

function injectUsageFlag(body) {
  return {
    ...body,
    stream_options: {
      ...(typeof body.stream_options === "object" && body.stream_options ? body.stream_options : {}),
      include_usage: true,
    },
  }
}

function extractUsageFromJson(obj) {
  const u = obj?.usage
  if (!u || typeof u !== "object") return null
  const prompt = u.prompt_tokens ?? 0
  const completion = u.completion_tokens ?? 0
  const total = u.total_tokens || prompt + completion
  return { prompt, completion, total }
}

function extractUsageFromChunks(lines) {
  let usage = null
  for (const line of lines) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      const u = extractUsageFromJson(JSON.parse(payload))
      if (u) usage = u
    } catch {}
  }
  return usage
}

class ModelBudgetTracker {
  constructor(opts) {
    this.defaultBudget = opts.defaultBudget
    this.budgets = opts.budgets || {}
    this.keyTotalBudget = opts.keyTotalBudget ?? opts.defaultBudget
    this.warnRatio = opts.warnRatio ?? 0.85
    this.critRatio = opts.critRatio ?? 0.95
    this.feedbackRate = opts.feedbackRate ?? 0.05
    this.persistPath = opts.persistPath
    this.now = opts.now || Date.now
    this.models = {}
    this.totals = {}
    if (opts.persistPath) this.restoreFromDisk(opts.persistPath)
  }

  budgetFor(model) {
    return this.budgets[model] ?? this.defaultBudget
  }

  ensureModel(model) {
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

  ensureTotal(keyId) {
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

  resetIfWeekly(scopeName, st) {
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
      wlog(`weekly reset model=${scopeName} tokensUsed=0 budget=${st.baseBudget}`)
    }
  }

  record(model, usage, keyId) {
    const result = {}
    const apply = (scope, st) => {
      this.resetIfWeekly(scope, st)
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

  calibrate(model, keyId) {
    const now = this.now()
    const apply = (scope, st) => {
      this.resetIfWeekly(scope, st)
      st.budget = Math.round(st.budget * (1 - this.feedbackRate))
      st.lastCalibrateAt = now
    }
    apply(model, this.ensureModel(model))
    if (keyId) apply(`total:${keyId}`, this.ensureTotal(keyId))
    this.save()
    return this.models[model].budget
  }

  state(model) { return this.models[model] }
  totalState(keyId) { return this.totals[keyId] }

  restore(json) {
    if (json && json.version === 1) {
      this.models = json.models || {}
      this.totals = json.totals || {}
    }
  }

  toJSON() {
    return { version: 1, savedAt: this.now(), models: this.models, totals: this.totals }
  }

  restoreFromDisk(persistPath) {
    try {
      this.restore(JSON.parse(fs.readFileSync(persistPath, "utf-8")))
    } catch {}
  }

  save() {
    if (!this.persistPath) return
    try {
      const data = JSON.stringify(this.toJSON())
      const tmp = this.persistPath + ".tmp"
      try { fs.writeFileSync(tmp, data, "utf-8") } catch {}
      try { fs.renameSync(tmp, this.persistPath) } catch {}
    } catch {}
  }
}

function scopeLabel(scope) {
  return scope.startsWith("total:") ? "key " + scope.slice(6) : scope
}

function notify(ui, alerts, keyId) {
  const alert = alerts?.crit ?? alerts?.warn
  if (!alert) return
  const pct = Math.round(alert.ratio * 100)
  const label = scopeLabel(alert.scope)
  Promise.resolve().then(async () => {
    try {
      if (alerts.crit) {
        await ui?.toast?.(`[model-budget] ${label} 本週用量達 ${pct}%，建議收尾目前任務或切換輕量模型`, "error")
        await ui?.appendPrompt?.(`\n\n> [model-budget 警示] ${label} 本週用量已達 ${pct}%，建議收尾目前任務或切換輕量模型。`)
      } else {
        await ui?.toast?.(`[model-budget] ${label} 本週用量達 ${pct}%，請留意配額`, "warning")
      }
    } catch (e) { wlog(`notify failed: ${e?.message ?? e}`) }
  })
}

function handleRecord(ui, tracker, model, keyId, usage, alerts) {
  const ms = tracker.state(model)
  wlog(`count model=${model} key=${keyId || "(none)"} tokens=${usage.total} modelUsed=${ms.tokensUsed} ratio=${(ms.tokensUsed / ms.budget).toFixed(2)}`)
  if (keyId) {
    const ts = tracker.totalState(keyId)
    wlog(`count model=total:${keyId} tokens=${usage.total} keyTotal=${ts.tokensUsed} ratio=${(ts.tokensUsed / ts.budget).toFixed(2)}`)
  }
  if (alerts.warn) wlog(`warn model=${alerts.warn.scope} ratio=${alerts.warn.ratio.toFixed(2)} budget=${ms.budget} tokensUsed=${ms.tokensUsed}`)
  if (alerts.crit) wlog(`crit model=${alerts.crit.scope} ratio=${alerts.crit.ratio.toFixed(2)}`)
  notify(ui, alerts, keyId)
}

async function consumeStream(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let usage = null
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      try {
        const u = extractUsageFromJson(JSON.parse(payload))
        if (u) usage = u
      } catch {}
    }
  }
  return usage
}

const GLOBAL_KEY = "__ollamaModelBudgetMonitor"

function ensureStarted(ui) {
  const g = globalThis[GLOBAL_KEY] = globalThis[GLOBAL_KEY] || { initialized: false, fetchPatched: false }
  if (g.initialized) {
    wlog("init skipped (cross-instance already initialized)")
    return
  }
  g.initialized = true
  try {
    try {
      const persisted = JSON.parse(fs.readFileSync(defaultPersistPath(), "utf-8"))
      if (persisted.logEnabled !== undefined) LOG_ENABLED = persisted.logEnabled
    } catch {}
    wlog("init starting")
    const defaultBudget = parseInt(process.env.OLLAMA_MODEL_DEFAULT_BUDGET ?? "10000000", 10)
    const tracker = new ModelBudgetTracker({
      defaultBudget,
      budgets: loadBudgets(),
      keyTotalBudget: parseInt(process.env.OLLAMA_KEY_TOTAL_BUDGET ?? String(defaultBudget), 10),
      warnRatio: parseFloat(process.env.OLLAMA_MODEL_WARN_RATIO ?? "0.85"),
      critRatio: parseFloat(process.env.OLLAMA_MODEL_CRIT_RATIO ?? "0.95"),
      feedbackRate: parseFloat(process.env.OLLAMA_MODEL_FEEDBACK_RATE ?? "0.05"),
      persistPath: defaultPersistPath(),
    })
    wlog("init OK plugin=ollama-model-budget-monitor")

    if (g.fetchPatched) {
      wlog("fetch patch skipped (cross-instance already patched)")
    } else {
      g.fetchPatched = true
      const originalFetch = globalThis.fetch
      globalThis.fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
        if (!urlStr || !urlStr.includes("ollama.com") || !urlStr.includes("/v1/chat/completions")) {
          return originalFetch(input, init)
        }
        try {
          const req = new Request(input, init)
          if (req.method !== "POST") return originalFetch(input, init)
          const bodyText = await req.text()
          if (!bodyText) return originalFetch(input, init)
          let body
          try {
            body = JSON.parse(bodyText)
          } catch {
            wlog("body not JSON, pass-through")
            return originalFetch(input, init)
          }
          const model = body.model
          const stream = body.stream === true
          if (!model) return originalFetch(input, init)
          const keyId = maskKey(req.headers.get("authorization"))
          if (!keyId) wlog("no Authorization header, model-only count")

          const modifiedReq = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            body: JSON.stringify(injectUsageFlag(body)),
          })
          const res = await originalFetch(modifiedReq)

          if (res.status === 200) {
            if (stream) {
              if (res.body) {
                const [a, b] = res.body.tee()
                consumeStream(a).then(usage => {
                  if (usage) {
                    const alerts = tracker.record(model, usage, keyId)
                    handleRecord(ui, tracker, model, keyId, usage, alerts)
                  }
                }).catch(e => wlog(`stream usage parse failed: ${e?.message ?? e}`))
                return new Response(b, { status: res.status, headers: res.headers })
              }
              wlog("stream 200 with null body")
            } else {
              res.clone().json().then(obj => {
                const usage = extractUsageFromJson(obj)
                if (usage) {
                  const alerts = tracker.record(model, usage, keyId)
                  handleRecord(ui, tracker, model, keyId, usage, alerts)
                }
              }).catch(e => wlog(`json usage parse failed: ${e?.message ?? e}`))
            }
          } else if (res.status === 429) {
            res.clone().text().then(bodyText => {
              if (/weekly/i.test(bodyText) || /quota|usage limit/i.test(bodyText)) {
                const budget = tracker.calibrate(model, keyId)
                wlog(`calibrate model=${model} key=${keyId || "(none)"} budget=${budget} reason=quota`)
                if (keyId) wlog(`calibrate model=total:${keyId} budget=${tracker.totalState(keyId).budget} reason=quota`)
              }
            }).catch(() => {})
          }

          return res
        } catch (err) {
          wlog(`fetch wrapper error: ${err?.message ?? err}`)
          return originalFetch(input, init)
        }
      }
      wlog("fetch patched OK")
    }
  } catch (err) {
    console.error("[ollama-model-budget-monitor] FATAL:", err?.message ?? err)
    wlogForce(`FATAL: ${err?.message ?? ""}`)
  }
}

// Dual-compat entrypoint: opencode 1.19.x calls server() and uses its hooks;
// opencode 2.0.x reads { id } and calls setup(ctx). This plugin only patches
// fetch (no hooks), so both halves just run ensureStarted().
export default {
  id: "ollama-model-budget-monitor",

  async server(input) {
    const client = input?.client
    ensureStarted({
      toast: (message, variant) => client?.tui?.showToast?.({ body: { message, variant } }),
      appendPrompt: (text) => client?.tui?.appendPrompt?.({ body: { text } }),
    })
    return {}
  },

  async setup(ctx) {
    ensureStarted({
      toast: (message, variant) => ctx?.tui?.showToast?.({ message, variant }),
      appendPrompt: (text) => ctx?.tui?.appendPrompt?.({ text }),
    })
    return () => {}
  },
}
