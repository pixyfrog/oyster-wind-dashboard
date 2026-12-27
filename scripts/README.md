# scripts — daily WhatsApp wind report

`report.py` posts the day's Oyster Island wind summary to WhatsApp via **WAHA**
(the bridge on hp-jukebox). It fetches the public dashboard `/stats` and sends
today's kite-window (07:00–19:00) chart as an image, captioned with the branded
header and the dashboard link. It **skips the send** while the station is silent
(see the guard below), so a dead feed never posts a stale or empty day.

## Deploy (on hp-jukebox, where WAHA runs)

The Worker can't reach the tailnet, so the job runs beside WAHA and posts to
`localhost:3100`. hp-jukebox is already on `Asia/Phnom_Penh`, so the timer's
18:15 is 18:15 Kampot — late enough for the 18:00 window to have landed.

```sh
mkdir -p ~/oyster-wind-report
cp report.py ~/oyster-wind-report/report.py
mkdir -p ~/.config/systemd/user
cp systemd/oyster-wind-report.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now oyster-wind-report.timer
systemctl --user list-timers oyster-wind-report.timer
```

## Usage

```sh
report.py                 # send the chart (default) to the configured chat
report.py --text          # send the plain-text summary instead
report.py --chat-id ID    # override the target (default: Michel, for testing)
report.py --max-age 3600  # skip if the newest reading is older than N seconds
report.py --dry-run       # print, send nothing
report.py --save out.png  # write the chart locally
```

Defaults live at the top of the script: `WORKER`, `SELF`, `GROUP`. The timer
passes `--chat-id` explicitly, so the script's own default stays `SELF` (safe).

## Silence guard

Before building the report the script reads `/latest` and measures the age of the
newest reading (against the server's clock). If nothing has ever arrived, or the
newest reading is older than `--max-age` (default **3600 s**, override with
`OYSTER_MAX_AGE`), it logs `skip: …` and sends nothing — the report resumes by
itself once fresh data returns. A run that skips is still `status=0` (success).

Notes: the WAHA key is read from `~/waha/.env`; the chart is drawn with Pillow
(present on hp-jukebox) and Cantarell fonts; the Worker 403s the default
`Python-urllib` User-Agent, so the script sends a custom one.
