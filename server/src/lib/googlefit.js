const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FITNESS_API = "https://fitness.googleapis.com/fitness/v1";

const SCOPE = [
  "https://www.googleapis.com/auth/fitness.activity.read",
  "https://www.googleapis.com/auth/fitness.location.read"
].join(" ");

const ACTIVITY_MAP = {
  1: { vehicleType: "walk", label: "Walk", speedKmh: 4.8 },
  5: { vehicleType: "bicycle", label: "Cycle", speedKmh: 16 },
  7: { vehicleType: "walk", label: "Walk", speedKmh: 4.8 },
  8: { vehicleType: "walk", label: "Run", speedKmh: 9.7 },
  9: { vehicleType: "walk", label: "Walk", speedKmh: 4.8 },
  12: { vehicleType: "walk", label: "Stair climb", speedKmh: 3.2 },
  19: { vehicleType: "walk", label: "Walk", speedKmh: 4.8 },
  20: { vehicleType: "walk", label: "Walk", speedKmh: 4.8 },
  21: { vehicleType: "bicycle", label: "Cycle", speedKmh: 14 },
  34: { vehicleType: "walk", label: "Walk", speedKmh: 5.5 },
  35: { vehicleType: "bicycle", label: "Cycle", speedKmh: 18 },
  36: { vehicleType: "bicycle", label: "Cycle", speedKmh: 18 },
  42: { vehicleType: "bicycle", label: "Cycle", speedKmh: 18 }
};

const DEFAULT_ACTIVITY = { vehicleType: "walk", label: "Activity", speedKmh: 5 };

function getConfig() {
  const clientId = process.env.GOOGLE_FIT_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_FIT_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_FIT_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Google Fit is not configured on the server (missing GOOGLE_FIT_* env vars).");
  }
  return { clientId, clientSecret, redirectUri };
}

export function isGoogleFitConfigured() {
  return Boolean(
    process.env.GOOGLE_FIT_CLIENT_ID &&
    process.env.GOOGLE_FIT_CLIENT_SECRET &&
    process.env.GOOGLE_FIT_REDIRECT_URI
  );
}

export function buildAuthUrl(userId) {
  const { clientId, redirectUri } = getConfig();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: String(userId)
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export async function exchangeCodeForTokens(code) {
  const { clientId, clientSecret, redirectUri } = getConfig();
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code"
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const message = data.error_description ?? data.error ?? "Google OAuth token exchange failed.";
    throw new Error(message);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    scope: data.scope ?? SCOPE
  };
}

async function refreshAccessToken(refreshToken) {
  const { clientId, clientSecret } = getConfig();
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token"
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const message = data.error_description ?? data.error ?? "Google OAuth token refresh failed.";
    throw new Error(message);
  }

  return {
    ...data,
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    refreshToken: data.refresh_token ?? refreshToken
  };
}

export async function getValidAccessToken(tokens) {
  if (!tokens?.accessToken) {
    throw new Error("No Google Fit access token stored. Please reconnect.");
  }
  if (tokens.expiresAt && Date.now() < tokens.expiresAt - 60 * 1000) {
    return tokens;
  }
  if (!tokens.refreshToken) {
    throw new Error("Google Fit access expired and no refresh token is available. Please reconnect.");
  }
  return refreshAccessToken(tokens.refreshToken);
}

function toDateKey(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

async function fetchSessions(accessToken, startMs, endMs) {
  const startTime = new Date(startMs).toISOString();
  const endTime = new Date(endMs).toISOString();
  const url = `${FITNESS_API}/users/me/sessions?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}&includeDeleted=false`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  if (response.status === 401 || response.status === 403) {
    const err = new Error("Google Fit access revoked or insufficient permissions. Please reconnect.");
    err.status = response.status;
    throw err;
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message = data?.error?.message ?? `Google Fit API error (${response.status}).`;
    console.error("[Google Fit API error]", data);
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return Array.isArray(data.session) ? data.session : [];
}

async function fetchSessionDistances(accessToken, startMs, endMs) {
  const response = await fetch(`${FITNESS_API}/users/me/dataset:aggregate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      aggregateBy: [{ dataTypeName: "com.google.distance.delta" }],
      bucketBySession: { minDurationMillis: 1 },
      startTimeMillis: startMs,
      endTimeMillis: endMs
    })
  });

  if (response.status === 401 || response.status === 403) {
    const err = new Error("Google Fit distance access needs permission. Please reconnect and approve location/distance access.");
    err.status = response.status;
    throw err;
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const err = new Error(data?.error?.message ?? `Google Fit distance API error (${response.status}).`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return (data.bucket ?? []).map((bucket) => {
    const meters = (bucket.dataset ?? [])
      .flatMap((dataset) => dataset.point ?? [])
      .flatMap((point) => point.value ?? [])
      .reduce((sum, value) => sum + Number(value.fpVal ?? value.intVal ?? 0), 0);
    return {
      startMs: Number(bucket.startTimeMillis),
      endMs: Number(bucket.endTimeMillis),
      distanceKm: meters / 1000
    };
  });
}

async function fetchDailyActivitySummaries(accessToken, startMs, endMs) {
  const dayMs = 24 * 60 * 60 * 1000;
  const requestStartMs = Math.floor(startMs / dayMs) * dayMs;
  const response = await fetch(`${FITNESS_API}/users/me/dataset:aggregate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      aggregateBy: [
        { dataTypeName: "com.google.step_count.delta" },
        { dataTypeName: "com.google.heart_minutes" },
        { dataTypeName: "com.google.calories.expended" }
      ],
      bucketByTime: { durationMillis: dayMs },
      startTimeMillis: requestStartMs,
      endTimeMillis: endMs
    })
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const err = new Error(data?.error?.message ?? `Google Fit daily activity API error (${response.status}).`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return (data.bucket ?? []).map((bucket) => {
    // The aggregate API returns one dataset per aggregateBy item in request order.
    // Its derived dataSourceId can be generic, so don't infer the type from that ID.
    const [stepDataset, heartDataset, caloriesDataset] = bucket.dataset ?? [];
    const steps = (stepDataset?.point ?? []).reduce(
      (sum, point) => sum + Number(point.value?.[0]?.intVal ?? 0),
      0
    );
    const heartPoints = (heartDataset?.point ?? []).reduce(
      (sum, point) => sum + Number(point.value?.[0]?.fpVal ?? point.value?.[0]?.intVal ?? 0),
      0
    );
    const caloriesBurned = (caloriesDataset?.point ?? []).reduce(
      (sum, point) => sum + (point.value ?? []).reduce(
        (pointSum, value) => pointSum + Number(value.fpVal ?? value.intVal ?? 0),
        0
      ),
      0
    );
    return {
      startMs: Number(bucket.startTimeMillis),
      steps: Math.round(steps),
      heartPoints: Math.round(heartPoints),
      caloriesBurned: Math.round(caloriesBurned)
    };
  });
}

async function fetchDailyDistances(accessToken, startMs, endMs) {
  const dayMs = 24 * 60 * 60 * 1000;
  const requestStartMs = Math.floor(startMs / dayMs) * dayMs;
  const response = await fetch(`${FITNESS_API}/users/me/dataset:aggregate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      aggregateBy: [{ dataTypeName: "com.google.distance.delta" }],
      bucketByTime: { durationMillis: dayMs },
      startTimeMillis: requestStartMs,
      endTimeMillis: endMs
    })
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const err = new Error(data?.error?.message ?? `Google Fit daily distance API error (${response.status}).`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json().catch(() => ({}));
  return (data.bucket ?? []).map((bucket) => {
    const meters = (bucket.dataset ?? [])
      .flatMap((dataset) => dataset.point ?? [])
      .flatMap((point) => point.value ?? [])
      .reduce((sum, value) => sum + Number(value.fpVal ?? value.intVal ?? 0), 0);
    return { startMs: Number(bucket.startTimeMillis), distanceKm: meters / 1000 };
  });
}

function buildDailyStepActivities(summaries, distances = []) {
  return summaries
    .filter((summary) => summary.steps > 0)
    .map((summary) => {
      // Approximate an average adult step as 0.76 m; show the result as estimated.
      const recordedDistance = distances.find((item) => item.startMs === summary.startMs)?.distanceKm;
      const hasActualDistance = Number.isFinite(recordedDistance) && recordedDistance > 0;
      const distanceKm = hasActualDistance
        ? Number(recordedDistance.toFixed(2))
        : Number((summary.steps * 0.00076).toFixed(2));
      return {
        id: `googlefit_steps_${summary.startMs}`,
        date: toDateKey(summary.startMs),
        source: "google_fit",
        sourceLabel: "Google Fit",
        kind: "walking",
        name: `Daily steps · ${summary.steps.toLocaleString()} steps`,
        vehicleType: "walk",
        distanceKm,
        distanceUnit: "mi",
        distanceEstimated: !hasActualDistance,
        durationMin: Math.max(1, Math.round(summary.steps / 100)),
        steps: summary.steps,
        heartPoints: summary.heartPoints,
        caloriesBurned: summary.caloriesBurned,
        emoji: "🚶"
      };
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}


export async function fetchActivities(tokens, days = 14) {
  const valid = await getValidAccessToken(tokens);
  const endMs = Date.now();
  const startMs = endMs - Math.max(1, Number(days) || 1) * 24 * 60 * 60 * 1000;

  const sessions = await fetchSessions(valid.accessToken, startMs, endMs);
  let dailySummaries = [];
  let hasDailySummary = false;
  try {
    dailySummaries = await fetchDailyActivitySummaries(valid.accessToken, startMs, endMs);
    hasDailySummary = true;
  } catch (error) {
    if (sessions.length === 0) throw error;
    console.warn(`[Google Fit] Could not read daily activity totals alongside sessions (${error.message}).`);
  }

  let dailyDistances = [];
  try {
    dailyDistances = await fetchDailyDistances(valid.accessToken, startMs, endMs);
  } catch (error) {
    console.warn(`[Google Fit] Could not read daily distances; estimating from steps (${error.message}).`);
  }

  const totals = dailySummaries.reduce((sum, day) => {
    const recordedDistance = dailyDistances.find((item) => item.startMs === day.startMs)?.distanceKm;
    return {
      steps: sum.steps + day.steps,
      heartPoints: sum.heartPoints + day.heartPoints,
      caloriesBurned: sum.caloriesBurned + day.caloriesBurned,
      distanceKm: sum.distanceKm + (Number.isFinite(recordedDistance) && recordedDistance > 0
        ? recordedDistance
        : day.steps * 0.00076)
    };
  }, { steps: 0, heartPoints: 0, caloriesBurned: 0, distanceKm: 0 });
  const summary = hasDailySummary ? {
    steps: totals.steps,
    heartPoints: totals.heartPoints,
    caloriesBurned: totals.caloriesBurned,
    distanceMiles: Number((totals.distanceKm / 1.60934).toFixed(2))
  } : null;

  if (sessions.length === 0) {
    return {
      activities: buildDailyStepActivities(dailySummaries, dailyDistances),
      summary,
      refreshed: valid.accessToken !== tokens.accessToken ? valid : null
    };
  }

  let distances = [];
  try {
    distances = await fetchSessionDistances(valid.accessToken, startMs, endMs);
  } catch (error) {
    // Distance is optional: keep importing sessions and estimate distance
    // when the user has not granted location access or the endpoint fails.
    console.warn(`[Google Fit] Could not read session distances; using estimates (${error.message}).`);
  }

  const activities = sessions
    .map((session) => {
      const start = Number(session.startTimeMillis);
      const end = Number(session.endTimeMillis ?? start);
      const meta = ACTIVITY_MAP[Number(session.activityType)] ?? DEFAULT_ACTIVITY;

      const durationHours = (end - start) / 3600000;
      const sessionDistance = distances.find((distance) =>
        distance.startMs === start && distance.endMs === end
      );
      const hasActualDistance = Number.isFinite(sessionDistance?.distanceKm) && sessionDistance.distanceKm > 0;
      const distanceKm = hasActualDistance
        ? Number(sessionDistance.distanceKm.toFixed(2))
        : Number((meta.speedKmh * durationHours).toFixed(2));

      return {
        id: session.id ?? `googlefit_${start}`,
        date: toDateKey(start),
        source: "google_fit",
        sourceLabel: "Google Fit",
        kind: meta.label.toLowerCase().replace(/\s+/g, "_"),
        name: (session.name && session.name.trim() ? session.name.trim() : `${meta.label} session`),
        vehicleType: meta.vehicleType,
        distanceKm: Math.max(0, distanceKm),
        distanceEstimated: !hasActualDistance,
        durationMin: Math.max(1, Math.round((end - start) / 60000)),
        emoji: meta.vehicleType === "bicycle" ? "🚴" : "🚶"
      };
    })
    .filter((activity) => activity.durationMin >= 1)
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  return { activities, summary, refreshed: valid.accessToken !== tokens.accessToken ? valid : null };
}
