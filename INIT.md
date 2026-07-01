---
name: "ollama-key-rotator"
description: "專案起緣、開發藍圖與迭代計畫"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 08:30:00"
project_version: "0.2.0"
document_version: "1.0.0"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free"]
---

# INIT — 專案起緣與開發藍圖

## 起緣

個人有多把 Ollama Cloud API key，opencode 跑長 session 時一把不夠用。
不想寫死邏輯在 plugin 裡（無法測、無法版控），所以把這個小工具升格成
正式專案。

## 為什麼是 Bun / TypeScript

- opencode plugin host 本身就是 Bun
- TS 的型別對 opencode hook 簽名是必要的（plugin 介面複雜）
- `bun test` 內建，零額外依賴

## 設計取捨

| 取捨            | 選項                          | 原因                              |
|-----------------|-------------------------------|-----------------------------------|
| 部署方式        | symlink 到 plugin 目錄        | 源碼留在專案，plugin 自動跟上     |
| 狀態儲存        | in-memory                     | opencode 進程生命週期內一致即可  |
| Backoff         | linear (60s × N)              | 簡單可預測，封頂 8x              |
| Key selection   | sticky + load-spread          | 像人類節律，不會瘋狂切換         |
| Polling         | 不做                          | 無 hook 可攔 response status     |
| 偽裝指紋        | 不做                          | 違規風險太高                      |

## 開發藍圖

| 版本 | 主題                              | 備註                  |
|------|-----------------------------------|-----------------------|
| v0.1 | 多 key 輪替 + 切換節流 + 升級冷卻 | **完成**              |
| v0.2 | **Hard Retirement + 持久化 + Cooldown修正** | **目前** |
| v0.3 | per-key sliding-window rate budget | 防止隱形 throttle    |
| v0.4 | markBad 過濾 providerID           | 多 provider 支援前置  |
| v0.5 | 全 cooling 時主動通知             | UX 改善              |

## 風險與限制

- **共用 IP**：所有 key 都從同一出口 IP 出去，Ollama 端可關聯
- **無主動查額度**：靠失敗驅動，遇到 silent throttle (HTTP 200 但 quota 限流)
  抓不到
- **無持久化**：opencode 重啟後所有 backoff 計數歸零
- **單 provider 假設**：目前只針對 `ollama-cloud`，多 provider 會誤觸

## 後續可能性

- 擴充到其他 LLM provider（OpenAI / Anthropic / 自架）
- 改成 standalone daemon + HTTP proxy（脫離 opencode）
- 提供 CLI 工具查當前 key state / 強制 rotate
