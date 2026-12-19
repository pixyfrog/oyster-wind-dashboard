-- 004 — heartbeats carry the serial link age
--
-- The serial fallback path streams an "alive" line every 60 s. The receiver
-- reports its age as `link_age_s`, so a heartbeat can separate a dead serial
-- link from a silent transmitter: a large link_age_s with no packets means the
-- cable/link is down, whereas a small link_age_s with no packets means the
-- island is not being heard. Radio mode never sends alive lines, so the column
-- stays NULL there. Run once in the D1 console for `oyster-wind`.

ALTER TABLE heartbeats ADD COLUMN link_age_s INTEGER;
