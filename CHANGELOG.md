---
name: "ollama-key-rotator"
description: "版本變更記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/10/17 10:35:00"
project_version: "0.7.0"
document_version: "1.0.5"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free", "opencode/big-pickle"]
---

# CHANGELOG

## [0.7.0] — 2026-10-17

### Fixed

- **opencode 2.x 真正的輪替迴歸：`globalThis.fetch` monkey-patch 在 v2 完全失效**
  - 症狀：v2.0.29 下 plugin 有載入（init log 正常）但 `/tmp/ollama-key-rotator.log` 永遠沒有 `intercepted:` / `injected key=`，key 從未輪替、狀態也未輸出
  - 根因：opencode v2 改為 **client/server 架構 + native provider HTTP pipeline**；provider 請求不再經過 `globalThis.fetch`，因此 v1 時代的 fetch patch 攔不到任何東西（`OLLAMA` 三個 rotator/budget plugin 全部同時失效）
  - 修法：`setup(ctx)` 改用官方 v2 session hooks
    - `ctx.session.hook("http.request", …)`：於 native `Request` 上 `headers.set("Authorization", "Bearer <key>")` 注入輪替 key（事件帶 `sessionID` / `model` / `kind`）
    - `ctx.session.hook("http.response", …)`：觀察回應；`200` 記 `recordSuccess`，`401/402/429` 依 body 分類後 `markBad`
    - `ctx.session.hook("retry", …)`：對 ollama-cloud 的 `429/401/402` 強制 `{ retry: true, delay: 0 }`，讓下一次 attempt 重新經過 `http.request` 而輪替到新 key；`hasHealthy()` 為 false 時不強制（避免 all-bad 迴圈）
  - `event` 訂閱改為 v2 的 **AsyncIterable** API（`for await (const e of ctx.event.subscribe({ signal }))`），僅做診斷輸出，不再重複 markBad（避免與 `http.response` 雙重計數）
  - v1 路徑（`server()` + `patchFetchV1()`）保留，`server()`/`setup()` 雙入口維持 dual-compat

- **v2 hooks 只在第一個 location 生效（本輪真正的關鍵根因）**：`registerV2Hooks()` 原本用模組層級 `hooksRegistered` 布林守衛避免重複註冊，但 opencode v2 **每個 location 各呼叫一次 `setup(ctx)`，且 session hooks 是 location-scoped**。第一個 location 註冊成功後，其餘 location（以及之後的 reload）全被守衛跳過 → 這些 location 的 session 完全沒有 hooks，日誌毫無輸出
  - 佐證：以 `opencode serve` 起 scratch server，於 `/tmp/opencode/locA`、`locB` 各發一次請求；修正前只有 locA 有 hook、locB 完全沒有；修正後兩個 location 都出現 `v2 hooks registered (loc=…)` 與 `http.request … key=`
  - 修法：移除全域守衛，改為**每次 `setup` 都註冊**（各自回傳 disposer 清理）；並以模組層級 `WeakSet` 追蹤已處理的 `Request` 物件，確保同一請求最多輪替一次
  - 觀測澄清：`opencode run --standalone`（單一 location）自始即正常，先前因此被誤判為「v2 hooks 完全沒生效」；實際上共用 service 是多 location，第二個之後的 location 沒被註冊

- **`logEnabled` 診斷增強**：init 時寫入 `logEnabled from state:`；`http.response` / `retry` / `session.error` 皆輸出；429 body 前 200 字元寫入 `429 body:` 行

### Added

- `Rotator.hasHealthy()`：判斷是否仍有可用 key（非 retired 且非冷卻中），供 retry 決策使用；`tests/pick.test.ts` 新增 4 個測試（fresh / 全冷卻 / 已到 nextAt / 全 retired）

### Changed

- `OLLAMA_KEY_ROTATOR_LOG` env 覆寫支援（`src/ollama-key-rotator.{ts,mjs}`）

### Notes

- **`opencode.json` 同步調整**：`"plugin"`（V1 單數）→ `"plugins"`（V2 複數），並移除單檔路徑 entries（v2 要求 directory/package；local plugin 由 `~/.config/opencode/plugins/` 自動探索載入）
- 姊妹 plugin（`ollama-model-budget-monitor`、`openrouter-key-rotator`）仍為 fetch patch，**在 v2 同樣失效，待另行遷移**
- 驗證：`bunx tsc --noEmit` 0 error；`bun test` 47 pass；`node --check` OK；`opencode serve` scratch 雙 location 實測兩個 location 皆註冊並輸出 `http.request … key=`

## [0.6.0] — 2026-10-16

### Added

- **Dual-compat plugin entrypoint（同一份檔案同時支援 opencode 1.x 與 2.x）**
  - 改用官方過渡物件形式：`export default { id, async server(input){…V1…}, async setup(ctx){…V2…} }`
  - V1 loader 呼叫 `server()` 並採用回傳 hooks；V2 loader 讀 `id` + `setup()`；`initialized` 守衛確保只初始化一次
  - 執行期不需 import `@opencode/plugin`（`Plugin.define()` 僅為 identity，純物件即可）
  - V1 物件形式自 opencode `1.18.29` 起支援（本機 1.19.1 實測通過）
  - 涵蓋 `src/ollama-key-rotator.{mjs,ts}`、`src/ollama-model-budget-monitor.mjs`
  - toast/appendPrompt 以 adapter 注入：V1 `client.tui.showToast({ body })`、V2 `ctx.tui.showToast(...)`
  - 取代先前 V2-only 分支 `opencode-v2-migration`

- **`scripts/plugin-healthcheck.sh` 健康檢查**
  - 三層驗證：config 鍵對應當前 opencode major（`plugin` / `plugins`）→ plugin 是否列於 config → 跑一次 `opencode debug config` 後各 `/tmp/*.log` 是否變大且含 `fetch patched OK`
  - `exit 0` = 全綠

- **`scripts/request-probe.sh` 請求攔截探針**
  - 對指定 `provider/model` 送一次 `opencode run`，以 byte-offset diff 只列印本次新增的 `/tmp/*.log` 行（避免共用 log 互相干擾）
  - 判準：出現 `intercepted:` + `injected key=` → 路由攔截與注入正常；`exit 0` = 觀察到攔截，`exit 1` = 請求未命中已 patch 的網域
  - 用途：切換到 `ollama-cloud/*` 或 `openrouter/*` 模型時，驗證請求確實被對應 plugin 攔截

### Notes

- **plugin 程式碼雙版本相容，但 config 鍵仍隨版本不同**：1.x = `"plugin"`（單數）、2.x = `"plugins"`（複數）
- 本機（1.19.1）驗證：`tsc --noEmit` clean、bun test 43 pass、健康檢查 all 7 passed
- 姊妹專案 `openrouter-key-rotator` 同步套用 dual-compat（其 26 tests pass）

## [0.5.1] — 2026-08-14

### Fixed

- **`loadKeys()` 改為動態收集所有 `OLLAMA_API_KEY_*` env**（原寫死 `A`~`D`）
  - 症狀：新增第 5 把 key 放 `OLLAMA_API_KEY_E` 被忽略，rotator 仍只用舊 4 把
  - 根因：env 優先於 `ollama-keys.json`，且 A~D 有值就提早 return，新 key 永不載入
  - 修法：`Object.entries(process.env)` 過濾 `OLLAMA_API_KEY_` prefix，以後加 E/F/G 不用再改程式
  - 驗證：`tsc --noEmit` 0 error；node 模擬確認 A+E 皆收集、不誤抓 `OLLAMA_API_KEY`（無字尾）

## [0.5.0] — 2026-07-31

### Added

- **Weekly request waterline**（key-rotator）
  - 從 `weeklyWarnThreshold` 硬閾值改為「`weeklyCount / weeklyRequestCap` 比率」雙層警示
  - 新 env vars：`OLLAMA_WEEKLY_REQUEST_CAP`（預設 668）、`OLLAMA_WEEKLY_REQUEST_WARN_RATIO`（預設 0.77）、`OLLAMA_WEEKLY_REQUEST_CRIT_RATIO`（預設 0.95）
  - 行為：跨線 one-shot 警示，crit 額外 appendPrompt
  - 原因：ollama 官方 email 揭露 weekly quota 是 **requests 數計量**（非 tokens），原 140 硬閾值是猜的；77%/95% 對齊實際配額節奏

- **兩種計量並存**：tokens（model-budget 計）＋ requests（key-rotator 計）
  - tokens：用於「模型成本/效率」分析，識別 token-hungry vs token-efficient 模型
  - requests：用於 ollama weekly quota 判斷
  - 兩者獨立寫入各自 state 檔，輪換決策可同時參考

### Verified（實驗揭露）

- 2026-07-31 直接 curl 實測 A key（`90XTZGLU(57)`）撞 ollama 配額
- 500 req / 1.14M tokens / 20 min 後 ollama email 通知 session limit
- ollama 配額面板顯示 weekly 77.4%（requests）→ 反推 weekly cap ≈ 668 req/key
- 確認 ollama weekly 是 **request count**，非 token count
- plugin state 與 server-side 計數對齊（517 req ≈ 77.4% × 668）

### Changed

- `Rotator.recordSuccess(k)` 回傳型別 `boolean` → `{ warned, crited }`
- `KeyState` / `PersistedKeyState` 新增 `weeklyCritWarn?: boolean`
- 既有 `weeklyWarnThreshold` 移除（測試同步更新為新比率寫法）
- `revive()` 同步重置 `weeklyCritWarn`

## [0.4.0-dev] — 2026-07-31

### Added

- **模型用量計數與水位線警示 plugin**（`src/ollama-model-budget-monitor.{mjs,ts}`）
  - 攔截 `ollama.com/v1/chat/completions`，注入 `stream_options.include_usage` 取真實 token 用量
  - 每 model 獨立累計 **＋ 每把 API key 跨模型 `total` 總累計**（key 以遮罩 `last8(len)` 識別）
  - 水位線警示：warn ≥85% toast、crit ≥95% toast + appendPrompt（one-shot）
  - 配額類 429 自動校正：該 model 與該 key 的 `total` 預算調降 5%
  - 固定 7 天窗口每週重置（對齊 Ollama weekly limit）
  - 狀態持久化：`~/.config/opencode/ollama-model-budget-state.json`（原子寫入）
  - 詳細規格見 `dev/plan1/PLAN.md`

### Changed

- `tsconfig.json` 新增 `allowImportingTsExtensions`（`.ts` 直接 import 的既有慣例）
- `ollama-key-rotator.ts` 的 `globalThis.fetch` 指派加 `as typeof fetch` cast（bun-types 新增 `fetch.preconnect` 命名空間）

### Fixed

- **token 計數對 minimax-m3 為 0**：ollama 的 `minimax-m3` 在 `stream_options.include_usage` 下，`total_tokens` 回傳 `0`（`prompt_tokens` 也是 0，僅 `completion_tokens` 正確）。原本用 `??` fallback，0 不是 nullish 不觸發；改為 `||` 後正確 fallback 到 `prompt+completion`
- **double-init 造成 state 競態**：opencode 載入 plugin 模組兩次（同檔），兩次 `let initialized = false` 各自跑，產生兩個 tracker 與雙層 fetch patch 互相 race-write state file。改用 `globalThis.__ollamaModelBudgetMonitor` 跨 instance 單例，第二次載入直接跳過 init 與 patch

## [0.3.0] — 2026-07-02

### Added

- **Weekly Warning 警示機制**
  - 每 key 獨立累計 `weeklyCount`，每次 fetch 200 時 +1
  - 達到 `OLLAMA_WEEKLY_WARN_THRESHOLD`（預設 140）→ 觸發 one-shot 警示
  - 警示行為：toast 通知 + 輸入框附加「本 key 本週 API 用量已達警戒線，請盡快將目前任務收尾或切換至輕量任務。」
  - `weeklyWarn = true` 標記該 key 已被警示，後續不再重複觸發
  - `revive()`（weekly 7 天後復活）時清除 `weeklyWarn` 與 `weeklyCount`
  - 可編輯 state file 的 `weeklyCount` 從 Ollama 後台同步起始值
  - 閾值可透過 `OLLAMA_WEEKLY_WARN_THRESHOLD` 環境變數調整

- **logEnabled 開關**：寫入 state file 的 `logEnabled: false` 可關閉 log 輸出
  - init 時從 state file 讀取 `logEnabled` 設定
  - 預設 `true`，寫入 log；設 `false` 完全不寫入
  - 適合長期運行時關閉 log 減少磁碟 I/O

### Fixed

- 移除 `process.stderr.write`，不再干擾 opencode TUI

## [0.2.0] — 2026-07-01

### Added

- **Hard Retirement** (`retire()` / `unretire()`)
  - `auth` 累犯 3 次 → 自動 hard retire，`pick()` 完全跳過
  - 需 `unretire()` 手動復活（重啟 opencode 亦可）
  - `retireDurationMs` 預設 24h，過期 auto-unretire
  - `retireThreshold` 可調（預設 3）
- **State 持久化**
  - 儲存於 `~/.config/opencode/ollama-key-rotator-state.json`
  - 可透過 `OLLAMA_KEY_ROTATOR_STATE` 覆寫路徑
  - 原子寫入（先寫 `.tmp` 再 `rename`）
  - init 時自動還原 state
  - key 索引使用 `last 8 chars (length)`，不洩漏完整 key
- **Double-init guard** (`let initialized = false`)
- 測試從 20 擴充到 20 個（新增 retire/unretire/retired pick 測試）

### Changed

- `quota` cooldown：**1h × mult** → **fixed 5h**（符合 Ollama Free Tier session window 3~5h）
- `weekly` cooldown：**7d × mult, never-revive** → **fixed 7d, auto-revive**（7 天重置後即可復活）
- 移除 `quotaFailCount` / `weeklyFailCount` 獨立計數器（不再需要累乘）

### Fixed

- `revive()` 對 `weekly` 不再永遠回傳 false
- 持久化的 retired key 會記錄 `markedBadAt`，可作為何時重試的依據

## [0.1.0] — 2026-07-01

### Added (initial)

- 多 key 輪替 plugin `src/ollama-key-rotator.ts`
  - 從 `OLLAMA_API_KEY_A` ~ `D` 載入 2~4 把 key
  - `Rotator` class：純函式化的 key selection 與 backoff
    - `pick()`：stickiness → healthy → any → earliest-revival
    - `markBad(k)`：線性 backoff，封頂 `maxCooldownMult` 倍
    - `revive(k)`：冷卻結束後 revive 並重置 failCount
    - `use()`：整合一次完整 request 生命週期
  - `chat.headers` hook：攔 `providerID === "ollama-cloud"`，注入 `Authorization: Bearer <key>`
  - `event` hook：訂閱 `session.error`，攔 `ProviderAuthError` / `APIError` 401/429 自動 markBad
  - Tunables：`cooldownMs` / `minSwitchMs` / `maxCooldownMult` / `consecForceRotate`
  - Log path 預設 `/tmp/ollama-key-rotator.log`，可用 `OLLAMA_KEY_ROTATOR_LOG` 覆寫
  - Key mask：log 中只顯示 `…XXXX(N)`，完整 key 不寫入磁碟
- 測試 `tests/pick.test.ts`：11 個 bun test 涵蓋 pick / markBad / use 行為
- 專案文件 INIT.md, README.md, CHANGELOG.md, SPEC.md, MEMOIR.md
- symlink 部署：`~/.config/opencode/plugins/ollama-key-rotator.ts -> <project>/src/ollama-key-rotator.ts`

### Changed (post-v0.1)

- **架構轉換**: `chat.headers` hook → `globalThis.fetch` monkey-patch
  - opencode 1.17.12 不再對 npm-based provider (`@ai-sdk/openai-compatible`) 發送 `chat.headers` / `chat.message` / `chat.params` hook
  - 改為攔截 `ollama.com` 網域的所有 `fetch` 請求，注入 `Authorization` header
- **檔案格式**: 新增 `src/ollama-key-rotator.mjs`（ESM JavaScript）
  - opencode 1.17.12 plugin loader 拒絕 `.ts` 檔中有 mid-file `import`
  - `.mjs` 搭配 top-level `import` + `createRequire` 可正常載入
  - `.ts` 保留供測試 import `Rotator` class
- **Log 機制**: `Bun.write` → `fs.openSync` + `fs.writeSync`
  - opencode 1.17.12 抑制 plugin init 期間的非同步 I/O
  - sync write 保證 log 在 plugin 初始化完成前寫入
- **Request 修復**: `{ ...headers }` spread → `new Request(input, init)`
  - `Headers` object 不可 spread，會遺失所有 header 內容
  - `new Request()` 保留原始 method/body/headers，可直接 `.headers.set()`
- **錯誤處理**: 新增 reason-specific cooldowns（`rate=60s`, `auth=5min`, `quota=1h`, `weekly=7d never-revive`）
- **測試擴充**: 從 11 個測試增加到 16 個，涵蓋 retry 與錯誤分類邏輯
- **雙重 init 問題**: 發現 plugin 會執行 `init` 兩次（module loaded twice），需加 double-init guard

### Verified

- Plugin 成功 intercept ollama.com/v1/chat/completions 請求
- Key injection 正確（`injected key=XXXX` log 確認）
- Key A (ZGLU): 429 weekly limit → markBad → retry with next key
- Key B (WPsF): **200 OK**（該 key 正常運作）
- Key C (2Q9M): 401 過期 → markBad
- 完整輪替鏈：intercepted → injected → response → markBad → retry → retry response
