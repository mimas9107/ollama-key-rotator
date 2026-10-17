---
name: "ollama-key-rotator"
description: "opencode plugin: rotate multiple Ollama Cloud API keys with human-like cadence and adaptive backoff"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/10/17 10:50:00"
project_version: "0.7.0"
document_version: "1.1.5"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free", "opencode/big-pickle"]
---

# ollama-key-rotator

opencode plugin that rotates multiple Ollama Cloud API keys with a human-like
cadence and an adaptive backoff. Built as a starter for a small multi-key
development project.

## 安裝

```bash
git clone <repo-url> ~/projects/ollama-key-rotator
cd ~/projects/ollama-key-rotator
ln -s "$(pwd)/src/ollama-key-rotator.mjs" ~/.config/opencode/plugins/ollama-key-rotator.mjs
```

Export 2+ 把 Ollama Cloud API key（env 優先於 `~/.config/opencode/ollama-keys.json`）：

```bash
export OLLAMA_API_KEY_A="..."
export OLLAMA_API_KEY_B="..."
export OLLAMA_API_KEY_E="..."   # 任意字尾皆可，動態收集所有 OLLAMA_API_KEY_*
```

重啟 opencode。

## 快速開始

```bash
npx -y bun test tests/
```

## 功能

- 自動輪替 N 把 Ollama Cloud key（opencode 2.x：`session hooks`；1.x：`globalThis.fetch` monkey-patch；兩者皆動態收集所有 `OLLAMA_API_KEY_*` env）
- 切換節流：兩次切換至少 20s 間隔
- 失敗升級冷卻：rate=60s, auth=5min, quota= **fixed 5h** , weekly= **fixed 7d**
- `auth` 累犯 3 次 → **Hard Retirement**，`pick()` 跳過，需手動復活
- State 持久化：`~/.config/opencode/ollama-key-rotator-state.json`
- logEnabled 開關：state file 設 `logEnabled: false` 可關閉 log（亦可用 `OLLAMA_KEY_ROTATOR_LOG` 覆寫路徑）
- **每個 location 各自註冊 hooks**（opencode 2.x 的 `setup(ctx)` 為 location-scoped；嚴禁模組層級「已註冊」守衛，否則只有第一個 location 生效）
- 連續 5 次同一 key 觸發「建議輪替」標記
- `http.response` 為 markBad **唯一**來源（`401/402/429` 分類）；`session.error` 僅作診斷，不再 markBad
- `retry` hook 對 `ollama-cloud` 的 `401/402/429` 強制立即重試，讓下一 attempt 換到新 key
- Key mask log：只印 `…XXXX(N)`，不洩漏完整 key
- 純函式 `Rotator` class，獨立可測
- **Weekly Warning**：每 key 以 `weeklyCount / weeklyRequestCap` 比率計算，77% 警示、95% 緊急（`OLLAMA_WEEKLY_REQUEST_CAP/_WARN_RATIO/_CRIT_RATIO` 可調）→ toast + 輸入框附加警示

## 版本

v0.2 — Hard Retirement + 持久化 + Cooldown 規則修正

v0.5 — Weekly Request Waterline（比率式週警示，experiment-backed）

v0.5.1 — `loadKeys()` 動態收集 `OLLAMA_API_KEY_*`，修復新增 key 被忽略（見 CHANGELOG）

v0.6.0 — dual-compat 進入點（v1 `server()` ＋ v2 `setup()`），healthcheck / request-probe 腳本

v0.7.0 — opencode 2.x session hooks 遷移 ＋ **per-location 註冊修正**（雙入口並存；此 commit 標記 `opencode-v2`）

## Weekly Warning 說明

每把 key 的 `weeklyCount` 獨立累計，以「使用次數 / 每週配額」的比率觸發警示。ollama 每週配額以 **requests 計數**（實驗得 cap ≈ 668 次/週/key）。

### 警示行為

- **77%（warn）**：跳 Toast「本週用量已達 N%，建議任務作一個段落」
- **95%（crit）**：Toast + 在輸入框 appendPrompt「本 key 本週 API 用量已達警戒線，請盡快將目前任務收尾或切換至輕量任務。」
- 兩者皆 one-shot，每 key 每週各觸發一次，`revive()` 時重設

### 閾值設定

```bash
export OLLAMA_WEEKLY_REQUEST_CAP=668       # 每 key 每週配額（預設 668）
export OLLAMA_WEEKLY_REQUEST_WARN_RATIO=0.77  # 預設 0.77
export OLLAMA_WEEKLY_REQUEST_CRIT_RATIO=0.95  # 預設 0.95
```

### 手動同步（罕見）

若從 Ollama 網頁查到 key 已使用 N 次，可直接編輯 state file 的 `weeklyCount`：

```json
{
  "keys": {
    "...ZGLU(57)": { "weeklyCount": 43, ... }
  }
}
```

通常只需要在**新 key 啟用時**從後台查到起始值填入，之後由 plugin 自動累加。

## 文件

- `README-ollama-key-rotator.md` — 詳細使用說明
- `INIT.md` — 專案起緣與開發藍圖
- `CHANGELOG.md` — 版本變更記錄
- `SPEC.md` — 技術規格（演算法、狀態機、I/O）
- `MEMOIR.md` — 開發脈絡與決策記錄

## 開發

```bash
# 跑測試
npx -y bun test tests/

# 型別檢查
npx -y tsc --noEmit

# 改完程式後，重啟 opencode 才生效
```

## 測試工具

`scripts/` 下有兩個工具，用來驗證 plugin 真的載入並攔截請求：

```bash
# 1) 健康檢查（三層：config 鍵 / plugin 列舉 / log 是否成長）
./scripts/plugin-healthcheck.sh          # exit 0 = 全綠

# 2) 請求攔截探針（對指定 provider/model 送一次請求，只印本次新增的 log）
./scripts/request-probe.sh ollama-cloud/gpt-oss-20b-cloud
./scripts/request-probe.sh openrouter/nvidia/nemotron-3-ultra-550b-a55b:free
```

`request-probe.sh` 以 byte-offset diff 只顯示本次新增的 `/tmp/*.log` 行；出現
`intercepted:` + `injected key=` 即代表路由攔截與注入正常（`exit 0`）。

| 切到的模型 | baseURL | 會攔截的 plugin | 觀察 log |
|---|---|---|---|
| `ollama-cloud/*` | `https://ollama.com/v1` | key-rotator + model-budget | `/tmp/ollama-key-rotator.log`、`/tmp/ollama-model-budget-monitor.log` |
| `openrouter/*` | `https://openrouter.ai/api/v1` | openrouter-key-rotator | `/tmp/openrouter-key-rotator.log` |
| 其他（agnes、opencode…） | — | 都不會（負控制） | 三個 log 皆無新行 |

> 模型本身回 402/404（方案未授權／無額度）時，攔截仍會發生；v1 看
> `intercepted:` + `injected key=`，v2 看 `http.request … key=` 就代表 plugin
> 正常。`model-budget` 的 `count model=… tokens=…` 只在 HTTP 200 時出現。

## Compatibility

- **opencode 2.x**：使用 session hooks（`http.request` / `http.response` / `retry`）。local plugin 由 `~/.config/opencode/plugins/` 自動探索；`plugins` 只接受目錄或套件，不可放單檔路徑
- **opencode 1.19.x / ≥1.17.12**：使用 `globalThis.fetch` monkey-patch（`server()` 入口），單檔 plugin 路徑仍可用。若要留在 v1，請釘在 `v0.6.0` tag
- 同一份 `src/ollama-key-rotator.mjs` 以 `server()`（v1）／`setup()`（v2）雙入口同時支援；`src/ollama-key-rotator.ts` 為型別來源
