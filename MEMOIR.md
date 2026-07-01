---
name: "ollama-key-rotator"
description: "開發脈絡與決策記錄"
created_date: "2026/07/01 03:50:00"
modified_date: "2026/07/01 07:50:00"
project_version: "0.1.0"
document_version: "1.1.0"
agent_sign: ["mimas", "opencode/minimax-m3", "opencode/deepseek-v4-flash-free"]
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

## 待辦（未寫進 v0.1 SPEC）

- markBad 沒過濾 `err.data.providerID`，萬一未來同時掛多個 provider
  會誤標 → 留 v0.3
- 沒持久化，重啟 opencode 所有 key state 歸零 → 留 v0.4
- 沒 rate budget，只有 backoff → 留 v0.2
- Double-init guard：plugin 執行兩次 init → 需加 `let initialized = false`
