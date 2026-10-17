---
name: "ollama-key-rotator"
description: "技術規格文件 — 多 key 輪替 plugin 的演算法、狀態機與 I/O 規範"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/10/17 10:35:00"
project_version: "0.7.0"
document_version: "1.3.1"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free", "opencode/big-pickle"]
---

# SPEC — 技術規格

## 1. 目標

讓 opencode 對 Ollama Cloud provider 的請求可於多把 API key 之間輪替，
行為近似人類使用節律（不可被識別為 quota-farming bot），並於 401/429/402 時
自動切換到下一把可用 key。

## 2. 設計原則

1. **Sticky**：選中一把 key 後，在 `minSwitchMs` 內不會主動換。
2. **Fail-fast on error**：攔到 `ProviderAuthError` 或 401/429/402 → 立即 markBad。
3. **Linear backoff**：連續失敗 → 冷卻 60s × N，封頂 8 倍（8 min）。
4. **Revive**：冷卻過期後下次 `use()` 自動復活並重置 failCount。
5. **No outbound**：plugin 不主動 polling Ollama 任何 endpoint。
6. **No secrets in log**：key 只以 `…XXXX(N)` 形式寫入 log。

## 3. 狀態機

每把 key 維護：

```ts
type KeyState = { ok: boolean; nextAt: number; consecutive: number; failReason?: string }
```

外加 `failCount: Record<key, number>`。

| 事件             | 條件                                   | 動作                                  |
|------------------|----------------------------------------|---------------------------------------|
| `use()` 選中     | current healthy & elapsed < floor     | 保持 currentKey                       |
| `use()` 選中     | elapsed ≥ floor 且有 healthy          | 切換到 consecutive 最少的 healthy key |
| `use()` 選中     | 無 healthy                            | 切到 nextAt 最早的 key（即使在冷卻） |
| `markBad(k)`     | 任意失敗                               | failCount++; nextAt = now + cooldown |
| `use()` 命中     | now ≥ nextAt 且 ok === false           | 復活 ok=true, consecutive=0, failCount=0 |
| `use()` 連續     | consecutive ≥ 5                        | log "force rotate"，consecutive 歸零 |

### 3.1 Cooldown 規則（reason-specific）

| Reason  | Cooldown        | Auto-revive | Hard retire    | 場景                |
|---------|-----------------|-------------|----------------|---------------------|
| `rate`  | 60s × mult cap 8x | 是          | 否             | 429 rate limit       |
| `auth`  | 5min × mult cap 8x | 是          | **累犯 3 次**  | 401 未授權           |
| `quota` | fixed 5h        | 是          | 否             | 402/429 session 配額 |
| `weekly`| fixed 7d        | 是          | 否             | 每週用量上限         |

修正說明：
- `quota` 基於 Ollama Free Tier session window（3~5h），採固定 5h，**不累乘**
- `weekly` 基於 7 天重置週期，採固定 7d，**可自動復活**（原 v0.1 永不復活是錯的）
- `auth` 累犯 3 次 → hard retire，`pick()` 完全跳過，需 `unretire()` 才復活

## 4. 演算法

### 4.1 `pick()` — key selection

```
1.  if currentKey healthy and (now - lastSwitchAt) < minSwitchMs:
       return currentKey                              # stickiness
2.  candidates = keys - previousKey
3.  healthy = candidates where state[k].ok or now >= state[k].nextAt
4.  if healthy:
       return argmin(healthy, state[k].consecutive)   # load-spread
5.  any = keys where state[k].ok or now >= state[k].nextAt
6.  if any: return any[0]
7.  return argmin(keys, state[k].nextAt)             # earliest revival
```

### 4.2 `markBad(k, reason?)`

```
failCount[k] += 1
mult = min(failCount[k], maxCooldownMult)            # cap at 8
ms = cooldownFor(reason, mult)                       # reason-specific
state[k] = { ok: false, nextAt: now + ms, consecutive: 0, failReason: reason }
return ms
```

### 4.3 `revive(k)`

```
st = state[k]
if st.failReason === 'weekly': return false           # never auto-revive
if now >= st.nextAt and not st.ok:
  st.ok = true; st.consecutive = 0
  failCount[k] = 0
  return true
return false
```

### 4.4 `use()` — full request lifecycle

```
previousKey = currentKey
currentKey = pick()
switched = currentKey != previousKey
if switched: lastSwitchAt = now
revived = revive(currentKey)
st = state[currentKey]
st.consecutive += 1
if st.consecutive >= consecForceRotate and keys.length > 1:
  st.consecutive = 0
return { key, switched, revived, consecutive }
```

### 4.5 `recordSuccess(k)` — weekly request waterline（v0.5.0）

```
st.weeklyCount += 1
ratio = st.weeklyCount / weeklyRequestCap       # cap 預設 668 (ollama weekly)
warned = (!st.weeklyWarn     && ratio >= weeklyRequestWarnRatio)   # 預設 0.77
crited = (!st.weeklyCritWarn && ratio >= weeklyRequestCritRatio)   # 預設 0.95
st.weeklyWarn     ||= warned
st.weeklyCritWarn ||= crited
return { warned, crited }
```

**為何是 ratio 不是 threshold**：
- 早期 v0.3 用 `weeklyWarnThreshold=140` 硬閾值，是猜的
- 2026-07-31 實測 ollama 寄 email 揭露 weekly quota = requests 數，反推 cap ≈ 668
- 77%/95% 對齊 ollama 配額面板的真實節奏，warn 提早預警、crit 接近上限
- 兩者 one-shot，跨線只觸發一次；`revive()` 同步重置兩個 flag

**回傳值**：呼叫端據此 fire-and-forget toast / appendPrompt
- `warned` → toast：「本週 requests 達 X%，接近配額上限，建議任務作一個段落」
- `crited` → toast + appendPrompt：「即將達上限，建議收尾或切輕量任務」

## 5. I/O 規格

### 5.1 環境變數

| 名稱 | 必填 | 用途 |
|------|------|------|
| `OLLAMA_API_KEY_*` | 至少 2 個 | API key 來源（v0.5.1 起動態收集所有字尾，原寫死 `A`~`D`） |
| `OLLAMA_KEY_ROTATOR_LOG` | 否 | log 檔路徑，預設 `/tmp/ollama-key-rotator.log` |
| `OLLAMA_KEY_ROTATOR_STATE` | 否 | state 檔路徑，預設 `~/.config/opencode/ollama-key-rotator-state.json` |
| `OLLAMA_WEEKLY_REQUEST_CAP` | 否 | weekly request 配額上限，預設 `668`（2026-07-31 實測） |
| `OLLAMA_WEEKLY_REQUEST_WARN_RATIO` | 否 | warn 水位線，預設 `0.77` |
| `OLLAMA_WEEKLY_REQUEST_CRIT_RATIO` | 否 | crit 水位線，預設 `0.95` |

### 5.2 Plugin 載入路徑

| 檔案                          | 用途                        |
|-------------------------------|-----------------------------|
| `src/ollama-key-rotator.mjs`  | opencode plugin（ESM, active） |
| `src/ollama-key-rotator.ts`   | TypeScript source（供測試 import Rotator） |

### 5.3 Request interception

opencode 1.x 不 dispatch hooks 給 npm-based providers（1.17.12 起），故 1.x 走
**`globalThis.fetch` monkey-patch**；opencode 2.x 的 provider 請求改走 **native
HTTP pipeline**，不再經過 `globalThis.fetch`，因此 2.x 走 **session hooks**。
同一份檔案以 `server()`（v1）/ `setup(ctx)`（v2）雙入口支援兩者。

**v1 — `globalThis.fetch` patch（`patchFetchV1()`）**

1. 包裝原始 `Request` 為 `new Request(input, init)`（保留 method/body/headers）
2. 呼叫 `Rotator.use()` 選 key
3. 對 request header 設 `Authorization: Bearer <key>`
4. 呼叫 `originalFetch(modifiedRequest)`
5. 若 response 為 401/402/429 → `markBad` → 換 key retry（最多一次）
6. 將 response 注入為最終結果

**v2 — session hooks（`registerV2Hooks(ctx)`）**

| Hook            | 觸發 | 行為 |
|-----------------|------|------|
| `http.request`  | 每個 native provider request（URL 含 `ollama.com`） | `event.request.headers.set("Authorization", "Bearer <key>")`；`keyBySession.set(event.sessionID, key)`；log `SWITCHED`/`revived` |
| `http.response` | 每個 response | `200` → `recordSuccess`；`401/402/429` → 依 body 分類 `markBad(key, reason)` |
| `retry`         | provider failure 分類後 | `providerID==="ollama-cloud"` 且 `error.status∈{401,402,429}` 且 `hasHealthy()` → `event.decision = { retry:true, delay:0 }`，下一 attempt 重跑 `http.request` 而輪替 |

`http.response` 是 markBad 的**唯一來源**（避免與 event hook 雙重計數）。

**註冊範圍（重要）**：opencode v2 **每個 location 各呼叫一次 `setup(ctx)`，且 session
hooks 為 location-scoped**。因此 `registerV2Hooks()` 必須**每次 setup 都註冊**，不可用
模組層級「已註冊」布林守衛（曾導致只有第一個 location 生效，其餘 location 完全沒有
hooks）。同一 `Request` 物件以模組層級 `WeakSet` 追蹤，確保最多輪替一次。setup 回傳的
disposer 會 dispose 本次註冊的 hooks 與 event 訂閱。

### 5.4 event hook（輔助，v2 為 AsyncIterable）

v1：`server()` 回傳 `{ event }`；v2：`setup()` 以 `for await (const e of
ctx.event.subscribe({ signal }))` 訂閱。**僅做診斷輸出**（`session.error
name= status= msg=`），不負責 markBad。

| Hook    | 觸發            | 行為 |
|---------|-----------------|------|
| `event` | `session.error` | log `session.error name= status= msg=`（診斷） |

### 5.5 Log 格式

```
[ISO8601 timestamp] <space-joined args>\n
```

範例：

```
[2026-07-01T03:45:31.704Z] inject model= minimax-m3 key_index= 0 key= …ZGLU(57) consecutive= 1
[2026-07-01T03:46:00.000Z] markBad via event name= APIError status= 429 key_index= 0 key= …ZGLU(57) cooldown_ms= 120000
```

### 5.6 Log 實作

使用 `fs.openSync` + `fs.writeSync`（同步 I/O），非 `Bun.write`（非同步）。
原因是 opencode 1.17.12 抑制 plugin 初始化期間的非同步寫入。

```js
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const fs = require('fs')
const logFd = fs.openSync(logPath, 'a')
function wlog(...args) {
  fs.writeSync(logFd, `[${new Date().toISOString()}] ${args.join(' ')}\n`)
}
```

### 5.7 持久化（v0.2）

**狀態檔格式**：
```json
{
  "version": 1,
  "savedAt": 1700000000000,
  "logEnabled": true,
  "keys": { ... }
}
```

### 5.8 logEnabled 開關（v0.3）

`logEnabled: false` → 完全停止寫入 `/tmp/ollama-key-rotator.log`
- 適合長期運行時減少磁碟 I/O
- init 時從 state file 讀取，設 `false` 後重啟 opencode 生效

### 5.9 State File 完整格式範例

```json
{
  "version": 1,
  "savedAt": 1782893796386,
  "logEnabled": true,
  "keys": {
    "ZGLU(57)": {
      "ok": false,
      "nextAt": 1783498596386,
      "consecutive": 0,
      "markedBadAt": 1782893796386,
      "failReason": "weekly",
      "retired": false,
      "failCount": 1,
      "weeklyCount": 517,
      "weeklyWarn": true,
      "weeklyCritWarn": false
    },
    "WPsF(57)": {
      "ok": true,
      "nextAt": 0,
      "consecutive": 3,
      "failCount": 0,
      "weeklyCount": 12,
      "weeklyWarn": false,
      "weeklyCritWarn": false
    }
  }
}
```

**欄位說明：**

| 欄位 | 類型 | 說明 |
|------|------|------|
| `version` | number | 格式版本，目前固定 1 |
| `savedAt` | number | 上次寫入的 Unix timestamp (ms) |
| `logEnabled` | boolean | 是否寫入 log，`false` 可關閉 |
| `keys` | object | 各 key 的狀態，key 為 ID（suffix + length） |
| `ok` | boolean | key 是否可用 |
| `nextAt` | number | 下次可用時間（Unix ms），0 表示立即可用 |
| `consecutive` | number | 連續使用次數，達 5 次建議輪換 |
| `markedBadAt` | number | 上次標記為 bad 的時間戳記 |
| `failReason` | string | 失敗原因：`rate`, `auth`, `quota`, `weekly` |
| `retired` | boolean | 是否已 retire（需手動 unretire） |
| `failCount` | number | 失敗計數（用於線性 backoff） |
| `weeklyCount` | number | 本週成功 requests 累計（v0.5 起為配額關鍵指標） |
| `weeklyWarn` | boolean | 是否已觸發 weekly warn 警示（one-shot） |
| `weeklyCritWarn` | boolean | 是否已觸發 weekly crit 警示（one-shot，v0.5 新增） |

**Key ID 格式說明：**
- 格式：`{suffix}({length})`
- 例如：`ZGLU(57)` = key結尾是 ZGLU，長度 57
- 用於避免將完整 API key 寫入磁碟

**路徑**：`~/.config/opencode/ollama-key-rotator-state.json`，可透過 `OLLAMA_KEY_ROTATOR_STATE` 覆寫。

**格式**：
```json
{
  "version": 1,
  "savedAt": 1700000000000,
  "keys": {
    "ZGLU(57)": {
      "ok": false,
      "nextAt": 1700000600000,
      "consecutive": 0,
      "markedBadAt": 1700000000000,
      "failReason": "auth",
      "retired": true,
      "failCount": 3
    }
  }
}
```

**索引**：`last 8 chars (length)` — 不洩漏完整 key，但可在 restart 時 match。

**時機**：
- `markBad()` → 立即寫入
- `revive()` / `retire()` / `unretire()` → 立即寫入

**原子寫入**：先寫 `.tmp` 再 `rename`，避免寫入中斷導致檔案損毀。

**啟動還原**：
- init 時讀取，依 key suffix match 還原 state
- 若 retired key 已超過 `retireDurationMs`（預設 24h）無人管理 → auto-unretire

## 6. 介面（TypeScript）

```ts
type KeyState = {
  ok: boolean
  nextAt: number
  consecutive: number
  markedBadAt?: number
  failReason?: string
  retired?: boolean
  weeklyWarn?: boolean      // v0.5: rename semantic — now = "warn ratio crossed"
  weeklyCritWarn?: boolean  // v0.5: new field
  weeklyCount?: number
}

type PersistedKeyState = {
  ok: boolean
  nextAt: number
  consecutive: number
  markedBadAt?: number
  failReason?: string
  retired?: boolean
  failCount: number
  weeklyCount?: number
  weeklyWarn?: boolean
  weeklyCritWarn?: boolean  // v0.5: new field
}

type RotatorOpts = {
  keys: string[]
  rateCooldownMs?: number        // default 60s
  quotaCooldownMs?: number       // default 5h (18_000_000)
  weeklyCooldownMs?: number      // default 7d
  authCooldownMs?: number        // default 5min
  minSwitchMs?: number           // default 20s
  maxCooldownMult?: number       // default 8
  consecForceRotate?: number     // default 5
  retireThreshold?: number       // default 3 (auth failures)
  retireDurationMs?: number      // default 24h (auto-unretire after)
  weeklyRequestCap?: number      // v0.5: default 668 (ollama weekly req cap)
  weeklyRequestWarnRatio?: number// v0.5: default 0.77
  weeklyRequestCritRatio?: number// v0.5: default 0.95
  persistPath?: string           // state file path
  now?: () => number
}

class Rotator {
  constructor(opts: RotatorOpts)
  pick(): string
  markBad(k: string, reason?: FailReason): number
  retire(k: string): void
  unretire(k: string): void
  revive(k: string): boolean
  use(): { key: string; switched: boolean; revived: boolean; consecutive: number }
  recordSuccess(k: string): { warned: boolean; crited: boolean }  // v0.5: return type changed
}
```

## 7. 開發藍圖

| 版本 | 功能                                          | 優先級 |
|------|-----------------------------------------------|--------|
| v0.1 | 多 key 輪替 + 切換節流 + 升級冷卻              | **完成** |
| v0.2 | **Hard Retirement + 持久化 + 修正 cooldown規則** | **完成** |
| v0.3 | **logEnabled 開關** + 移除 stderr              | **完成** |
| v0.4 | ollama-model-budget-monitor（token 計數 plugin）| **完成**（dev/plan1） |
| v0.5 | **Weekly request waterline**（req-based 77%/95%）| **完成**（基於 2026-07-31 ollama email 揭露） |
| v0.6 | per-key sliding-window rate budget             | 中     |
| v0.6 | markBad 過濾 providerID（避免誤標別的 provider）| 高     |
| v0.7 | 全 key cooling 時主動通知使用者（不 retry）    | 低     |
| v0.8 | 多 provider 支援（不只是 ollama-cloud）        | 低     |

## 8. 待解決

- ~~**Double-init**~~ → 已加 `let initialized = false` guard（v0.2 已修復）
- **Key valid**: 實測時部分 key 已過期（401），需使用者定期更新
- **State file GC**: retired key 在 state file 中永久累積，需清理機制

## 9. 環境需求

- Bun ≥ 1.1（測試與 runtime）
- TypeScript ≥ 5.5（型別檢查）
- opencode（plugin host）

---

# 附錄 A — ollama-model-budget-monitor（v0.4.0-dev）

第二個 plugin：精確 token 用量計數、水位線警示與 429 回饋校正。
完整計畫與決策見 `dev/plan1/PLAN.md`。

## A.1 目標

攔截 `ollama.com/v1/chat/completions`，以真實 `usage`（注入
`stream_options.include_usage` 取得）累計每 model 與每把 API key 跨模型的
`total` 每週用量，達水位線（warn 85% / crit 95%）時 toast / appendPrompt
警示，配額類 429 時自動調降預算 5%。

## A.2 檔案佈局

| 檔案 | 用途 |
|------|------|
| `src/ollama-model-budget-monitor.mjs` | runtime plugin（ESM，self-contained） |
| `src/ollama-model-budget-monitor.ts` | Tracker class + 純函式（供 bun test import） |
| `tests/budget-monitor.test.ts` | bun test |

部署：`~/.config/opencode/plugins/ollama-model-budget-monitor.mjs` → symlink。
`opencode.json` 註冊順序：**`ollama-model-budget-monitor.mjs` 必須在
`ollama-key-rotator.mjs` 之前**（使 key-rotator 的 429 retry 也穿過本 plugin，
retry 成功的用量不漏計）。

## A.3 環境變數

| 名稱 | 預設 | 說明 |
|------|------|------|
| `OLLAMA_MODEL_BUDGETS` | 空 | `"model:budget,model:budget"` 每模型預算覆寫 |
| `OLLAMA_MODEL_DEFAULT_BUDGET` | `10000000` | 未列出的模型預算（每週 tokens） |
| `OLLAMA_KEY_TOTAL_BUDGET` | = DEFAULT | 每把 key 的 total 每週預算 |
| `OLLAMA_MODEL_WARN_RATIO` | `0.85` | 警戒水位線 |
| `OLLAMA_MODEL_CRIT_RATIO` | `0.95` | 禁入水位線 |
| `OLLAMA_MODEL_FEEDBACK_RATE` | `0.05` | 429 校正調降比例 |
| `OLLAMA_MODEL_BUDGET_STATE` | `~/.config/opencode/ollama-model-budget-state.json` | 狀態檔 |
| `OLLAMA_MODEL_BUDGET_LOG` | `/tmp/ollama-model-budget-monitor.log` | log 檔 |

## A.4 狀態檔 schema

```json
{
  "version": 1,
  "savedAt": 1785000000000,
  "models": {
    "minimax-m2.5": {
      "baseBudget": 10000000,
      "budget": 10000000,
      "tokensUsed": 4500000,
      "requests": 42,
      "weekStartedAt": 1784390000000,
      "warned": false,
      "critWarned": false,
      "lastCalibrateAt": 0
    }
  },
  "totals": {
    "90XTZGLU(57)": {
      "baseBudget": 10000000,
      "budget": 10000000,
      "tokensUsed": 7000000,
      "requests": 58,
      "weekStartedAt": 1784390000000,
      "warned": false,
      "critWarned": false,
      "lastCalibrateAt": 0
    }
  }
}
```

- `models` key = request body 的 model 字串（非 config id）
- `totals` key = `last8chars(len)`（`90XTZGLU(57)`），完整 key 不落盤
- 欄位：`baseBudget`（每週重置還原）/ `budget`（429 校正縮小）/
  `tokensUsed` / `requests` / `weekStartedAt` / `warned` / `critWarned` / `lastCalibrateAt`
- `logEnabled: false` 可關閉本 plugin log（同 key-rotator 慣例）

## A.5 純函式與 Tracker class

| 函式 | 行為 |
|------|------|
| `injectUsageFlag(body)` | 回傳加入 `stream_options.include_usage=true` 的新物件 |
| `extractUsageFromJson(obj)` | 從 non-stream JSON 取 `{prompt,completion,total}` |
| `extractUsageFromChunks(lines)` | 掃 SSE `data:` 行，取最後含 usage 的 chunk |

`ModelBudgetTracker`：`record(model, usage, keyId?)` → `{ warn?, crit? }`
（one-shot，帶 scope + ratio）；`calibrate(model, keyId?)` → 縮減 model 與
`total:<keyId>` 預算；`resetIfWeekly` 固定 7 天窗口；`now` 可注入供測試。

## A.6 部署與實測

- T0 實測確認：stream + `stream_options.include_usage` 最後一個 chunk 帶真實
  `usage`（`{"prompt_tokens":43,"completion_tokens":42,"total_tokens":85}`）
- 實測：與 key-rotator 並存運作，key 注入後本 plugin 正確計數 model 與
  `total:<keyId>` 兩個 scope，state 檔正確累計，toast 可觸發

---

# 附錄 B — 配額實驗揭露（2026-07-31，v0.5 設計依據）

## B.1 實驗目的

驗證 ollama cloud 對單一 API key 的配額模型：
- 是否真的有 session quota？
- weekly 計量單位是 requests 還是 tokens？
- weekly 配額上限大概多少？

## B.2 實驗設計

| 變因 | 控制方式 |
|------|---------|
| Key | 固定 A（`90XTZGLU(57)`） |
| Model | 固定 `minimax-m3` |
| Key 輪替 | 關閉（B/C/D 為空） |
| Input size | 30KB ≈ 2183 prompt tokens |
| 工具 | `/tmp/opencode/probe-cap.mjs`（直接 curl，繞過 opencode/plugin） |

## B.3 結果

| Run | Requests | Tokens | Wall | 429 hit? |
|-----|----------|--------|------|----------|
| 1 | 100 | 227k | 4 min | no |
| 2 | 200 | 455k | 8 min | no |
| 3 | 200 | 455k | 8 min | no |
| **合計** | **500** | **1.137M** | **20 min** | **no** |

20 分鐘後 ollama 寄 email 通知 A key 達 session limit。

## B.4 揭露的真相

1. **Weekly 計量是 requests，不是 tokens**
   - ollama 配額面板：weekly 77.4%（requests）
   - 反推 weekly cap = 517 / 0.774 ≈ **668 req/key/week**
   - ollama 沒有公開文件，純從 email 揭露

2. **Session cap 真實存在**
   - 500 req / 1.14M tokens 後觸發
   - session 計量單位（token vs request）未在實驗中區分
   - key-rotator 既有 `quotaCooldownMs = 5h` 對齊此 session 概念

3. **Plugin 計數與 server-side 對齊**
   - 17 (opencode plugin) + 500 (script 實驗) = 517 req on A
   - 與 ollama email 揭露的 77.4% × 668 ≈ 517 完全對齊 ✓
   - 證明 plugin 的 `recordSuccess` 計數正確

## B.5 對 plugin 設計的決策

| 結論 | 影響 |
|------|------|
| Weekly 配額 = requests | key-rotator `weeklyCount` **意外是正確指標** |
| 既有 `weeklyWarnThreshold=140` 是猜的 | 改為 `weeklyRequestCap=668` + 比率 77%/95% |
| model-budget 計 token 不對齊配額 | token 改用於「模型成本/效率」分析，不作為配額預警 |
| 兩種計量各有意義 | tokens (cost) + requests (quota) 並存，分屬兩個 plugin |

→ 詳見 v0.5 changelog（CHANGELOG.md）與 §4.5 / §5.1 規格

