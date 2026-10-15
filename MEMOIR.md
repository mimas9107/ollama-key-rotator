---
name: "ollama-key-rotator"
description: "開發脈絡與決策記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/08/14 15:30:00"
project_version: "0.5.1"
document_version: "1.0.1"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free", "opencode/big-pickle"]
---

# MEMOIR — 開發脈絡與決策記錄

## 2026-07-01 — 從 plugin 升格為專案（initial）

### 起因

原本 `ollama-key-rotator.ts` 是 `~/.config/opencode/plugins/` 下的單檔
plugin。功能跑得起來，但有兩個痛點：

1. 沒有版控，opencode 重裝就沒了
2. 沒辦法寫測試，邏輯改壞了只能肉眼看 log

### 決策：symlink 部署而不是直接放 plugin 目錄

`~/.config/opencode/plugins/` 是 opencode 的工作目錄，不適合放 source。
解法是把 source 放在 `~/projects/ollama-key-rotator/src/`，
plugin 目錄放 symlink。Bun 走檔案路徑載入 module，symlink 透明。

好處：
- Git 版控在 `~/projects/`，跟其他專案一致
- plugin 邏輯可拆成 class，獨立可測
- 多機器同步靠 git pull + 重建 symlink

### 決策：把 Rotator 拆成純 class

原本所有狀態都是 module-level `let`：
- 沒辦法測
- 沒辦法多實例（理論上未來要支援多 provider 就要）

改成 `Rotator` class，`now` 用 DI 注入 → 測試可以控制時間。

測試過程中發現原本 backoff 我口頭講「exponential」其實是「linear」
（`60s × failCount`），bun test 抓到了這個落差。修正文件、測試也跟著
改成 linear。

### 決策：不主動 polling Ollama /api/me

考慮過加 endpoint 查剩餘額度，但：
- 沒有可用的 hook 攔到 response status code
- 唯一能攔的是 `session.error` event → 失敗驅動，不是預測驅動
- 主動 polling = 額外 round-trip + 額外失敗點

採用「失敗驅動 + 線性 backoff」這個最簡集合，YAGNI。

### 決策：minSwitchMs = 20s 的理由

Ollama Cloud 的 rate limit 沒公開細節，但 5 把 key 來回切換 < 5s 一定
會被視為 bot。20s 是「人切換視窗 / 多裝置同步 / 重啟 session」的合理下界。
比這更短 → 風險上升；更長 → 真正壞 key 復原太慢。

### 決策：maxCooldownMult = 8 (8 min cap)

不設上限 → 失敗 N 次後一把 key 永久冷卻（永遠繞開它）= 浪費 key。
8 倍 = 第 8 次失敗冷卻 8 分鐘，第 9 次之後仍 8 分鐘 → 給它機會復活。
比這更高 → 失效太久體感差；更低 → 壞 key 一直被打。

## 2026-07-01 — Debug 實戰（post-v0.1）

### 問題：opencode 1.17.12 破壞了 hook 架構

**症狀**：Plugin 載入成功，但 `chat.headers` hook 不呼叫，
key 永遠不注入，所有回覆都失敗。

**調查**：用 `wlog` 確認 plugin init、hook 註冊都走完，
但 hook callback 從未出現。查 opencode changelog 無效，
直接試 `chat.message` / `chat.params` 也無效。

**發現**：opencode 1.17.12 對 npm-based provider（`@ai-sdk/openai-compatible`）
不再 dispatch 任何 chat hook。只有 built-in ollama provider 會觸發 hooks。

###嘗試路徑 A：Bun.serve proxy（失敗）

**做法**：開 localhost proxy，修改 `baseURL` 走 proxy，
由 proxy 注入 Authorization header。

**問題**：
1. `Bun.serve` 綁到 `localhost:0` 得到 ephemeral port，但
   `Bun.serve({ hostname: 'localhost' })` 在 opencode 的 V8 環境
   與獨立 Bun 行為不同
2. Port binding 可能跟 opencode 內部 net 衝突
3. 即使成功，`baseURL` 改為 proxy URL 也會增加一個額外的依賴啟動順序

**放棄原因**：over-engineered + 不穩定。

### 嘗試路徑 B：Hook fallback（失敗）

**做法**：實作 `chat.message` fallback hook，但 opencode 1.17.12
完全不 dispatch 任何 chat hook for npm providers。

**發現**：`event` hook 仍然會 fire（`session.error` 是全域事件），
所以至少可以攔到錯誤回應，但無法攔到 request 來注入 key。

### 最終路徑 C：globalThis.fetch monkey-patch（成功）

**做法**：在 plugin init 時 `globalThis.fetch = patchedFetch`，
攔截所有 `https://ollama.com/` 請求，直接注入 Authorization header。

**關鍵修復**：
1. `new Request(input, init)` — 保留原始 method/body/headers
2. `originalFetch(modifiedRequest)` — 把修改過的 request 傳給原始 fetch
3. `response.clone()` — response body 只能讀一次，retry 時需要 clone
4. Retry once on 401/402/429 — 只 retry 一次，避免無限迴圈

### 決策：`.ts` → `.mjs`

opencode 1.17.12 plugin loader 用 `import()` 載入 plugin，
`.ts` 檔中有 `import { Rotator }` 會造成 SyntaxError（mid-file import）。
解法：
- 新增 `.mjs`（ESM JavaScript），改用 `createRequire` + `require`
  （CommonJS interop）
- `.ts` 保留不刪，供測試 import `Rotator` class

### 決策：`fs.writeSync` 而不是 `Bun.write`

opencode 1.17.12 的 V8 isolate 抑制非同步 I/O：
- `Bun.write(path, msg)` — 不回傳 Error 但 log 不寫入
- `console.log` / `console.error` — 被 opencode 重導向
- `fs.openSync` + `fs.writeSync` — 保證寫入

### 決策：`new Request(input, init)` 而不是 `{ ...headers }`

```js
// Wrong — Headers 不可 spread，會變空物件
const headers = { ...req.headers }
// Right — 保留所有資訊
const req2 = new Request(req, init)
req2.headers.set('Authorization', 'Bearer ' + key)
```

### 故障分類：reason-specific cooldowns

實測發現不同錯誤需要不同冷卻策略：

| Reason  | 來源                | Cooldown  | 理由               |
|---------|---------------------|-----------|-------------------|
| rate    | 429 (rate limit)    | 60s       | 短時間可解         |
| auth    | 401 (未授權)        | 5min      | key 可能過期       |
| quota   | 402/429 (配額用盡)  | 1h        | 配額通常是小時級   |
| weekly  | 429 (每週上限)      | 7d        | **永不自動復活**   |

### 實測驗證

最終 runtime log 顯示完整輪替鏈成功：

```
[07:43:50] intercepted → injected key=ZGLU
[07:43:51] response: 401 → markBad reason=auth
[07:43:51] retry with key=WPsF
[07:43:52] retry response: 401
           (繼續輪替 key C, D...)
[07:46:51] intercepted → injected key=ZGLU
[07:46:53] response: 429 → markBad reason=weekly
[07:46:53] retry with key=WPsF
[07:47:42] retry response: 200 ✓
```

## v0.2 — Hard Retirement + 持久化 + Cooldown 修正

### 背景

v0.1 的 cooldown 設計基於猜測，沒有參考 Ollama Free Tier 的實際規則。
使用者補充了官方規則後發現多處錯誤：

1. quota 是 session window（3~5h），不是線性 backoff
2. weekly 每 7 天重置，應該自動復活
3. auth 累犯沒有退場機制 → key 一直被打

### 決策：quota → fixed 5h，移除 multiplier

Ollama 官方說「lockout lasts until next session window resets (3-5h)」。
線性累加（1h, 2h, 3h...）完全不符合實際行為。

改用 fixed 5h = `18_000_000ms`，不累乘。移除 `quotaFailCount` 計數器。

### 決策：weekly → fixed 7d，可 auto-revive

官方「weekly limits reset every 7 days」→ 7 天後 key 就復活了。
v0.1 設 `failReason === "weekly"` 永遠回傳 false 是錯的。

修正：`revive()` 不再攔 weekly，只要 `now >= nextAt` 就復活。

### 決策：Hard Retirement for auth

`auth` 是唯一需要退場機制的 reason：
- key 過期/被撤銷不會自己好
- 但使用者可能換了一組新 key

機制：連續 3 次 auth 失敗 → `retired = true`
- `pick()` 濾掉 retired keys
- `revive()` 回傳 false
- 24h 後 auto-unretire（給使用者時間換 key）

### 決策：持久化位置 `~/.config/opencode/`

使用者指定。理由：
- 跟 opencode config 同目錄，管理直覺
- 可透過 `OLLAMA_KEY_ROTATOR_STATE` 覆寫
- 原子寫入避免損毀

### 決策：key 索引用 suffix 而非完整 key

為避免完整 key 寫入磁碟，state file 用 `last 8 chars (length)` 當 key ID。
如 `ZGLU(57)`，跟 log mask 格式一致。

### 決策：double-init guard

實測發現 plugin init 執行兩次。原因是 opencode 1.17.12 的 module loader
對 `.mjs` 的 `export default async () =>` 可能觸發兩次 evaluate。

解法：`let initialized = false`，第二次直接 `return {}`。

### 實測

20 個 bun test 全部通過，涵蓋：
- quota fixed 5h（非 1h × mult）
- weekly revive after 7d（非永不復活）
- 3 auth → retire
- retired key skipped by pick()
- unretire() 恢復可用
- rate failures 不會誤 retire

## v0.2 待辦

- State file clean up：retired key 永久累積，需 GC 機制
- 通知機制：當所有 key 都 cooling/retired 時，通知使用者
- 手動 revive CLI：在 opencode 內用 `/command` 觸發 unretire

---

## 附錄：Sticky 時間問答

**Q: Sticky 的時間長一點會不會有什麼不良？**

A: Sticky 太長的缺點：

| 情境 | 影響 |
|------|------|
| Key 壞了（401/429） | 要等 sticky 窗口過才會換key，浪費 requests |
| Key 配額用盡 | 一直打同一把爛 key，fail 後才換 |

**目前 20s 是平衡點：**
- 夠長：看起來像人類使用（不會每個 request 一直切）
- 夠短：爛 key 大約 20-40s 就會被換掉

如果調長（例如 60s）：
- 爛 key 会连续失败 60s 才切换 → 用户等更久

如果調短（例如 5s）：
- 切换太频繁，可能触发 Ollama 的 bot 检测

20s 是合理的默认值。

## 2026-07-31 — model-budget-monitor prototype（v0.4.0-dev）

### 起因

key-rotator 是失敗驅動（硬著陸）：收到 429 才換 key。`weeklyCount` 只計成功次數，
無法預測配額何時耗盡。dev/plan1 決定做 soft-landing：精確 token 計數 + 水位線預警。

### 決策

| 決策點 | 選擇 |
|--------|------|
| 切換範圍 | 只計數與警示，不自動切換 model/key |
| Token 計數 | 注入 `stream_options.include_usage` + tee 串流取真實 usage |
| 配額基數 | env 可調 + 429 回饋自動校正（-5%） |
| 實作位置 | 新 plugin，同 repo 獨立檔案 |
| patch 順序 | model-budget 在 key-rotator **內層**（retry 也計數） |

### 驗證

- T0 實測：stream 最後一個 chunk 帶真實 usage ✓
- 實測：與 key-rotator 並存，key 注入後 model 與 `total:<keyId>` 都正確計數 ✓
- 水位線 toast 可觸發（調低 WARN_RATIO 實測）✓
- 每 key 的 total 配額是 Ollama weekly limit 的第一準據，per-key total scope 是關鍵設計

## 2026-07-31 — 配額實驗揭露：weekly 是 requests 不是 tokens

### 起因

model-budget prototype 完後，想驗證 plugin 計數與 ollama 實際配額是否對齊。
設計了直接 curl 撞 cap 的實驗（`/tmp/opencode/probe-cap.mjs`）。

### 實驗結果

- A key 撞 500 req / 1.14M tokens / 20 min
- ollama 寄 email 揭露 weekly 77.4% 是 **requests** 計量
- 反推 weekly cap ≈ 668 req/key/week
- plugin state 與 server-side 計數完全對齊（17+500=517 req）

### 重大決策

| 發現 | 決策 |
|------|------|
| Weekly 計量是 requests 不是 tokens | 原本 v0.3 用 `weeklyWarnThreshold=140` 硬閾值是錯的 |
| 668 是真實配額節奏 | 改用比率：`weeklyRequestCap=668` + warn 77% + crit 95% |
| model-budget 的 token 數不是配額指標 | token 改用於「成本視角」（模型效率比較），不作為配額預警 |
| 兩種計量各有意義 | tokens（model-budget 計）+ requests（key-rotator 計）並存 |

### 為何兩種都要

某些模型（heavy）: 5000 tokens/req，668 req = 3.3M tokens
某些模型（light）: 100 tokens/req，668 req = 67k tokens

兩者都「用完 668 req」，但總成本差 50x。**token 視角讓使用者判斷要不要切換到
更省的模型**（不是為了配額，是為了「在配額內做更多有意義的事」）。

requests 視角（key-rotator）= 配額距離的真相。
tokens 視角（model-budget）= 模型效率的真相。

兩個 state 檔各寫各的，輪換決策可同時參考 → 更平滑。

## 2026-10-15 — opencode 2.0 V2 Plugin 遷移 + 本機 localhost 側寫診斷

### 背景

opencode 2.0.0 破壞性改版，V1 plugin 完全不載入。另一台電腦升級後 plugin 失效。

### opencode 2.0 V2 遷移（已完成）

| V1 | V2 |
|---|---|
| `export default async ({ client })` | `Plugin.define({ id, setup(ctx) })` |
| `client.tui.showToast` / `appendPrompt` | `ctx.tui.showToast` / `ctx.tui.appendPrompt` |
| `wlog()` 自寫 log | `ctx.log.info()` / `ctx.log.error()` |
| `"plugin": [...]` config key | `"plugins": [...]` |
| `import { Plugin } from "@opencode-ai/plugin"` | `import { Plugin } from "@opencode/plugin"` |

### 攔截觸發條件（v0.5，硬編碼）

- **key-rotator**：`urlStr.includes("ollama.com")` — 所有 ollama.com 請求
- **model-budget**：`urlStr.includes("ollama.com") && urlStr.includes("/v1/chat/completions")`

### 診斷鐵則（localhost:11434 症狀）

另一台電腦請求打到 `http://localhost:11434/v1`（本機 ollama），plugin 完全不攔截。

**症狀**：`/tmp/ollama-key-rotator.log` 一直沒有 `intercepted:` 與 `injected key=` 訊息。

**診斷流程**：
1. `tail -f /tmp/ollama-key-rotator.log` — 無訊息 = 請求不是打 ollama.com
2. `opencode.json` 的 `provider` 區塊 — 有無 `ollama` (非 cloud) provider 指向 localhost
3. 對話使用的模型名稱是否在 `ollama-cloud.models` 清單內 — 若不在，opencode fallback 到其他 provider

**結論**：log 空白 = provider 設定問題，非 plugin 壞了。Plugin 攔截邏輯只看 HTTP 目標域名，不因 provider 而變。

### 本次記憶儲存環境

agentmemory MCP 與 Redis 皆不可用（可能因 ollama cloud 配額耗盡無法連線），fallback 寫入 MEMOIR.md。