# ⚡ Garmin Personal MCP (one-click Cloudflare Workers deploy)

[繁體中文](README.md) | **English**

**No Python, no always-on PC, no server to buy. Turn your Garmin Personal API into a free, private cloud MCP endpoint in about 3 minutes.**

> Supports **Streamable HTTP MCP** (`POST /mcp`, for Claude / Gemini / Cursor / Antigravity, web and mobile) and a **REST API** (`GET /health`, for iOS Shortcuts / ChatGPT Actions / bots).

---

## ✅ Prerequisites (3 free accounts)
1. **GitHub**: https://github.com/signup
2. **Cloudflare**: https://dash.cloudflare.com/sign-up
3. **Garmin Connect**: the account your watch is already linked to

> During deployment Cloudflare asks you to authorize GitHub and shows two secret fields. Just fill them in.

---

## 🚀 Setup in 3 steps

### Step 1: Get a Garmin Personal API key
1. Sign in to [Garmin Connect (web)](https://connect.garmin.com/app/settings/personalApiToken).
2. Go to **Settings → Personal API Key**.
3. Create a key and copy it (it is shown only once).

### Step 2: One-click deploy to Cloudflare Workers
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sw-cho-serious/garmin-mcp-worker)

You will be asked for two secrets:
* `GARMIN_PERSONAL_API_KEY`: the Garmin key from step 1
* `MCP_ACCESS_TOKEN`: any long random password you invent. It locks your personal endpoint and is also the password on the authorization page.

When done you get a free URL such as `https://garmin-mcp-worker.<your-account>.workers.dev`.

### Step 3: Connect Gemini / Claude (web and mobile)
1. Add a remote MCP connector / custom connector and enter just:
   `https://garmin-mcp-worker.<your-account>.workers.dev/mcp` (no `?token=` needed).
2. An authorization page opens. Enter your `MCP_ACCESS_TOKEN` as the password and press **Allow**.
3. The client then refreshes credentials automatically (access token 24 h, refresh token 30 days). No KV or extra setup.

> Built-in stateless single-user **OAuth 2.1 + PKCE**; every credential is HMAC-SHA256 signed with `MCP_ACCESS_TOKEN`. If you change `MCP_ACCESS_TOKEN`, all issued credentials become invalid and clients must reconnect. There is no per-token revocation.

**Legacy access (still supported):**
* Query string: `.../mcp?token=<MCP_ACCESS_TOKEN>`, or header `Authorization: Bearer <MCP_ACCESS_TOKEN>`
* Quick browser / Shortcuts / ChatGPT Actions test:
  `https://garmin-mcp-worker.<your-account>.workers.dev/health?token=<MCP_ACCESS_TOKEN>&date=today`
* Add `&debug=1` to `/health` to include the raw Garmin JSON; upstream failures appear under `errors`.

---

## 🛠️ Tools

| Tool | Description |
| :--- | :--- |
| `get_garmin_health` | Daily metrics for a date (`today` / `yesterday` / `YYYY-MM-DD`): steps, resting HR, stress, calories, Body Battery, sleep duration/score, last-night HRV |
| ↳ extended fields | `calories_resting` / `calories_active`, `distance_m`, `step_goal`, `body_battery_charged` / `body_battery_drained`, `sleep_start` / `sleep_end`, `sleep_deep_pct` / `sleep_rem_pct` / `sleep_light_pct`, `awake_count`, `hrv_weekly_avg`, `hrv_baseline` (`{low, high}`), `water_ml` (only if the API provides it). Fields Garmin did not record are `null` |
| `get_garmin_activities` | The 1–20 most recent activities (name, type, time, minutes, km, calories, average HR) |

---

## 💻 Local development

```bash
cp .dev.vars.example .dev.vars   # fill in the two secrets
npm test
npm run dev
```

## License
MIT
