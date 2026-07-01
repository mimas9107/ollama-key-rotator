---
name: "ollama-key-rotator"
description: "opencode plugin: rotate multiple Ollama Cloud API keys with human-like cadence and adaptive backoff"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 07:50:00"
project_version: "0.3.0"
document_version: "1.1.0"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free"]
---

# ollama-key-rotator

opencode plugin that rotates up to 4 Ollama Cloud API keys with a human-like
cadence and an adaptive backoff. Built as a starter for a small multi-key
development project.

## 安裝

```bash
git clone <repo-url> ~/projects/ollama-key-rotator
cd ~/projects/ollama-key-rotator
ln -s "$(pwd)/src/ollama-key-rotator.mjs" ~/.config/opencode/plugins/ollama-key-rotator.mjs
```

Export 2~4 把 Ollama Cloud API key：

```bash
export OLLAMA_API_KEY_A="..."
export OLLAMA_API_KEY_B="..."
export OLLAMA_API_KEY_C="..."   # optional
export OLLAMA_API_KEY_D="..."   # optional
```

重啟 opencode。

## 快速開始

```bash
npx -y bun test tests/
```

## 功能

- 最多 4 把 Ollama Cloud key 自動輪替（`globalThis.fetch` monkey-patch）
- 切換節流：兩次切換至少 20s 間隔
- 失敗升級冷卻：rate=60s, auth=5min, quota= **fixed 5h** , weekly= **fixed 7d**
- `auth` 累犯 3 次 → **Hard Retirement**，`pick()` 跳過，需手動復活
- State 持久化：`~/.config/opencode/ollama-key-rotator-state.json`
- logEnabled 開關：state file 設 `logEnabled: false` 可關閉 log
- Double-init guard
- 連續 5 次同一 key 觸發「建議輪替」標記
- 訂閱 `session.error` 事件，攔 401/429/402 自動 markBad
- retry once on failure，自動換下一把可用 key
- Key mask log：只印 `…XXXX(N)`，不洩漏完整 key
- 純函式 `Rotator` class，獨立可測

## 版本

v0.2 — Hard Retirement + 持久化 + Cooldown 規則修正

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

## Compatibility

- opencode ≥ 1.17.12（plugin 使用 `.mjs`，不依賴 opencode hooks）
- opencode < 1.17.12（需使用 `.ts` + hook 版本）
