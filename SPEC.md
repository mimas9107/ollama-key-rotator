---
name: "ollama-key-rotator"
description: "技術規格文件 — 多 key 輪替 plugin 的演算法、狀態機與 I/O 規範"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 07:50:00"
project_version: "0.1.0"
document_version: "1.1.0"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free"]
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

| Reason  | Cooldown    | Auto-revive | 場景          |
|---------|-------------|-------------|---------------|
| `rate`  | 60s × mult  | 是          | 429 rate limit |
| `auth`  | 5min × mult | 是          | 401 未授權     |
| `quota` | 1h × mult   | 是          | 402/429 配額   |
| `weekly`| 7d          | **否**      | 每週用量上限   |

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

## 5. I/O 規格

### 5.1 環境變數

| 名稱                    | 必填 | 用途                                  |
|-------------------------|------|---------------------------------------|
| `OLLAMA_API_KEY_A` ~ `D`| 至少 2 個 | API key 來源                        |
| `OLLAMA_KEY_ROTATOR_LOG`| 否   | log 檔路徑，預設 `/tmp/ollama-key-rotator.log` |

### 5.2 Plugin 載入路徑

| 檔案                          | 用途                        |
|-------------------------------|-----------------------------|
| `src/ollama-key-rotator.mjs`  | opencode plugin（ESM, active） |
| `src/ollama-key-rotator.ts`   | TypeScript source（供測試 import Rotator） |

### 5.3 Fetch interception

Plugin 不依賴 opencode hooks（opencode 1.17.12 不 dispatch hooks 給 npm-based providers）。
改用 `globalThis.fetch` monkey-patch，攔截所有 `https://ollama.com/` 請求：

1. 包裝原始 `Request` 為 `new Request(input, init)`（保留 method/body/headers）
2. 呼叫 `Rotator.use()` 選 key
3. 對 request header 設 `Authorization: Bearer <key>`
4. 呼叫 `originalFetch(modifiedRequest)`
5. 若 response 為 401/402/429 → `markBad` → 換 key retry（最多一次）
6. 將 response 注入為最終結果

### 5.4 event hook（輔助）

| Hook    | 觸發                  | 行為                                       |
|---------|-----------------------|--------------------------------------------|
| `event` | `session.error`       | 攔 `ProviderAuthError` / `APIError` 401/429 → `markBad(currentKey)` |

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

## 6. 介面（TypeScript）

```ts
type KeyState = { ok: boolean; nextAt: number; consecutive: number; failReason?: string }

type RotatorOpts = {
  keys: string[]
  cooldownMs?: number
  minSwitchMs?: number
  maxCooldownMult?: number
  consecForceRotate?: number
  now?: () => number
}

class Rotator {
  constructor(opts: RotatorOpts)
  pick(): string
  markBad(k: string, reason?: string): number
  revive(k: string): boolean
  use(): { key: string; switched: boolean; revived: boolean; consecutive: number }
}
```

## 7. 開發藍圖

| 版本 | 功能                                          | 優先級 |
|------|-----------------------------------------------|--------|
| v0.1 | 多 key 輪替 + 切換節流 + 升級冷卻              | **完成** |
| v0.2 | per-key sliding-window rate budget             | 中     |
| v0.3 | markBad 過濾 providerID（避免誤標別的 provider）| 高     |
| v0.4 | 持久化 keyState / failCount 到磁碟             | 中     |
| v0.5 | 全 key cooling 時主動通知使用者（不 retry）    | 低     |
| v0.6 | 多 provider 支援（不只是 ollama-cloud）        | 低     |

## 8. 待解決

- **Double-init**: Plugin 執行兩次 `init`（module-level code runs twice），需加 `let initialized = false` guard
- **Key valid**: v0.1 實測時部分 key 已過期（401），需使用者定期更新

## 9. 環境需求

- Bun ≥ 1.1（測試與 runtime）
- TypeScript ≥ 5.5（型別檢查）
- opencode（plugin host）
