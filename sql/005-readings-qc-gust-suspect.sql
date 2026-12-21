-- 005 — flag suspected gust artefacts on a reading
--
-- In very light wind the anemometer's pulse line chatters at the rotor's
-- switching point; the chatter is counted as pulses and inflates the gust. The
-- receiver computes `qc_gust_suspect` per window (lull below LULL_MAX and gust
-- above GUST_FACTOR_MAX x average, or a zero average with a non-zero gust) and
-- posts it beside the measured values.
--
-- The flag never changes a stored value: the archive keeps the truth and the flag
-- carries the interpretation. The dashboard uses it to omit a suspect gust point
-- from the chart's Y-axis and to mark the window.
--
-- Run once in the D1 console for the `oyster-wind` database, BEFORE deploying the
-- matching Worker (whose INSERT names the new column).

ALTER TABLE readings ADD COLUMN qc_gust_suspect INTEGER;
