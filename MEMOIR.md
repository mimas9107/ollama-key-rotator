---
name: "ollama-key-rotator"
description: "開發脈絡與決策記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/10/17 10:35:00"
project_version: "0.7.0"
document_version: "1.0.6"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free", "opencode/big-pickle"]
---

# MEMOIR — 開發脈絡與決策記錄

## 2026-10-17 — opencode 2.x 輪替失效與 hooks 遷移（v0.7.0）

### 症狀

使用者回報：TUI 上用 ollama cloud `nemotron-3-ultra` 送出一則 `hi`，但
`/tmp/ollama-key-rotator.log` 完全沒有 `intercepted:` / `injected key=`
紀錄。三個 plugin（ollama-key-rotator、ollama-model-budget-monitor、
openrouter-key-rotator）的 log 都只有 init。

### 診斷

- opencode 2.0.29 已改為 **client/server**：`opencode`（TUI）+ `opencode.exe
  serve --service`（server）。plugin 跑在 server（以 `/proc/<pid>/fd` 確認
  log fd 在 PID 5782）。
- server 的對外連線只有 `opencode.ai` / `api.opencode.ai`（big-pickle）與
  本機 `127.0.0.1:11434`；`ollama.com`（34.36.133.15）**完全沒有連線**，
  證明該 session 沒打 ollama cloud。
- 但真正的根因：**v2 的 provider 請求走 native HTTP pipeline，不再經過
  `globalThis.fetch`**，所以 v1 的 monkey-patch 攔不到任何請求。（init log
  仍會印 `fetch patched OK`，因為 patch 動作本身成功，只是沒人走那條路。）
- v2 文件明確：`chat.headers` → `ctx.session.hook("model.request" |
  "http.request")`；「V1 plugin implementations do not run in V2」。

### 決策：v2 用 session hooks，v1 保留 fetch patch

- `setup(ctx)` 註冊 `http.request` / `http.response` / `retry` 三個 hooks。
- `http.request`：對 URL 含 `ollama.com` 的 native `Request` 設
  `Authorization`；以 `event.sessionID` 記住該次用的 key。
- `http.response`：`200` 記 `recordSuccess`；`401/402/429` 依 body 分類
  `markBad`（**唯一** markBad 來源）。
- `retry`：`hasHealthy()` 為真時強制 `{ retry:true, delay:0 }`，讓下一
  attempt 重跑 `http.request` 輪替到新 key。
- `event` 訂閱改為 v2 的 **AsyncIterable**（`for await (const e of
  ctx.event.subscribe({ signal }))`），只做診斷，不再 markBad（避免雙重計數
  ——推測是先前「70 秒內 5 把全被標 weekly」的幫兇之一）。
- v1 走 `patchFetchV1()`，行為與舊版一致（修正版 request header 處理）。

### 根因（追加）：v2 hooks 為 location-scoped，模組層級守衛餓死後續 location

第一輪修完後實測：**hooks 有註冊、卻完全不觸發**。用 `opencode run
--standalone`（單一 location）測試時一切正常 → 一度誤判「`http.request` 對
npm-based provider 不生效」。

真正原因：opencode v2 **每個 location 各呼叫一次 `setup(ctx)`，且 session
hooks 是 location-scoped**。共用 service 一次載入多個 location（啟動 log 可見
plugin 被載入兩次、setup 跑兩次），而 `registerV2Hooks()` 用模組層級
`hooksRegistered` 布林守衛 → **只有第一個 location 註冊成功**，其餘 location
的 session 完全沒有 hooks，log 自然整片空白。

佐證（scratch server：`opencode serve --port …`，於 `/tmp/opencode/locA`、
`locB` 各發一次請求）：
- 修正前：只有 locA 印 `http.request … key=`，locB 完全沒有。
- 修正後：兩個 location 都印 `v2 hooks registered (loc=…)` 與
  `http.request … key=`，且不同 session 會 `SWITCHED`。

修法：
- 移除 `hooksRegistered` 全域守衛，**每次 `setup` 都註冊**；回傳的 disposer
  只清自己那批 hooks 與 event 訂閱。
- 加模組層級 `rotatedRequests: WeakSet`，以 `event.request` 物件去重，保證同一
  請求最多輪替一次（防任何重複註冊造成雙重輪替）。

### 順帶觀察：provider model id 與 config 不符

`~/.config/opencode/opencode.json` 的 `ollama-cloud.models` 用了不存在的
`gemma4-31b-cloud` / `gpt-oss-120b-cloud` 等 id；ollama 實際 id 為
`gemma4:31b` / `gpt-oss:120b` / `nemotron-3-super` / `nemotron-3-ultra`。
不存在的 id 會在前端就被拒（`model "x" not found. Try …`），**根本不會發出
HTTP request**，所以也不可能觸發 hooks。`-m ollama-cloud/nemotron-3-ultra`
等真實 id 可正常通過（opencode 會由 provider 探索）。屬 config 議題，非
plugin bug。

### 決策：opencode.json 由 `plugin` 改 `plugins`

v2 的 `plugins` 只接受 directory/package，單檔路徑會 warn
`configured plugin path must be a directory`。local plugin 由
`~/.config/opencode/plugins/` 自動探索（以未列於 config 的 `rtk.ts` 仍被載入
證實），因此移除單檔 entries，只留 `opencode-antigravity-auth@latest`。

### 待驗證

- `retry` hook 是否會重跑 `http.request`（文件明言「不揭露下次 attempt 的
  內部實作」）。若否，需改以 `model.request` 注入或改在 response 階段處理。
  （已確認 `model.request` 會觸發，含 `event.headers`，可作為備案。）
- 姊妹 plugin（budget-monitor、openrouter-key-rotator）仍為 fetch patch，在
  v2 同樣失效，待另行遷移。**注意**：它們若也要用 v2 hooks，必須同樣避免
  模組層級「已註冊」守衛（location-scoped 陷阱）。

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

## 2026-10-16 — 修正：本機（opencode 1.19.1）plugin 未載入的真正 root cause

### 關鍵事實

本機 `opencode --version` = **1.19.1**（`/proc/<pid>/exe` 確認為 `opencode-ai/bin/opencode.exe`）；opencode 2.0.x 在**另一台**電腦。V2 遷移（上一節）是在本機做的 → **打壞了本機**。

### Root causes（三層疊加）

1. **config key 錯誤**：`opencode.json` 被改成 `"plugins": [...]`。1.19.1 每次啟動記 `path="[\"plugins\"]" kind=unsupported action="Omitted native setting that cannot be represented in V1"` → 整個 plugin 陣列被丟棄。1.19.1（與現行 docs）用 **`"plugin"`（單數）**。
2. **自動探索不吃 `.mjs`**：實測（放入 `__probe.js` / `__probe.mjs` / symlink 後跑 `opencode debug config`）證實 1.19.1 plugin 自動探索只匹配 **`.js` / `.ts`**，**不含 `.mjs`**。故 ollama 的 `.mjs` plugin **只能靠 config 陣列**載入 → key 一被丟棄就全不載。
3. **檔案已是 V2 格式**：`.mjs` 改用 `import { Plugin } from "@opencode/plugin"`（npm = 2.0.30）；1.19.1 只 bundle `@opencode-ai/plugin`（= 1.19.2）。即使被列出，import 仍失敗。

> 驗證法：`opencode debug config` 看 resolved `plugin` 陣列；plugin module 一載入就會建立 `/tmp/ollama-key-rotator.log`（`src/ollama-key-rotator.mjs:10` 的 `fs.openSync(...,"a")`）——檔案不存在 = 模組沒載入。

### 修復（2026-10-16）

- master `git checkout` 回 V1（= HEAD）。
- V2 版本保留在 **branch `opencode-v2-migration`（commit `6af0f3c`）**，供 2.0.x 機器使用。
- `~/.config/opencode/opencode.json`：`"plugins"` → `"plugin"`。
- 驗證：`opencode debug config` 已列出 `ollama-key-rotator.mjs` / `ollama-model-budget-monitor.mjs` / `openrouter-key-rotator.mjs` / `ponytail.mjs` / `opencode-antigravity-auth`；`/tmp/ollama-*.log` 出現 `init` + `fetch patched OK`。

### agentmemory MCP「假死」

`server unavailable key=agentmemory type=local status=failed` 是**開機時序問題**，非真的壞：`opencode mcp list` 顯示 `✓ agentmemory connected`。因 MCP 指令 `npx -y @agentmemory/mcp`（npm 解析慢）在開機競賽逾時；本 session 連續兩次失敗（02:47:59、02:50:56）→ 該 session 拿不到工具。改用直呼 CLI **`["agentmemory", "mcp"]`**（秒啟）解決。

### 待驗

上一節遷移表把 V2 config key 記為 `"plugins"` **存疑**——1.19.1 與現行 docs 皆為 `"plugin"` 單數；2.0.x 是否接受 `"plugins"` **待另一台驗證**。

## 2026-10-16 — Dual-compat plugin（同一份檔案同時支援 opencode 1.x 與 2.x）+ 健康檢查

### 決策：用官方過渡「物件形式」做雙版本相容，取代 V2-only 分支

opencode 2.0 plugin 官方文件提供過渡寫法：一個物件**同時**掛 `server()`（V1 hook 入口）與 `setup(ctx)`（V2 入口）。V1 loader 呼叫 `server()` 並採用回傳的 hooks；V2 loader 讀 `id` + `setup()`。V1 物件形式自 **1.18.29** 起支援（本機 1.19.1 適用）。

```js
// 執行期不需 import "@opencode/plugin" —— Plugin.define() 只是 identity，
// 純物件 { id, server, setup } 即可同時餵兩版 loader。
export default {
  id: "ollama-key-rotator",
  async server(input) { /* V1: patch fetch, return { event } */ },
  async setup(ctx) { /* V2: patch fetch, ctx.event.subscribe, return cleanup */ },
}
```

- 共用邏輯抽成 `ensureStarted(notify)`（一次性、`initialized` 守衛）+ `onSessionError(event)`。
- toast / appendPrompt 以 adapter 注入：V1 走 `client.tui.showToast({ body })`；V2 走 `ctx.tui.showToast(...)`（V2 server Context 是否真有 `tui` 待 2.0.x 驗證，故以 `?.` 保守呼叫）。
- 套用檔案：`src/ollama-key-rotator.mjs`、`src/ollama-model-budget-monitor.mjs`、`src/ollama-key-rotator.ts`、`/home/mimas/projects/openrouter-key-rotator/src/openrouter-key-rotator.{mjs,ts}`。
- 先前 V2-only 分支 `opencode-v2-migration`（`6af0f3c`）由此 dual-compat 取代（分支保留備查）。

### 本機 1.19.1 實測

- `node --check` 三檔 OK；`opencode debug config` 後 `/tmp/*.log` 出現 `init starting` / `fetch patched OK` → 證明 V1 走 `server()` 成功。
- `tsc --noEmit` clean（兩 repo）。
- bun test：ollama **43 pass**、openrouter **26 pass**（bun 取用 `~/.npm/_npx/*/node_modules/@oven/bun-linux-x64*/bin/bun`，因系統無 bun 在 PATH）。

### config key 仍隨版本不同（程式碼相容、設定鍵不相容）

- 1.x = `"plugin"`（單數）；2.x = `"plugins"`（複數）。plugin **程式碼** 已雙版本相容，但 **config 鍵** 無法同時滿足兩版。
- 2.0 docs 稱 config「可自動正規化」（可能容忍舊鍵），**未實測**；健康檢查會偵測鍵是否對應當前 major。

### 健康檢查：`scripts/plugin-healthcheck.sh`

三層驗證，`exit 0` = 全綠：
1. config 鍵是否為當前 major 預期（1→`plugin` / 2→`plugins`），並提示是否殘留另一鍵。
2. 三個 plugin 是否列在 config plugin 陣列。
3. 跑一次 `opencode debug config` 後，各 `/tmp/*.log` 是否變大且含 `fetch patched OK`（= 真的載入並接管 `globalThis.fetch`）。

本機結果：**all 7 checks passed**（1.19.1）。

## 2026-10-16 — 請求攔截探針 `scripts/request-probe.sh` + openrouter 路徑實測

### 工具：`scripts/request-probe.sh`

以 byte-offset diff 驗證「切到某 provider/model 時請求是否被對應 plugin 攔截」：

- 記錄三支 log 的當前大小 → 跑一次 `opencode run -m <provider>/<model> "…"` → 只印出各 log 新增的行。
- 判準：`intercepted:` + `injected key=` = 路由攔截與注入正常；`exit 0` 代表觀察到攔截；`exit 1` = 請求未命中已 patch 的網域。

### 實測（本機 1.19.1，headless `opencode run -m`）

- **ollama-cloud**（`gpt-oss-20b-cloud`）：`intercepted: https://ollama.com/v1/chat/completions` → `injected key=CV9Z` → `response: 404`（上游回「model not found… Try gemma4:31b-cloud, which is in the Free plan」→ 方案未授權該模型，非 plugin 問題）。
- **openrouter**（`nvidia/nemotron-3-ultra-550b-a55b:free`）：`intercepted: https://openrouter.ai/api/v1/chat/completions` → `injected key=58c4` → **`response: 200`** ✓（付費版 `nemotron-3-ultra-550b-a55b` 則所有 key 皆 402 payment required）。
- openrouter 失敗時可見完整輪替鏈：`markBad reason=payment/rate` → `retry with key=…`（58c4→6686→907e→283e→4eb2），並出現 `markBad via event`（`session.error` 事件 hook 亦觸發）。

### 觀察：opencode 的輔助「small model」請求

`opencode run -m openrouter/…` 時，除主模型外另有一筆對 `google/gemini-nano-banana-2.1` 的請求（同 provider，opencode 自動挑選的 small model），同樣被 openrouter plugin 攔截；未配置全域 `small_model` 時該筆可能 402，屬正常雜訊、非 plugin 問題。切到 ollama-cloud 模型時該輔助請求改走 ollama.com（不出現在 openrouter log）。