-- 002 — receiver heartbeats
-- Separate from `readings` (the wind archive) so the receiver's own liveness
-- never pollutes the season statistics. Run once in the D1 console for the
-- `oyster-wind` database, before deploying the /heartbeat handler.

CREATE TABLE heartbeats (
  received_at        TEXT PRIMARY KEY,
  last_packet_age_s  INTEGER,
  packets_since_last INTEGER,
  last_rssi          INTEGER,
  last_snr           INTEGER,
  uptime_s           INTEGER
);
