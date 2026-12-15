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
            window_s, n_sub, wind_avg, wind_gust, wind_lull, batt_mv, flags, rssi, snr)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(
        clean.node_id, clean.seq, clean.received_ts, clean.received_at, clean.ingested_at, clean.calib_tag,
        clean.window_s, clean.n_sub, clean.wind_avg, clean.wind_gust, clean.wind_lull, clean.batt_mv,
        clean.flags, clean.rssi, clean.snr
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
           (received_at, last_packet_age_s, packets_since_last, last_rssi, last_snr, uptime_s)
         VALUES (?,?,?,?,?,?)`
      ).bind(
        received_at,
        asIntOrNull(row.last_packet_age_s),
        asInt(row.packets_since_last, 0),
        asIntOrNull(row.last_rssi),
        asIntOrNull(row.last_snr),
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
        `SELECT received_at, last_packet_age_s, packets_since_last, last_rssi, last_snr, uptime_s
           FROM heartbeats ORDER BY received_at DESC LIMIT 1`
      )
      .first();
  } catch {
    // The heartbeats table may be missing; the reading must still render.
    heartbeat = null;
  }

  return new Response(
    JSON.stringify({
      now: new Date().toISOString(),
      latest: stored ? JSON.parse(stored) : null,
      heartbeat: heartbeat ?? null,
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
