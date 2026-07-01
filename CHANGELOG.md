---
name: "ollama-key-rotator"
description: "版本變更記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 03:50:00"
project_version: "0.1.0"
document_version: "1.0.0"
agent_sign: ["mimas", "opencode/minimax-m3"]
---

# CHANGELOG

## [0.1.0] — 2026-07-01

### Added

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
