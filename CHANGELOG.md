---
name: "ollama-key-rotator"
description: "版本變更記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 08:45:00"
project_version: "0.3.0"
document_version: "1.0.0"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free"]
---

# CHANGELOG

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
