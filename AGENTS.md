# AGENTS.md — garmin-mcp

Project guidelines and architecture reference for the `garmin-mcp` Cloudflare Workers MCP server.

## 1. Project Overview & Deployment
- **Runtime**: Cloudflare Workers (single-file zero-dependency ES Module at `src/index.js`, config in `wrangler.toml`, `compatibility_date = "2026-10-01"`).
- **Production Endpoint**: `https://garmin-mcp.fjm520.workers.dev/mcp` (Worker name: `garmin-mcp`).
- **Environment & Secrets** (NEVER commit secret values to Git):
  - `TIMEZONE` (`plain_text`): `"Asia/Taipei"`
  - `GARMIN_PERSONAL_API_KEY` (`secret_text`): Garmin Personal API Bearer token
  - `INTERVALS_ICU_API_KEY` (`secret_text`): Intervals.icu API key (Basic auth `API_KEY:<key>`)
  - `MCP_ACCESS_TOKEN` (`secret_text`): Bearer token protecting `/mcp`
- **Deployment Rule**: When deploying via Cloudflare API / MCP, always preserve existing secrets with `keep_bindings: ["secret_text"]` and include `bindings: [{ name: "TIMEZONE", text: "Asia/Taipei", type: "plain_text" }]`.
- **Workers Compatibility**: Do not use Node.js-only APIs in `src/index.js`. Use Web Standard APIs (e.g. `DecompressionStream("deflate-raw")` for ZIP/FIT parsing, `crypto.subtle` for constant-time token comparison).

## 2. MCP Tools (10 Tools)
- **Read / Analytics (Garmin Personal API)**:
  1. `get_garmin_health` — Daily HRV, RHR, Sleep, Body Battery, Stress (15-min isolate cache).
  2. `get_garmin_activities` — Paginated (`{ activities, count, offset, limit, has_more, next_offset }`) with server-side `start_date`, `end_date`, `activity_type` (alias-normalized, e.g. `swimming` → `lap_swimming`), `search`, and `offset`.
  3. `get_activity_running_dynamics` — FIT-parsed per-km `laps` & 1km `segments[]`, running power, GAP, stride length, aerobic decoupling, EF, `fastest_splits`, `data_quality`, `detail` (`summary` | `segments` | `full`).
  4. `get_activity_swimming_metrics` — FIT-parsed `laps` & `lengths`, `avg_swolf` (FIT lap field 73), sliding-window `fastest_splits`, numeric `avg_pace_sec_per_100m`, `data_quality`.
  5. `get_activity_cycling_metrics` — FIT-parsed 5km `segments[]` (1m hysteresis elevation gain, VAM, 30s NP), `power_curve_w`, `ftp_w`/`ftp_source`/`ftp_date`, `data_quality`.
  6. `get_fitness_metrics` — 30-day VO2 Max trend (`/metrics-service/metrics/maxmet/daily/{start}/{end}`), Lactate Threshold fallback, and `training_status` (with transparent 28-day activity + HRV + VO2 estimation fallback).
- **Workout Scheduling (Intervals.icu → Garmin Connect)**:
  7. `create_running_workout` — Supports `steps` or `description`, `schedule_date`, `target_type` (`"PACE"` | `"HR"`), `idempotency_key` (`external_id`), `dry_run`, and post-create read-back verification.
  8. `schedule_workout` — Schedules an existing Intervals.icu library workout onto a date, preserving/inferring `target`.
  9. `list_scheduled_workouts` — Lists scheduled Intervals.icu workouts in a date range.
  10. `get_workout` — Reads back a workout/event for verification.
- **Safety Constraint**: Do **not** add a workout deletion tool to the MCP server in v1 (prevents accidental deletion by AI clients).

## 3. Garmin Personal API Quirks (`personal.connectapi.garmin.com`)
- Strictly **read-only** (no workout write endpoints).
- `/activity-service/activity/{id}/splits` and `/metrics-service/metrics/trainingstatus/aggregated/{date}` return HTTP 404 on Personal API; `connectapi.garmin.com` rejects Personal API Bearer tokens with HTTP 400.
  - Extract laps, lengths, 1km/5km segments, and power curves from `GET /download-service/files/activity/{id}` (`.FIT` inside ZIP).
  - For `training_status`, fall back transparently to the 28-day activity + HRV + VO2 estimation (`source: "estimated_from_activities"`, `is_estimated: true`).
- `fetchGarmin` must return `null` on HTTP `204`/`205` or empty response bodies, and wrap invalid JSON in `__upstreamError` rather than throwing.

## 4. Intervals.icu → Garmin Connect Sync Rules
- **Required `target` field**: Running workouts pushed to Intervals.icu MUST set `target: "PACE"` or `target: "HR"` (auto-inferred by `resolveIntervalsTargetType`, prioritizing Main Set; return `INVALID_ARGUMENT` if Main Set mixes Pace and HR without explicit `target_type`). Omitting `target` defaults to `"POWER"` and causes Garmin Connect to drop structured steps.
- **No `workout_doc` in write payloads**: Never send `workout_doc` on create/update; doing so suppresses Intervals.icu's parser for `description`.
- **Read-back verification**: Always return `workout.target` alongside `parsed_steps_count`.
- **Garmin behavior**:
  - Synced workouts appear in Garmin Connect **Calendar** (and Watch → Training Calendar), not the personal Workouts library.
  - Each step supports only one target metric (HR **or** Pace, not both).
  - Zone targets (`Z1 HR`, `Z2 HR`) export to Garmin FIT as custom BPM ranges derived from the athlete's Intervals.icu Run HR zones.
- **M-Pace Workout Policy (User Preference)**:
  - All M-pace running workouts (`M速跑` / `M配速` / `M pace` / `馬拉松配速`) **must** use **HR target capped at 155 bpm** (`target: "HR"`, active steps `135-155bpm HR`) so Garmin Watch alerts when HR exceeds 155 bpm.
  - Put the target M pace in the step `note` (e.g. `M速 4:55-5:05/km HR<=155`) for reference.
  - `create_running_workout` automatically enforces this for M-pace `steps` (converting pace/untargeted `active` steps to `135-155bpm HR` and preserving pace in `note`) unless `target_type: "PACE"` is explicitly passed.

## 5. Conventions & Testing
- Keep response fields identical whether `activity_id` is provided or omitted.
- All tool errors must set MCP `isError: true` and return a structured `error_code`.
- Use ISO-8601 local timestamps with timezone offset; provide numeric pace fields alongside formatted pace strings.
- Validate `activity_type` before returning sport-specific metrics.
- Verify changes with `npm test` (or macOS JavaScriptCore `jsc -m` when Node is unavailable) before deploying.
- Prefer communicating with the user in Traditional Chinese (繁體中文).
