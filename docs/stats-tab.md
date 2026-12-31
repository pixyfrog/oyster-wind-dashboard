# Stats tab — kite-window hourly view

The three-tab dashboard (**Now · Stats · Data**) lives in `public/index.html`; the
`/stats` endpoint is additive and changes no existing route.

## Why

The audience is the kitesurfing community (riders, schools, hotels). They only
care about the day window 07:00–19:00, and they read the page on a phone. The
Stats tab answers two questions: *how is today building* and *what has the week
looked like* — without the night and without 10-minute noise.

## Endpoint — `GET /stats`

Optional `?tz=<seconds>` (default `25200`, i.e. UTC+7 Asia/Phnom_Penh, no DST).

```json
{
  "now": "…",
  "tz": 25200,
  "window": { "start": 7, "end": 19 },
  "today": { "day_ts": 1798218000,
             "hours": [ { "hour": 7, "avg": 34.0, "gust": 66, "n": 6 }, … ] },
  "week":  [ { "day_ts": …, "hours": [ … ], "day_avg": 39.2, "day_gust": 98, "n": 72 }, … ],
  "month": { "first_ts": …, "days": [ { "day_ts": …, "day_avg": 39.2, "lo": 24, "hi": 55, "n": 72 }, … ] }
}
```

- `hours` always spans the whole window (07…18); a quiet or future hour is
  `{ avg: null, gust: null, lull: null, n: 0 }`, so the page can draw a full axis
  and let the day fill in left to right.
- `avg` is the mean of `wind_avg`; `gust` is `MAX(wind_gust)` excluding
  `qc_gust_suspect = 1`; `lull` is `MIN(wind_lull)`; `day_avg`/`day_gust` are the
  same over the window. `month.first_ts` is local midnight of the 1st, `days` is
  every day of the current calendar month, and each day's `lo`/`hi` are the
  min/max of that day's hourly averages (the bracket on the calendar square).
- Only `(flags & 1) = 1` windows are counted (sensor faults excluded), matching
  the Archive.

## SQL notes

Local buckets are a shifted epoch. **D1 binds JS numbers as REAL**, so every
division and modulo is wrapped in `CAST(... AS INTEGER)` or the buckets come back
as raw timestamps — the trap that already bit the archive's daily buckets.

- hour of day: `CAST((CAST(received_ts + ?tz AS INTEGER) % 86400) / 3600 AS INTEGER)`
- local day:   `(CAST((received_ts + ?tz) / 86400 AS INTEGER) * 86400) - ?tz`

Three grouped queries: today-by-hour, week-by-(day,hour), and per-day totals.
The last two are shared with the month view and start at the **earlier** of the
week start and the 1st of the month (`min(weekStart, monthFirstTs)`); for the
first six days of a month the week reaches into the previous month, so bounding
them at the 1st alone would blank those rows — the new-year "days in 2026
disappeared" bug.

## Page

Three tabs — **Now · Stats · Data**. Now and Data are unchanged except the Now
sparkline, which gained a right-hand scale and unit, and the unit switch, which is
a segmented pill on the right.

Stats stacks three blocks:

- **Today** — one bar per hour (the hourly average), x-axis 07→19, future hours
  empty, current hour faded. Y gridlines sit every 5 (doubling to 10, 20… on big
  days), with the top a whole multiple of the step. A thin vertical whisker with a
  dot at each end shows the hour's lull (bottom) to peak gust (top) — a range
  indicator, not a second series.
- **Last 7 days** — a heatmap: days as rows, hours 07–18 as columns coloured by
  speed (knots, windguru-style bands), plus a day average and peak-gust column.
  A group header labels the hour columns (07:00–19:00) and the day columns.
  Scrolls sideways on a phone with a sticky date column; a legend and per-cell
  `title` keep it readable without relying on colour alone.
- **This month** — a calendar grid: one square per day, columns Mon–Sun, rows
  weeks. Each square shows `[low, high]`, the range of the day's hourly averages,
  and is coloured by the day average over the kite window.

The unit toggle (kn / m/s) re-renders Stats from cache; Stats refreshes every
60 s while visible.

## Verification

`wrangler dev` against a seeded local D1: hour buckets align to Kampot time, the
07:00 boundary, empty future hours, a single-day week, and the unit switch.
