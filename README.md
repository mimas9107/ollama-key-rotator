---
name: "ollama-key-rotator"
description: "opencode plugin: rotate multiple Ollama Cloud API keys with human-like cadence and adaptive backoff"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 03:50:00"
project_version: "0.1.0"
document_version: "1.0.0"
agent_sign: ["mimas", "opencode/minimax-m3"]
---

# ollama-key-rotator

opencode plugin that rotates up to 4 Ollama Cloud API keys with a human-like
cadence and an adaptive backoff. Built as a starter for a small multi-key
development project.

## 安裝

```bash
git clone <repo-url> ~/projects/ollama-key-rotator
cd ~/projects/ollama-key-rotator
ln -s "$(pwd)/src/ollama-key-rotator.ts" ~/.config/opencode/plugins/ollama-key-rotator.ts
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
bun test tests/    # 或 npx -y bun test tests/
```

## 功能

- 最多 4 把 Ollama Cloud key 自動輪替
- 切換節流：兩次切換至少 20s 間隔，避免短時間高頻換 key 觸發節流偵測
- 失敗升級冷卻：60s → 120s → ... → 8 min（線性，封頂 8x）
- 連續 5 次使用同一把 key 後觸發「建議輪替」標記
- 訂閱 `session.error` 事件，攔 401/429 自動 mark current key bad
- Key mask log：log 只印 `…XXXX(N)`，不洩漏完整 key
- 純函式 `Rotator` class，獨立可測

## 版本

v0.1 — 初始版本：多 key 輪替 + 切換節流 + 升級冷卻

## 文件

- `README-ollama-key-rotator.md` — 詳細使用說明（symlink、tunables、log 格式、未來 hooks）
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
