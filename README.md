# ⚡ Garmin Personal MCP (Cloudflare Workers 一鍵部署版)

**繁體中文** | [English](README.en.md)

**免裝 Python、免開電腦、不用買主機，3 分鐘把 Garmin Personal API 變成你的免費雲端 MCP 網址！**

> 支援 **Streamable HTTP MCP**（`POST /mcp`，給 Claude / Cursor / Antigravity / 手機端 AI 連線）與 **REST API**（`GET /health`，給 iPhone 捷徑 / ChatGPT Actions / LINE Bot 呼叫）。

---

## ✅ 開始前準備（只要 3 個帳號）
1. **GitHub 帳號**：免費註冊 https://github.com/signup
2. **Cloudflare 帳號**：免費註冊 https://dash.cloudflare.com/sign-up
3. **Garmin Connect 帳號**：就是你平常用的手錶帳號

> 部署時 Cloudflare 會要你授權 GitHub，並直接跳出兩個密碼欄位，照提示貼上即可。

---

## 🚀 三步無腦上線

### 第一步：取得 Garmin Personal API 金鑰
1. 用瀏覽器登入 [Garmin Connect 網頁版](https://connect.garmin.com/app/settings/personalApiToken)
2. 進入「**設定 -> 個人 API 金鑰（Personal API Key）**」
3. 建立金鑰並複製存好（只會顯示一次）

### 第二步：一鍵部署到免費 Cloudflare Workers
> （推送到 GitHub 後即可直接點擊下方一鍵部署按鈕）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sw-cho-serious/garmin-mcp-worker)

部署過程會自動請你填入兩個環境密碼（Secrets）：
* `GARMIN_PERSONAL_API_KEY`：貼上剛才申請的 Garmin 金鑰
* `MCP_ACCESS_TOKEN`：自己隨便設一組長密碼，用來鎖住你的專屬網址

部署完成後，你會拿到一串免費網址，例如：
`https://garmin-mcp-worker.<你的帳號>.workers.dev`

### 第三步：接進 Gemini / Claude（網頁與手機版）
1. 在 AI 的「新增遠端 MCP 連接器 / Custom Connector」填入網址即可（**不用再帶 `?token=`**）：
   `https://garmin-mcp-worker.<你的帳號>.workers.dev/mcp`
2. 按連接後會跳出授權頁，輸入你的 `MCP_ACCESS_TOKEN` 當密碼，按「允許授權」即完成。
3. 之後 AI 會自動換發、更新憑證（存取 24 小時、自動續期 30 天），不需 KV、不需額外設定。

> 內建無狀態單人版 OAuth 2.1 + PKCE，所有憑證都用 `MCP_ACCESS_TOKEN` 簽章。若更換 `MCP_ACCESS_TOKEN`，舊憑證會全部失效，需重新連接。

**舊式用法（仍相容）**：
* URL 帶參數：`.../mcp?token=<你的MCP_ACCESS_TOKEN>`，或 Header：`Authorization: Bearer <你的MCP_ACCESS_TOKEN>`
* 瀏覽器 / 捷徑 / ChatGPT Actions 快速測試：
  `https://garmin-mcp-worker.<你的帳號>.workers.dev/health?token=<你的MCP_ACCESS_TOKEN>&date=today`

---

## 🛠️ 提供工具

| 工具名稱 | 說明 |
| :--- | :--- |
| `get_garmin_health` | 一次查詢指定日期（`today` / `yesterday` / `YYYY-MM-DD`）的步數、靜息心率、壓力、卡路里、Body Battery、睡眠時長/分數與昨晚 HRV |
| ↳ 擴充欄位 | `calories_resting` / `calories_active`（基礎／活動熱量）、`distance_m`、`step_goal`、`body_battery_charged` / `body_battery_drained`、`sleep_start` / `sleep_end`、`sleep_deep_pct` / `sleep_rem_pct` / `sleep_light_pct`、`awake_count`、`hrv_weekly_avg`、`hrv_baseline`（`{low, high}`）、`water_ml`（僅 API 有提供時）。Garmin 沒記錄的欄位回傳 `null` |
| `get_garmin_activities` | 查詢最近 1~20 筆運動紀錄（活動名稱、類型、時間、分鐘數、公里數、卡路里、平均心率） |

---

## 💻 本機開發與測試

```bash
npm test
npm run dev
```
