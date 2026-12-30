import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const TEST_ENV = {
  GARMIN_PERSONAL_API_KEY: "dummy-garmin-key",
  MCP_ACCESS_TOKEN: "super-secret-token",
  TIMEZONE: "Asia/Taipei",
};

test("rejects unauthorized requests with 401", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 401);
});

test("handles MCP initialize via Bearer token", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_ENV.MCP_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.result.serverInfo.name, "garmin-mcp-worker");
  assert.equal(data.result.protocolVersion, "2024-11-05");
});

test("handles MCP tools/list via ?token= query param", async () => {
  const req = new Request(
    `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }
  );
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  const names = data.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "get_garmin_health",
    "get_garmin_activities",
    "get_activity_running_dynamics",
    "get_activity_swimming_metrics",
    "get_activity_cycling_metrics",
    "get_fitness_metrics",
    "create_running_workout",
    "schedule_workout",
    "list_scheduled_workouts",
    "get_workout",
  ]);
});

test("handles tools/call get_garmin_health with mocked Garmin API", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), {
        status: 200,
      });
    }
    if (u.includes("/v2/dailysummaries?startDate=2026-12-13&endDate=2026-12-13")) {
      return new Response(
        JSON.stringify([
          {
            movement: { steps: { value: 8123 } },
            heartRate: { restingValue: 54 },
            stress: { avgLevel: 20 },
            calories: { burnedTotal: 2250 },
            bodyBattery: { latestValue: 75, maxValue: 96 },
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({
          dailySleepDTO: {
            sleepTimeSeconds: 25200,
            sleepScores: { overall: { value: 84 } },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/hrv-service/hrv/2026-12-13")) {
      return new Response(
        JSON.stringify({
          hrvSummary: { lastNightAvg: 58, status: "BALANCED" },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "get_garmin_health",
            arguments: { date: "2026-12-13" },
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.date, "2026-12-13");
    assert.equal(payload.steps, 8123);
    assert.equal(payload.sleep_hours, 7);
    assert.equal(payload.sleep_score, 84);
    assert.equal(payload.hrv_last_night_avg, 58);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("surfaces upstream errors and supports ?debug=1 raw output", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailysummaries")) {
      return new Response(JSON.stringify([{ totalSteps: 100 }]), { status: 200 });
    }
    if (u.includes("/dailySleep")) return new Response("boom", { status: 500 });
    return new Response("Not Found", { status: 404 });
  };
  try {
    const mk = (q) =>
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12${q}`
      );
    const plain = await (await worker.fetch(mk(""), TEST_ENV)).json();
    assert.equal(plain.steps, 100);
    assert.match(plain.errors.sleep, /HTTP 500/);
    assert.match(plain.errors.hrv, /HTTP 404/);
    assert.equal(plain.errors.daily_summary, undefined);
    assert.equal(plain.raw, undefined);

    const dbg = await (await worker.fetch(mk("&debug=1"), TEST_ENV)).json();
    assert.deepEqual(dbg.raw.daily_summary, [{ totalSteps: 100 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parses sleep fields at top level (no dailySleepDTO wrapper)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({ sleepTimeSeconds: 27000, sleepScores: { overall: { value: 79 } } }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  try {
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12`
      ),
      TEST_ENV
    );
    const data = await res.json();
    assert.equal(data.sleep_hours, 7.5);
    assert.equal(data.sleep_score, 79);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OAuth 2.1 + PKCE end-to-end flow", async () => {
  const origin = "https://example.workers.dev";
  const redirect = "https://claude.ai/api/mcp/auth_callback";

  // 1. Unauthorized /mcp -> 401 + WWW-Authenticate
  let res = await worker.fetch(
    new Request(`${origin}/mcp`, { method: "POST", body: "{}" }),
    TEST_ENV
  );
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("WWW-Authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
  );

  // 2. Discovery
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const prm = await (await worker.fetch(new Request(origin + p), TEST_ENV)).json();
    assert.equal(prm.resource, `${origin}/mcp`);
    assert.deepEqual(prm.authorization_servers, [origin]);
  }
  const as = await (
    await worker.fetch(new Request(`${origin}/.well-known/oauth-authorization-server`), TEST_ENV)
  ).json();
  assert.equal(as.issuer, origin);
  assert.equal(as.authorization_endpoint, `${origin}/authorize`);
  assert.equal(as.token_endpoint, `${origin}/token`);
  assert.equal(as.registration_endpoint, `${origin}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);

  // 3. Register (bad then good)
  res = await worker.fetch(
    new Request(`${origin}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["nope"] }) }),
    TEST_ENV
  );
  assert.equal(res.status, 400);
  res = await worker.fetch(
    new Request(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 201);
  const { client_id } = await res.json();
  assert.ok(client_id);

  // PKCE material
  const verifier = "a".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Buffer.from(digest).toString("base64url");
  const authParams = {
    client_id,
    redirect_uri: redirect,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "",
  };

  // 4. GET /authorize shows form
  res = await worker.fetch(
    new Request(`${origin}/authorize?${new URLSearchParams({ ...authParams, response_type: "code" })}`),
    TEST_ENV
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /name="password"/);

  const postAuthorize = (password) =>
    worker.fetch(
      new Request(`${origin}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...authParams, password }).toString(),
      }),
      TEST_ENV
    );

  // wrong password -> 401 form
  res = await postAuthorize("wrong");
  assert.equal(res.status, 401);

  // 5. correct password -> 302 with code + state
  res = await postAuthorize(TEST_ENV.MCP_ACCESS_TOKEN);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, redirect);
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const postToken = (fields) =>
    worker.fetch(
      new Request(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }),
      TEST_ENV
    );

  // 6. token: bad verifier rejected, good accepted
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: "b".repeat(64),
  });
  assert.equal(res.status, 400);
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: verifier,
  });
  assert.equal(res.status, 200);
  const tokens = await res.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 86400);
  assert.ok(tokens.access_token && tokens.refresh_token);

  // 7. Use access token on /mcp
  const callList = (bearer) =>
    worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
      TEST_ENV
    );
  res = await callList(tokens.access_token);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.tools.length, 10);

  // refresh token must NOT work as access token
  assert.equal((await callList(tokens.refresh_token)).status, 401);

  // 8. Refresh
  res = await postToken({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(res.status, 200);
  const refreshed = await res.json();
  assert.equal((await callList(refreshed.access_token)).status, 200);

  // Legacy auth still works
  res = await worker.fetch(
    new Request(`${origin}/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 200);
});

test("get_garmin_health returns extended fields (and nulls when missing)", async () => {
  const originalFetch = globalThis.fetch;
  const mock = (full) => async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (!full) return new Response(JSON.stringify({}), { status: 200 });
    if (u.includes("/dailysummaries")) {
      return new Response(
        JSON.stringify([
          {
            movement: { steps: { value: 9000, goal: 8000, distanceInMeters: 7200 } },
            bmrKilocalories: 1700,
            activeKilocalories: 550,
            totalKilocalories: 2250,
            bodyBatteryChargedValue: 60,
            bodyBatteryDrainedValue: 55,
            hydrationIntakeInML: 1500,
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({
          sleepTimeSeconds: 28800,
          deepSleepSeconds: 5760,
          remSleepSeconds: 7200,
          lightSleepSeconds: 15840,
          awakeCount: 3,
          sleepStartTimestampLocal: Date.UTC(2026, 11, 12, 23, 30),
          sleepEndTimestampLocal: Date.UTC(2026, 11, 13, 7, 30),
        }),
        { status: 200 }
      );
    }
    if (u.includes("/hrv-service/hrv/")) {
      return new Response(
        JSON.stringify({
          hrvSummary: {
            lastNightAvg: 58,
            weeklyAvg: 55,
            status: "BALANCED",
            baseline: { lowUpper: 40, balancedLow: 46, balancedUpper: 63 },
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };
  const call = async () => {
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12`
      ),
      TEST_ENV
    );
    return res.json();
  };
  try {
    globalThis.fetch = mock(true);
    const d = await call();
    assert.equal(d.steps, 9000); // legacy fields intact
    assert.equal(d.calories_total, 2250);
    assert.equal(d.calories_resting, 1700);
    assert.equal(d.calories_active, 550);
    assert.equal(d.distance_m, 7200);
    assert.equal(d.step_goal, 8000);
    assert.equal(d.body_battery_charged, 60);
    assert.equal(d.body_battery_drained, 55);
    assert.equal(d.sleep_start, "2026-12-12T23:30");
    assert.equal(d.sleep_end, "2026-12-13T07:30");
    assert.equal(d.sleep_deep_pct, 20);
    assert.equal(d.sleep_rem_pct, 25);
    assert.equal(d.sleep_light_pct, 55);
    assert.equal(d.awake_count, 3);
    assert.equal(d.hrv_weekly_avg, 55);
    assert.deepEqual(d.hrv_baseline, { low: 46, high: 63 });
    assert.equal(d.water_ml, 1500);

    globalThis.fetch = mock(false);
    const e = await call();
    for (const k of [
      "calories_resting", "calories_active", "distance_m", "step_goal",
      "body_battery_charged", "body_battery_drained", "sleep_start", "sleep_end",
      "sleep_deep_pct", "sleep_rem_pct", "sleep_light_pct", "awake_count",
      "hrv_weekly_avg", "hrv_baseline",
    ]) {
      assert.equal(e[k], null, k);
    }
    assert.equal("water_ml" in e, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handles tools/call get_activity_running_dynamics (explicit and auto latest running)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/activitylist-service/activities/search/activities")) {
      return new Response(
        JSON.stringify([
          {
            activityId: 987654321,
            activityName: "Morning Tempo Run",
            activityType: { typeKey: "running" },
          },
        ]),
        { status: 200 }
      );
    }
    if (u.endsWith("/activity-service/activity/987654321")) {
      return new Response(
        JSON.stringify({
          activityId: 987654321,
          activityName: "Morning Tempo Run",
          summaryDTO: {
            startTimeLocal: "2026-12-15 06:30:00",
            averageHR: 158,
            maxHR: 176,
            averageRunCadence: 89.5, // single-foot cadence -> 179.0 spm
            groundContactTime: 242.4,
            verticalOscillation: 8.35,
            verticalRatio: 7.42,
            trainingEffect: 3.6,
            anaerobicTrainingEffect: 1.4,
            activityTrainingLoad: 128.5,
          },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith("/activity-service/activity/987654321/splits")) {
      return new Response(
        JSON.stringify({
          activityId: 987654321,
          lapDTOs: [
            {
              lapIndex: 1,
              distance: 1000,
              duration: 285.2,
              averageSpeed: 3.506,
              averageHR: 152,
              averageRunCadence: 88.5,
            },
            {
              lapIndex: 2,
              distance: 1000,
              duration: 270.0,
              averageSpeed: 3.704,
              averageHR: 164,
              averageRunCadence: 180.0, // already double-foot
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    // 1. Auto-fetch latest running activity (no activity_id)
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "get_activity_running_dynamics",
            arguments: {},
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.activity_id, 987654321);
    assert.equal(payload.avg_hr, 158);
    assert.equal(payload.max_hr, 176);
    assert.equal(payload.avg_cadence_spm, 179);
    assert.equal(payload.avg_ground_contact_time_ms, 242.4);
    assert.equal(payload.avg_vertical_oscillation_cm, 8.35);
    assert.equal(payload.avg_vertical_ratio_pct, 7.42);
    assert.equal(payload.aerobic_te, 3.6);
    assert.equal(payload.anaerobic_te, 1.4);
    assert.equal(payload.exercise_load, 128.5);
    assert.equal(payload.laps.length, 2);
    assert.deepEqual(payload.laps[0], {
      lap_index: 1,
      distance_m: 1000,
      duration_s: 285.2,
      avg_speed_mps: 3.506,
      avg_hr: 152,
      avg_cadence_spm: 177,
    });
    assert.equal(payload.laps[1].avg_cadence_spm, 180);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handles tools/call get_fitness_metrics with VO2 max and lactate threshold pace", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/metrics-service/metrics/maxmet/daily/2026-11-16/2026-12-15")) {
      return new Response(
        JSON.stringify([
          {
            generic: {
              calendarDate: "2026-12-01",
              vo2MaxPreciseValue: 54.1,
              vo2MaxValue: 54,
            },
          },
          {
            generic: {
              calendarDate: "2026-12-14",
              vo2MaxPreciseValue: 54.6,
              vo2MaxValue: 55,
            },
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/biometric-service/biometric/latestLactateThreshold")) {
      return new Response(
        JSON.stringify([
          {
            sport: "RUNNING",
            heartRate: 171,
            speed: 0.385, // 3.85 m/s -> 4'20"/km
            date: "2026-12-10T07:15:00.0",
          },
        ]),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "get_fitness_metrics",
            arguments: { target_date: "2026-12-15" },
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.target_date, "2026-12-15");
    assert.equal(payload.vo2_max, 54.6);
    assert.equal(payload.vo2_max_updated_date, "2026-12-14");
    assert.deepEqual(payload.vo2_max_trend, [
      { date: "2026-12-01", vo2_max: 54.1 },
      { date: "2026-12-14", vo2_max: 54.6 },
    ]);
    assert.equal(payload.lactate_threshold_hr, 171);
    assert.equal(payload.lactate_threshold_pace, `4'20"/km`);
    assert.equal(payload.lactate_threshold_updated_date, "2026-12-10");
    assert.equal(payload.updated_date, "2026-12-10");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handles tools/call get_activity_swimming_metrics (auto latest swim)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("activityType=swimming")) {
      return new Response(
        JSON.stringify([
          {
            activityId: 25430174717,
            activityName: "泳池游泳",
            activityType: { typeKey: "lap_swimming" },
            fastestSplit_100: 124.69,
            fastestSplit_400: 511.87,
            fastestSplit_1500: 1989.36,
          },
        ]),
        { status: 200 }
      );
    }
    if (u.endsWith("/activity-service/activity/25430174717")) {
      return new Response(
        JSON.stringify({
          activityId: 25430174717,
          activityName: "泳池游泳",
          activityTypeDTO: { typeKey: "lap_swimming" },
          summaryDTO: {
            startTimeLocal: "2026-12-18T10:42:19.0",
            distance: 1500,
            duration: 1989.357,
            movingDuration: 1989.357,
            elapsedDuration: 2077.033,
            averageSpeed: 0.754,
            maxSpeed: 0.911,
            poolLength: 25,
            numberOfActiveLengths: 60,
            totalNumberOfStrokes: 761,
            averageStrokes: 12.7,
            averageSWOLF: 46,
            averageStrokeDistance: 0,
            averageSwimCadence: 23,
            averageHR: 142,
            maxHR: 173,
            calories: 316,
            trainingEffect: 3.1,
            anaerobicTrainingEffect: 2.0,
            activityTrainingLoad: 109.4,
            trainingEffectLabel: "AEROBIC_BASE",
          },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith("/activity-service/activity/25430174717/splits")) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "get_activity_swimming_metrics", arguments: {} },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.activity_id, 25430174717);
    assert.equal(payload.distance_m, 1500);
    assert.equal(payload.pool_length_m, 25);
    assert.equal(payload.active_lengths, 60);
    assert.equal(payload.moving_duration, "33:09");
    assert.equal(payload.avg_pace_per_100m, "2:13/100m");
    assert.equal(payload.max_pace_per_100m, "1:50/100m");
    assert.equal(payload.avg_swolf, 46);
    assert.equal(payload.avg_strokes_per_length, 12.7);
    assert.equal(payload.avg_stroke_distance_m, 1.97);
    assert.equal(payload.avg_swim_cadence_spm, 23);
    assert.equal(payload.avg_hr, 142);
    assert.equal(payload.max_hr, 173);
    assert.equal(payload.aerobic_te, 3.1);
    assert.equal(payload.anaerobic_te, 2.0);
    assert.equal(payload.exercise_load, 109.4);
    assert.equal(payload.fastest_splits["100m"], "2:05");
    assert.equal(payload.fastest_splits["400m"], "8:32");
    assert.equal(payload.fastest_splits["1500m"], "33:09");

    // Passing a running activity ID should return a clear type error
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/personal-api-key/token")) {
        return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
      }
      if (u.endsWith("/activity-service/activity/999")) {
        return new Response(
          JSON.stringify({
            activityId: 999,
            activityName: "Morning Run",
            activityTypeDTO: { typeKey: "running" },
            summaryDTO: { averageSpeed: 3.5 },
          }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };
    const badReq = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "get_activity_swimming_metrics", arguments: { activity_id: "999" } },
        }),
      }
    );
    const badRes = await worker.fetch(badReq, TEST_ENV);
    const badRpc = await badRes.json();
    assert.equal(badRpc.result.isError, true);
    const badPayload = JSON.parse(badRpc.result.content[0].text);
    assert.match(badPayload.error, /not a swimming activity/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handles tools/call get_activity_cycling_metrics and rejects non-cycling", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("activityType=cycling")) {
      return new Response(
        JSON.stringify([
          {
            activityId: 24166520247,
            activityName: "埔里鎮 騎乘",
            activityType: { typeKey: "cycling" },
            maxAvgPower_1200: 162,
            maxAvgPower_3600: 153,
          },
        ]),
        { status: 200 }
      );
    }
    if (u.endsWith("/activity-service/activity/24166520247")) {
      return new Response(
        JSON.stringify({
          activityId: 24166520247,
          activityName: "埔里鎮 騎乘",
          activityTypeDTO: { typeKey: "cycling" },
          summaryDTO: {
            startTimeLocal: "2026-08-30T04:32:15.0",
            distance: 53580.56,
            duration: 20351.83,
            movingDuration: 19277,
            elapsedDuration: 20351.83,
            averageSpeed: 2.633,
            maxSpeed: 13.707,
            elevationGain: 2914.78,
            elevationLoss: 65,
            minElevation: 491.2,
            maxElevation: 3341.8,
            averagePower: 120,
            normalizedPower: 136,
            maxPower: 392,
            max20MinPower: 162.3,
            intensityFactor: 0.721,
            trainingStressScore: 293.7,
            leftBalance: 51.33,
            averageBikeCadence: 57,
            maxBikeCadence: 117,
            averageHR: 144,
            maxHR: 189,
            calories: 2874,
            trainingEffect: 5.0,
            anaerobicTrainingEffect: 2.1,
            activityTrainingLoad: 413.9,
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: { name: "get_activity_cycling_metrics", arguments: {} },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.activity_id, 24166520247);
    assert.equal(payload.distance_km, 53.58);
    assert.equal(payload.moving_duration, "5:21:17");
    assert.equal(payload.elevation_gain_m, 2915);
    assert.equal(payload.vam_m_per_h, 544);
    assert.equal(payload.avg_power_w, 120);
    assert.equal(payload.normalized_power_w, 136);
    assert.equal(payload.variability_index, 1.13);
    assert.equal(payload.intensity_factor, 0.721);
    assert.equal(payload.tss, 293.7);
    assert.equal(payload.left_balance_pct, 51.33);
    assert.equal(payload.right_balance_pct, 48.67);
    assert.equal(payload.avg_cadence_rpm, 57);
    assert.equal(payload.power_curve_w["20m"], 162);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("get_garmin_activities forwards start_date, end_date, activity_type, search, offset", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/activitylist-service/activities/search/activities")) {
      capturedUrl = u;
      return new Response(
        JSON.stringify([
          {
            activityId: 24166520247,
            activityName: "埔里鎮 騎乘",
            activityType: { typeKey: "cycling" },
            startTimeLocal: "2026-08-30 04:32:15",
            duration: 20351.8,
            distance: 53580.6,
            calories: 2874,
            averageHR: 144,
          },
        ]),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: {
            name: "get_garmin_activities",
            arguments: {
              start_date: "2026-08-30",
              end_date: "2026-08-30",
              activity_type: "cycling",
              limit: 10,
              offset: 0,
            },
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    assert.match(capturedUrl, /start=0/);
    assert.match(capturedUrl, /limit=11/); // +1 lookahead for has_more
    assert.match(capturedUrl, /startDate=2026-08-30/);
    assert.match(capturedUrl, /endDate=2026-08-30/);
    assert.match(capturedUrl, /activityType=cycling/);
    const payload = JSON.parse((await res.json()).result.content[0].text);
    assert.equal(payload.activities[0].activity_id, 24166520247);
    assert.equal(payload.count, 1);
    assert.equal(payload.has_more, false);
    assert.equal(payload.next_offset, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("get_garmin_health handles HTTP 204 / empty JSON body gracefully", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/v2/dailysummaries")) {
      return new Response(
        JSON.stringify([{ heartRate: { restingValue: 52 }, bodyBattery: { latestValue: 88 } }]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) return new Response(null, { status: 204 });
    if (u.includes("/hrv-service/hrv/")) return new Response("", { status: 200 });
    return new Response("Not Found", { status: 404 });
  };
  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 16,
          method: "tools/call",
          params: { name: "get_garmin_health", arguments: { date: "2026-12-19" } },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, undefined);
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.resting_heart_rate, 52);
    assert.equal(payload.body_battery_latest, 88);
    assert.equal(payload.sleep_hours, null);
    assert.equal(payload.hrv_last_night_avg, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("get_fitness_metrics parses training_status without deviceId, handles errors and past-date guard", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/metrics-service/metrics/maxmet/daily/")) {
      return new Response(
        JSON.stringify([{ generic: { calendarDate: "2026-12-21", vo2MaxPreciseValue: 51.4 } }]),
        { status: 200 }
      );
    }
    if (u.includes("/metrics-service/metrics/trainingstatus/aggregated/2026-12-21")) {
      return new Response(
        JSON.stringify({
          mostRecentTrainingStatus: {
            latestTrainingStatusData: {
              "3456789012": {
                deviceId: 3456789012,
                primaryTrainingDevice: true,
                calendarDate: "2026-12-21",
                sinceDate: "2026-12-18",
                trainingStatus: 4,
                trainingStatusFeedbackPhrase: "PRODUCTIVE_1",
                acuteTrainingLoadDTO: {
                  dailyTrainingLoadAcute: 512,
                  dailyTrainingLoadChronic: 460,
                  dailyAcuteChronicWorkloadRatio: 1.11,
                  acwrStatus: "OPTIMAL",
                  minTrainingLoadChronic: 368,
                  maxTrainingLoadChronic: 598,
                },
              },
            },
          },
          mostRecentTrainingLoadBalance: {
            metricsTrainingLoadBalanceDTOMap: {
              "3456789012": {
                deviceId: 3456789012,
                primaryTrainingDevice: true,
                calendarDate: "2026-12-21",
                monthlyLoadAerobicLow: 620,
                monthlyLoadAerobicLowTargetMin: 400,
                monthlyLoadAerobicLowTargetMax: 800,
                monthlyLoadAerobicHigh: 410,
                monthlyLoadAerobicHighTargetMin: 300,
                monthlyLoadAerobicHighTargetMax: 600,
                monthlyLoadAnaerobic: 95,
                monthlyLoadAnaerobicTargetMin: 50,
                monthlyLoadAnaerobicTargetMax: 200,
                trainingBalanceFeedbackPhrase: "LOAD_BALANCE_OPTIMAL",
              },
            },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/metrics-service/metrics/trainingstatus/aggregated/2026-11-01")) {
      // Simulate upstream returning today's status for a past date query
      return new Response(
        JSON.stringify({
          mostRecentTrainingStatus: {
            latestTrainingStatusData: {
              "3456789012": {
                deviceId: 3456789012,
                primaryTrainingDevice: true,
                calendarDate: "2026-12-21",
                trainingStatus: 4,
                trainingStatusFeedbackPhrase: "PRODUCTIVE_1",
              },
            },
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const call = async (date) => {
      const req = new Request(
        `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 20,
            method: "tools/call",
            params: { name: "get_fitness_metrics", arguments: { target_date: date } },
          }),
        }
      );
      const res = await worker.fetch(req, TEST_ENV);
      const rpc = await res.json();
      return rpc.result.content[0].text;
    };

    const rawText = await call("2026-12-21");
    assert.equal(rawText.includes("3456789012"), false);
    assert.equal(rawText.includes("deviceId"), false);
    const d = JSON.parse(rawText);
    assert.equal(d.vo2_max, 51.4);
    assert.equal(d.training_status.status_code, "PRODUCTIVE");
    assert.equal(d.training_status.status_label_zh, "高效訓練");
    assert.equal(d.training_status.matches_target_date, true);
    assert.equal(d.training_status.acute_load, 512);
    assert.equal(d.training_status.chronic_load, 460);
    assert.equal(d.training_status.acwr, 1.11);
    assert.deepEqual(d.training_status.optimal_load_range, { min: 368, max: 598 });
    assert.equal(d.training_status.load_focus.aerobic_low, 620);
    assert.equal(d.training_status.load_focus.aerobic_high, 410);
    assert.equal(d.training_status.load_focus.anaerobic, 95);

    // Past date guard: must NOT impersonate 2026-11-01 with 2026-12-21 status
    const past = JSON.parse(await call("2026-11-01"));
    assert.equal(past.training_status, null);
    assert.match(past.errors.training_status, /after target_date 2026-11-01/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("create_running_workout enforces HR<=155 cap for M-pace workouts", async () => {
  const callCreate = async (args) => {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "create_running_workout", arguments: args },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    assert.equal(rpc.result.isError, undefined);
    return JSON.parse(rpc.result.content[0].text);
  };

  // 1. M-pace workout with pace_per_km active step -> auto-converted to 135-155bpm HR + pace preserved in note
  const mPace = await callCreate({
    name: "週日 M速跑 16km",
    dry_run: true,
    steps: [
      { type: "warmup", duration_sec: 600, target_type: "hr_zone", target_value: "Z2" },
      { type: "active", distance_m: 16000, target_type: "pace_per_km", target_low: "4:55", target_high: "5:05" },
      { type: "cooldown", duration_sec: 600, target_type: "hr_zone", target_value: "Z1" },
    ],
  });
  assert.equal(mPace.payload.target, "HR");
  assert.match(mPace.policy_applied, /135-155 bpm/);
  assert.match(mPace.rendered_description, /M速 4:55-5:05\/km HR<=155 16km 135-155bpm HR/);

  // 2. Non-M-pace workout remains PACE
  const threshold = await callCreate({
    name: "週二 T速間歇 5x1km",
    dry_run: true,
    steps: [
      { type: "active", distance_m: 1000, target_type: "pace_per_km", target_low: "4:15", target_high: "4:25" },
    ],
  });
  assert.equal(threshold.payload.target, "PACE");
  assert.equal(threshold.policy_applied, undefined);
  assert.match(threshold.rendered_description, /1km 4:15-4:25\/km Pace/);

  // 3. Explicit target_type: "PACE" overrides M-pace auto-conversion
  const explicitPace = await callCreate({
    name: "M速跑測試",
    target_type: "PACE",
    dry_run: true,
    steps: [
      { type: "active", distance_m: 5000, target_type: "pace_per_km", target_value: "5:00" },
    ],
  });
  assert.equal(explicitPace.payload.target, "PACE");
  assert.equal(explicitPace.policy_applied, undefined);
});

