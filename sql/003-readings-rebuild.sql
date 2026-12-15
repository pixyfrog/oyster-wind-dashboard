-- 003 — rebuild `readings` with a restart-safe identity
--
-- Why: the emitter's `seq` resets to 0 on every reboot, so the old
-- `PRIMARY KEY (node_id, seq)` made a post-restart run collide with the archived
-- run and be silently dropped (INSERT OR IGNORE) until `seq` climbed past the
-- previous high-water mark. The archive now identifies a row by
-- (node_id, received_ts, seq): a retry re-posts a frozen `received_ts` and is
-- ignored, while a restart carries a fresh `received_ts` and lands.
--
-- The receiver drops the emitter's redundant second copy before spooling, so the
-- archive still holds one row per window and the cloud no longer needs to dedupe
-- copies by `seq`.
--
-- The archive held only bench rows at this point, so the table is rebuilt empty
-- rather than migrated. Run once in the D1 console for the `oyster-wind`
-- database, BEFORE deploying the matching Worker.

DROP TABLE IF EXISTS readings;

CREATE TABLE readings (
  node_id      INTEGER NOT NULL,
  seq          INTEGER NOT NULL,
  received_ts  INTEGER NOT NULL,   -- receiver UTC clock, epoch seconds (identity + queries)
  received_at  TEXT    NOT NULL,   -- the same instant, ISO-8601 (display)
  ingested_at  TEXT    NOT NULL,   -- server clock at ingest: live vs backlog drain
  calib_tag    TEXT,               -- which K produced wind_avg
  window_s     INTEGER,
  n_sub        INTEGER,
  wind_avg     INTEGER,
  wind_gust    INTEGER,
  wind_lull    INTEGER,
  batt_mv      INTEGER,
  flags        INTEGER,
  rssi         INTEGER,
  snr          INTEGER,
  PRIMARY KEY (node_id, received_ts, seq)
);

CREATE INDEX idx_readings_received_ts ON readings (received_ts);
