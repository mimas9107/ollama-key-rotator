---
name: "ollama-key-rotator"
description: "開發脈絡與決策記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 03:50:00"
project_version: "0.1.0"
document_version: "1.0.0"
agent_sign: ["mimas", "opencode/minimax-m3"]
---

# MEMOIR — 開發脈絡與決策記錄

## 2026-07-01 — 從 plugin 升格為專案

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

## 待辦（未寫進 v0.1 SPEC）

- markBad 沒過濾 `err.data.providerID`，萬一未來同時掛多個 provider
  會誤標 → 留 v0.3
- 沒持久化，重啟 opencode 所有 key state 歸零 → 留 v0.4
- 沒 rate budget，只有 backoff → 留 v0.2
