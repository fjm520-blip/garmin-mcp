/**
 * Garmin Personal API MCP Server on Cloudflare Workers
 * Zero-server, zero-Python, 100% free-tier compatible remote MCP & REST endpoint.
 */

const GARMIN_BASE_URL = "https://personal.connectapi.garmin.com";
const GARMIN_CONNECT_API_URL = "https://connectapi.garmin.com";
const GARMIN_APP_UA = "com.garmin.android.apps.connectmobile";
const INTERVALS_BASE_URL = "https://intervals.icu/api/v1";
const TOKEN_TTL_MS = 5.5 * 60 * 60 * 1000; // Refresh slightly before 6h expiry
const ACTIVITY_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // Completed activities & FIT parses are immutable
const SHORT_CACHE_TTL_MS = 15 * 60 * 1000; // Health & fitness metrics short cache (15m)
const MAX_CACHE_ENTRIES = 50;

let cachedBearerToken = null;
let cachedTokenExpiresAt = 0;
const responseCache = new Map();

function cacheGet(key) {
  const hit = responseCache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    responseCache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key, value, ttlMs) {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = responseCache.keys().next().value;
    if (firstKey !== undefined) responseCache.delete(firstKey);
  }
  responseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

const MCP_TOOLS = [
  {
    name: "get_garmin_health",
    description:
      "Read-only query of daily Garmin health metrics: steps, calories, Body Battery, sleep duration/score, overnight HRV, and recent workout.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description:
            "Target date in YYYY-MM-DD, or 'today' / 'yesterday' (defaults to 'today').",
        },
      },
    },
  },
  {
    name: "get_garmin_activities",
    description:
      "Read-only search/list of Garmin activities/workouts. Supports filtering by date range (start_date, end_date), activity_type (running, cycling, swimming, etc.), keyword search, pagination offset, and limit.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Number of activities to fetch (1-50, default 5).",
        },
        offset: {
          type: "integer",
          description: "Pagination offset (0-based, default 0).",
        },
        start_date: {
          type: "string",
          description:
            "Filter activities starting on or after this local date (YYYY-MM-DD, or 'today' / 'yesterday').",
        },
        end_date: {
          type: "string",
          description:
            "Filter activities starting on or before this local date (YYYY-MM-DD, or 'today' / 'yesterday').",
        },
        activity_type: {
          type: "string",
          description:
            "Filter by Garmin activity type key, e.g. 'running', 'cycling', 'swimming', 'strength_training', 'hiking', 'walking'.",
        },
        search: {
          type: "string",
          description: "Optional keyword to match in activity name or description.",
        },
      },
    },
  },
  {
    name: "get_activity_running_dynamics",
    description:
      "Read-only query of running dynamics, training effect, exercise load, laps, and per-km FIT segments for a Garmin running activity. Automatically fetches the latest running activity if activity_id is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        activity_id: {
          type: "string",
          description:
            "Garmin activity ID (optional; if omitted, automatically fetches the latest running activity).",
        },
        detail: {
          type: "string",
          enum: ["summary", "segments", "full"],
          description:
            "Response verbosity: 'summary' (metrics only), 'segments' (default, includes laps & 1km FIT segments), or 'full' (adds downsampled time-series).",
        },
      },
    },
  },
  {
    name: "get_activity_swimming_metrics",
    description:
      "Read-only query of swimming metrics (distance, pool length, active lengths, pace per 100m, SWOLF, strokes per length, stroke distance, swim cadence, HR, training effect, exercise load, fastest splits, laps, and per-length FIT breakdown) for a Garmin swimming activity. Automatically fetches the latest swimming activity if activity_id is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        activity_id: {
          type: "string",
          description:
            "Garmin activity ID (optional; if omitted, automatically fetches the latest swimming activity).",
        },
        detail: {
          type: "string",
          enum: ["summary", "segments", "full"],
          description:
            "Response verbosity: 'summary' (metrics & fastest splits only), 'segments' (default, includes laps & lengths), or 'full' (all lengths).",
        },
      },
    },
  },
  {
    name: "get_activity_cycling_metrics",
    description:
      "Read-only query of cycling metrics (distance, moving/elapsed time, speed, elevation gain, VAM, avg/normalized/max power, VI, IF, TSS, FTP, L/R balance, power curve, cadence, HR, training effect, exercise load, laps, and 5km FIT segments) for a Garmin cycling activity. Automatically fetches the latest cycling activity if activity_id is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        activity_id: {
          type: "string",
          description:
            "Garmin activity ID (optional; if omitted, automatically fetches the latest cycling activity).",
        },
        detail: {
          type: "string",
          enum: ["summary", "segments", "full"],
          description:
            "Response verbosity: 'summary' (metrics only), 'segments' (default, includes laps & 5km FIT segments + power curve), or 'full' (adds downsampled time-series).",
        },
      },
    },
  },
  {
    name: "get_fitness_metrics",
    description:
      "Read-only query of Garmin fitness metrics: precise VO2 max with 30-day daily trend, latest lactate threshold heart rate, lactate threshold pace (M'SS\"/km), and aggregated training status (acute/chronic load, ACWR, optimal load range, load focus).",
    inputSchema: {
      type: "object",
      properties: {
        target_date: {
          type: "string",
          description:
            "Target end date in YYYY-MM-DD, or 'today' / 'yesterday' (defaults to today in configured timezone).",
        },
      },
    },
  },
  {
    name: "create_running_workout",
    description:
      "Create a structured running workout (via Intervals.icu API, auto-synced to Garmin Connect) with HR/pace targets, repeat intervals, time/distance end conditions, optional scheduling, dry_run preview, idempotency_key dedup, and post-create read-back verification. Policy: for M-pace (M速跑 / 馬拉松配速) workouts, active steps default to HR target capped at 155 bpm (135-155bpm HR) with target_type 'HR', preserving any pace target in step note.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Workout name, e.g. '週二閾值間歇 5x1km'.",
        },
        description: {
          type: "string",
          description:
            "Optional workout notes or raw Intervals.icu workout text (used when steps array is omitted).",
        },
        steps: {
          type: "array",
          description:
            "Structured workout steps. Each item is either a normal step ({ type: 'warmup'|'active'|'recovery'|'rest'|'cooldown', duration_sec or distance_m, target_type: 'none'|'hr_zone'|'hr_bpm'|'hr_pct'|'pace_zone'|'pace_per_km'|'pace_pct', target_value or target_low/target_high, note }) or a repeat block ({ type: 'repeat', repeat_count: 5, steps: [...] }).",
          items: { type: "object" },
        },
        schedule_date: {
          type: "string",
          description:
            "Optional local date (YYYY-MM-DD, 'today', or 'yesterday') to schedule onto the calendar immediately (auto-syncs to Garmin). If omitted, saves to the workout library.",
        },
        target_type: {
          type: "string",
          enum: ["PACE", "HR"],
          description:
            "Intervals.icu workout export target ('PACE' or 'HR') required for Garmin structured step sync. Auto-inferred from steps/description when omitted (defaults to 'HR' for M-pace workouts).",
        },
        idempotency_key: {
          type: "string",
          description:
            "Optional unique key for deduplication (mapped to external_id). Re-calling with the same key updates/reuses instead of duplicating.",
        },
        dry_run: {
          type: "boolean",
          description:
            "If true, validates steps and returns the rendered workout payload without writing to Intervals.icu.",
        },
      },
    },
  },
  {
    name: "schedule_workout",
    description:
      "Schedule an existing Intervals.icu workout (by library workout_id or existing event_id) onto a target date (auto-syncs to Garmin Connect). Supports dry_run, idempotency_key dedup, and read-back verification.",
    inputSchema: {
      type: "object",
      required: ["workout_id", "target_date"],
      properties: {
        workout_id: {
          type: "string",
          description: "Existing workout ID (library workout ID or calendar event ID).",
        },
        target_date: {
          type: "string",
          description: "Target date in YYYY-MM-DD, 'today', or 'yesterday'.",
        },
        idempotency_key: {
          type: "string",
          description: "Optional unique key for deduplication (external_id).",
        },
        dry_run: {
          type: "boolean",
          description: "If true, previews the schedule payload without writing.",
        },
      },
    },
  },
  {
    name: "list_scheduled_workouts",
    description:
      "List scheduled workouts on the Intervals.icu / Garmin synced calendar for a date range to avoid duplicate scheduling.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: {
          type: "string",
          description: "Range start date (YYYY-MM-DD, default 'today').",
        },
        end_date: {
          type: "string",
          description: "Range end date (YYYY-MM-DD, default start_date + 14 days).",
        },
        sport_type: {
          type: "string",
          description: "Optional sport filter, e.g. 'Run', 'Ride', 'Swim' (or 'running', 'cycling', 'swimming').",
        },
      },
    },
  },
  {
    name: "get_workout",
    description:
      "Read back a scheduled calendar workout or library workout by ID from Intervals.icu to verify how it was saved and parsed.",
    inputSchema: {
      type: "object",
      required: ["workout_id"],
      properties: {
        workout_id: {
          type: "string",
          description: "Intervals.icu calendar event ID or library workout ID.",
        },
        source: {
          type: "string",
          enum: ["auto", "event", "library"],
          description: "Where to look up the ID ('auto' tries calendar event first, then library).",
        },
      },
    },
  },
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

/**
 * Create a JSON HTTP response with CORS headers.
 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

/**
 * Create a JSON-RPC 2.0 response envelope.
 */
function jsonRpcResult(id, result) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
}

/**
 * Create a JSON-RPC 2.0 error envelope.
 */
function jsonRpcError(id, code, message) {
  return jsonResponse({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

/**
 * Resolve date keywords ('today', 'yesterday', or YYYY-MM-DD) in the target timezone.
 */
function resolveDate(input = "today", timeZone = "Asia/Taipei") {
  const normalized = (input || "today").trim().toLowerCase();
  const now = new Date();

  if (normalized === "yesterday") {
    now.setDate(now.getDate() - 1);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return normalized;
  }

  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Validate incoming request: legacy MCP_ACCESS_TOKEN (?token= or Bearer),
 * or a valid HMAC-signed OAuth access_token (Bearer).
 */
async function authorize(request, env) {
  const expected = env.MCP_ACCESS_TOKEN;
  if (!expected) {
    return {
      ok: false,
      status: 500,
      message: "Server misconfigured: MCP_ACCESS_TOKEN secret is not set.",
    };
  }

  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token") || "";
  const authHeader = request.headers.get("Authorization") || "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";

  const [q, b] = await Promise.all([
    queryToken ? safeEqual(queryToken, expected) : false,
    bearerToken ? safeEqual(bearerToken, expected) : false,
  ]);
  if (q || b) return { ok: true };

  if (bearerToken && (await verifyToken(bearerToken, expected, "access"))) {
    return { ok: true };
  }
  return { ok: false, status: 401, message: "Unauthorized" };
}

// ---------------------------------------------------------------------------
// Stateless single-user OAuth 2.1 + PKCE (HMAC-SHA256 signed tokens, no KV)
// ---------------------------------------------------------------------------

const CODE_TTL_S = 5 * 60;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;

const enc = new TextEncoder();

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/** Constant-time string comparison (compares fixed-length SHA-256 digests). */
async function safeEqual(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a ?? ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b ?? ""))),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Sign a payload into `<b64url(json)>.<b64url(hmac)>`. */
async function signToken(payload, secret) {
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Verify signature, expected type and expiry. Returns payload or null. */
async function verifyToken(token, secret, typ) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      b64urlDecode(parts[1]),
      enc.encode(parts[0])
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    if (payload.typ !== typ) return null;
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

const nowS = () => Math.floor(Date.now() / 1000);

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

function oauthJson(payload, status = 200, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function oauthError(error, description, status = 400) {
  return oauthJson({ error, error_description: description }, status);
}

function protectedResourceMetadata(origin) {
  return oauthJson({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["garmin:read", "workouts:write"],
  });
}

function authorizationServerMetadata(origin) {
  return oauthJson({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    scopes_supported: ["garmin:read", "workouts:write"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
  });
}

/** POST /register — stateless Dynamic Client Registration (client_id is signed). */
async function handleRegister(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && isHttpUrl(u))) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array of http(s) URLs");
  }
  const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP Client";
  const issuedAt = nowS();
  const clientId = await signToken(
    { typ: "client", redirect_uris: uris, client_name: clientName, iat: issuedAt },
    env.MCP_ACCESS_TOKEN
  );
  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201
  );
}

function authorizePage(params, { error = "", clientName = "" } = {}) {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope"]
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] ?? "")}">`)
    .join("\n    ");
  const html = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Garmin MCP 授權 / Authorize</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#222}
h1{font-size:1.3rem}code{word-break:break-all;background:#f2f2f2;padding:1px 4px;border-radius:4px}
input[type=password]{width:100%;padding:10px;font-size:1rem;box-sizing:border-box;margin:8px 0}
button{width:100%;padding:12px;font-size:1rem;border:0;border-radius:8px;background:#0b6bcb;color:#fff;cursor:pointer}
.err{color:#b00020;margin:8px 0}
</style></head><body>
<h1>🔐 授權存取 Garmin 資料<br><small>Authorize access to your Garmin data</small></h1>
<p>應用程式 / Client：<strong>${escapeHtml(clientName || params.client_id?.slice(0, 20) || "unknown")}</strong></p>
<p>權限範圍 / Scope：<code>${escapeHtml(params.scope || "garmin:read")}</code>（唯讀 / Read-only）</p>
<p>授權後將導回 / Redirect to：<br><code>${escapeHtml(params.redirect_uri)}</code></p>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="/authorize">
    ${hidden}
<label>密碼 / Password (MCP_ACCESS_TOKEN)
<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">允許授權 / Allow</button>
</form></body></html>`;
  return new Response(html, {
    status: error ? 401 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Validate client_id (signed) and that redirect_uri is registered for it. */
async function validateAuthorizeParams(params, env) {
  const client = await verifyToken(params.client_id, env.MCP_ACCESS_TOKEN, "client");
  if (!client) return { error: "Invalid client_id (please re-register the client)." };
  if (!isHttpUrl(params.redirect_uri) || !client.redirect_uris.includes(params.redirect_uri)) {
    return { error: "redirect_uri is not registered for this client." };
  }
  if (!params.code_challenge) return { error: "code_challenge is required (PKCE)." };
  if ((params.code_challenge_method || "S256") !== "S256") {
    return { error: "Only code_challenge_method=S256 is supported." };
  }
  return { client };
}

async function handleAuthorize(request, env) {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const params = Object.fromEntries(url.searchParams);
    const v = await validateAuthorizeParams(params, env);
    if (v.error) {
      return new Response(v.error, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return authorizePage({ ...params, code_challenge_method: "S256" }, { clientName: v.client.client_name });
  }

  const form = new URLSearchParams(await request.text());
  const params = Object.fromEntries(form);
  const v = await validateAuthorizeParams(params, env);
  if (v.error) {
    return new Response(v.error, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (!(await safeEqual(params.password, env.MCP_ACCESS_TOKEN))) {
    return authorizePage(params, { error: "密碼錯誤 / Wrong password", clientName: v.client.client_name });
  }

  const code = await signToken(
    {
      typ: "code",
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      code_challenge_method: "S256",
      scope: params.scope || "garmin:read",
      exp: nowS() + CODE_TTL_S,
    },
    env.MCP_ACCESS_TOKEN
  );
  const target = new URL(params.redirect_uri);
  target.searchParams.set("code", code);
  if (params.state) target.searchParams.set("state", params.state);
  return new Response(null, {
    status: 302,
    headers: { Location: target.toString(), "Cache-Control": "no-store" },
  });
}

async function issueTokens(env, clientId, scope) {
  const effectiveScope = scope || "garmin:read";
  const t = nowS();
  const [access, refresh] = await Promise.all([
    signToken({ typ: "access", client_id: clientId, scope: effectiveScope, exp: t + ACCESS_TTL_S }, env.MCP_ACCESS_TOKEN),
    signToken({ typ: "refresh", client_id: clientId, scope: effectiveScope, exp: t + REFRESH_TTL_S }, env.MCP_ACCESS_TOKEN),
  ]);
  return oauthJson({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: effectiveScope,
  });
}

async function handleToken(request, env) {
  const form = new URLSearchParams(await request.text());
  const grant = form.get("grant_type");

  if (grant === "authorization_code") {
    const payload = await verifyToken(form.get("code"), env.MCP_ACCESS_TOKEN, "code");
    if (!payload) return oauthError("invalid_grant", "Invalid or expired authorization code");
    if (form.get("redirect_uri") !== payload.redirect_uri) {
      return oauthError("invalid_grant", "redirect_uri mismatch");
    }
    if (form.get("client_id") && form.get("client_id") !== payload.client_id) {
      return oauthError("invalid_grant", "client_id mismatch");
    }
    const verifier = form.get("code_verifier") || "";
    if (verifier.length < 43 || verifier.length > 128) {
      return oauthError("invalid_grant", "Invalid code_verifier");
    }
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
    if (!(await safeEqual(b64urlEncode(new Uint8Array(digest)), payload.code_challenge))) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }
    return issueTokens(env, payload.client_id, payload.scope);
  }

  if (grant === "refresh_token") {
    const payload = await verifyToken(form.get("refresh_token"), env.MCP_ACCESS_TOKEN, "refresh");
    if (!payload) return oauthError("invalid_grant", "Invalid or expired refresh token");
    return issueTokens(env, payload.client_id, payload.scope);
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

/** Returns a Response for OAuth/discovery routes, or null if not an OAuth route. */
async function handleOAuthRoutes(request, env, url) {
  const p = url.pathname;
  const origin = url.origin;
  if (request.method === "GET") {
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
      return protectedResourceMetadata(origin);
    }
    if (p === "/.well-known/oauth-authorization-server") return authorizationServerMetadata(origin);
  }
  if (!env.MCP_ACCESS_TOKEN) return null;
  if (p === "/register" && request.method === "POST") return handleRegister(request, env);
  if (p === "/authorize" && (request.method === "GET" || request.method === "POST")) {
    return handleAuthorize(request, env);
  }
  if (p === "/token" && request.method === "POST") return handleToken(request, env);
  return null;
}

/**
 * Exchange GARMIN_PERSONAL_API_KEY for a Garmin Bearer token, caching in isolate memory.
 */
async function getGarminToken(env, forceRefresh = false) {
  if (!forceRefresh && cachedBearerToken && Date.now() < cachedTokenExpiresAt) {
    return cachedBearerToken;
  }

  let rawKey = (env.GARMIN_PERSONAL_API_KEY || "").trim();
  if (!rawKey) {
    throw new Error("GARMIN_PERSONAL_API_KEY secret is not configured.");
  }
  if (rawKey.toLowerCase().startsWith("apikey ")) {
    rawKey = rawKey.slice(7).trim();
  }

  const resp = await fetch(
    `${GARMIN_BASE_URL}/personalapitoken-service/personal-api/personal-api-key/token`,
    {
      method: "POST",
      headers: {
        Authorization: `ApiKey ${rawKey}`,
        Accept: "*/*",
      },
    }
  );

  if (!resp.ok) {
    throw new Error(`Garmin token exchange failed (HTTP ${resp.status})`);
  }

  let token = (await resp.text()).trim();
  try {
    const parsed = JSON.parse(token);
    token = parsed.access_token || parsed.token || token;
  } catch {
    // Plaintext token string; keep as-is.
  }

  cachedBearerToken = token;
  cachedTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
  return token;
}

/**
 * Fetch a Garmin Personal API endpoint with automatic single retry on 401.
 */
async function fetchGarmin(path, env) {
  const doFetch = async (token) =>
    fetch(`${GARMIN_BASE_URL}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });

  let token = await getGarminToken(env, false);
  let resp = await doFetch(token);

  if (resp.status === 401) {
    token = await getGarminToken(env, true);
    resp = await doFetch(token);
  }

  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 300);
    } catch {
      // ignore body read failures
    }
    return { __upstreamError: true, status: resp.status, detail };
  }
  if (resp.status === 204 || resp.status === 205) {
    return null;
  }
  const text = await resp.text();
  if (!text.trim()) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    return {
      __upstreamError: true,
      status: resp.status,
      detail: `Invalid JSON response (${err.message}): ${text.slice(0, 200)}`,
    };
  }
}

/**
 * Fetch a binary Garmin Personal API endpoint (e.g. .FIT ZIP download) with automatic single retry on 401.
 */
async function fetchGarminBinary(path, env) {
  const doFetch = async (token) =>
    fetch(`${GARMIN_BASE_URL}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "*/*",
      },
    });

  let token = await getGarminToken(env, false);
  let resp = await doFetch(token);

  if (resp.status === 401) {
    token = await getGarminToken(env, true);
    resp = await doFetch(token);
  }

  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 300);
    } catch {
      // ignore body read failures
    }
    return { __upstreamError: true, status: resp.status, detail };
  }
  return new Uint8Array(await resp.arrayBuffer());
}

const SWIM_STROKE_NAMES = {
  0: "freestyle",
  1: "backstroke",
  2: "breaststroke",
  3: "butterfly",
  4: "drill",
  5: "mixed",
  6: "im",
};

/**
 * Extract the .fit file bytes from a Garmin activity ZIP archive (or return raw .fit bytes as-is).
 * Uses Web Streams DecompressionStream("deflate-raw") supported natively in Cloudflare Workers.
 */
async function extractFitFromZip(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 14) return null;
  if (
    bytes[8] === 0x2e &&
    bytes[9] === 0x46 &&
    bytes[10] === 0x49 &&
    bytes[11] === 0x54
  ) {
    return bytes;
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return null;

  const cdCount = dv.getUint16(eocd + 10, true);
  let offset = dv.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();

  for (let i = 0; i < cdCount && offset + 46 <= bytes.length; i++) {
    if (dv.getUint32(offset, true) !== 0x02014b50) break;
    const method = dv.getUint16(offset + 10, true);
    const compSize = dv.getUint32(offset + 20, true);
    const nameLen = dv.getUint16(offset + 28, true);
    const extraLen = dv.getUint16(offset + 30, true);
    const commentLen = dv.getUint16(offset + 32, true);
    const localOffset = dv.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));

    if (name.toLowerCase().endsWith(".fit")) {
      if (localOffset + 30 > bytes.length || dv.getUint32(localOffset, true) !== 0x04034b50) {
        return null;
      }
      const lNameLen = dv.getUint16(localOffset + 26, true);
      const lExtraLen = dv.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const compData = bytes.subarray(dataStart, dataStart + compSize);

      if (method === 0) return compData;
      if (method === 8) {
        const ds = new DecompressionStream("deflate-raw");
        const writer = ds.writable.getWriter();
        writer.write(compData);
        writer.close();
        const out = await new Response(ds.readable).arrayBuffer();
        return new Uint8Array(out);
      }
      return null;
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/**
 * Decode a single scalar FIT field value, returning null for FIT invalid sentinels.
 */
function readFitFieldValue(dv, pos, size, baseType, le) {
  const t = baseType & 0x1f;
  if (size === 1) {
    if (t === 1) {
      const v = dv.getInt8(pos);
      return v === 0x7f ? null : v;
    }
    const v = dv.getUint8(pos);
    return v === 0xff ? null : v;
  }
  if (size === 2) {
    if (t === 3) {
      const v = dv.getInt16(pos, le);
      return v === 0x7fff ? null : v;
    }
    const v = dv.getUint16(pos, le);
    return v === 0xffff ? null : v;
  }
  if (size === 4) {
    if (t === 5) {
      const v = dv.getInt32(pos, le);
      return v === 0x7fffffff ? null : v;
    }
    if (t === 8) {
      const v = dv.getFloat32(pos, le);
      return Number.isFinite(v) ? v : null;
    }
    const v = dv.getUint32(pos, le);
    return v === 0xffffffff ? null : v;
  }
  return null;
}

/**
 * Parse FIT binary bytes for Lap (msg 19), Length (msg 101), and Record (msg 20) data.
 */
function parseFitSplits(fitBytes, { includeRecords = false } = {}) {
  if (!(fitBytes instanceof Uint8Array) || fitBytes.length < 14) {
    return { laps: [], lengths: [], records: [] };
  }
  const headerSize = fitBytes[0];
  if (
    headerSize < 12 ||
    fitBytes[8] !== 0x2e ||
    fitBytes[9] !== 0x46 ||
    fitBytes[10] !== 0x49 ||
    fitBytes[11] !== 0x54
  ) {
    return { laps: [], lengths: [], records: [] };
  }

  const dv = new DataView(fitBytes.buffer, fitBytes.byteOffset, fitBytes.byteLength);
  const dataSize = dv.getUint32(4, true);
  const end = Math.min(fitBytes.length, headerSize + dataSize);
  let pos = headerSize;

  const defs = Object.create(null);
  const laps = [];
  const lengths = [];
  const records = [];

  while (pos < end) {
    const hdr = fitBytes[pos++];
    const isCompressed = Boolean(hdr & 0x80);
    const isDef = !isCompressed && Boolean(hdr & 0x40);
    const hasDev = !isCompressed && Boolean(hdr & 0x20);
    const localType = isCompressed ? (hdr >> 5) & 0x03 : hdr & 0x0f;

    if (isDef) {
      if (pos + 5 > end) break;
      pos += 1;
      const arch = fitBytes[pos++];
      const le = arch === 0;
      const globalMsgNum = dv.getUint16(pos, le);
      pos += 2;
      const numFields = fitBytes[pos++];
      if (pos + numFields * 3 > end) break;
      const fields = [];
      let totalBytes = 0;
      for (let i = 0; i < numFields; i++) {
        const num = fitBytes[pos++];
        const size = fitBytes[pos++];
        const baseType = fitBytes[pos++];
        fields.push({ num, size, baseType });
        totalBytes += size;
      }
      if (hasDev) {
        if (pos >= end) break;
        const numDev = fitBytes[pos++];
        if (pos + numDev * 3 > end) break;
        for (let i = 0; i < numDev; i++) {
          pos += 1;
          totalBytes += fitBytes[pos++];
          pos += 1;
        }
      }
      defs[localType] = { globalMsgNum, le, fields, totalBytes };
    } else {
      const def = defs[localType];
      if (!def || pos + def.totalBytes > end) break;
      const msgStart = pos;

      if (def.globalMsgNum === 19 || def.globalMsgNum === 101) {
        const rec = Object.create(null);
        let fpos = msgStart;
        for (const f of def.fields) {
          const val = readFitFieldValue(dv, fpos, f.size, f.baseType, def.le);
          if (val !== null) rec[f.num] = val;
          fpos += f.size;
        }
        if (def.globalMsgNum === 19) laps.push(rec);
        else lengths.push(rec);
      } else if (includeRecords && def.globalMsgNum === 20) {
        let ts = null, dist = null, alt = null, spd = null, hr = null, cad = null, pwr = null;
        let fpos = msgStart;
        for (const f of def.fields) {
          const n = f.num;
          if (n === 253 || n === 5 || n === 2 || n === 78 || n === 6 || n === 73 || n === 3 || n === 4 || n === 7) {
            const val = readFitFieldValue(dv, fpos, f.size, f.baseType, def.le);
            if (val !== null) {
              if (n === 253) ts = val;
              else if (n === 5) dist = val / 100;
              else if (n === 78) alt = val / 5 - 500;
              else if (n === 2 && alt === null) alt = val / 5 - 500;
              else if (n === 73) spd = val / 1000;
              else if (n === 6 && spd === null) spd = val / 1000;
              else if (n === 3) hr = val;
              else if (n === 4) cad = val;
              else if (n === 7) pwr = val;
            }
          }
          fpos += f.size;
        }
        if (ts !== null || dist !== null) {
          records.push({ ts, dist, alt, spd, hr, cad, pwr });
        }
      }
      pos = msgStart + def.totalBytes;
    }
  }

  return { laps, lengths, records };
}

/**
 * Download and parse a Garmin activity's .FIT file (with isolate-memory caching).
 */
async function fetchFitActivitySplits(encodedId, env, { includeRecords = false } = {}) {
  const cacheKey = `fit:${encodedId}:${includeRecords ? "rec" : "lap"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const bin = await fetchGarminBinary(`/download-service/files/activity/${encodedId}`, env);
  if (bin?.__upstreamError) {
    return { error: upstreamError("activity_fit", bin), laps: [], lengths: [], records: [] };
  }
  try {
    const fitBytes = await extractFitFromZip(bin);
    if (!fitBytes) {
      return { error: "Failed to extract .FIT from activity archive", laps: [], lengths: [], records: [] };
    }
    const parsed = parseFitSplits(fitBytes, { includeRecords });
    cacheSet(cacheKey, parsed, ACTIVITY_CACHE_TTL_MS);
    return parsed;
  } catch (err) {
    return { error: `FIT parse error: ${err.message}`, laps: [], lengths: [], records: [] };
  }
}

/** Compute Normalized Power (30s rolling average 4th root) from a sequence of watt samples. */
function computeNormalizedPower(powers) {
  if (!powers || powers.length < 30) return null;
  let winSum = 0;
  let sumPow4 = 0;
  let count = 0;
  for (let i = 0; i < powers.length; i++) {
    winSum += powers[i];
    if (i >= 30) winSum -= powers[i - 30];
    if (i >= 29) {
      const avg30 = winSum / 30;
      sumPow4 += avg30 * avg30 * avg30 * avg30;
      count++;
    }
  }
  return count > 0 ? Math.round(Math.pow(sumPow4 / count, 0.25)) : null;
}

/** Compute power curve (5s, 1m, 5m, 20m, 1h, 2h, 5h) from per-second FIT records. */
function computePowerCurveFromRecords(records) {
  const out = {};
  if (!Array.isArray(records) || records.length < 5) return out;
  const powers = records.map((r) => (typeof r.pwr === "number" ? r.pwr : 0));
  if (!powers.some((p) => p > 0)) return out;
  const prefix = new Float64Array(powers.length + 1);
  for (let i = 0; i < powers.length; i++) prefix[i + 1] = prefix[i] + powers[i];

  for (const [sec, label] of [
    [5, "5s"],
    [60, "1m"],
    [300, "5m"],
    [1200, "20m"],
    [3600, "1h"],
    [7200, "2h"],
    [18000, "5h"],
  ]) {
    if (powers.length < sec) continue;
    let best = 0;
    for (let i = sec; i <= powers.length; i++) {
      const avg = (prefix[i] - prefix[i - sec]) / sec;
      if (avg > best) best = avg;
    }
    if (best > 0) out[label] = Math.round(best);
  }
  return out;
}

/** Slice FIT records into distance segments (e.g. 5000m for cycling, 1000m for running). */
function buildFitSegments(records, { segmentMeters = 5000, sport = "cycling" } = {}) {
  if (!Array.isArray(records) || records.length < 2) return [];
  const buckets = new Map();
  for (const r of records) {
    if (typeof r.dist !== "number") continue;
    const idx = Math.floor(r.dist / segmentMeters);
    if (!buckets.has(idx)) buckets.set(idx, []);
    buckets.get(idx).push(r);
  }
  const indices = [...buckets.keys()].sort((a, b) => a - b);
  const segments = [];
  for (const idx of indices) {
    const pts = buckets.get(idx);
    if (pts.length < 2) continue;
    const first = pts[0];
    const last = pts[pts.length - 1];
    const distM = Math.max(0, last.dist - first.dist);
    if (distM < segmentMeters * 0.05) continue;
    const durS =
      typeof first.ts === "number" && typeof last.ts === "number" && last.ts > first.ts
        ? last.ts - first.ts
        : pts.length;

    let elevStart = null, elevEnd = null, elevGain = 0, gainAnchor = null;
    let hrSum = 0, hrCnt = 0, hrMax = null;
    let cadSum = 0, cadCnt = 0;
    let pwrSum = 0, pwrCnt = 0;
    const pwrArr = [];

    for (const p of pts) {
      if (typeof p.alt === "number") {
        if (elevStart === null) elevStart = p.alt;
        elevEnd = p.alt;
        if (gainAnchor === null) {
          gainAnchor = p.alt;
        } else if (p.alt - gainAnchor >= 1) {
          elevGain += p.alt - gainAnchor;
          gainAnchor = p.alt;
        } else if (p.alt < gainAnchor - 1) {
          gainAnchor = p.alt;
        }
      }
      if (typeof p.hr === "number" && p.hr > 0) {
        hrSum += p.hr;
        hrCnt++;
        if (hrMax === null || p.hr > hrMax) hrMax = p.hr;
      }
      if (typeof p.cad === "number" && p.cad > 0) {
        cadSum += p.cad;
        cadCnt++;
      }
      if (typeof p.pwr === "number") {
        pwrSum += p.pwr;
        pwrCnt++;
        pwrArr.push(p.pwr);
      }
    }

    if (elevStart !== null && elevEnd !== null && elevEnd > elevStart) {
      elevGain = Math.max(elevGain, elevEnd - elevStart);
    }

    const seg = {
      segment_index: segments.length + 1,
      start_km: roundNum(first.dist / 1000, 2),
      end_km: roundNum(last.dist / 1000, 2),
      distance_km: roundNum(distM / 1000, 2),
      duration_s: roundNum(durS, 0),
      duration: formatDuration(durS),
      elevation_start_m: roundNum(elevStart, 0),
      elevation_end_m: roundNum(elevEnd, 0),
      elevation_gain_m: roundNum(elevGain, 0),
      avg_grade_pct:
        elevStart !== null && elevEnd !== null && distM > 0
          ? roundNum(((elevEnd - elevStart) / distM) * 100, 1)
          : null,
      avg_hr: hrCnt ? roundNum(hrSum / hrCnt, 1) : null,
      max_hr: hrMax,
    };

    if (sport === "cycling") {
      seg.avg_speed_kmh = durS > 0 ? roundNum((distM / durS) * 3.6, 2) : null;
      seg.vam_m_per_h = durS > 0 && elevGain > 0 ? roundNum(elevGain / (durS / 3600), 0) : null;
      seg.avg_power_w = pwrCnt ? roundNum(pwrSum / pwrCnt, 0) : null;
      seg.normalized_power_w = computeNormalizedPower(pwrArr);
      seg.avg_cadence_rpm = cadCnt ? roundNum(cadSum / cadCnt, 0) : null;
    } else {
      const avgSpeedMps = durS > 0 ? distM / durS : null;
      seg.avg_speed_mps = roundNum(avgSpeedMps, 3);
      seg.avg_pace_sec_per_km = paceSecPerKm(avgSpeedMps);
      seg.avg_pace_per_km = formatPacePerKm(avgSpeedMps);
      seg.avg_cadence_spm = cadCnt ? toDoubleFootCadence(cadSum / cadCnt) : null;
      if (pwrCnt) {
        seg.avg_power_w = roundNum(pwrSum / pwrCnt, 0);
        seg.normalized_power_w = computeNormalizedPower(pwrArr);
      }
    }
    segments.push(seg);
  }
  return segments;
}

/**
 * Compute Aerobic Decoupling (Pa:Hr %) and Efficiency Factor (m/min per bpm)
 * from per-second FIT records by comparing first half vs second half EF.
 */
function computeAerobicDecoupling(records) {
  if (!Array.isArray(records) || records.length < 60) {
    return { aerobic_decoupling_pct: null, efficiency_factor: null };
  }
  const valid = records.filter(
    (r) => typeof r.spd === "number" && r.spd > 0.5 && typeof r.hr === "number" && r.hr > 40
  );
  if (valid.length < 60) return { aerobic_decoupling_pct: null, efficiency_factor: null };

  const mid = Math.floor(valid.length / 2);
  const halfStats = (arr) => {
    let sSum = 0, hSum = 0;
    for (const r of arr) { sSum += r.spd; hSum += r.hr; }
    const avgSpd = sSum / arr.length;
    const avgHr = hSum / arr.length;
    return { avgSpd, avgHr, ef: avgHr > 0 ? (avgSpd * 60) / avgHr : null };
  };
  const h1 = halfStats(valid.slice(0, mid));
  const h2 = halfStats(valid.slice(mid));
  const all = halfStats(valid);
  const decoupling =
    h1.ef && h2.ef ? roundNum(((h1.ef - h2.ef) / h1.ef) * 100, 1) : null;
  return {
    aerobic_decoupling_pct: decoupling,
    efficiency_factor: all.ef ? roundNum(all.ef, 2) : null,
  };
}

/**
 * Compute fastest running splits (1km, 1mile, 5km, 10km) via O(N) two-pointer window over FIT records.
 */
function computeFastestRunSplits(records) {
  const out = {};
  if (!Array.isArray(records) || records.length < 10) return out;
  const pts = records.filter((r) => typeof r.dist === "number" && typeof r.ts === "number");
  if (pts.length < 10) return out;
  const totalDist = pts[pts.length - 1].dist - pts[0].dist;

  for (const [targetM, label] of [
    [1000, "1km"],
    [1609.34, "1mile"],
    [5000, "5km"],
    [10000, "10km"],
  ]) {
    if (totalDist < targetM) continue;
    let bestS = Infinity;
    let left = 0;
    for (let right = 1; right < pts.length; right++) {
      while (left < right && pts[right].dist - pts[left + 1].dist >= targetM) {
        left++;
      }
      const spanM = pts[right].dist - pts[left].dist;
      if (spanM >= targetM) {
        const dt = pts[right].ts - pts[left].ts;
        if (dt > 0) {
          const scaled = dt * (targetM / spanM);
          if (scaled < bestS) bestS = scaled;
        }
      }
    }
    if (Number.isFinite(bestS)) out[label] = formatDuration(bestS);
  }
  return out;
}

/** Downsample FIT records to ~maxPoints evenly spaced samples for detail='full'. */
function downsampleFitRecords(records, maxPoints = 120) {
  if (!Array.isArray(records) || !records.length) return [];
  const step = Math.max(1, Math.floor(records.length / maxPoints));
  const t0 = typeof records[0].ts === "number" ? records[0].ts : 0;
  const series = [];
  for (let i = 0; i < records.length; i += step) {
    const r = records[i];
    series.push({
      elapsed_s: typeof r.ts === "number" ? r.ts - t0 : i,
      distance_km: typeof r.dist === "number" ? roundNum(r.dist / 1000, 2) : null,
      altitude_m: typeof r.alt === "number" ? roundNum(r.alt, 0) : null,
      speed_kmh: typeof r.spd === "number" ? roundNum(r.spd * 3.6, 1) : null,
      power_w: typeof r.pwr === "number" ? roundNum(r.pwr, 0) : null,
      hr: typeof r.hr === "number" ? r.hr : null,
      cadence: typeof r.cad === "number" ? r.cad : null,
    });
  }
  return series;
}

/**
 * Collect an upstream error message (or null) from a fetchGarmin() result.
 */
function upstreamError(label, result) {
  if (!result?.__upstreamError) return null;
  return `${label}: HTTP ${result.status}${result.detail ? ` ${result.detail}` : ""}`;
}

/** First non-null/undefined value among candidates, else null. */
function pick(...vals) {
  for (const v of vals) if (v !== undefined && v !== null) return v;
  return null;
}

/** Percentage of part within total, 1 decimal; null if not computable. */
function pct(part, total) {
  if (typeof part !== "number" || !total || typeof total !== "number") return null;
  return Number(((part / total) * 100).toFixed(1));
}

/** Round a finite number to the given decimal places; null otherwise. */
function roundNum(val, decimals = 1) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Number(val.toFixed(decimals));
}

/**
 * Normalize running cadence to double-foot steps per minute (spm).
 * Raw single-foot cadence (< 120) is multiplied by 2.
 */
function toDoubleFootCadence(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  const spm = raw < 120 ? raw * 2 : raw;
  return Number(spm.toFixed(1));
}

/** Numeric pace in seconds per km; null if invalid. */
function paceSecPerKm(rawSpeed, { allowDecimeterScale = false } = {}) {
  if (typeof rawSpeed !== "number" || !Number.isFinite(rawSpeed) || rawSpeed <= 0) return null;
  const speedMps = allowDecimeterScale && rawSpeed < 1.2 ? rawSpeed * 10 : rawSpeed;
  return Math.round(1000 / speedMps);
}

/** Numeric swimming pace in seconds per 100m; null if invalid. */
function paceSecPer100m(speedMps) {
  if (typeof speedMps !== "number" || !Number.isFinite(speedMps) || speedMps <= 0) return null;
  return Math.round(100 / speedMps);
}

/**
 * Convert speed to running pace formatted as M'SS"/km.
 * When allowDecimeterScale is true, values < 1.2 (Garmin biometric 0.1 m/s unit) are scaled by 10.
 */
function formatPacePerKm(rawSpeed, { allowDecimeterScale = false } = {}) {
  const totalSec = paceSecPerKm(rawSpeed, { allowDecimeterScale });
  if (totalSec === null) return null;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}'${String(seconds).padStart(2, "0")}"/km`;
}

/**
 * Convert swimming speed (m/s) to pace formatted as M:SS/100m.
 */
function formatPacePer100m(speedMps) {
  const totalSec = paceSecPer100m(speedMps);
  if (totalSec === null) return null;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}/100m`;
}

/** Normalize Garmin local datetime strings into ISO 8601 with timezone offset (e.g. +08:00). */
function formatIsoLocal(val, timeZone = "Asia/Taipei") {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  // Already has timezone offset or Z
  if (/[+-]\d{2}:\d{2}$|Z$/.test(s)) return s;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
  if (!m) return s;
  let offset = "+08:00";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date(`${m[1]}T${m[2]}Z`));
    const tzName = parts.find((p) => p.type === "timeZoneName")?.value || "";
    const om = tzName.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/);
    if (om) {
      offset = `${om[1]}${om[2].padStart(2, "0")}:${(om[3] || "00").padStart(2, "0")}`;
    } else if (tzName === "GMT" || tzName === "UTC") {
      offset = "+00:00";
    }
  } catch {
    // Fallback to +08:00
  }
  return `${m[1]}T${m[2]}${offset}`;
}

/** Normalize activity_type aliases for Garmin search API. */
function normalizeActivityTypeFilter(typeInput) {
  const t = String(typeInput || "").trim().toLowerCase();
  if (!t) return null;
  if (["swim", "lap_swimming", "open_water_swimming"].includes(t)) return "swimming";
  if (["run", "trail_running", "treadmill_running", "track_running", "street_running"].includes(t)) return "running";
  if (["bike", "biking", "ride", "road_biking", "indoor_cycling", "mountain_biking", "gravel_cycling", "virtual_ride"].includes(t)) return "cycling";
  return t;
}

/** Normalize detail level ('summary' | 'segments' | 'full'). */
function normalizeDetailLevel(input) {
  const v = String(input || "segments").trim().toLowerCase();
  return v === "summary" || v === "full" ? v : "segments";
}

/** Format seconds as M:SS (or H:MM:SS when >= 3600s). */
function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const totalSec = Math.round(seconds);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Compute fastest consecutive active-length splits (100m, 400m, 750m, 1000m, 1500m)
 * from parsed FIT pool lengths when Garmin's activity summary omits fastestSplit_*.
 */
function computeFastestSwimSplits(lengths, poolLengthM) {
  const out = {};
  if (!Array.isArray(lengths) || !lengths.length || !poolLengthM || poolLengthM <= 0) {
    return out;
  }
  const activeDurs = lengths
    .filter((l) => l.type === "active" && typeof (l._raw_duration_s ?? l.duration_s) === "number" && (l._raw_duration_s ?? l.duration_s) > 0)
    .map((l) => l._raw_duration_s ?? l.duration_s);
  if (!activeDurs.length) return out;

  for (const dist of [100, 400, 750, 1000, 1500]) {
    if (dist % poolLengthM !== 0) continue;
    const win = dist / poolLengthM;
    if (activeDurs.length < win) continue;
    let sum = 0;
    for (let i = 0; i < win; i++) sum += activeDurs[i];
    let best = sum;
    for (let i = win; i < activeDurs.length; i++) {
      sum += activeDurs[i] - activeDurs[i - win];
      if (sum < best) best = sum;
    }
    out[`${dist}m`] = formatDuration(best);
  }
  return out;
}

/** Normalize a Garmin date/timestamp value to YYYY-MM-DD when possible. */
function formatDateOnly(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    return new Date(val).toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (!s) return null;
  const match = s.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : s;
}

/** Shift a YYYY-MM-DD date string by deltaDays using UTC calendar arithmetic. */
function shiftDate(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Build a standardized data_quality summary from Garmin metadataDTO.sensors and parsed fields.
 */
function buildDataQuality(detail, { sport, avgHr, avgPower = null, lapsCount = 0, extraMissing = [], notes = [] } = {}) {
  const rawSensors = Array.isArray(detail?.metadataDTO?.sensors)
    ? detail.metadataDTO.sensors
    : [];

  const sensorLabel = (s) => {
    const dev = s.antplusDeviceType || s.bleDeviceType || s.deviceType || "SENSOR";
    const parts = [s.manufacturer, s.sourceType].filter(Boolean);
    const extra = [];
    if (typeof s.batteryLevel === "number") extra.push(`battery: ${s.batteryLevel}%`);
    else if (s.batteryStatus) extra.push(`battery: ${s.batteryStatus}`);
    const meta = [...parts, ...extra].join(", ");
    return meta ? `${dev} (${meta})` : dev;
  };

  const hrSensor = rawSensors.find((s) =>
    String(s.antplusDeviceType || s.bleDeviceType || "").toUpperCase().includes("HEART_RATE")
  );
  const powerSensor = rawSensors.find((s) =>
    String(s.antplusDeviceType || s.bleDeviceType || "").toUpperCase().includes("POWER")
  );

  const hrSource = hrSensor
    ? `external_sensor (${[hrSensor.manufacturer, hrSensor.sourceType].filter(Boolean).join(" ") || "ANT+/BLE"})`
    : avgHr !== null && avgHr !== undefined
      ? "wrist_optical"
      : "missing";

  const dq = {
    hr_source: hrSource,
  };

  if (sport === "cycling" || sport === "running") {
    dq.power_source = powerSensor
      ? `power_meter (${[powerSensor.manufacturer, powerSensor.sourceType].filter(Boolean).join(" ") || "ANT+/BLE"})`
      : avgPower !== null && avgPower !== undefined
        ? "watch_or_estimated"
        : "missing";
  }

  dq.sensors = rawSensors.map(sensorLabel);

  const missing = [...extraMissing];
  if (avgHr === null || avgHr === undefined) missing.push("heart_rate");
  if (sport === "cycling" && (avgPower === null || avgPower === undefined)) missing.push("power");
  if (!lapsCount) missing.push("laps");
  dq.missing_fields = [...new Set(missing)];

  const allNotes = [...notes];
  for (const s of rawSensors) {
    if (String(s.batteryStatus || "").toUpperCase() === "LOW") {
      const dev = s.antplusDeviceType || s.bleDeviceType || "sensor";
      allNotes.push(`${dev} (${s.manufacturer || s.sourceType || "external"}) battery is LOW`);
    }
  }
  if (allNotes.length) dq.notes = allNotes;
  return dq;
}

/**
 * Format a Garmin timestamp as local "YYYY-MM-DDTHH:mm".
 * Accepts epoch-ms "local" values (local wall clock encoded as UTC), epoch-ms GMT
 * values (converted into timeZone), or ISO-like strings (passed through, trimmed).
 */
function formatLocalTime(localMs, gmtMs, timeZone) {
  if (typeof localMs === "string") return localMs.slice(0, 16);
  if (typeof localMs === "number") return new Date(localMs).toISOString().slice(0, 16);
  if (typeof gmtMs === "number") {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(new Date(gmtMs))
        .map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  return null;
}

/**
 * Aggregate daily biometric metrics for a given date (15m cache when not in debug mode).
 */
async function getGarminHealth(dateInput, env, { debug = false } = {}) {
  const dateStr = resolveDate(dateInput, env.TIMEZONE || "Asia/Taipei");
  const cacheKey = `health:${dateStr}:${env.TIMEZONE || "Asia/Taipei"}`;
  if (!debug) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const [sumData, sleepData, hrvData] = await Promise.all([
    fetchGarmin(
      `/usersummary-service/v2/dailysummaries?startDate=${dateStr}&endDate=${dateStr}`,
      env
    ),
    fetchGarmin(`/sleep-service/sleep/dailySleep?date=${dateStr}`, env),
    fetchGarmin(`/hrv-service/hrv/${dateStr}`, env),
  ]);

  const errors = {};
  for (const [label, result] of [
    ["daily_summary", sumData],
    ["sleep", sleepData],
    ["hrv", hrvData],
  ]) {
    const msg = upstreamError(label, result);
    if (msg) errors[label] = msg;
  }

  const ok = (r) => (r?.__upstreamError ? null : r);
  const sumRaw = ok(sumData);
  const sum =
    (Array.isArray(sumRaw) ? sumRaw[0] : null) ||
    sumRaw?.dailySummaries?.[0] ||
    sumRaw?.summaries?.[0] ||
    sumRaw?.data?.[0] ||
    (sumRaw && !Array.isArray(sumRaw) ? sumRaw : null) ||
    {};
  const sleepDto = ok(sleepData)?.dailySleepDTO || ok(sleepData) || {};
  const hrvSummary = ok(hrvData)?.hrvSummary || {};

  const tz = env.TIMEZONE || "Asia/Taipei";
  const deepS = sleepDto.deepSleepSeconds;
  const remS = sleepDto.remSleepSeconds;
  const lightS = sleepDto.lightSleepSeconds;
  const stageTotal = [deepS, remS, lightS].every((v) => typeof v === "number")
    ? deepS + remS + lightS
    : null;
  const sleepTotal = sleepDto.sleepTimeSeconds || stageTotal;
  const baseline = hrvSummary.baseline || {};
  const baseLow = pick(baseline.balancedLow, baseline.lowUpper);
  const baseHigh = baseline.balancedUpper ?? null;

  const result = {
    date: dateStr,
    steps: sum.movement?.steps?.value ?? sum.totalSteps ?? sum.steps ?? null,
    resting_heart_rate:
      sum.heartRate?.restingValue ?? sum.restingHeartRate ?? null,
    stress_avg: sum.stress?.avgLevel ?? sum.averageStressLevel ?? null,
    calories_total:
      sum.calories?.burnedTotal ?? sum.totalKilocalories ?? null,
    body_battery_latest:
      sum.bodyBattery?.latestValue ?? sum.bodyBatteryMostRecentValue ?? null,
    body_battery_max:
      sum.bodyBattery?.maxValue ?? sum.bodyBatteryHighestValue ?? null,
    sleep_hours: sleepDto.sleepTimeSeconds
      ? Number((sleepDto.sleepTimeSeconds / 3600).toFixed(1))
      : null,
    sleep_score: sleepDto.sleepScores?.overall?.value ?? null,
    hrv_last_night_avg: hrvSummary.lastNightAvg ?? null,
    hrv_status: hrvSummary.status ?? null,

    // --- Extended fields (null when absent) ---
    calories_resting: pick(sum.calories?.burnedResting, sum.bmrKilocalories),
    calories_active: pick(sum.calories?.burnedActive, sum.activeKilocalories),
    distance_m: pick(
      sum.movement?.steps?.distanceInMeters,
      sum.movement?.distance?.value,
      sum.totalDistanceMeters,
      sum.distanceMeters
    ),
    step_goal: pick(sum.movement?.steps?.goal, sum.dailyStepGoal, sum.stepGoal),
    body_battery_charged: pick(
      sum.bodyBattery?.chargedValue,
      sum.bodyBatteryChargedValue
    ),
    body_battery_drained: pick(
      sum.bodyBattery?.drainedValue,
      sum.bodyBatteryDrainedValue
    ),
    sleep_start: formatLocalTime(
      sleepDto.sleepStartTimestampLocal,
      sleepDto.sleepStartTimestampGMT,
      tz
    ),
    sleep_end: formatLocalTime(
      sleepDto.sleepEndTimestampLocal,
      sleepDto.sleepEndTimestampGMT,
      tz
    ),
    sleep_deep_pct: pct(deepS, sleepTotal),
    sleep_rem_pct: pct(remS, sleepTotal),
    sleep_light_pct: pct(lightS, sleepTotal),
    awake_count: pick(sleepDto.awakeCount, sleepDto.awakeSleepCount),
    hrv_weekly_avg: hrvSummary.weeklyAvg ?? null,
    hrv_baseline:
      baseLow !== null && baseHigh !== null ? { low: baseLow, high: baseHigh } : null,
  };
  const water = pick(
    sum.hydration?.intakeInML,
    sum.hydrationIntakeInML,
    sum.hydrationIntake,
    sum.waterIntakeInML
  );
  if (water !== null) result.water_ml = water;
  if (Object.keys(errors).length) result.errors = errors;
  if (debug) result.raw = { daily_summary: sumData, sleep: sleepData, hrv: hrvData };
  else if (!Object.keys(errors).length) cacheSet(cacheKey, result, SHORT_CACHE_TTL_MS);
  return result;
}

/**
 * Fetch/search Garmin activities with optional date range, type alias, keyword, and pagination.
 */
async function getGarminActivities(argsInput, env) {
  const opts =
    argsInput && typeof argsInput === "object"
      ? argsInput
      : { limit: argsInput };
  const tz = env.TIMEZONE || "Asia/Taipei";
  const limit = Math.min(Math.max(Number(opts.limit) || 5, 1), 50);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const params = new URLSearchParams({
    start: String(offset),
    limit: String(limit + 1), // +1 lookahead to compute has_more accurately
  });
  if (opts.start_date) {
    params.set("startDate", resolveDate(String(opts.start_date), tz));
  }
  if (opts.end_date) {
    params.set("endDate", resolveDate(String(opts.end_date), tz));
  }
  const normalizedType = normalizeActivityTypeFilter(opts.activity_type);
  if (normalizedType) {
    params.set("activityType", normalizedType);
  }
  if (opts.search && String(opts.search).trim()) {
    params.set("search", String(opts.search).trim());
  }

  const raw = await fetchGarmin(
    `/activitylist-service/activities/search/activities?${params.toString()}`,
    env
  );

  if (raw?.__upstreamError) {
    return {
      error_code: "UPSTREAM_ERROR",
      error: upstreamError("activity_list", raw),
    };
  }
  if (!Array.isArray(raw)) {
    return {
      activities: [],
      count: 0,
      offset,
      limit,
      has_more: false,
      next_offset: null,
    };
  }

  const hasMore = raw.length > limit;
  const page = hasMore ? raw.slice(0, limit) : raw;
  const activities = page.map((act) => ({
    activity_id: act.activityId ?? null,
    name: act.activityName || "Activity",
    type: act.activityType?.typeKey || null,
    start_time_local: formatIsoLocal(act.startTimeLocal, tz),
    duration_minutes: act.duration ? Math.round(act.duration / 60) : 0,
    distance_km: act.distance ? Number((act.distance / 1000).toFixed(2)) : 0,
    calories: act.calories ?? null,
    avg_hr: act.averageHR ?? null,
  }));

  return {
    activities,
    count: activities.length,
    offset,
    limit,
    has_more: hasMore,
    next_offset: hasMore ? offset + activities.length : null,
  };
}

/** Cached wrapper for /activity-service/activity/{id}. */
async function fetchActivityDetailCached(encodedId, env) {
  const key = `act_detail:${encodedId}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const data = await fetchGarmin(`/activity-service/activity/${encodedId}`, env);
  if (!data?.__upstreamError) cacheSet(key, data, ACTIVITY_CACHE_TTL_MS);
  return data;
}

/**
 * Fetch running dynamics, training effect, exercise load, and per-km laps
 * for a specific activity or the latest running activity.
 */
async function getActivityRunningDynamics(activityIdInput, env, detailInput = "segments") {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const detailLevel = normalizeDetailLevel(detailInput);
  let activityId =
    activityIdInput !== undefined &&
    activityIdInput !== null &&
    String(activityIdInput).trim() !== ""
      ? String(activityIdInput).trim()
      : null;

  if (!activityId) {
    let list = await fetchGarmin(
      "/activitylist-service/activities/search/activities?start=0&limit=1&activityType=running",
      env
    );
    let latestRun = Array.isArray(list) ? list[0] : null;

    if (!latestRun) {
      const fallbackList = await fetchGarmin(
        "/activitylist-service/activities/search/activities?start=0&limit=20",
        env
      );
      if (Array.isArray(fallbackList)) {
        latestRun = fallbackList.find((act) =>
          (act.activityType?.typeKey || "").toLowerCase().includes("running")
        );
      } else if (fallbackList?.__upstreamError && !list?.__upstreamError) {
        list = fallbackList;
      }
    }

    if (!latestRun?.activityId) {
      const errMsg = upstreamError("activity_list", list);
      return {
        error_code: errMsg ? "UPSTREAM_ERROR" : "ACTIVITY_NOT_FOUND",
        error: errMsg
          ? `Failed to find latest running activity (${errMsg})`
          : "No recent running activity found.",
      };
    }
    activityId = String(latestRun.activityId);
  }

  const encodedId = encodeURIComponent(activityId);
  const [detailData, splitsData] = await Promise.all([
    fetchActivityDetailCached(encodedId, env),
    detailLevel === "summary"
      ? Promise.resolve(null)
      : fetchGarmin(`/activity-service/activity/${encodedId}/splits`, env),
  ]);

  const errors = {};
  const detailErr = upstreamError("activity_detail", detailData);
  if (detailErr) errors.activity_detail = detailErr;

  const ok = (r) => (r?.__upstreamError ? null : r);
  const detail = ok(detailData) || {};
  const summary = detail.summaryDTO || detail;
  const activityType = pick(
    detail.activityTypeDTO?.typeKey,
    detail.activityType?.typeKey
  );
  if (activityType && !String(activityType).toLowerCase().includes("running")) {
    return {
      error_code: "INVALID_ACTIVITY_TYPE",
      error: `Activity ${activityId} is of type '${activityType}', not a running activity. Use get_activity_swimming_metrics or get_activity_cycling_metrics instead.`,
      activity_id: pick(detail.activityId, Number(activityId) || activityId),
      activity_name: pick(detail.activityName, summary.activityName),
      activity_type: activityType,
    };
  }

  const splits = ok(splitsData);
  let rawLaps = Array.isArray(splits?.lapDTOs)
    ? splits.lapDTOs
    : Array.isArray(splits)
      ? splits
      : [];
  let lapsSource = rawLaps.length ? "splits" : null;
  let fitSegments = [];
  let fitSeries = [];
  let fitFastestSplits = {};
  let decoupling = { aerobic_decoupling_pct: null, efficiency_factor: null };

  // Note: Garmin running detail.splitSummaries contains whole-run buckets (INTERVAL_ACTIVE / RWD_RUN),
  // not per-km laps. Always prefer .FIT when /splits is unavailable so we get real per-km laps & segments.
  if (detailLevel !== "summary") {
    const needFit = !rawLaps.length || detailLevel === "full" || rawLaps.length <= 1;
    if (needFit) {
      const fit = await fetchFitActivitySplits(encodedId, env, { includeRecords: true });
      if (!rawLaps.length && fit.laps.length) {
        rawLaps = fit.laps.map((r, idx) => ({
          lapIndex: idx + 1,
          distance: r[9] !== undefined ? r[9] / 100 : null,
          duration: r[8] !== undefined ? r[8] / 1000 : r[7] !== undefined ? r[7] / 1000 : null,
          averageSpeed: r[110] !== undefined ? r[110] / 1000 : r[13] !== undefined ? r[13] / 1000 : null,
          averageHR: r[15] ?? null,
          averageRunCadence: r[17] ?? null,
          averagePower: r[19] ?? null,
        }));
        lapsSource = "fit";
      } else if (!rawLaps.length && fit.error) {
        errors.activity_fit = fit.error;
      }
      if (fit.records.length) {
        fitSegments = buildFitSegments(fit.records, { segmentMeters: 1000, sport: "running" });
        fitFastestSplits = computeFastestRunSplits(fit.records);
        decoupling = computeAerobicDecoupling(fit.records);
        if (detailLevel === "full") fitSeries = downsampleFitRecords(fit.records, 120);
      }
    }
  }

  if (!rawLaps.length && Array.isArray(detail.splitSummaries) && detail.splitSummaries.length) {
    rawLaps = detail.splitSummaries;
    lapsSource = "splitSummaries";
  }

  const distanceM = pick(summary.distance, detail.distance);
  const movingS = pick(summary.movingDuration, summary.duration, detail.movingDuration, detail.duration);
  const elapsedS = pick(summary.elapsedDuration, summary.duration, detail.elapsedDuration);
  const avgSpeedMps = pick(summary.averageSpeed, detail.averageSpeed);
  const gapSpeedMps = pick(summary.avgGradeAdjustedSpeed, detail.avgGradeAdjustedSpeed);
  const avgHrVal = roundNum(pick(summary.averageHR, detail.averageHR), 1);
  const efFallback =
    typeof avgSpeedMps === "number" && avgSpeedMps > 0 && typeof avgHrVal === "number" && avgHrVal > 0
      ? roundNum((avgSpeedMps * 60) / avgHrVal, 2)
      : null;

  const fastestSplits = {};
  for (const [key, label] of [
    ["fastestSplit_1000", "1km"],
    ["fastestSplit_1609", "1mile"],
    ["fastestSplit_5000", "5km"],
    ["fastestSplit_10000", "10km"],
  ]) {
    const v = pick(summary[key], detail[key]);
    if (typeof v === "number" && v > 0) fastestSplits[label] = formatDuration(v);
    else if (fitFastestSplits[label]) fastestSplits[label] = fitFastestSplits[label];
  }

  const result = {
    activity_id: pick(detail.activityId, Number(activityId) || activityId),
    activity_name: pick(detail.activityName, summary.activityName),
    activity_type: activityType,
    start_time_local: formatIsoLocal(pick(summary.startTimeLocal, detail.startTimeLocal), tz),
    distance_km: typeof distanceM === "number" ? roundNum(distanceM / 1000, 2) : null,
    moving_duration: formatDuration(movingS),
    moving_duration_s: roundNum(movingS, 1),
    elapsed_duration: formatDuration(elapsedS),
    elevation_gain_m: roundNum(pick(summary.elevationGain, detail.elevationGain), 0),
    elevation_loss_m: roundNum(pick(summary.elevationLoss, detail.elevationLoss), 0),
    avg_pace_sec_per_km: paceSecPerKm(avgSpeedMps),
    avg_pace_per_km: formatPacePerKm(avgSpeedMps),
    grade_adjusted_pace_sec_per_km: paceSecPerKm(gapSpeedMps),
    grade_adjusted_pace_per_km: formatPacePerKm(gapSpeedMps),
    avg_hr: avgHrVal,
    max_hr: roundNum(pick(summary.maxHR, detail.maxHR), 1),
    avg_cadence_spm: toDoubleFootCadence(
      pick(
        summary.averageRunCadence,
        summary.averageRunningCadenceInStepsPerMinute,
        detail.averageRunCadence,
        detail.averageRunningCadenceInStepsPerMinute
      )
    ),
    max_cadence_spm: toDoubleFootCadence(
      pick(
        summary.maxRunCadence,
        summary.maxRunningCadenceInStepsPerMinute,
        detail.maxRunCadence,
        detail.maxRunningCadenceInStepsPerMinute
      )
    ),
    avg_stride_length_cm: roundNum(
      pick(summary.strideLength, summary.avgStrideLength, detail.avgStrideLength),
      1
    ),
    avg_ground_contact_time_ms: roundNum(
      pick(
        summary.groundContactTime,
        summary.avgGroundContactTime,
        detail.groundContactTime,
        detail.avgGroundContactTime
      ),
      1
    ),
    avg_vertical_oscillation_cm: roundNum(
      pick(
        summary.verticalOscillation,
        summary.avgVerticalOscillation,
        detail.verticalOscillation,
        detail.avgVerticalOscillation
      ),
      2
    ),
    avg_vertical_ratio_pct: roundNum(
      pick(
        summary.verticalRatio,
        summary.avgVerticalRatio,
        detail.verticalRatio,
        detail.avgVerticalRatio
      ),
      2
    ),
    avg_power_w: roundNum(pick(summary.averagePower, summary.avgPower, detail.avgPower), 0),
    normalized_power_w: roundNum(
      pick(summary.normalizedPower, summary.normPower, detail.normPower),
      0
    ),
    max_power_w: roundNum(pick(summary.maxPower, detail.maxPower), 0),
    calories: roundNum(pick(summary.calories, detail.calories), 0),
    aerobic_te: roundNum(
      pick(
        summary.trainingEffect,
        summary.aerobicTrainingEffect,
        detail.trainingEffect,
        detail.aerobicTrainingEffect
      ),
      1
    ),
    anaerobic_te: roundNum(
      pick(summary.anaerobicTrainingEffect, detail.anaerobicTrainingEffect),
      1
    ),
    exercise_load: roundNum(
      pick(
        summary.activityTrainingLoad,
        summary.exerciseLoad,
        detail.activityTrainingLoad,
        detail.exerciseLoad
      ),
      1
    ),
    training_effect_label: pick(summary.trainingEffectLabel, detail.trainingEffectLabel),
    efficiency_factor: pick(decoupling.efficiency_factor, efFallback),
    aerobic_decoupling_pct: decoupling.aerobic_decoupling_pct,
    detail_level: detailLevel,
  };

  if (Object.keys(fastestSplits).length) result.fastest_splits = fastestSplits;

  if (detailLevel !== "summary") {
    result.laps_source = lapsSource;
    result.laps = rawLaps.map((lap, idx) => {
      const entry = {
        lap_index: pick(lap.lapIndex, idx + 1),
        distance_m: roundNum(lap.distance, 1),
        duration_s: roundNum(lap.duration, 1),
        avg_speed_mps: roundNum(lap.averageSpeed, 3),
        avg_pace_sec_per_km: paceSecPerKm(lap.averageSpeed),
        avg_pace_per_km: formatPacePerKm(lap.averageSpeed),
        avg_hr: roundNum(lap.averageHR, 1),
        avg_cadence_spm: toDoubleFootCadence(
          pick(lap.averageRunCadence, lap.averageRunningCadenceInStepsPerMinute)
        ),
      };
      if (lap.averagePower !== undefined && lap.averagePower !== null) {
        entry.avg_power_w = roundNum(lap.averagePower, 0);
      }
      if (lap.splitType) entry.split_type = lap.splitType;
      return entry;
    });
    if (fitSegments.length) result.segments = fitSegments;
    if (fitSeries.length) result.series = fitSeries;
  }

  const runMissing = [];
  if (result.avg_ground_contact_time_ms === null) runMissing.push("ground_contact_time");
  if (result.avg_vertical_oscillation_cm === null) runMissing.push("vertical_oscillation");
  result.data_quality = buildDataQuality(detail, {
    sport: "running",
    avgHr: result.avg_hr,
    avgPower: pick(summary.averagePower, detail.avgPower),
    lapsCount: (result.laps || []).length,
    extraMissing: runMissing,
  });

  if (Object.keys(errors).length) result.errors = errors;
  return result;
}

/**
 * Fetch swimming metrics, stroke efficiency, training effect, exercise load,
 * fastest splits, and laps for a specific activity or the latest swimming activity.
 */
async function getActivitySwimmingMetrics(activityIdInput, env, detailInput = "segments") {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const detailLevel = normalizeDetailLevel(detailInput);
  let activityId =
    activityIdInput !== undefined &&
    activityIdInput !== null &&
    String(activityIdInput).trim() !== ""
      ? String(activityIdInput).trim()
      : null;

  let listItem = null;
  if (!activityId) {
    let list = await fetchGarmin(
      "/activitylist-service/activities/search/activities?start=0&limit=1&activityType=swimming",
      env
    );
    listItem = Array.isArray(list) ? list[0] : null;

    if (!listItem) {
      const fallbackList = await fetchGarmin(
        "/activitylist-service/activities/search/activities?start=0&limit=20",
        env
      );
      if (Array.isArray(fallbackList)) {
        listItem = fallbackList.find((act) =>
          (act.activityType?.typeKey || "").toLowerCase().includes("swim")
        );
      } else if (fallbackList?.__upstreamError && !list?.__upstreamError) {
        list = fallbackList;
      }
    }

    if (!listItem?.activityId) {
      const errMsg = upstreamError("activity_list", list);
      return {
        error_code: errMsg ? "UPSTREAM_ERROR" : "ACTIVITY_NOT_FOUND",
        error: errMsg
          ? `Failed to find latest swimming activity (${errMsg})`
          : "No recent swimming activity found.",
      };
    }
    activityId = String(listItem.activityId);
  }

  const encodedId = encodeURIComponent(activityId);
  const [detailData, splitsData] = await Promise.all([
    fetchActivityDetailCached(encodedId, env),
    detailLevel === "summary"
      ? Promise.resolve(null)
      : fetchGarmin(`/activity-service/activity/${encodedId}/splits`, env),
  ]);

  const errors = {};
  const detailErr = upstreamError("activity_detail", detailData);
  if (detailErr) errors.activity_detail = detailErr;

  const ok = (r) => (r?.__upstreamError ? null : r);
  const detail = ok(detailData) || {};
  const summary = detail.summaryDTO || detail;
  const activityType = pick(
    detail.activityTypeDTO?.typeKey,
    detail.activityType?.typeKey,
    listItem?.activityType?.typeKey
  );
  if (activityType && !String(activityType).toLowerCase().includes("swim")) {
    return {
      error_code: "INVALID_ACTIVITY_TYPE",
      error: `Activity ${activityId} is of type '${activityType}', not a swimming activity. Use get_activity_running_dynamics or get_activity_cycling_metrics instead.`,
      activity_id: pick(detail.activityId, listItem?.activityId, Number(activityId) || activityId),
      activity_name: pick(detail.activityName, summary.activityName, listItem?.activityName),
      activity_type: activityType,
    };
  }

  const splits = ok(splitsData);

  let rawLaps = Array.isArray(splits?.lapDTOs)
    ? splits.lapDTOs
    : Array.isArray(splits)
      ? splits
      : [];
  let lapsSource = rawLaps.length ? "splits" : null;
  let fitLengths = [];

  if (!rawLaps.length && Array.isArray(detail.splitSummaries) && detail.splitSummaries.length) {
    rawLaps = detail.splitSummaries;
    lapsSource = "splitSummaries";
  }

  const hasFastestInSummary = [100, 400, 750, 1000, 1500].some(
    (d) =>
      typeof pick(
        summary[`fastestSplit_${d}`],
        detail[`fastestSplit_${d}`],
        listItem?.[`fastestSplit_${d}`]
      ) === "number"
  );

  if (!rawLaps.length && (detailLevel !== "summary" || !hasFastestInSummary)) {
    const fit = await fetchFitActivitySplits(encodedId, env);
    if (fit.laps.length || fit.lengths.length) {
      lapsSource = "fit";
      rawLaps = fit.laps.map((r, idx) => {
        const dist = r[9] !== undefined ? r[9] / 100 : null;
        const dur = r[8] !== undefined ? r[8] / 1000 : r[7] !== undefined ? r[7] / 1000 : null;
        const spd =
          r[110] !== undefined
            ? r[110] / 1000
            : r[13] !== undefined
              ? r[13] / 1000
              : dist && dur
                ? dist / dur
                : null;
        const numLengths = r[32] ?? null;
        const totalLapStrokes = r[10] ?? null;
        return {
          lapIndex: idx + 1,
          distance: dist,
          duration: dur,
          averageSpeed: spd,
          averageHR: r[15] ?? null,
          averageSWOLF: r[73] ?? null,
          averageStrokes:
            totalLapStrokes !== null && numLengths > 0
              ? totalLapStrokes / numLengths
              : null,
          averageSwimCadence: r[17] ?? null,
          swimStroke: r[38] !== undefined ? SWIM_STROKE_NAMES[r[38]] ?? null : null,
          activeLengths: numLengths,
        };
      });
      fitLengths = fit.lengths.map((r, idx) => {
        const dur = r[4] !== undefined ? r[4] / 1000 : r[3] !== undefined ? r[3] / 1000 : null;
        const strokes = r[5] ?? null;
        const spd = r[6] !== undefined ? r[6] / 1000 : null;
        const isActive = r[12] === undefined ? true : r[12] === 1;
        return {
          length_index: idx + 1,
          type: isActive ? "active" : "rest",
          duration_s: roundNum(dur, 1),
          _raw_duration_s: dur,
          strokes: strokes !== null ? roundNum(strokes, 0) : null,
          avg_pace_sec_per_100m: isActive ? paceSecPer100m(spd) : null,
          avg_pace_per_100m: isActive ? formatPacePer100m(spd) : null,
          swolf:
            isActive && typeof dur === "number" && typeof strokes === "number"
              ? Math.round(dur + strokes)
              : null,
          avg_swim_cadence_spm: r[9] !== undefined ? roundNum(r[9], 1) : null,
          swim_stroke: r[7] !== undefined ? SWIM_STROKE_NAMES[r[7]] ?? null : null,
        };
      });
    } else if (fit.error) {
      errors.activity_fit = fit.error;
    }
  }

  const distanceM = pick(summary.distance, detail.distance, listItem?.distance);
  const movingS = pick(
    summary.movingDuration,
    summary.duration,
    detail.movingDuration,
    detail.duration,
    listItem?.movingDuration,
    listItem?.duration
  );
  const elapsedS = pick(summary.elapsedDuration, detail.elapsedDuration, listItem?.elapsedDuration);
  const restS =
    typeof elapsedS === "number" && typeof movingS === "number" && elapsedS >= movingS
      ? roundNum(elapsedS - movingS, 1)
      : null;

  const rawPoolLength = pick(summary.poolLength, detail.poolLength, listItem?.poolLength);
  const poolLengthM =
    typeof rawPoolLength === "number" && rawPoolLength > 0
      ? roundNum(rawPoolLength > 100 ? rawPoolLength / 100 : rawPoolLength, 1)
      : null;

  const totalStrokes = pick(summary.totalNumberOfStrokes, detail.strokes, listItem?.strokes);
  const rawStrokeDist = pick(
    summary.averageStrokeDistance,
    detail.avgStrokeDistance,
    listItem?.avgStrokeDistance
  );
  const avgStrokeDistM =
    typeof rawStrokeDist === "number" && rawStrokeDist > 0
      ? roundNum(rawStrokeDist, 2)
      : typeof distanceM === "number" &&
          typeof totalStrokes === "number" &&
          distanceM > 0 &&
          totalStrokes > 0
        ? roundNum(distanceM / totalStrokes, 2)
        : null;

  const avgSpeed = pick(summary.averageSpeed, detail.averageSpeed, listItem?.averageSpeed);
  const maxSpeed = pick(summary.maxSpeed, detail.maxSpeed, listItem?.maxSpeed);

  const fastestSplits = {};
  for (const dist of [100, 400, 750, 1000, 1500]) {
    const val = pick(
      summary[`fastestSplit_${dist}`],
      detail[`fastestSplit_${dist}`],
      listItem?.[`fastestSplit_${dist}`]
    );
    if (typeof val === "number" && val > 0) {
      fastestSplits[`${dist}m`] = formatDuration(val);
    }
  }
  if (!Object.keys(fastestSplits).length && fitLengths.length && poolLengthM) {
    Object.assign(fastestSplits, computeFastestSwimSplits(fitLengths, poolLengthM));
  }

  const result = {
    activity_id: pick(detail.activityId, listItem?.activityId, Number(activityId) || activityId),
    activity_name: pick(detail.activityName, summary.activityName, listItem?.activityName),
    activity_type: activityType,
    start_time_local: formatIsoLocal(
      pick(summary.startTimeLocal, detail.startTimeLocal, listItem?.startTimeLocal),
      tz
    ),
    distance_m: roundNum(distanceM, 1),
    pool_length_m: poolLengthM,
    active_lengths: pick(
      summary.numberOfActiveLengths,
      detail.activeLengths,
      listItem?.activeLengths
    ),
    moving_duration: formatDuration(movingS),
    moving_duration_s: roundNum(movingS, 1),
    elapsed_duration: formatDuration(elapsedS),
    rest_duration_s: restS,
    avg_pace_sec_per_100m: paceSecPer100m(avgSpeed),
    avg_pace_per_100m: formatPacePer100m(avgSpeed),
    max_pace_sec_per_100m: paceSecPer100m(maxSpeed),
    max_pace_per_100m: formatPacePer100m(maxSpeed),
    avg_swolf: roundNum(
      pick(summary.averageSWOLF, detail.averageSwolf, listItem?.averageSwolf),
      1
    ),
    total_strokes: roundNum(totalStrokes, 0),
    avg_strokes_per_length: roundNum(
      pick(summary.averageStrokes, detail.avgStrokes, listItem?.avgStrokes),
      1
    ),
    avg_stroke_distance_m: avgStrokeDistM,
    avg_swim_cadence_spm: roundNum(
      pick(
        summary.averageSwimCadence,
        detail.averageSwimCadenceInStrokesPerMinute,
        listItem?.averageSwimCadenceInStrokesPerMinute
      ),
      1
    ),
    avg_hr: roundNum(pick(summary.averageHR, detail.averageHR, listItem?.averageHR), 1),
    max_hr: roundNum(pick(summary.maxHR, detail.maxHR, listItem?.maxHR), 1),
    calories: roundNum(pick(summary.calories, detail.calories, listItem?.calories), 0),
    aerobic_te: roundNum(
      pick(
        summary.trainingEffect,
        summary.aerobicTrainingEffect,
        detail.aerobicTrainingEffect,
        listItem?.aerobicTrainingEffect
      ),
      1
    ),
    anaerobic_te: roundNum(
      pick(
        summary.anaerobicTrainingEffect,
        detail.anaerobicTrainingEffect,
        listItem?.anaerobicTrainingEffect
      ),
      1
    ),
    exercise_load: roundNum(
      pick(
        summary.activityTrainingLoad,
        detail.activityTrainingLoad,
        listItem?.activityTrainingLoad
      ),
      1
    ),
    training_effect_label: pick(
      summary.trainingEffectLabel,
      detail.trainingEffectLabel,
      listItem?.trainingEffectLabel
    ),
    detail_level: detailLevel,
  };

  if (detailLevel !== "summary") {
    result.laps_source = lapsSource;
    result.laps = rawLaps.map((lap, idx) => {
      const entry = {
        lap_index: pick(lap.lapIndex, idx + 1),
        distance_m: roundNum(lap.distance, 1),
        duration_s: roundNum(lap.duration, 1),
        avg_pace_sec_per_100m: paceSecPer100m(lap.averageSpeed),
        avg_pace_per_100m: formatPacePer100m(lap.averageSpeed),
        avg_hr: roundNum(lap.averageHR, 1),
        avg_swolf: roundNum(pick(lap.averageSWOLF, lap.averageSwolf), 1),
        avg_strokes_per_length: roundNum(pick(lap.averageStrokes, lap.avgStrokes), 1),
        avg_swim_cadence_spm: roundNum(
          pick(lap.averageSwimCadence, lap.averageSwimCadenceInStrokesPerMinute),
          1
        ),
      };
      if (lap.activeLengths !== undefined && lap.activeLengths !== null) {
        entry.active_lengths = lap.activeLengths;
      }
      if (lap.swimStroke) entry.swim_stroke = lap.swimStroke;
      return entry;
    });
    if (fitLengths.length) {
      result.lengths = fitLengths.map(({ _raw_duration_s, ...rest }) => rest);
    }
  }

  const swimMissing = [];
  const swimNotes = [];
  const hasAnyStroke =
    (result.laps || []).some((l) => l.swim_stroke) ||
    (result.lengths || []).some((l) => l.swim_stroke);
  if (!hasAnyStroke && ((result.laps || []).length || (result.lengths || []).length)) {
    swimMissing.push("swim_stroke");
    swimNotes.push("swim_stroke not recorded by watch (FIT invalid 0xFF)");
  }
  result.data_quality = buildDataQuality(detail, {
    sport: "swimming",
    avgHr: result.avg_hr,
    lapsCount: (result.laps || []).length,
    extraMissing: swimMissing,
    notes: swimNotes,
  });
  if (Object.keys(fastestSplits).length) result.fastest_splits = fastestSplits;
  if (Object.keys(errors).length) result.errors = errors;
  return result;
}

/**
 * Fetch cycling metrics (power, NP, IF, TSS, FTP, cadence, elevation, VAM, HR, laps, 5km FIT segments)
 * for a specific activity or the latest cycling activity.
 */
async function getActivityCyclingMetrics(activityIdInput, env, detailInput = "segments") {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const detailLevel = normalizeDetailLevel(detailInput);
  let activityId =
    activityIdInput !== undefined &&
    activityIdInput !== null &&
    String(activityIdInput).trim() !== ""
      ? String(activityIdInput).trim()
      : null;

  const isCyclingType = (typeKey) => {
    const t = String(typeKey || "").toLowerCase();
    return t.includes("cycl") || t.includes("bik") || t.includes("ride");
  };

  let listItem = null;
  if (!activityId) {
    let list = await fetchGarmin(
      "/activitylist-service/activities/search/activities?start=0&limit=1&activityType=cycling",
      env
    );
    listItem = Array.isArray(list) ? list[0] : null;

    if (!listItem) {
      const fallbackList = await fetchGarmin(
        "/activitylist-service/activities/search/activities?start=0&limit=20",
        env
      );
      if (Array.isArray(fallbackList)) {
        listItem = fallbackList.find((act) => isCyclingType(act.activityType?.typeKey));
      } else if (fallbackList?.__upstreamError && !list?.__upstreamError) {
        list = fallbackList;
      }
    }

    if (!listItem?.activityId) {
      const errMsg = upstreamError("activity_list", list);
      return {
        error_code: errMsg ? "UPSTREAM_ERROR" : "ACTIVITY_NOT_FOUND",
        error: errMsg
          ? `Failed to find latest cycling activity (${errMsg})`
          : "No recent cycling activity found.",
      };
    }
    activityId = String(listItem.activityId);
  }

  const encodedId = encodeURIComponent(activityId);
  const [detailData, splitsData] = await Promise.all([
    fetchActivityDetailCached(encodedId, env),
    detailLevel === "summary"
      ? Promise.resolve(null)
      : fetchGarmin(`/activity-service/activity/${encodedId}/splits`, env),
  ]);

  const errors = {};
  const detailErr = upstreamError("activity_detail", detailData);
  if (detailErr) errors.activity_detail = detailErr;

  const ok = (r) => (r?.__upstreamError ? null : r);
  const detail = ok(detailData) || {};
  const summary = detail.summaryDTO || detail;
  const activityType = pick(
    detail.activityTypeDTO?.typeKey,
    detail.activityType?.typeKey,
    listItem?.activityType?.typeKey
  );
  if (activityType && !isCyclingType(activityType)) {
    return {
      error_code: "INVALID_ACTIVITY_TYPE",
      error: `Activity ${activityId} is of type '${activityType}', not a cycling activity.`,
      activity_id: pick(detail.activityId, listItem?.activityId, Number(activityId) || activityId),
      activity_name: pick(detail.activityName, summary.activityName, listItem?.activityName),
      activity_type: activityType,
    };
  }

  const splits = ok(splitsData);
  let rawLaps = Array.isArray(splits?.lapDTOs)
    ? splits.lapDTOs
    : Array.isArray(splits)
      ? splits
      : [];
  let lapsSource = rawLaps.length ? "splits" : null;
  let fitSegments = [];
  let fitSeries = [];
  let fitPowerCurve = {};

  if (!rawLaps.length && Array.isArray(detail.splitSummaries) && detail.splitSummaries.length) {
    rawLaps = detail.splitSummaries;
    lapsSource = "splitSummaries";
  }

  if (detailLevel !== "summary") {
    const fit = await fetchFitActivitySplits(encodedId, env, { includeRecords: true });
    if (!rawLaps.length && fit.laps.length) {
      lapsSource = "fit";
      rawLaps = fit.laps.map((r, idx) => {
        const dist = r[9] !== undefined ? r[9] / 100 : null;
        const dur = r[8] !== undefined ? r[8] / 1000 : r[7] !== undefined ? r[7] / 1000 : null;
        const spd =
          r[110] !== undefined
            ? r[110] / 1000
            : r[13] !== undefined
              ? r[13] / 1000
              : dist && dur
                ? dist / dur
                : null;
        return {
          lapIndex: idx + 1,
          distance: dist,
          duration: dur,
          averageSpeed: spd,
          elevationGain: r[21] ?? null,
          averagePower: r[19] ?? null,
          normalizedPower: r[33] ?? null,
          averageHR: r[15] ?? null,
          averageBikeCadence: r[17] ?? null,
        };
      });
    } else if (!rawLaps.length && fit.error) {
      errors.activity_fit = fit.error;
    }
    if (fit.records.length) {
      fitSegments = buildFitSegments(fit.records, { segmentMeters: 5000, sport: "cycling" });
      fitPowerCurve = computePowerCurveFromRecords(fit.records);
      if (detailLevel === "full") fitSeries = downsampleFitRecords(fit.records, 120);
    }
  }

  const distanceM = pick(summary.distance, detail.distance, listItem?.distance);
  const distanceKm = typeof distanceM === "number" ? roundNum(distanceM / 1000, 2) : null;
  const movingS = pick(
    summary.movingDuration,
    summary.duration,
    detail.movingDuration,
    detail.duration,
    listItem?.movingDuration,
    listItem?.duration
  );
  const elapsedS = pick(
    summary.elapsedDuration,
    summary.duration,
    detail.elapsedDuration,
    listItem?.elapsedDuration
  );
  const restS =
    typeof elapsedS === "number" && typeof movingS === "number" && elapsedS >= movingS
      ? roundNum(elapsedS - movingS, 1)
      : null;

  const avgSpeedMps = pick(summary.averageSpeed, detail.averageSpeed, listItem?.averageSpeed);
  const maxSpeedMps = pick(summary.maxSpeed, detail.maxSpeed, listItem?.maxSpeed);
  const movingAvgSpeedKmh =
    typeof distanceM === "number" && typeof movingS === "number" && movingS > 0
      ? roundNum((distanceM / movingS) * 3.6, 2)
      : null;

  const elevGain = pick(summary.elevationGain, detail.elevationGain, listItem?.elevationGain);
  const elevLoss = pick(summary.elevationLoss, detail.elevationLoss, listItem?.elevationLoss);
  const vam =
    typeof elevGain === "number" && typeof movingS === "number" && movingS > 0
      ? roundNum(elevGain / (movingS / 3600), 0)
      : null;

  const avgPower = pick(
    summary.averagePower,
    summary.avgPower,
    detail.avgPower,
    listItem?.avgPower
  );
  const normPower = pick(
    summary.normalizedPower,
    summary.normPower,
    detail.normPower,
    listItem?.normPower
  );
  const vi =
    typeof normPower === "number" && typeof avgPower === "number" && avgPower > 0
      ? roundNum(normPower / avgPower, 2)
      : null;

  const leftBal = pick(
    summary.leftBalance,
    summary.avgLeftBalance,
    detail.avgLeftBalance,
    listItem?.avgLeftBalance
  );
  const rightBal =
    typeof leftBal === "number" && leftBal > 0 && leftBal < 100
      ? roundNum(100 - leftBal, 2)
      : null;

  const powerCurve = {};
  for (const [sec, label] of [
    [5, "5s"],
    [60, "1m"],
    [300, "5m"],
    [1200, "20m"],
    [3600, "1h"],
    [7200, "2h"],
    [18000, "5h"],
  ]) {
    const v = pick(
      summary[`maxAvgPower_${sec}`],
      detail[`maxAvgPower_${sec}`],
      listItem?.[`maxAvgPower_${sec}`],
      fitPowerCurve[label]
    );
    if (typeof v === "number" && v > 0) powerCurve[label] = roundNum(v, 0);
  }

  const ftpW = roundNum(
    pick(summary.functionalThresholdPower, detail.functionalThresholdPower),
    0
  );
  const startIso = formatIsoLocal(
    pick(summary.startTimeLocal, detail.startTimeLocal, listItem?.startTimeLocal),
    tz
  );

  const result = {
    activity_id: pick(detail.activityId, listItem?.activityId, Number(activityId) || activityId),
    activity_name: pick(detail.activityName, summary.activityName, listItem?.activityName),
    activity_type: activityType,
    start_time_local: startIso,
    distance_km: distanceKm,
    moving_duration: formatDuration(movingS),
    moving_duration_s: roundNum(movingS, 1),
    elapsed_duration: formatDuration(elapsedS),
    rest_duration_s: restS,
    avg_speed_kmh: typeof avgSpeedMps === "number" ? roundNum(avgSpeedMps * 3.6, 2) : null,
    moving_avg_speed_kmh: movingAvgSpeedKmh,
    max_speed_kmh: typeof maxSpeedMps === "number" ? roundNum(maxSpeedMps * 3.6, 1) : null,
    elevation_gain_m: roundNum(elevGain, 0),
    elevation_loss_m: roundNum(elevLoss, 0),
    min_elevation_m: roundNum(
      pick(summary.minElevation, detail.minElevation, listItem?.minElevation),
      0
    ),
    max_elevation_m: roundNum(
      pick(summary.maxElevation, detail.maxElevation, listItem?.maxElevation),
      0
    ),
    vam_m_per_h: vam,
    avg_power_w: roundNum(avgPower, 0),
    normalized_power_w: roundNum(normPower, 0),
    max_power_w: roundNum(
      pick(summary.maxPower, detail.maxPower, listItem?.maxPower),
      0
    ),
    max_20min_power_w: roundNum(
      pick(
        summary.maxPowerTwentyMinutes,
        summary.max20MinPower,
        detail.max20MinPower,
        listItem?.max20MinPower,
        powerCurve["20m"]
      ),
      0
    ),
    ftp_w: ftpW,
    ftp_source: ftpW !== null ? "activity_summary" : null,
    ftp_date: ftpW !== null ? formatDateOnly(startIso) : null,
    variability_index: vi,
    intensity_factor: roundNum(
      pick(summary.intensityFactor, detail.intensityFactor, listItem?.intensityFactor),
      3
    ),
    tss: roundNum(
      pick(
        summary.trainingStressScore,
        detail.trainingStressScore,
        listItem?.trainingStressScore
      ),
      1
    ),
    left_balance_pct: roundNum(leftBal, 2),
    right_balance_pct: rightBal,
    avg_cadence_rpm: roundNum(
      pick(
        summary.averageBikeCadence,
        detail.averageBikingCadenceInRevPerMinute,
        listItem?.averageBikingCadenceInRevPerMinute
      ),
      0
    ),
    max_cadence_rpm: roundNum(
      pick(
        summary.maxBikeCadence,
        detail.maxBikingCadenceInRevPerMinute,
        listItem?.maxBikingCadenceInRevPerMinute
      ),
      0
    ),
    avg_hr: roundNum(pick(summary.averageHR, detail.averageHR, listItem?.averageHR), 1),
    max_hr: roundNum(pick(summary.maxHR, detail.maxHR, listItem?.maxHR), 1),
    avg_respiration_rate: roundNum(
      pick(
        summary.averageRespirationRate,
        summary.avgRespirationRate,
        detail.avgRespirationRate,
        listItem?.avgRespirationRate
      ),
      1
    ),
    calories: roundNum(pick(summary.calories, detail.calories, listItem?.calories), 0),
    water_estimated_ml: roundNum(
      pick(summary.waterEstimated, detail.waterEstimated, listItem?.waterEstimated),
      0
    ),
    min_temp_c: roundNum(
      pick(summary.minTemperature, detail.minTemperature, listItem?.minTemperature),
      0
    ),
    max_temp_c: roundNum(
      pick(summary.maxTemperature, detail.maxTemperature, listItem?.maxTemperature),
      0
    ),
    aerobic_te: roundNum(
      pick(
        summary.trainingEffect,
        summary.aerobicTrainingEffect,
        detail.aerobicTrainingEffect,
        listItem?.aerobicTrainingEffect
      ),
      1
    ),
    anaerobic_te: roundNum(
      pick(
        summary.anaerobicTrainingEffect,
        detail.anaerobicTrainingEffect,
        listItem?.anaerobicTrainingEffect
      ),
      1
    ),
    exercise_load: roundNum(
      pick(
        summary.activityTrainingLoad,
        detail.activityTrainingLoad,
        listItem?.activityTrainingLoad
      ),
      1
    ),
    training_effect_label: pick(
      summary.trainingEffectLabel,
      detail.trainingEffectLabel,
      listItem?.trainingEffectLabel
    ),
    detail_level: detailLevel,
  };

  if (Object.keys(powerCurve).length) result.power_curve_w = powerCurve;

  if (detailLevel !== "summary") {
    result.laps_source = lapsSource;
    result.laps = rawLaps.map((lap, idx) => ({
      lap_index: pick(lap.lapIndex, idx + 1),
      distance_km: typeof lap.distance === "number" ? roundNum(lap.distance / 1000, 2) : null,
      duration_s: roundNum(lap.duration, 1),
      avg_speed_kmh:
        typeof lap.averageSpeed === "number" ? roundNum(lap.averageSpeed * 3.6, 2) : null,
      elevation_gain_m: roundNum(lap.elevationGain, 0),
      avg_power_w: roundNum(pick(lap.averagePower, lap.avgPower), 0),
      normalized_power_w: roundNum(pick(lap.normalizedPower, lap.normPower), 0),
      avg_hr: roundNum(lap.averageHR, 1),
      avg_cadence_rpm: roundNum(
        pick(lap.averageBikeCadence, lap.averageBikingCadenceInRevPerMinute),
        0
      ),
    }));
    if (fitSegments.length) result.segments = fitSegments;
    if (fitSeries.length) result.series = fitSeries;
  }

  result.data_quality = buildDataQuality(detail, {
    sport: "cycling",
    avgHr: result.avg_hr,
    avgPower: result.avg_power_w,
    lapsCount: (result.laps || []).length,
  });
  if (Object.keys(errors).length) result.errors = errors;
  return result;
}

const TRAINING_STATUS_ZH = {
  PRODUCTIVE: "高效訓練",
  MAINTAINING: "維持",
  RECOVERY: "恢復",
  UNPRODUCTIVE: "效率低落",
  DETRAINING: "訓練中斷",
  PEAKING: "巔峰狀態",
  OVERREACHING: "過度訓練",
  STRAINED: "負荷過重",
  NO_STATUS: "無狀態",
  PAUSED: "已暫停",
};

const TRAINING_STATUS_NUM_MAP = {
  1: "DETRAINING",
  2: "RECOVERY",
  3: "MAINTAINING",
  4: "PRODUCTIVE",
  5: "PEAKING",
  6: "OVERREACHING",
  7: "UNPRODUCTIVE",
  8: "STRAINED",
  9: "NO_STATUS",
};

const ACWR_STATUS_ZH = {
  OPTIMAL: "理想",
  HIGH: "偏高",
  VERY_HIGH: "過高",
  LOW: "偏低",
};

/** Pick the primary (or latest) device entry from a Garmin deviceId-keyed map without exposing deviceId. */
function pickPrimaryDeviceEntry(deviceMap) {
  if (!deviceMap || typeof deviceMap !== "object" || Array.isArray(deviceMap)) return null;
  const entries = Object.values(deviceMap).filter((v) => v && typeof v === "object");
  if (!entries.length) return null;
  const primary = entries.find((e) => e.primaryTrainingDevice === true);
  if (primary) return primary;
  return entries.sort((a, b) =>
    String(b.calendarDate || "").localeCompare(String(a.calendarDate || ""))
  )[0];
}

/** Normalize Garmin trainingStatus code & feedbackPhrase into canonical code + Traditional Chinese label. */
function normalizeTrainingStatusCode(rawCode, feedbackPhrase) {
  const phrase = String(feedbackPhrase || "").trim().toUpperCase();
  for (const key of Object.keys(TRAINING_STATUS_ZH)) {
    if (phrase === key || phrase.startsWith(`${key}_`)) {
      return { status_code: key, status_label_zh: TRAINING_STATUS_ZH[key] };
    }
  }
  if (typeof rawCode === "string" && rawCode.trim()) {
    const upper = rawCode.trim().toUpperCase();
    for (const key of Object.keys(TRAINING_STATUS_ZH)) {
      if (upper === key || upper.startsWith(`${key}_`)) {
        return { status_code: key, status_label_zh: TRAINING_STATUS_ZH[key] };
      }
    }
    return { status_code: upper, status_label_zh: null };
  }
  if (typeof rawCode === "number" && TRAINING_STATUS_NUM_MAP[rawCode]) {
    const key = TRAINING_STATUS_NUM_MAP[rawCode];
    return { status_code: key, status_label_zh: TRAINING_STATUS_ZH[key] };
  }
  return { status_code: null, status_label_zh: null };
}

/** Parse /metrics-service/metrics/trainingstatus/aggregated/{date} without leaking deviceId. */
function parseTrainingStatusAggregated(raw, targetDate) {
  if (!raw || typeof raw !== "object" || raw.__upstreamError) {
    return { training_status: null, error: null };
  }
  const tsMap = raw.mostRecentTrainingStatus?.latestTrainingStatusData;
  const tsEntry = pickPrimaryDeviceEntry(tsMap);
  const lbMap = raw.mostRecentTrainingLoadBalance?.metricsTrainingLoadBalanceDTOMap;
  const lbEntry = pickPrimaryDeviceEntry(lbMap);

  if (!tsEntry && !lbEntry) {
    return { training_status: null, error: null };
  }

  const statusDate = formatDateOnly(pick(tsEntry?.calendarDate, lbEntry?.calendarDate));
  // Guard: never impersonate a past target_date with a newer/future training status
  if (statusDate && targetDate && statusDate > targetDate) {
    return {
      training_status: null,
      error: `training_status: upstream returned status dated ${statusDate} which is after target_date ${targetDate}; omitted to avoid date mismatch`,
    };
  }

  const rawCode = pick(tsEntry?.trainingStatus, null);
  const feedbackPhrase = pick(tsEntry?.trainingStatusFeedbackPhrase, null);
  const { status_code, status_label_zh } = normalizeTrainingStatusCode(rawCode, feedbackPhrase);

  const acuteDto = tsEntry?.acuteTrainingLoadDTO || {};
  const minChronic = roundNum(pick(acuteDto.minTrainingLoadChronic), 0);
  const maxChronic = roundNum(pick(acuteDto.maxTrainingLoadChronic), 0);
  const acwrStatus = pick(acuteDto.acwrStatus, null);
  const acwrKey = acwrStatus ? String(acwrStatus).toUpperCase() : null;

  const mkTargetRange = (minVal, maxVal) => {
    const lo = roundNum(minVal, 0);
    const hi = roundNum(maxVal, 0);
    return lo !== null && hi !== null ? { min: lo, max: hi } : null;
  };

  let loadFocus = null;
  if (lbEntry) {
    const low = roundNum(lbEntry.monthlyLoadAerobicLow, 0);
    const high = roundNum(lbEntry.monthlyLoadAerobicHigh, 0);
    const ana = roundNum(lbEntry.monthlyLoadAnaerobic, 0);
    if (low !== null || high !== null || ana !== null) {
      loadFocus = {
        aerobic_low: low,
        aerobic_low_target: mkTargetRange(
          lbEntry.monthlyLoadAerobicLowTargetMin,
          lbEntry.monthlyLoadAerobicLowTargetMax
        ),
        aerobic_high: high,
        aerobic_high_target: mkTargetRange(
          lbEntry.monthlyLoadAerobicHighTargetMin,
          lbEntry.monthlyLoadAerobicHighTargetMax
        ),
        anaerobic: ana,
        anaerobic_target: mkTargetRange(
          lbEntry.monthlyLoadAnaerobicTargetMin,
          lbEntry.monthlyLoadAnaerobicTargetMax
        ),
        feedback_phrase: pick(lbEntry.trainingBalanceFeedbackPhrase, null),
        calendar_date: formatDateOnly(lbEntry.calendarDate),
      };
    }
  }

  return {
    training_status: {
      status_code,
      raw_status_code: rawCode,
      status_label_zh,
      feedback_phrase: feedbackPhrase,
      calendar_date: statusDate,
      since_date: formatDateOnly(tsEntry?.sinceDate),
      matches_target_date: Boolean(statusDate && targetDate && statusDate === targetDate),
      acute_load: roundNum(pick(acuteDto.dailyTrainingLoadAcute), 0),
      chronic_load: roundNum(pick(acuteDto.dailyTrainingLoadChronic), 0),
      acwr: roundNum(pick(acuteDto.dailyAcuteChronicWorkloadRatio), 2),
      acwr_status: acwrStatus,
      acwr_status_label_zh: acwrKey ? ACWR_STATUS_ZH[acwrKey] ?? null : null,
      optimal_load_range:
        minChronic !== null && maxChronic !== null ? { min: minChronic, max: maxChronic } : null,
      load_focus: loadFocus,
    },
    error: null,
  };
}

const GARMIN_APP_HEADERS = {
  "User-Agent": GARMIN_APP_UA,
  "DI-Backend": "connectapi.garmin.com",
  "X-Garmin-User-Agent": "com.garmin.android.apps.connectmobile/5.7.2.1",
  "X-App-Ver": "5.7.2.1",
  "X-GCExperience": "GC5",
  NK: "NT",
};

/**
 * Fetch a Garmin endpoint with custom base URL / headers (with single 401 retry).
 */
async function fetchGarminWithOptions(path, env, { baseUrl = GARMIN_BASE_URL, extraHeaders = null } = {}) {
  const doFetch = async (token) => {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(extraHeaders || {}),
    };
    return fetch(`${baseUrl}${path}`, { headers });
  };

  let token = await getGarminToken(env, false);
  let resp = await doFetch(token);

  if (resp.status === 401 && baseUrl === GARMIN_BASE_URL) {
    token = await getGarminToken(env, true);
    resp = await doFetch(token);
  }

  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 200);
    } catch {
      // ignore
    }
    return { __upstreamError: true, status: resp.status, detail };
  }
  if (resp.status === 204 || resp.status === 205) return null;
  const text = await resp.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return {
      __upstreamError: true,
      status: resp.status,
      detail: `Invalid JSON response (${err.message}): ${text.slice(0, 200)}`,
    };
  }
}

/**
 * Try trainingstatus/aggregated on personal.connectapi.garmin.com first;
 * if 404, retry against connectapi.garmin.com with Garmin Connect App User-Agent.
 */
async function fetchTrainingStatusAggregated(endDate, env) {
  const path = `/metrics-service/metrics/trainingstatus/aggregated/${endDate}`;
  const personal = await fetchGarmin(path, env);
  if (!personal?.__upstreamError || personal.status !== 404) {
    return personal;
  }
  const connect = await fetchGarminWithOptions(path, env, {
    baseUrl: GARMIN_CONNECT_API_URL,
    extraHeaders: GARMIN_APP_HEADERS,
  });
  if (!connect?.__upstreamError) {
    return connect;
  }
  return {
    __upstreamError: true,
    status: connect.status,
    detail: `personal.connectapi HTTP 404; connectapi (App UA) HTTP ${connect.status}${connect.detail ? ` ${connect.detail}` : ""}`,
  };
}

/**
 * Estimate Training Status (acute/chronic load, ACWR, optimal load range, load focus, status)
 * strictly up to targetDate using past 28-day activities' activityTrainingLoad, VO2 trend, and HRV.
 */
async function estimateTrainingStatusFromActivities(endDate, vo2MaxTrend, env) {
  const startDate28 = shiftDate(endDate, -27);
  const startDate7 = shiftDate(endDate, -6);

  const [actsRaw, hrvRaw] = await Promise.all([
    fetchGarmin(
      `/activitylist-service/activities/search/activities?start=0&limit=100&startDate=${startDate28}&endDate=${endDate}`,
      env
    ),
    fetchGarmin(`/hrv-service/hrv/${endDate}`, env),
  ]);

  if (actsRaw?.__upstreamError || !Array.isArray(actsRaw)) {
    return {
      training_status: null,
      error: upstreamError("training_status_estimate", actsRaw) || "Unable to fetch 28-day activities for estimation",
    };
  }

  let acuteLoad = 0;
  let total28Load = 0;
  let count7 = 0;
  let count28 = 0;
  let aeroLow = 0;
  let aeroHigh = 0;
  let anaerobic = 0;

  for (const act of actsRaw) {
    const actDate = formatDateOnly(act.startTimeLocal);
    if (!actDate || actDate < startDate28 || actDate > endDate) continue;
    const load = typeof act.activityTrainingLoad === "number" && act.activityTrainingLoad > 0
      ? act.activityTrainingLoad
      : 0;
    count28++;
    total28Load += load;
    if (actDate >= startDate7) {
      count7++;
      acuteLoad += load;
    }

    if (load > 0) {
      const aTe = typeof act.aerobicTrainingEffect === "number" ? act.aerobicTrainingEffect : 0;
      const anTe = typeof act.anaerobicTrainingEffect === "number" ? act.anaerobicTrainingEffect : 0;
      const label = String(act.trainingEffectLabel || "").toUpperCase();
      if (anTe >= 2.0) {
        const anShare = Math.min(0.6, anTe / Math.max(aTe + anTe, 1));
        anaerobic += load * anShare;
        aeroHigh += load * (1 - anShare);
      } else if (
        label.includes("TEMPO") ||
        label.includes("THRESHOLD") ||
        label.includes("VO2") ||
        aTe >= 3.2
      ) {
        aeroHigh += load;
      } else {
        aeroLow += load;
      }
    }
  }

  const chronicLoad = total28Load / 4; // 7-day equivalent chronic baseline over 28 days
  const acwr = chronicLoad > 0 ? roundNum(acuteLoad / chronicLoad, 2) : null;

  let acwrStatus = null;
  if (acwr !== null) {
    if (acwr > 1.5) acwrStatus = "VERY_HIGH";
    else if (acwr > 1.3) acwrStatus = "HIGH";
    else if (acwr < 0.8) acwrStatus = "LOW";
    else acwrStatus = "OPTIMAL";
  }

  let vo2TrendDir = "steady";
  if (Array.isArray(vo2MaxTrend) && vo2MaxTrend.length >= 2) {
    const delta = vo2MaxTrend[vo2MaxTrend.length - 1].vo2_max - vo2MaxTrend[0].vo2_max;
    if (delta >= 0.3) vo2TrendDir = "increasing";
    else if (delta <= -0.3) vo2TrendDir = "decreasing";
  }

  const hrvStatus = !hrvRaw?.__upstreamError ? (hrvRaw?.hrvSummary?.status || null) : null;
  const hrvUpper = String(hrvStatus || "").toUpperCase();
  const hrvStressed = hrvUpper === "LOW" || hrvUpper === "POOR" || hrvUpper === "UNBALANCED";

  let statusCode = "NO_STATUS";
  if (count28 === 0) {
    statusCode = "NO_STATUS";
  } else if (acuteLoad === 0) {
    statusCode = "DETRAINING";
  } else if (acwr !== null && acwr > 1.5) {
    statusCode = "OVERREACHING";
  } else if (acwr !== null && acwr >= 1.2 && hrvStressed) {
    statusCode = "STRAINED";
  } else if (acwr !== null && acwr < 0.8) {
    statusCode = vo2TrendDir === "decreasing" ? "DETRAINING" : "RECOVERY";
  } else if (acwr !== null && acwr >= 0.8 && acwr <= 1.3) {
    if (vo2TrendDir === "increasing") statusCode = "PRODUCTIVE";
    else if (vo2TrendDir === "decreasing") statusCode = "UNPRODUCTIVE";
    else statusCode = "MAINTAINING";
  } else {
    statusCode = "MAINTAINING";
  }

  const baseZh = TRAINING_STATUS_ZH[statusCode] || statusCode;
  return {
    training_status: {
      source: "estimated_from_activities",
      is_estimated: true,
      status_code: statusCode,
      raw_status_code: null,
      status_label_zh: `${baseZh}（推估）`,
      feedback_phrase: null,
      calendar_date: endDate,
      since_date: null,
      matches_target_date: true,
      acute_load: roundNum(acuteLoad, 0),
      chronic_load: roundNum(chronicLoad, 0),
      acwr,
      acwr_status: acwrStatus,
      acwr_status_label_zh: acwrStatus ? ACWR_STATUS_ZH[acwrStatus] ?? null : null,
      optimal_load_range:
        chronicLoad > 0
          ? { min: Math.round(chronicLoad * 0.8), max: Math.round(chronicLoad * 1.3) }
          : null,
      load_focus: {
        aerobic_low: roundNum(aeroLow, 0),
        aerobic_low_target: null,
        aerobic_high: roundNum(aeroHigh, 0),
        aerobic_high_target: null,
        anaerobic: roundNum(anaerobic, 0),
        anaerobic_target: null,
        feedback_phrase: null,
        calendar_date: endDate,
      },
      estimation_basis: {
        window_days: 28,
        activities_7d_count: count7,
        activities_28d_count: count28,
        vo2_trend: vo2TrendDir,
        hrv_status: hrvStatus,
      },
    },
    error: null,
  };
}

/**
 * Fetch precise VO2 max (30-day daily trend), latest lactate threshold metrics,
 * and training status (official when available, otherwise estimated from 28-day activities + HRV + VO2 trend).
 */
async function getFitnessMetrics(targetDateInput, env) {
  const endDate = resolveDate(targetDateInput, env.TIMEZONE || "Asia/Taipei");
  const cacheKey = `fitness:${endDate}:${env.TIMEZONE || "Asia/Taipei"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const startDate = shiftDate(endDate, -29);

  const [maxMetData, ltData, tsData] = await Promise.all([
    fetchGarmin(`/metrics-service/metrics/maxmet/daily/${startDate}/${endDate}`, env),
    fetchGarmin("/biometric-service/biometric/latestLactateThreshold", env),
    fetchGarmin(`/metrics-service/metrics/trainingstatus/aggregated/${endDate}`, env),
  ]);

  const errors = {};
  const vo2Err = upstreamError("vo2_max", maxMetData);
  if (vo2Err) errors.vo2_max = vo2Err;
  const tsErr = upstreamError("training_status", tsData);

  const ok = (r) => (r?.__upstreamError ? null : r);
  const maxMetRaw = ok(maxMetData);
  const maxMetList = Array.isArray(maxMetRaw)
    ? maxMetRaw
    : maxMetRaw && typeof maxMetRaw === "object"
      ? [maxMetRaw]
      : [];

  const vo2MaxTrend = maxMetList
    .map((entry) => {
      const g = entry?.generic || entry || {};
      const val = roundNum(pick(g.vo2MaxPreciseValue, g.vo2MaxValue), 1);
      const date = formatDateOnly(pick(g.calendarDate, entry?.calendarDate));
      return val !== null ? { date, vo2_max: val } : null;
    })
    .filter(Boolean)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));

  const latestVo2 = vo2MaxTrend.length ? vo2MaxTrend[vo2MaxTrend.length - 1] : null;

  let ltHr = null;
  let ltSpeed = null;
  let ltUpdatedDate = null;

  const ltRaw = ok(ltData);
  if (ltRaw) {
    const ltEntries = Array.isArray(ltRaw)
      ? ltRaw
      : typeof ltRaw === "object"
        ? [ltRaw]
        : [];
    const runningLt =
      ltEntries.find((e) => String(e?.sport || "").toUpperCase() === "RUNNING") ||
      ltEntries[0] ||
      {};

    ltHr = pick(
      runningLt.heartRate,
      runningLt.lactateThresholdHeartRate,
      ...ltEntries.map((e) => pick(e?.heartRate, e?.lactateThresholdHeartRate))
    );
    ltSpeed = pick(
      runningLt.speed,
      runningLt.lactateThresholdSpeed,
      ...ltEntries.map((e) => pick(e?.speed, e?.lactateThresholdSpeed))
    );
    ltUpdatedDate = formatDateOnly(
      pick(
        runningLt.calendarDate,
        runningLt.date,
        runningLt.timestamp,
        ...ltEntries.map((e) => pick(e?.calendarDate, e?.date, e?.timestamp))
      )
    );
  } else if (ltData?.__upstreamError) {
    // Fallback to biometric-service range endpoints if latestLactateThreshold returns 404
    const ltStart = shiftDate(endDate, -89);
    const [ltHrRange, ltSpeedRange] = await Promise.all([
      fetchGarmin(
        `/biometric-service/stats/lactateThresholdHeartRate/range/${ltStart}/${endDate}`,
        env
      ),
      fetchGarmin(
        `/biometric-service/stats/lactateThresholdSpeed/range/${ltStart}/${endDate}`,
        env
      ),
    ]);
    const latestFromRange = (raw) => {
      const arr = Array.isArray(ok(raw)) ? ok(raw) : [];
      const valid = arr.filter((x) => typeof pick(x?.value, x?.heartRate, x?.speed) === "number");
      return valid.length ? valid[valid.length - 1] : null;
    };
    const hrItem = latestFromRange(ltHrRange);
    const speedItem = latestFromRange(ltSpeedRange);
    ltHr = pick(hrItem?.value, hrItem?.heartRate);
    ltSpeed = pick(speedItem?.value, speedItem?.speed);
    ltUpdatedDate = formatDateOnly(
      pick(
        hrItem?.calendarDate,
        hrItem?.date,
        speedItem?.calendarDate,
        speedItem?.date
      )
    );
    if (ltHr === null && ltSpeed === null) {
      const ltErr = upstreamError("lactate_threshold", ltData);
      if (ltErr) errors.lactate_threshold = ltErr;
    }
  }

  let parsedTs = tsErr
    ? { training_status: null, error: null }
    : parseTrainingStatusAggregated(ok(tsData), endDate);
  if (parsedTs.training_status) {
    parsedTs.training_status.source = "garmin_official";
    parsedTs.training_status.is_estimated = false;
  } else if (tsErr) {
    // Official endpoint unavailable on Garmin Personal API -> fall back to transparent 28-day estimation
    const est = await estimateTrainingStatusFromActivities(endDate, vo2MaxTrend, env);
    if (est.training_status) {
      parsedTs = est;
    } else {
      errors.training_status = tsErr;
    }
  }
  if (parsedTs.error) errors.training_status = parsedTs.error;

  const result = {
    target_date: endDate,
    vo2_max: latestVo2 ? latestVo2.vo2_max : null,
    vo2_max_updated_date: latestVo2 ? latestVo2.date : null,
    vo2_max_trend: vo2MaxTrend,
    lactate_threshold_hr: roundNum(ltHr, 0),
    lactate_threshold_pace_sec_per_km: paceSecPerKm(ltSpeed, {
      allowDecimeterScale: true,
    }),
    lactate_threshold_pace: formatPacePerKm(ltSpeed, {
      allowDecimeterScale: true,
    }),
    lactate_threshold_updated_date: ltUpdatedDate,
    training_status: parsedTs.training_status,
    updated_date: pick(ltUpdatedDate, latestVo2?.date, parsedTs.training_status?.calendar_date),
  };

  if (Object.keys(errors).length) result.errors = errors;
  else cacheSet(cacheKey, result, SHORT_CACHE_TTL_MS);
  return result;
}

// ---------------------------------------------------------------------------
// Intervals.icu Workout Builder & Scheduling (auto-syncs to Garmin Connect)
// ---------------------------------------------------------------------------

/** Call the Intervals.icu REST API using Basic auth (API_KEY:<INTERVALS_ICU_API_KEY>). */
async function fetchIntervals(path, env, { method = "GET", body } = {}) {
  const apiKey = (env.INTERVALS_ICU_API_KEY || "").trim();
  if (!apiKey) {
    return {
      __upstreamError: true,
      status: 500,
      error_code: "MISSING_INTERVALS_API_KEY",
      detail:
        "INTERVALS_ICU_API_KEY secret is not configured in Cloudflare Workers. Create one at https://intervals.icu/settings (Developer Settings -> API Key).",
    };
  }
  const athleteId = (env.INTERVALS_ICU_ATHLETE_ID || "0").trim() || "0";
  const resolvedPath = path.replace("{athlete}", encodeURIComponent(athleteId));
  const auth = btoa(`API_KEY:${apiKey}`);
  const headers = {
    Authorization: `Basic ${auth}`,
    Accept: "application/json",
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const resp = await fetch(`${INTERVALS_BASE_URL}${resolvedPath}`, init);
  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 300);
    } catch {
      // ignore
    }
    return { __upstreamError: true, status: resp.status, detail };
  }
  if (resp.status === 204 || resp.status === 205) return null;
  const text = await resp.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return {
      __upstreamError: true,
      status: resp.status,
      detail: `Invalid JSON response (${err.message}): ${text.slice(0, 200)}`,
    };
  }
}

/** Normalize sport filter to Intervals.icu event.type ('Run' | 'Ride' | 'Swim' | ...). */
function normalizeIntervalsSport(input) {
  const t = String(input || "").trim().toLowerCase();
  if (!t) return null;
  if (t.includes("run")) return "Run";
  if (t.includes("cycl") || t.includes("bik") || t.includes("ride")) return "Ride";
  if (t.includes("swim")) return "Swim";
  return input.trim();
}

/** Format a single structured running step into Intervals.icu workout builder syntax. */
function renderIntervalsStepLine(step, pathLabel) {
  if (!step || typeof step !== "object") {
    return { error: `${pathLabel}: step must be an object` };
  }
  const hasDur = typeof step.duration_sec === "number" && step.duration_sec > 0;
  const hasDist = typeof step.distance_m === "number" && step.distance_m > 0;
  if (!hasDur && !hasDist) {
    return { error: `${pathLabel}: requires positive duration_sec or distance_m` };
  }

  let endToken;
  if (hasDist) {
    if (step.distance_m >= 1000 && step.distance_m % 100 === 0) {
      endToken = `${Number((step.distance_m / 1000).toFixed(2))}km`;
    } else {
      endToken = `${Math.round(step.distance_m)}mtr`;
    }
  } else {
    const sec = Math.round(step.duration_sec);
    if (sec >= 60 && sec % 60 === 0) endToken = `${sec / 60}m`;
    else if (sec >= 60) endToken = `${Math.floor(sec / 60)}m${sec % 60}s`;
    else endToken = `${sec}s`;
  }

  const targetType = String(step.target_type || "none").trim().toLowerCase();
  let targetToken = "";
  const fmtPace = (v) => {
    if (typeof v === "number" && v > 0) {
      const m = Math.floor(Math.round(v) / 60);
      const s = Math.round(v) % 60;
      return `${m}:${String(s).padStart(2, "0")}`;
    }
    return String(v || "").trim().replace(/'/g, ":").replace(/"/g, "").replace(/\/km$/i, "");
  };

  if (targetType === "hr_zone") {
    const z = String(step.target_value ?? "").trim().toUpperCase();
    if (!z) return { error: `${pathLabel}: hr_zone requires target_value (e.g. 'Z2')` };
    targetToken = `${z.startsWith("Z") ? z : `Z${z}`} HR`;
  } else if (targetType === "hr_bpm") {
    if (typeof step.target_low === "number" && typeof step.target_high === "number") {
      targetToken = `${Math.round(step.target_low)}-${Math.round(step.target_high)}bpm HR`;
    } else if (typeof step.target_value === "number") {
      targetToken = `${Math.round(step.target_value)}bpm HR`;
    } else {
      return { error: `${pathLabel}: hr_bpm requires target_low/target_high or target_value` };
    }
  } else if (targetType === "hr_pct") {
    if (typeof step.target_low === "number" && typeof step.target_high === "number") {
      targetToken = `${Math.round(step.target_low)}-${Math.round(step.target_high)}% HR`;
    } else if (typeof step.target_value === "number") {
      targetToken = `${Math.round(step.target_value)}% HR`;
    } else {
      return { error: `${pathLabel}: hr_pct requires target_low/target_high or target_value` };
    }
  } else if (targetType === "pace_zone") {
    const z = String(step.target_value ?? "").trim().toUpperCase();
    if (!z) return { error: `${pathLabel}: pace_zone requires target_value (e.g. 'Z2')` };
    targetToken = `${z.startsWith("Z") ? z : `Z${z}`} Pace`;
  } else if (targetType === "pace_per_km") {
    if (step.target_low !== undefined && step.target_high !== undefined) {
      targetToken = `${fmtPace(step.target_low)}-${fmtPace(step.target_high)}/km Pace`;
    } else if (step.target_value !== undefined) {
      targetToken = `${fmtPace(step.target_value)}/km Pace`;
    } else {
      return { error: `${pathLabel}: pace_per_km requires target_low/target_high or target_value (e.g. '4:30')` };
    }
  } else if (targetType === "pace_pct") {
    if (typeof step.target_low === "number" && typeof step.target_high === "number") {
      targetToken = `${Math.round(step.target_low)}-${Math.round(step.target_high)}% Pace`;
    } else if (typeof step.target_value === "number") {
      targetToken = `${Math.round(step.target_value)}% Pace`;
    } else {
      return { error: `${pathLabel}: pace_pct requires target_low/target_high or target_value` };
    }
  } else if (targetType !== "none") {
    return { error: `${pathLabel}: unsupported target_type '${targetType}'` };
  }

  const label = step.note ? `${String(step.note).trim()} ` : "";
  const parts = [endToken, targetToken].filter(Boolean).join(" ");
  return { line: `- ${label}${parts}` };
}

/** Compile structured workout steps array into Intervals.icu workout builder text. */
function compileRunningWorkoutText(steps, notes = "") {
  if (!Array.isArray(steps) || !steps.length) {
    const raw = String(notes || "").trim();
    if (!raw) return { error: "Provide either a non-empty steps array or description workout text." };
    return { text: raw };
  }

  const blocks = [];
  let currentHeader = null;
  let currentLines = [];

  const flush = () => {
    if (currentLines.length) {
      blocks.push((currentHeader ? `${currentHeader}\n` : "") + currentLines.join("\n"));
      currentHeader = null;
      currentLines = [];
    }
  };

  const sectionLabel = (type) => {
    const t = String(type || "active").toLowerCase();
    if (t === "warmup") return "Warmup";
    if (t === "cooldown") return "Cooldown";
    return "Main Set";
  };

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const t = String(s?.type || "active").toLowerCase();
    if (t === "repeat") {
      flush();
      const count = Number(s.repeat_count);
      if (!Number.isInteger(count) || count < 2 || count > 50) {
        return { error: `steps[${i}]: repeat_count must be an integer between 2 and 50` };
      }
      if (!Array.isArray(s.steps) || !s.steps.length) {
        return { error: `steps[${i}]: repeat block requires a non-empty steps array` };
      }
      const repLines = [];
      for (let j = 0; j < s.steps.length; j++) {
        const r = renderIntervalsStepLine(s.steps[j], `steps[${i}].steps[${j}]`);
        if (r.error) return r;
        repLines.push(r.line);
      }
      const title = s.note ? `${String(s.note).trim()} ${count}x` : `Main Set ${count}x`;
      blocks.push(`${title}\n${repLines.join("\n")}`);
    } else {
      const hdr = sectionLabel(t);
      if (currentHeader !== hdr) {
        flush();
        currentHeader = hdr;
      }
      const r = renderIntervalsStepLine(s, `steps[${i}]`);
      if (r.error) return r;
      currentLines.push(r.line);
    }
  }
  flush();

  const headerNote = String(notes || "").trim();
  const body = blocks.join("\n\n");
  return { text: headerNote ? `${headerNote}\n\n${body}` : body };
}

/**
 * Infer Intervals.icu event target ('PACE' | 'HR') from explicit target_type,
 * structured steps (prioritizing main set), or rendered workout description text.
 */
function resolveIntervalsTargetType(explicitTarget, steps, renderedText) {
  if (explicitTarget !== undefined && explicitTarget !== null && String(explicitTarget).trim() !== "") {
    const t = String(explicitTarget).trim().toUpperCase();
    if (t === "PACE" || t === "HR") return { target: t };
    return { error: `target_type must be 'PACE' or 'HR', got '${explicitTarget}'.` };
  }

  const classifyStepTarget = (st) => {
    const tt = String(st?.target_type || "").toLowerCase();
    if (tt.startsWith("pace")) return "PACE";
    if (tt.startsWith("hr")) return "HR";
    return null;
  };

  if (Array.isArray(steps) && steps.length) {
    const mainTargets = new Set();
    const allTargets = new Set();
    for (const s of steps) {
      const t = String(s?.type || "active").toLowerCase();
      if (t === "repeat" && Array.isArray(s.steps)) {
        for (const sub of s.steps) {
          const k = classifyStepTarget(sub);
          if (k) {
            allTargets.add(k);
            const subType = String(sub?.type || "active").toLowerCase();
            if (subType === "active") mainTargets.add(k);
          }
        }
      } else {
        const k = classifyStepTarget(s);
        if (k) {
          allTargets.add(k);
          if (t === "active") mainTargets.add(k);
        }
      }
    }
    if (allTargets.size === 1) return { target: [...allTargets][0] };
    if (mainTargets.size === 1) return { target: [...mainTargets][0] };
    if (mainTargets.size > 1 || allTargets.size > 1) {
      return {
        error:
          "Workout mixes both Pace and HR targets in the main set; please specify target_type ('PACE' or 'HR') explicitly.",
      };
    }
    return { target: "PACE" };
  }

  const text = String(renderedText || "");
  const hasPace = /\bPace\b|\/km\b/i.test(text);
  const hasHr = /\bHR\b|\bbpm\b/i.test(text);
  if (hasPace && !hasHr) return { target: "PACE" };
  if (hasHr && !hasPace) return { target: "HR" };
  if (hasPace && hasHr) {
    // Check Main Set section specifically when both appear
    const mainMatch = text.match(/Main\s*Set[^\n]*\n([\s\S]*?)(?:\n\n|$)/i);
    if (mainMatch) {
      const mHasPace = /\bPace\b|\/km\b/i.test(mainMatch[1]);
      const mHasHr = /\bHR\b|\bbpm\b/i.test(mainMatch[1]);
      if (mHasPace && !mHasHr) return { target: "PACE" };
      if (mHasHr && !mHasPace) return { target: "HR" };
    }
    return {
      error:
        "Workout description mixes both Pace and HR targets; please specify target_type ('PACE' or 'HR') explicitly.",
    };
  }
  return { target: "PACE" };
}

function summarizeIntervalsWorkout(ev, tz) {
  if (!ev || typeof ev !== "object") return null;
  return {
    workout_id: ev.id ?? null,
    external_id: ev.external_id ?? null,
    name: ev.name ?? null,
    type: ev.type ?? null,
    category: ev.category ?? null,
    target: ev.target ?? null,
    start_date_local: ev.start_date_local ? formatIsoLocal(ev.start_date_local, tz) : null,
    moving_time_s: ev.moving_time ?? null,
    distance_m: ev.distance ?? null,
    icu_training_load: ev.icu_training_load ?? null,
    description: ev.description ?? null,
    parsed_steps_count: Array.isArray(ev.workout_doc?.steps) ? ev.workout_doc.steps.length : null,
  };
}

const M_PACE_HR_CAP_LOW = 135;
const M_PACE_HR_CAP_HIGH = 155;

function isMPaceWorkoutName(name) {
  const s = String(name || "").trim();
  if (!s) return false;
  return /(?:^|[\s_\-（(【\[0-9])M\s*[-]?\s*(?:速跑|速|配速|pace)(?:$|[\s_\-）)】\]0-9km]|(?=[A-Za-z0-9\u4e00-\u9fff]))|馬拉松配速|marathon\s*pace/i.test(
    s
  );
}

function formatPaceRefForNote(step) {
  const tt = String(step?.target_type || "").trim().toLowerCase();
  const fmt = (v) => {
    if (typeof v === "number" && v > 0) {
      const m = Math.floor(Math.round(v) / 60);
      const s = Math.round(v) % 60;
      return `${m}:${String(s).padStart(2, "0")}`;
    }
    return String(v || "").trim().replace(/'/g, ":").replace(/"/g, "").replace(/\/km$/i, "");
  };
  if (tt === "pace_per_km") {
    if (step.target_low !== undefined && step.target_high !== undefined) {
      return `M速 ${fmt(step.target_low)}-${fmt(step.target_high)}/km`;
    }
    if (step.target_value !== undefined) {
      return `M速 ${fmt(step.target_value)}/km`;
    }
  } else if (tt === "pace_zone" && step.target_value !== undefined) {
    const z = String(step.target_value).trim().toUpperCase();
    return `M速 ${z.startsWith("Z") ? z : `Z${z}`}`;
  } else if (tt === "pace_pct") {
    if (typeof step.target_low === "number" && typeof step.target_high === "number") {
      return `M速 ${Math.round(step.target_low)}-${Math.round(step.target_high)}% Pace`;
    }
    if (typeof step.target_value === "number") {
      return `M速 ${Math.round(step.target_value)}% Pace`;
    }
  }
  return "";
}

/**
 * Enforce Approach 2 for M-pace workouts: active steps use HR target capped at 155 bpm
 * (target: "HR") and preserve any pace target in the step note.
 */
function applyMPaceHrCapPolicy(name, steps, explicitTarget) {
  const explicit =
    explicitTarget !== undefined && explicitTarget !== null && String(explicitTarget).trim() !== ""
      ? String(explicitTarget).trim().toUpperCase()
      : null;

  if (!isMPaceWorkoutName(name) || explicit === "PACE") {
    return { steps, targetType: explicitTarget, applied: false };
  }
  if (!Array.isArray(steps) || !steps.length) {
    return { steps, targetType: explicitTarget, applied: false };
  }

  let modified = false;
  const transformStep = (st) => {
    if (!st || typeof st !== "object") return st;
    const t = String(st.type || "active").trim().toLowerCase();
    if (t === "repeat" && Array.isArray(st.steps)) {
      return { ...st, steps: st.steps.map(transformStep) };
    }
    if (t !== "active") return { ...st };

    const next = { ...st };
    const tt = String(next.target_type || "none").trim().toLowerCase();
    if (tt.startsWith("pace") || tt === "none") {
      const paceRef = formatPaceRefForNote(next);
      const existingNote = next.note ? String(next.note).trim() : "";
      const noteParts = [existingNote, paceRef, `HR<=${M_PACE_HR_CAP_HIGH}`].filter(Boolean);
      // Avoid duplicating HR<=155 if already present
      const deduped = [];
      for (const p of noteParts) {
        if (!deduped.some((x) => x.includes(p))) deduped.push(p);
      }
      next.note = deduped.join(" ");
      next.target_type = "hr_bpm";
      next.target_low = M_PACE_HR_CAP_LOW;
      next.target_high = M_PACE_HR_CAP_HIGH;
      delete next.target_value;
      modified = true;
    } else if (tt === "hr_bpm") {
      if (typeof next.target_high === "number" && next.target_high > M_PACE_HR_CAP_HIGH) {
        next.target_high = M_PACE_HR_CAP_HIGH;
        next.target_low =
          typeof next.target_low === "number"
            ? Math.min(next.target_low, M_PACE_HR_CAP_LOW)
            : M_PACE_HR_CAP_LOW;
        modified = true;
      } else if (typeof next.target_value === "number" && next.target_value > M_PACE_HR_CAP_HIGH) {
        next.target_low = M_PACE_HR_CAP_LOW;
        next.target_high = M_PACE_HR_CAP_HIGH;
        delete next.target_value;
        modified = true;
      }
    }
    return next;
  };

  const nextSteps = steps.map(transformStep);
  return {
    steps: nextSteps,
    targetType: explicit || "HR",
    applied: modified,
  };
}

/**
 * Create a structured running workout (optionally scheduled on a date) with dry_run,
 * idempotency_key dedup, and post-create read-back verification.
 */
async function createRunningWorkout(args, env) {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const name = String(args?.name || "").trim();
  if (!name) {
    return { error_code: "INVALID_ARGUMENT", error: "name is required." };
  }
  const mPacePolicy = applyMPaceHrCapPolicy(name, args.steps, args.target_type);
  const compiled = compileRunningWorkoutText(mPacePolicy.steps, args.description);
  if (compiled.error) {
    return { error_code: "INVALID_WORKOUT_STEPS", error: compiled.error };
  }
  const targetRes = resolveIntervalsTargetType(mPacePolicy.targetType, mPacePolicy.steps, compiled.text);
  if (targetRes.error) {
    return { error_code: "INVALID_ARGUMENT", error: targetRes.error };
  }

  const scheduleDate = args.schedule_date ? resolveDate(String(args.schedule_date), tz) : null;
  const idempotencyKey = args.idempotency_key ? String(args.idempotency_key).trim() : null;
  const dryRun = Boolean(args.dry_run);

  const payload = scheduleDate
    ? {
        category: "WORKOUT",
        type: "Run",
        target: targetRes.target,
        name,
        start_date_local: `${scheduleDate}T00:00:00`,
        description: compiled.text,
        ...(idempotencyKey ? { external_id: idempotencyKey } : {}),
      }
    : {
        type: "Run",
        target: targetRes.target,
        name,
        description: compiled.text,
      };

  if (dryRun) {
    return {
      dry_run: true,
      target: scheduleDate ? "calendar_event" : "workout_library",
      payload,
      rendered_description: compiled.text,
      ...(mPacePolicy.applied
        ? {
            policy_applied: `M-pace HR cap (${M_PACE_HR_CAP_LOW}-${M_PACE_HR_CAP_HIGH} bpm, target: HR; pace target preserved in step note).`,
          }
        : {}),
      note: "Dry run only; nothing was written to Intervals.icu.",
    };
  }

  // Deduplication check when scheduling with idempotency_key
  if (scheduleDate && idempotencyKey) {
    const existing = await fetchIntervals(
      `/athlete/{athlete}/events?oldest=${scheduleDate}&newest=${scheduleDate}&category=WORKOUT`,
      env
    );
    if (Array.isArray(existing)) {
      const dup = existing.find((e) => e.external_id === idempotencyKey);
      if (dup) {
        return {
          status: "already_exists",
          deduplicated: true,
          verified: true,
          workout: summarizeIntervalsWorkout(dup, tz),
        };
      }
    }
  }

  let created;
  if (scheduleDate) {
    const bulk = await fetchIntervals("/athlete/{athlete}/events/bulk?upsert=true", env, {
      method: "POST",
      body: [payload],
    });
    if (bulk?.__upstreamError) {
      return {
        error_code: bulk.error_code || "UPSTREAM_ERROR",
        error: upstreamError("intervals_create_event", bulk),
      };
    }
    created = Array.isArray(bulk) ? bulk[0] : bulk;
  } else {
    created = await fetchIntervals("/athlete/{athlete}/workouts", env, {
      method: "POST",
      body: payload,
    });
    if (created?.__upstreamError) {
      return {
        error_code: created.error_code || "UPSTREAM_ERROR",
        error: upstreamError("intervals_create_workout", created),
      };
    }
  }

  // Post-create read-back verification
  const savedId = created?.id;
  let verified = false;
  let readback = created;
  if (savedId !== undefined && savedId !== null) {
    const verifyPath = scheduleDate
      ? `/athlete/{athlete}/events/${encodeURIComponent(savedId)}`
      : `/athlete/{athlete}/workouts/${encodeURIComponent(savedId)}`;
    const rb = await fetchIntervals(verifyPath, env);
    if (rb && !rb.__upstreamError && rb.id === savedId) {
      verified = true;
      readback = rb;
    }
  }

  return {
    status: scheduleDate ? "created_and_scheduled" : "created_in_library",
    deduplicated: false,
    verified,
    ...(mPacePolicy.applied
      ? {
          policy_applied: `M-pace HR cap (${M_PACE_HR_CAP_LOW}-${M_PACE_HR_CAP_HIGH} bpm, target: HR; pace target preserved in step note).`,
        }
      : {}),
    garmin_sync_note: scheduleDate
      ? "Saved to Intervals.icu calendar; Garmin Connect will auto-sync if Garmin Calendar sync is enabled in Intervals.icu Settings."
      : "Saved to Intervals.icu workout library; call schedule_workout to place it on a date.",
    workout: summarizeIntervalsWorkout(readback, tz),
  };
}

/**
 * Schedule an existing Intervals.icu workout onto a specific date.
 */
async function scheduleWorkout(args, env) {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const workoutId = args?.workout_id !== undefined && args?.workout_id !== null ? String(args.workout_id).trim() : "";
  if (!workoutId) return { error_code: "INVALID_ARGUMENT", error: "workout_id is required." };
  if (!args?.target_date) return { error_code: "INVALID_ARGUMENT", error: "target_date is required." };

  const targetDate = resolveDate(String(args.target_date), tz);
  const idempotencyKey = args.idempotency_key ? String(args.idempotency_key).trim() : null;
  const dryRun = Boolean(args.dry_run);

  const source = await getWorkout({ workout_id: workoutId, source: "auto" }, env);
  if (source?.error) return source;
  const srcWorkout = source.workout;

  const srcTarget = srcWorkout.target
    ? { target: srcWorkout.target }
    : resolveIntervalsTargetType(args.target_type, null, srcWorkout.description);
  const resolvedTarget = srcTarget.target || "PACE";

  const payload = {
    category: "WORKOUT",
    type: srcWorkout.type || "Run",
    target: resolvedTarget,
    name: srcWorkout.name || `Workout ${workoutId}`,
    start_date_local: `${targetDate}T00:00:00`,
    description: srcWorkout.description || "",
    ...(idempotencyKey ? { external_id: idempotencyKey } : {}),
  };

  if (dryRun) {
    return {
      dry_run: true,
      source_workout_id: workoutId,
      target_date: targetDate,
      payload,
      note: "Dry run only; nothing was scheduled on Intervals.icu.",
    };
  }

  if (idempotencyKey) {
    const existing = await fetchIntervals(
      `/athlete/{athlete}/events?oldest=${targetDate}&newest=${targetDate}&category=WORKOUT`,
      env
    );
    if (Array.isArray(existing)) {
      const dup = existing.find((e) => e.external_id === idempotencyKey);
      if (dup) {
        return {
          status: "already_exists",
          deduplicated: true,
          verified: true,
          workout: summarizeIntervalsWorkout(dup, tz),
        };
      }
    }
  }

  const bulk = await fetchIntervals("/athlete/{athlete}/events/bulk?upsert=true", env, {
    method: "POST",
    body: [payload],
  });
  if (bulk?.__upstreamError) {
    return {
      error_code: bulk.error_code || "UPSTREAM_ERROR",
      error: upstreamError("intervals_schedule_workout", bulk),
    };
  }
  const created = Array.isArray(bulk) ? bulk[0] : bulk;

  let verified = false;
  let readback = created;
  if (created?.id !== undefined && created?.id !== null) {
    const rb = await fetchIntervals(`/athlete/{athlete}/events/${encodeURIComponent(created.id)}`, env);
    if (rb && !rb.__upstreamError && rb.id === created.id) {
      verified = true;
      readback = rb;
    }
  }

  return {
    status: "scheduled",
    deduplicated: false,
    verified,
    workout: summarizeIntervalsWorkout(readback, tz),
  };
}

/**
 * List scheduled workouts on Intervals.icu for a date range.
 */
async function listScheduledWorkouts(args, env) {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const startDate = resolveDate(args?.start_date || "today", tz);
  const endDate = args?.end_date ? resolveDate(String(args.end_date), tz) : shiftDate(startDate, 14);
  const sportFilter = normalizeIntervalsSport(args?.sport_type);

  const raw = await fetchIntervals(
    `/athlete/{athlete}/events?oldest=${startDate}&newest=${endDate}&category=WORKOUT`,
    env
  );
  if (raw?.__upstreamError) {
    return {
      error_code: raw.error_code || "UPSTREAM_ERROR",
      error: upstreamError("intervals_list_events", raw),
    };
  }

  const list = Array.isArray(raw) ? raw : [];
  const filtered = sportFilter
    ? list.filter((e) => String(e.type || "").toLowerCase() === sportFilter.toLowerCase())
    : list;

  const workouts = filtered.map((e) => summarizeIntervalsWorkout(e, tz));
  return {
    start_date: startDate,
    end_date: endDate,
    sport_type: sportFilter,
    count: workouts.length,
    workouts,
  };
}

/**
 * Read back a workout by ID (calendar event or library workout) for verification.
 */
async function getWorkout(args, env) {
  const tz = env.TIMEZONE || "Asia/Taipei";
  const workoutId = args?.workout_id !== undefined && args?.workout_id !== null ? String(args.workout_id).trim() : "";
  if (!workoutId) return { error_code: "INVALID_ARGUMENT", error: "workout_id is required." };

  const source = String(args?.source || "auto").trim().toLowerCase();
  const encodedId = encodeURIComponent(workoutId);

  if (source === "event" || source === "auto") {
    const ev = await fetchIntervals(`/athlete/{athlete}/events/${encodedId}`, env);
    if (ev && !ev.__upstreamError) {
      return {
        source: "event",
        workout: summarizeIntervalsWorkout(ev, tz),
        workout_doc: ev.workout_doc ?? null,
      };
    }
    if (source === "event" || ev?.error_code === "MISSING_INTERVALS_API_KEY") {
      return {
        error_code: ev?.error_code || (ev?.status === 404 ? "WORKOUT_NOT_FOUND" : "UPSTREAM_ERROR"),
        error: upstreamError("intervals_get_event", ev),
      };
    }
  }

  const lib = await fetchIntervals(`/athlete/{athlete}/workouts/${encodedId}`, env);
  if (lib && !lib.__upstreamError) {
    return {
      source: "library",
      workout: summarizeIntervalsWorkout(lib, tz),
      workout_doc: lib.workout_doc ?? null,
    };
  }
  return {
    error_code: lib?.error_code || (lib?.status === 404 ? "WORKOUT_NOT_FOUND" : "UPSTREAM_ERROR"),
    error: upstreamError("intervals_get_workout", lib) || `Workout ${workoutId} not found.`,
  };
}

/**
 * Handle Streamable HTTP MCP JSON-RPC requests.
 */
async function handleMcpPost(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON");
  }

  const { id, method, params = {} } = body;

  if (method === "initialize") {
    return jsonRpcResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "garmin-mcp-worker", version: "1.0.0" },
    });
  }

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};

    try {
      let data;
      if (toolName === "get_garmin_health") {
        data = await getGarminHealth(args.date, env);
      } else if (toolName === "get_garmin_activities") {
        data = await getGarminActivities(args, env);
      } else if (toolName === "get_activity_running_dynamics") {
        data = await getActivityRunningDynamics(args.activity_id, env, args.detail);
      } else if (toolName === "get_activity_swimming_metrics") {
        data = await getActivitySwimmingMetrics(args.activity_id, env, args.detail);
      } else if (toolName === "get_activity_cycling_metrics") {
        data = await getActivityCyclingMetrics(args.activity_id, env, args.detail);
      } else if (toolName === "get_fitness_metrics") {
        data = await getFitnessMetrics(args.target_date, env);
      } else if (toolName === "create_running_workout") {
        data = await createRunningWorkout(args, env);
      } else if (toolName === "schedule_workout") {
        data = await scheduleWorkout(args, env);
      } else if (toolName === "list_scheduled_workouts") {
        data = await listScheduledWorkouts(args, env);
      } else if (toolName === "get_workout") {
        data = await getWorkout(args, env);
      } else {
        return jsonRpcError(id, -32601, `Unknown tool: ${toolName}`);
      }

      const isToolError =
        Boolean(data) &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        typeof data.error === "string";

      return jsonRpcResult(id, {
        ...(isToolError ? { isError: true } : {}),
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      });
    } catch (err) {
      return jsonRpcResult(id, {
        isError: true,
        content: [{ type: "text", text: `Error: ${err.message}` }],
      });
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const oauthResponse = await handleOAuthRoutes(request, env, url);
    if (oauthResponse) return oauthResponse;

    const auth = await authorize(request, env);
    if (!auth.ok) {
      const res = jsonResponse({ error: auth.message }, auth.status);
      if (auth.status === 401) {
        res.headers.set(
          "WWW-Authenticate",
          `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`
        );
      }
      return res;
    }

    if (request.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/")) {
      return handleMcpPost(request, env);
    }

    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      try {
        const date = url.searchParams.get("date") || "today";
        const data = await getGarminHealth(date, env, {
          debug: url.searchParams.get("debug") === "1",
        });
        return jsonResponse(data);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
