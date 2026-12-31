// Oyster Wind Station — cloud ingest + read API
// Bindings required: DB (D1), LATEST (KV), INGEST_TOKEN (secret)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization,content-type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/ingest" && request.method === "POST") return await ingest(request, env, cors);
    if (url.pathname === "/heartbeat" && request.method === "POST") return await heartbeat(request, env, cors);
    if (url.pathname === "/latest" && request.method === "GET") return await latest(env, cors);
    if (url.pathname === "/readings" && request.method === "GET") return await readings(url, env, cors);
    if (url.pathname === "/archive" && request.method === "GET") return await archive(url, env, cors);
    if (url.pathname === "/stats" && request.method === "GET") return await stats(url, env, cors);
    if (url.pathname === "/export" && request.method === "GET") return await exportCsv(url, env, cors);
    return json({ error: "not found" }, 404, cors);
  },
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

// Constant-time compare, so a wrong token cannot be probed byte by byte.
function authorised(request, env) {
  if (!env.INGEST_TOKEN) return false;
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : request.headers.get("x-ingest-token") || "";
  if (token.length !== env.INGEST_TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) {
    diff |= token.charCodeAt(i) ^ env.INGEST_TOKEN.charCodeAt(i);
  }
  return diff === 0;
}

function asInt(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// Nullable integer: unlike asInt, an explicit null/undefined stays null, so a
// never-heard field is stored as NULL rather than silently becoming 0.
function asIntOrNull(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

async function ingest(request, env, cors) {
  if (!authorised(request, env)) return json({ error: "unauthorised" }, 401, cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body is not valid JSON" }, 400, cors);
  }

  const incoming = Array.isArray(body) ? body : [body];
  if (incoming.length === 0 || incoming.length > 500) {
    return json({ error: "send between 1 and 500 rows" }, 400, cors);
  }

  const statements = [];
  let newest = null;

  for (const row of incoming) {
    const node_id = asInt(row.node_id);
    const seq = asInt(row.seq);
    if (node_id === null || seq === null) continue;

    // The emitter has no clock, so the receiver stamps the row. It sends both the
    // ISO string (display) and the epoch seconds (the identity key below).
    const received_at =
      typeof row.received_at === "string" && row.received_at.length >= 19
        ? row.received_at
        : new Date().toISOString();
    const received_ts =
      asInt(row.received_ts) ?? Math.floor(Date.parse(received_at) / 1000);
    // Server clock: when it runs well ahead of received_ts, the Pi was offline and
    // this is a backlog drain, which is the evidence a soak wants.
    const ingested_at = new Date().toISOString();
    const calib_tag =
      typeof row.calib_tag === "string" && row.calib_tag.length
        ? row.calib_tag
        : null;

    const clean = {
      node_id, seq, received_ts, received_at, ingested_at, calib_tag,
      window_s: asInt(row.window_s, 0),
      n_sub: asInt(row.n_sub, 0),
      wind_avg: asInt(row.wind_avg),
      wind_gust: asInt(row.wind_gust),
      wind_lull: asInt(row.wind_lull),
      wind_avg_raw: asInt(row.wind_avg_raw),
      wind_gust_raw: asInt(row.wind_gust_raw),
      wind_lull_raw: asInt(row.wind_lull_raw),
      qc_gust_suspect: row.qc_gust_suspect ? 1 : 0,
      batt_mv: asInt(row.batt_mv),
      flags: asInt(row.flags, 0),
      rssi: asInt(row.rssi),
      snr: asInt(row.snr),
    };

    // Identity is (node_id, received_ts, seq): a retry re-posts a frozen
    // received_ts and is ignored, while a restarted emitter (seq reset, fresh
    // received_ts) lands instead of being swallowed.
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO readings
           (node_id, seq, received_ts, received_at, ingested_at, calib_tag,
            window_s, n_sub, wind_avg, wind_gust, wind_lull,
            wind_avg_raw, wind_gust_raw, wind_lull_raw, qc_gust_suspect,
            batt_mv, flags, rssi, snr)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        clean.node_id, clean.seq, clean.received_ts, clean.received_at, clean.ingested_at, clean.calib_tag,
        clean.window_s, clean.n_sub, clean.wind_avg, clean.wind_gust, clean.wind_lull,
        clean.wind_avg_raw, clean.wind_gust_raw, clean.wind_lull_raw, clean.qc_gust_suspect,
        clean.batt_mv, clean.flags, clean.rssi, clean.snr
      )
    );

    if (
      !newest ||
      clean.received_ts > newest.received_ts ||
      (clean.received_ts === newest.received_ts && clean.seq > newest.seq)
    ) {
      newest = clean;
    }
  }

  if (statements.length === 0) return json({ error: "no usable rows" }, 400, cors);

  const results = await env.DB.batch(statements);
  const accepted = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);

  if (newest) await env.LATEST.put("latest", JSON.stringify(newest));

  return json({ received: incoming.length, accepted }, 200, cors);
}

async function heartbeat(request, env, cors) {
  if (!authorised(request, env)) return json({ error: "unauthorised" }, 401, cors);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body is not valid JSON" }, 400, cors);
  }

  const incoming = Array.isArray(body) ? body : [body];
  if (incoming.length === 0 || incoming.length > 500) {
    return json({ error: "send between 1 and 500 rows" }, 400, cors);
  }

  const statements = [];

  for (const row of incoming) {
    // The receiver stamps its own clock; a missing stamp falls back to now.
    const received_at =
      typeof row.received_at === "string" && row.received_at.length >= 19
        ? row.received_at
        : new Date().toISOString();

    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO heartbeats
           (received_at, last_packet_age_s, packets_since_last, last_rssi, last_snr, link_age_s, uptime_s)
         VALUES (?,?,?,?,?,?,?)`
      ).bind(
        received_at,
        asIntOrNull(row.last_packet_age_s),
        asInt(row.packets_since_last, 0),
        asIntOrNull(row.last_rssi),
        asIntOrNull(row.last_snr),
        asIntOrNull(row.link_age_s),
        asInt(row.uptime_s, 0)
      )
    );
  }

  const results = await env.DB.batch(statements);
  const accepted = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);

  return json({ received: incoming.length, accepted }, 200, cors);
}

async function latest(env, cors) {
  const stored = await env.LATEST.get("latest");

  let heartbeat = null;
  try {
    heartbeat = await env.DB
      .prepare(
        `SELECT received_at, last_packet_age_s, packets_since_last, last_rssi, last_snr, link_age_s, uptime_s
           FROM heartbeats ORDER BY received_at DESC LIMIT 1`
      )
      .first();
  } catch {
    // The heartbeats table may be missing; the reading must still render.
    heartbeat = null;
  }

  // The last 24 windows, so the "Now" tab can draw a sparkline and a trend arrow
  // without a second request. Newest first; the page reverses it for plotting.
  let recent = [];
  try {
    recent = (
      await env.DB
        .prepare(
          `SELECT received_ts, received_at, seq, wind_avg, wind_gust, wind_lull,
                  window_s, n_sub, batt_mv, flags, qc_gust_suspect, rssi, snr
             FROM readings ORDER BY received_ts DESC LIMIT 24`
        )
        .all()
    ).results;
  } catch {
    recent = [];
  }

  return new Response(
    JSON.stringify({
      now: new Date().toISOString(),
      latest: stored ? JSON.parse(stored) : null,
      heartbeat: heartbeat ?? null,
      recent,
    }),
    { headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } }
  );
}

async function readings(url, env, cors) {
  const limit = Math.min(Math.max(asInt(url.searchParams.get("limit"), 100), 1), 500);
  const { results } = await env.DB
    .prepare(`SELECT * FROM readings ORDER BY received_ts DESC, seq DESC LIMIT ?`)
    .bind(limit)
    .all();
  return json({ count: results.length, readings: results }, 200, cors);
}

// Ranges the dashboard offers. `bucket` is the series resolution in seconds:
// hourly for a day, 3-hourly for a week, daily beyond — so the chart never has
// to draw more than ~200 points.
const RANGES = {
  "24h": { seconds: 24 * 3600, bucket: 3600 },
  "7d": { seconds: 7 * 86400, bucket: 3 * 3600 },
  "30d": { seconds: 30 * 86400, bucket: 86400 },
  all: { seconds: null, bucket: 86400 },
};

// Cambodia has no DST, so a fixed +7 h is exactly Asia/Phnom_Penh.
const DEFAULT_TZ = 7 * 3600;

// Wind histogram edges, in tenths of m/s: 2-knot steps up to 10 kn, then 5-knot
// steps to 30, then a 30+ band. Finer at the low end, where light-air days live.
const HIST_EDGES = [0, 10, 21, 31, 41, 51, 77, 103, 129, 154];

// Aggregate the archive for one range. Wind statistics exclude `sensor_ok = 0`
// windows (the line was held low — a dead sensor, not calm) but they are counted
// so the page can say so; `no_pulse` (bit 3) is a genuine calm and is kept.
async function archive(url, env, cors) {
  const range = url.searchParams.get("range") || "7d";
  const r = RANGES[range];
  if (!r) return json({ error: "unknown range" }, 400, cors);

  const tzParam = url.searchParams.get("tz");
  const tz = tzParam === null ? DEFAULT_TZ : asInt(tzParam, DEFAULT_TZ);
  const now = Math.floor(Date.now() / 1000);
  const from = r.seconds === null ? 0 : now - r.seconds;
  const valid = "received_ts >= ? AND received_ts <= ? AND (flags & 1) = 1";

  const summaryRow = await env.DB
    .prepare(
      `SELECT COUNT(*) AS n, MIN(received_ts) AS first_ts, MAX(received_ts) AS last_ts,
              SUM(CASE WHEN (flags & 1) = 1 THEN 1 ELSE 0 END) AS valid_n,
              AVG(CASE WHEN (flags & 1) = 1 THEN wind_avg END) AS avg,
              MAX(CASE WHEN (flags & 1) = 1 AND COALESCE(qc_gust_suspect, 0) = 0 THEN wind_gust END) AS peak_gust,
              AVG(CASE WHEN (flags & 1) = 1 THEN wind_lull END) AS avg_lull,
              SUM(CASE WHEN (flags & 8) != 0 THEN 1 ELSE 0 END) AS calm_n,
              SUM(CASE WHEN (flags & 1) = 0 THEN 1 ELSE 0 END) AS sensor_faults,
              SUM(CASE WHEN qc_gust_suspect = 1 THEN 1 ELSE 0 END) AS flag_n
         FROM readings WHERE received_ts >= ? AND received_ts <= ?`
    )
    .bind(from, now)
    .first();

  const peak = await env.DB
    .prepare(
      // COALESCE: a NULL flag (a row written before the flag existed) is not
      // flagged, so it still counts toward the peak.
      `SELECT received_ts, wind_gust FROM readings
         WHERE ${valid} AND COALESCE(qc_gust_suspect, 0) = 0 ORDER BY wind_gust DESC LIMIT 1`
    )
    .bind(from, now)
    .first();

  const winRow = await env.DB
    .prepare(
      `SELECT window_s FROM readings WHERE received_ts >= ? AND received_ts <= ?
         ORDER BY received_ts DESC LIMIT 1`
    )
    .bind(from, now)
    .first();
  const window_s = winRow?.window_s || 600;

  // Series buckets are aligned to local time: (t + tz) floored to the bucket,
  // then shifted back, so a "day" starts at local midnight. A flagged window's
  // gust is dropped from the bucket's max (and from the daily max below), so a
  // suspect gust cannot stretch the chart's Y-axis; the average is kept, and
  // `flagged` counts the omitted windows so the page can mark the bucket.
  const series = (
    await env.DB
      .prepare(
        `SELECT (CAST((received_ts + ?) / ? AS INTEGER) * ?) - ? AS t,
                COUNT(*) AS n, AVG(wind_avg) AS avg,
                MAX(CASE WHEN qc_gust_suspect = 1 THEN NULL ELSE wind_gust END) AS gust,
                MIN(wind_lull) AS lull,
                SUM(CASE WHEN qc_gust_suspect = 1 THEN 1 ELSE 0 END) AS flagged
           FROM readings WHERE ${valid} GROUP BY t ORDER BY t`
      )
      .bind(tz, r.bucket, r.bucket, tz, from, now)
      .all()
  ).results;

  const daily = (
    await env.DB
      .prepare(
        `SELECT (CAST((received_ts + ?) / 86400 AS INTEGER) * 86400) - ? AS t,
                COUNT(*) AS n, AVG(wind_avg) AS avg,
                MAX(CASE WHEN qc_gust_suspect = 1 THEN NULL ELSE wind_gust END) AS gust,
                MIN(wind_lull) AS lull,
                SUM(CASE WHEN qc_gust_suspect = 1 THEN 1 ELSE 0 END) AS flagged
           FROM readings WHERE ${valid} GROUP BY t ORDER BY t`
      )
      .bind(tz, tz, from, now)
      .all()
  ).results;

  const dist = (
    await env.DB
      .prepare(
        `SELECT CASE
             WHEN wind_avg < 10 THEN 0 WHEN wind_avg < 21 THEN 1 WHEN wind_avg < 31 THEN 2
             WHEN wind_avg < 41 THEN 3 WHEN wind_avg < 51 THEN 4 WHEN wind_avg < 77 THEN 5
             WHEN wind_avg < 103 THEN 6 WHEN wind_avg < 129 THEN 7 WHEN wind_avg < 154 THEN 8
             ELSE 9 END AS band, COUNT(*) AS n
           FROM readings WHERE ${valid} GROUP BY band`
      )
      .bind(from, now)
      .all()
  ).results;

  const tags = (
    await env.DB
      .prepare(
        `SELECT DISTINCT calib_tag FROM readings WHERE received_ts >= ? AND received_ts <= ?`
      )
      .bind(from, now)
      .all()
  ).results
    .map((x) => x.calib_tag)
    .filter((t) => t !== null && t !== undefined);

  const recent = (
    await env.DB
      .prepare(
        `SELECT received_at, received_ts, seq, wind_avg, wind_gust, wind_lull,
                window_s, n_sub, flags, qc_gust_suspect, rssi, snr
           FROM readings WHERE received_ts >= ? AND received_ts <= ?
           ORDER BY received_ts DESC LIMIT 50`
      )
      .bind(from, now)
      .all()
  ).results;

  const counts = Array(HIST_EDGES.length).fill(0);
  for (const d of dist) counts[d.band] = d.n;

  const n = summaryRow?.n ?? 0;
  const first = summaryRow?.first_ts ?? null;
  const last = summaryRow?.last_ts ?? null;
  let coverage_pct = null;
  if (first !== null && last !== null && last > first && window_s > 0) {
    const expected = Math.floor((last - first) / window_s) + 1;
    coverage_pct = Math.round((n / expected) * 1000) / 10;
  }

  return json(
    {
      range,
      now: new Date().toISOString(),
      window_s,
      bucket: r.bucket,
      summary: {
        n,
        first_ts: first,
        last_ts: last,
        avg: summaryRow?.avg ?? null,
        peak_gust: summaryRow?.peak_gust ?? null,
        peak_gust_ts: peak?.received_ts ?? null,
        avg_lull: summaryRow?.avg_lull ?? null,
        calm_n: summaryRow?.calm_n ?? 0,
        sensor_faults: summaryRow?.sensor_faults ?? 0,
        flag_n: summaryRow?.flag_n ?? 0,
        coverage_pct,
      },
      tags,
      series,
      daily,
      distribution: { edges: HIST_EDGES, counts },
      recent,
    },
    200,
    cors
  );
}

// Kite-window statistics for the Stats tab: hourly aggregates restricted to the
// useful 07:00–19:00 local window, so the night is never shown. `today` builds up
// hour by hour; `week` is the last seven local days, each with its hourly profile
// plus a day average and a day peak gust; `month` is the current calendar month,
// one entry per day (compact). All aggregation happens in SQL, so the page never
// sees raw rows.
//
// Local time is a fixed UTC+7 (Asia/Phnom_Penh, no DST), so a bucket is just a
// shifted epoch. D1 binds JS numbers as REAL, so every division and modulo is
// wrapped in CAST(... AS INTEGER) or the buckets come back as raw timestamps —
// the same trap that bit the archive's daily buckets.
const WINDOW_START_H = 7;
const WINDOW_END_H = 18; // the 18:00–19:00 hour is the last inside the window

async function stats(url, env, cors) {
  const tzParam = url.searchParams.get("tz");
  const tz = tzParam === null ? DEFAULT_TZ : asInt(tzParam, DEFAULT_TZ);
  const now = Math.floor(Date.now() / 1000);
  const todayStart = Math.floor((now + tz) / 86400) * 86400 - tz; // local midnight, as a UTC epoch
  const weekStart = todayStart - 6 * 86400;

  // Current local calendar month, laid out as a grid on the page. Shift by tz so
  // the UTC getters read the local date.
  const localNow = new Date((now + tz) * 1000);
  const year = localNow.getUTCFullYear();
  const monthIdx = localNow.getUTCMonth();
  const monthFirstTs = Math.floor(Date.UTC(year, monthIdx, 1) / 1000) - tz; // local 1st, as a UTC epoch
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  // The week reaches back before the 1st for the first six days of a month, so the
  // shared day/hour queries must start at the earlier of the two bounds or those
  // days come back empty (the new-year "days in 2026 disappeared" bug).
  const seriesStart = Math.min(weekStart, monthFirstTs);

  const hourExpr = "CAST((CAST(received_ts + ? AS INTEGER) % 86400) / 3600 AS INTEGER)";
  const dayExpr = "(CAST((received_ts + ?) / 86400 AS INTEGER) * 86400) - ?";
  const gustExpr = "MAX(CASE WHEN COALESCE(qc_gust_suspect,0)=0 THEN wind_gust END)";
  const lullExpr = "MIN(wind_lull)";
  const inWindow = `${hourExpr} BETWEEN ${WINDOW_START_H} AND ${WINDOW_END_H}`;
  const valid = "(flags & 1) = 1";

  const todayRows = (
    await env.DB.prepare(
      `SELECT ${hourExpr} AS hour, AVG(wind_avg) AS avg, ${gustExpr} AS gust, ${lullExpr} AS lull, COUNT(*) AS n
         FROM readings
        WHERE ${valid} AND received_ts >= ? AND received_ts <= ? AND ${inWindow}
        GROUP BY hour ORDER BY hour`
    )
      .bind(tz, todayStart, now, tz)
      .all()
  ).results;

  // Hourly profile from the week start (which can precede the 1st): the week reads
  // the last seven days from it, and each calendar day's range is the min/max of
  // its hourly averages.
  const hourRows = (
    await env.DB.prepare(
      `SELECT ${dayExpr} AS day, ${hourExpr} AS hour,
              AVG(wind_avg) AS avg, ${gustExpr} AS gust, ${lullExpr} AS lull, COUNT(*) AS n
         FROM readings
        WHERE ${valid} AND received_ts >= ? AND received_ts <= ? AND ${inWindow}
        GROUP BY day, hour ORDER BY day, hour`
    )
      .bind(tz, tz, tz, seriesStart, now, tz)
      .all()
  ).results;

  // Per-day totals from the week start; the week's day averages are read from
  // this same result.
  const dayRows = (
    await env.DB.prepare(
      `SELECT ${dayExpr} AS day, AVG(wind_avg) AS day_avg, ${gustExpr} AS day_gust, COUNT(*) AS n
         FROM readings
        WHERE ${valid} AND received_ts >= ? AND received_ts <= ? AND ${inWindow}
        GROUP BY day ORDER BY day`
    )
      .bind(tz, tz, seriesStart, now, tz)
      .all()
  ).results;

  // Every hour in the window is present in the series, empty ones as null, so the
  // page can draw a full 07:00–19:00 axis and let the day fill in left to right.
  const fillHours = (rows) => {
    const byHour = new Map(rows.map((r) => [r.hour, r]));
    const out = [];
    for (let h = WINDOW_START_H; h <= WINDOW_END_H; h++) {
      const r = byHour.get(h);
      out.push(r ? { hour: h, avg: r.avg, gust: r.gust, lull: r.lull, n: r.n } : { hour: h, avg: null, gust: null, lull: null, n: 0 });
    }
    return out;
  };

  const cellsByDay = new Map();
  for (const r of hourRows) {
    if (!cellsByDay.has(r.day)) cellsByDay.set(r.day, []);
    cellsByDay.get(r.day).push(r);
  }
  const dayByDay = new Map(dayRows.map((r) => [r.day, r]));

  const week = [];
  for (let d = 0; d < 7; d++) {
    const day_ts = weekStart + d * 86400;
    const dr = dayByDay.get(day_ts);
    week.push({
      day_ts,
      hours: fillHours(cellsByDay.get(day_ts) || []),
      day_avg: dr?.day_avg ?? null,
      day_gust: dr?.day_gust ?? null,
      n: dr?.n ?? 0,
    });
  }

  // Each calendar day carries the range of its hourly averages (`lo`..`hi`) for
  // the bracket, beside the day average that colours the square.
  const month = [];
  for (let d = 0; d < daysInMonth; d++) {
    const day_ts = monthFirstTs + d * 86400;
    const dr = dayByDay.get(day_ts);
    const avgs = (cellsByDay.get(day_ts) || []).map((c) => c.avg).filter((x) => x != null);
    month.push({
      day_ts,
      day_avg: dr?.day_avg ?? null,
      lo: avgs.length ? Math.min(...avgs) : null,
      hi: avgs.length ? Math.max(...avgs) : null,
      n: dr?.n ?? 0,
    });
  }

  return json(
    {
      range: "stats",
      now: new Date().toISOString(),
      tz,
      window: { start: WINDOW_START_H, end: WINDOW_END_H + 1 }, // end is exclusive (19:00)
      today: { day_ts: todayStart, hours: fillHours(todayRows) },
      week,
      month: { first_ts: monthFirstTs, days: month },
    },
    200,
    cors
  );
}

// Raw rows for one range as CSV, for the host. Speeds are emitted in m/s (the
// stored unit is tenths of m/s); the top band is capped so a season stays small.
async function exportCsv(url, env, cors) {
  const range = url.searchParams.get("range") || "all";
  const r = RANGES[range];
  if (!r) return json({ error: "unknown range" }, 400, cors);

  const now = Math.floor(Date.now() / 1000);
  const from = r.seconds === null ? 0 : now - r.seconds;

  const { results } = await env.DB
    .prepare(
      `SELECT received_at, received_ts, seq, wind_avg, wind_gust, wind_lull,
              wind_avg_raw, wind_gust_raw, wind_lull_raw,
              window_s, n_sub, flags, rssi, snr, calib_tag
         FROM readings WHERE received_ts >= ? AND received_ts <= ?
         ORDER BY received_ts ASC LIMIT 50000`
    )
    .bind(from, now)
    .all();

  const cols = [
    "received_at", "received_ts", "seq",
    "wind_avg_ms", "wind_gust_ms", "wind_lull_ms",
    "wind_avg_raw_ms", "wind_gust_raw_ms", "wind_lull_raw_ms",
    "window_s", "n_sub", "flags", "rssi", "snr", "calib_tag",
  ];
  const rows = results.map((x) => [
    x.received_at, x.received_ts, x.seq,
    x.wind_avg == null ? "" : (x.wind_avg / 10).toFixed(1),
    x.wind_gust == null ? "" : (x.wind_gust / 10).toFixed(1),
    x.wind_lull == null ? "" : (x.wind_lull / 10).toFixed(1),
    x.wind_avg_raw == null ? "" : (x.wind_avg_raw / 10).toFixed(1),
    x.wind_gust_raw == null ? "" : (x.wind_gust_raw / 10).toFixed(1),
    x.wind_lull_raw == null ? "" : (x.wind_lull_raw / 10).toFixed(1),
    x.window_s, x.n_sub, x.flags, x.rssi, x.snr, x.calib_tag,
  ]);
  const csv = [cols, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";

  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="oyster-wind-${range}.csv"`,
      ...cors,
    },
  });
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
