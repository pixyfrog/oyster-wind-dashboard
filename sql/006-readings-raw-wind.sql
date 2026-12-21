-- 006 — keep the raw (measured) wind values beside the scaled ones
--
-- The receiver now rescales avg/gust/lull by K_OVERRIDE / EMITTER_K before
-- posting. These columns hold the values exactly as the wire carried them (the
-- emitter's K, currently 55), beside the scaled `wind_avg`/`wind_gust`/
-- `wind_lull`, so a later recalibration can be exact rather than approximate.
--
-- With the default K_OVERRIDE = 55 the scale is 1 and the raw pair equals the
-- scaled pair; they diverge only once an override is set. Existing rows predate
-- the columns and stay NULL.
--
-- Run once in the D1 console for `oyster-wind`, BEFORE deploying the matching
-- Worker (whose INSERT names the new columns).

ALTER TABLE readings ADD COLUMN wind_avg_raw INTEGER;
ALTER TABLE readings ADD COLUMN wind_gust_raw INTEGER;
ALTER TABLE readings ADD COLUMN wind_lull_raw INTEGER;
