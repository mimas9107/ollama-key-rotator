---
name:          "README-ollama-key-rotator.md"
description:   "opencode plugin: rotate multiple Ollama Cloud API keys with human-like cadence and adaptive backoff; model-budget monitor for token usage"
created_date:  "2026/07/01 03:50:00"
modified_date: "2026/10/17 10:50:00"
project_version: "0.7.0"
document_version: "1.1.5"
agent_sign: ['human/mimas', 'opencode/minimax-m3', 'opencode/deepseek-v4-flash-free']
---

# ollama-key-rotator

opencode plugin that rotates multiple Ollama Cloud API keys with a human-like
cadence and an adaptive backoff. Built as a starter for a small multi-key
development project.

## Why

Ollama Cloud rate-limits per key. A single key can be exhausted during a heavy
agent session. Rotating between several of your own keys is a reasonable way to
sustain throughput, but you want the traffic pattern to look like a person, not
a bot — sudden high-frequency key swaps on a single IP can look like quota
farming and put your keys at risk.

This plugin does three things to stay under that radar:

1. **Sticky keys** — it does not switch mid-stream; it only re-picks on the next
   request.
2. **Switch floor** — at least 20 s between key switches, even on a fresh key.
3. **Adaptive backoff** — a key that fails gets exponentially longer cooldown
   (60 s → 120 s → ... → 8 min cap).

## Requirements

- opencode with plugin loader (Bun runtime).
- 2+ Ollama Cloud API keys.

## Setup

Export the keys in your shell (or `.env` that opencode sources). Any
`OLLAMA_API_KEY_*` suffix works — all are collected dynamically (A~D only was
hardcoded before v0.5.1):

```bash
export OLLAMA_API_KEY_A="..."
export OLLAMA_API_KEY_B="..."
export OLLAMA_API_KEY_E="..."   # arbitrary suffix ok
```

The plugin source lives in this repo at `src/ollama-key-rotator.mjs`. opencode
loads it from `~/.config/opencode/plugins/`, so symlink it there:

```bash
ln -s "$(pwd)/src/ollama-key-rotator.mjs" ~/.config/opencode/plugins/ollama-key-rotator.js
```

Restart opencode. The plugin is loaded automatically from the plugins
directory; no extra config entry is needed (opencode 2.x rejects single-file
paths in `plugins` — entries must be directories or packages).

If fewer than 2 keys are present, the plugin logs a warning to
`/tmp/ollama-key-rotator.log` and does nothing, so the rest of opencode runs
normally. Override the log path with `OLLAMA_KEY_ROTATOR_LOG`.

## What it does

### Hooks

opencode 2.x routes provider calls through its own native HTTP pipeline, so the
plugin registers **session hooks** (v1 still uses the `globalThis.fetch` patch):

| Hook                | Purpose                                                                     |
|---------------------|-----------------------------------------------------------------------------|
| `http.request`      | Injects `Authorization: Bearer <key>` on every `ollama.com` request.        |
| `http.response`     | On `200` records weekly usage; on `401/402/429` classifies and marks the key bad. |

### Per-location registration (v2)

opencode 2.x calls `setup(ctx)` once **per location** (where session is created).
Session hooks are **location-scoped** — each location must register its own hooks.
A module-level "already registered" guard will block subsequent locations and
leave their sessions without hooks. Each setup therefore registers fresh hooks,
returns its own disposer, and uses a module-level `WeakSet` to track handled
`Request` objects so a single request is rotated at most once.
| `retry`             | Forces an immediate retry on `ollama-cloud` `401/402/429` so the next attempt rotates onto a fresh key. |
| `event`             | Subscribes to the server event stream for diagnostics (`session.error`).    |

### Provider filter

Only requests whose URL contains `ollama.com` are touched (and the `retry`
hook additionally checks `providerID === "ollama-cloud"`). Other providers pass
through unmodified.

### Key selection (`pick()`)

Order of preference:

1. **Stickiness** — if the current key is healthy and we switched less than
   `MIN_SWITCH_MS` (20 s) ago, keep it.
2. **Healthy** — any key that is not the previous one, either `ok` or past its
   cooldown. Among them, the one with the lowest `consecutive` count wins
   (load-spread).
3. **Any alive** — drop the "not previous" filter if no healthy one exists.
4. **Earliest revival** — all keys are cooling; pick the one expiring first.

### Failure handling (`markBad()`)

Triggered by the `http.response` hook (status → reason):

- `401` → `auth`
- `402` → `quota`
- `429` → `weekly` if the body matches `/weekly/i`, else `quota` if it matches
  `/quota|usage limit/i`, else `rate`

Behavior:

- Increment `failCount[key]`.
- Set `keyState[key].ok = false` and `nextAt = now + COOLDOWN_MS * mult`,
  where `mult = min(failCount, 8)`.
- The `consecutive` counter resets.

So a key that fails 3 times in a row gets `60s → 120s → 240s` between attempts;
the 8th failure caps at 8 minutes. After a key naturally comes back, the
`failCount` for that key is reset on the next successful use.

### Force rotation

After 5 consecutive picks on the same key, the plugin logs a "force rotate"
note and resets the counter. The actual switch is still gated by
`MIN_SWITCH_MS`, so the rotation only happens on the next request after the
floor elapses.

### Logging

- Path: `/tmp/ollama-key-rotator.log`
- Each line: `[ISO timestamp] <message>`
- Sensitive values are masked: `…XXXX(N)` where `XXXX` is the last 4 chars and
  `N` is the key length. The full key is never written to disk.

## Tunables

All in the top of `src/ollama-key-rotator.ts` (`RotatorOpts`):

| Option              | Default  | Meaning                                          |
|---------------------|----------|--------------------------------------------------|
| `cooldownMs`        | `60_000` | Base cooldown after one failure.                 |
| `minSwitchMs`       | `20_000` | Floor between two key switches.                  |
| `maxCooldownMult`   | `8`      | Cap on the backoff multiplier (8 × 60 s = 8 min).|
| `consecForceRotate` | `5`      | Consecutive picks before the "rotate soon" log.  |

## Operational notes

- The plugin is in-memory only. Restarting opencode resets all key state.
- All keys share the same source IP. If you have a way to use them from
  different egress points (e.g. SSH tunnels, VPN profiles), that lowers
  correlation further; the plugin does not try to do that for you.
- No outbound calls. The plugin only reads `OLLAMA_API_KEY_*` env vars and
  appends to the local log file.

## Future hooks to consider

These are not implemented yet. Add only when the use case actually appears:

- **Per-key rate budget** — sliding window of req/min per key, not just
  cooldown. Catches silent rate limits that return 200.
- **ProviderID filter on markBad** — currently `currentKey` is marked regardless
  of which provider raised the error. Filter on `err.data.providerID` once
  multiple cloud providers are mixed in.
- **Persistence** — write `keyState` and `failCount` to disk so a restart
  does not reset backoff.
- **Per-account lockout** — if all keys are cooling, return a clear error to
  the user instead of letting opencode retry into 429 storms.

## Layout

```
ollama-key-rotator/
├── src/
│   ├── ollama-key-rotator.{ts,mjs}   # multi-key rotation plugin
│   └── ollama-model-budget-monitor.{ts,mjs}  # token-usage budget monitor
├── scripts/
│   ├── plugin-healthcheck.sh         # 3-layer load check (exit 0 = all green)
│   └── request-probe.sh              # per-model interception probe
├── tests/
│   ├── pick.test.ts                  # bun test: pick() / markBad() / use()
│   └── budget-monitor.test.ts        # bun test: tracker + pure functions
├── package.json
├── tsconfig.json
└── README-ollama-key-rotator.md
```

`~/.config/opencode/plugins/ollama-key-rotator.js` is a symlink to
`src/ollama-key-rotator.mjs`, and
`~/.config/opencode/plugins/ollama-model-budget-monitor.js` is a symlink to
`src/ollama-model-budget-monitor.mjs`. Both siblings still use the v1
`globalThis.fetch` patch and therefore **do not work on opencode 2.x yet**.

## License

Personal use.
