#!/usr/bin/env python3
"""Post the Oyster Island wind summary for today to WhatsApp via WAHA.

Runs on hp-jukebox (co-located with the WAHA bridge). It fetches the public
dashboard's /stats and posts today's kite-window (07:00-19:00) summary to a
WhatsApp chat as a chart image (default), or as text with --text. It skips the
send entirely while the station is silent (the newest reading is older than
--max-age, default 3600 s), so a broken feed does not post a stale/empty day.

Defaults to Michel's own chat for testing; pass --chat-id (or set OYSTER_CHAT_ID)
to target the Cambodia Kiteboarding group.

Usage:
  report.py [--text] [--chat-id ID] [--url URL] [--max-age SECONDS] [--dry-run] [--save PATH]
"""
import argparse
import base64
import io
import json
import math
import os
import urllib.request
from datetime import datetime, timedelta, timezone

WORKER = "https://oyster-wind-dashboard.michel-dauguet.workers.dev"
WAHA = "http://localhost:3100"
SESSION = "default"
SELF = "85517666088@c.us"              # Michel (test target)
GROUP = "33651866830-1492233565@g.us"  # Cambodia Kiteboarding
KAMPOT = timezone(timedelta(hours=7))
MS_TO_KN = 1.943844
UA = "oyster-wind-report/1.0"          # Cloudflare 403s the default Python-urllib UA

FONT_REG = "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Regular.otf"
FONT_BOLD = "/usr/share/fonts/abattis-cantarell-fonts/Cantarell-Bold.otf"

SUBTITLE = "Oyster Island Station Daily Report"
LINK_LABEL = "Live Dashboard"
DEFAULT_MAX_AGE = 3600  # seconds; skip the report if the newest reading is older than this

# Windguru-style colour bands (knots), matching the dashboard.
BANDS = [(5, "#1b3a5b"), (10, "#245f9e"), (15, "#2f9e6f"), (20, "#b9c020"),
         (25, "#e08a1e"), (30, "#d23b2f"), (35, "#a02450"), (1e9, "#6b1f7a")]


def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def post_json(url, payload, headers):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, **headers}, method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, r.read().decode()


def api_key():
    try:
        with open(os.path.expanduser("~/waha/.env")) as fh:
            for line in fh:
                if line.startswith("WAHA_API_KEY="):
                    return line.split("=", 1)[1].strip().strip('"')
    except FileNotFoundError:
        pass
    raise SystemExit("WAHA_API_KEY not found in ~/waha/.env")


def kn(tenths):
    return None if tenths is None else tenths / 10 * MS_TO_KN


def _parse_iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def newest_age(url):
    """Seconds since the newest reading, from /latest (using the server's clock).

    Returns None when nothing has ever been received. Used to skip the report
    while the station is silent, rather than post a stale/empty day.
    """
    latest = get_json(url.rstrip("/") + "/latest")
    p = latest.get("latest")
    if not p or not p.get("received_at"):
        return None
    ref = _parse_iso(latest["now"]) if latest.get("now") else datetime.now(timezone.utc)
    return (ref - _parse_iso(p["received_at"])).total_seconds()


def speed_color(avg_tenths):
    k = avg_tenths / 10 * MS_TO_KN
    for hi, col in BANDS:
        if k < hi:
            return col
    return BANDS[-1][1]


def axis_scale(max_val):
    step = 5
    while math.ceil(max_val / step) > 6:
        step *= 2
    return step, max(step, math.ceil(max_val / step) * step)


def _font(path, size):
    from PIL import ImageFont
    try:
        return ImageFont.truetype(path, size)
    except Exception:
        return ImageFont.load_default()


def _fit_font(draw, text, path, max_size, max_w):
    """Largest font size (<= max_size) at which `text` fits within max_w px."""
    size = max_size
    while size > 14:
        f = _font(path, size)
        if draw.textlength(text, font=f) <= max_w:
            return f
        size -= 2
    return _font(path, 14)


def _title(day):
    return f"Cambodia Kiteboarding Wind \u2014 {day:%a %d %b %Y}"


def _link():
    return f"{LINK_LABEL}: {WORKER}"


def _hex(col):
    col = col.lstrip("#")
    return tuple(int(col[i:i + 2], 16) for i in (0, 2, 4))


def draw_chart(stats):
    """Render today's kite-window chart as a PIL image (dark, like the dashboard)."""
    from PIL import Image, ImageDraw

    day = datetime.fromtimestamp(stats["today"]["day_ts"], KAMPOT)
    hours = stats["today"]["hours"]
    have = [h for h in hours if h["avg"] is not None]

    W, H = 1080, 720
    img = Image.new("RGB", (W, H), "#0b1020")
    d = ImageDraw.Draw(img)
    f_sub = _font(FONT_REG, 26)
    f_sum = _font(FONT_BOLD, 30)
    f_ax = _font(FONT_REG, 22)

    title = _title(day)
    f_title = _fit_font(d, title, FONT_BOLD, 46, W - 120)
    ts = f_title.size
    d.text((60, 40), title, font=f_title, fill="#e8ecf5")
    d.text((62, 40 + ts + 8), SUBTITLE, font=f_sub, fill="#8a93a8")

    if not have:
        d.text((60, 40 + ts + 90), "No readings in the window yet today.", font=f_sum, fill="#8a93a8")
        return img

    avgs = [kn(h["avg"]) for h in have]
    gusts = [kn(h["gust"]) for h in have if h["gust"] is not None]
    lulls = [kn(h["lull"]) for h in have if h["lull"] is not None]
    day_avg = sum(avgs) / len(avgs)
    peak = max(gusts) if gusts else None
    lo, hi = min(avgs), max(avgs)
    summary = (f"Avg {day_avg:.0f} kn \u00b7 peak gust {peak:.0f} kn \u00b7 range {lo:.0f}\u2013{hi:.0f} kn"
               if peak is not None else f"Avg {day_avg:.0f} kn \u00b7 range {lo:.0f}\u2013{hi:.0f} kn")
    sum_y = 40 + ts + 8 + 44
    d.text((60, sum_y), summary, font=f_sum, fill="#e8ecf5")

    x0, y0, x1, y1 = 92, sum_y + 64, 1040, 636
    maxv = max(avgs + (gusts or [0]))
    step, ymax = axis_scale(maxv)

    def Y(v):
        return y1 - (v / ymax) * (y1 - y0)

    # Grid + Y labels
    for i in range(int(round(ymax / step)) + 1):
        v = i * step
        yy = Y(v)
        d.line([(x0, yy), (x1, yy)], fill="#1e2742", width=1)
        label = f"{v:.0f}"
        tw = d.textlength(label, font=f_ax)
        d.text((x0 - 12 - tw, yy - 13), label, font=f_ax, fill="#8a93a8")

    n = len(hours)
    slot = (x1 - x0) / n
    barw = slot * 0.55
    for i, h in enumerate(hours):
        cx = x0 + (i + 0.5) * slot
        if h["avg"] is not None:
            av = kn(h["avg"])
            d.rounded_rectangle([cx - barw / 2, Y(av), cx + barw / 2, Y(0)],
                                radius=6, fill=_hex(speed_color(h["avg"])))
            g = kn(h["gust"])
            lo_v = kn(h["lull"]) if h["lull"] is not None else av
            if g is not None and g > lo_v:
                d.line([(cx, Y(g)), (cx, Y(lo_v))], fill="#e8ecf5", width=4)
                d.ellipse([cx - 7, Y(g) - 7, cx + 7, Y(g) + 7], fill="#e8ecf5")
                d.ellipse([cx - 6, Y(lo_v) - 6, cx + 6, Y(lo_v) + 6], fill="#0b1020", outline="#e8ecf5", width=3)
        lab = f"{h['hour']:02d}"
        tw = d.textlength(lab, font=f_ax)
        d.text((cx - tw / 2, y1 + 14), lab, font=f_ax, fill="#8a93a8")

    d.text((60, H - 40), f"{LINK_LABEL}: oyster-wind-dashboard.michel-dauguet.workers.dev", font=f_sub, fill="#8a93a8")
    return img


def build_text(stats):
    day = datetime.fromtimestamp(stats["today"]["day_ts"], KAMPOT)
    head = f"\U0001FA81 *{_title(day)}*\n_{SUBTITLE}_"
    hours = [h for h in stats["today"]["hours"] if h["avg"] is not None]
    if not hours:
        return f"{head}\n\nNo readings in the window yet today.\n{_link()}"
    avgs = [kn(h["avg"]) for h in hours]
    gusts = [kn(h["gust"]) for h in hours if h["gust"] is not None]
    lo, hi = min(avgs), max(avgs)
    day_avg = sum(avgs) / len(avgs)
    peak = max(gusts) if gusts else None
    best = max(hours, key=lambda h: kn(h["avg"]))
    line1 = (f"Avg *{day_avg:.0f} kn* \u00b7 peak gust *{peak:.0f} kn* \u00b7 hourly-avg range {lo:.0f}\u2013{hi:.0f} kn"
             if peak is not None else f"Avg *{day_avg:.0f} kn* \u00b7 hourly-avg range {lo:.0f}\u2013{hi:.0f} kn")
    return "\n".join([
        head,
        "",
        line1,
        f"Best hour: *{best['hour']:02d}h* at {kn(best['avg']):.0f} kn",
        "",
        "Hourly avg (kn):",
        "  " + " \u00b7 ".join(f"{h['hour']:02d} {kn(h['avg']):.0f}" for h in hours),
        "",
        _link(),
    ])


def build_caption(stats):
    """Caption for the chart: branded header + the dashboard link only."""
    day = datetime.fromtimestamp(stats["today"]["day_ts"], KAMPOT)
    return f"\U0001FA81 *{_title(day)}*\n_{SUBTITLE}_\n\n{_link()}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chat-id", default=os.environ.get("OYSTER_CHAT_ID", SELF))
    ap.add_argument("--url", default=WORKER)
    ap.add_argument("--text", action="store_true", help="send the text summary instead of the chart (default: chart)")
    ap.add_argument("--max-age", type=int, default=int(os.environ.get("OYSTER_MAX_AGE", DEFAULT_MAX_AGE)),
                    help="skip sending if the newest reading is older than this many seconds")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--save", help="write the chart PNG to this path (implies building it)")
    args = ap.parse_args()

    # Skip while the station is silent: no data, or nothing fresh enough to report.
    age = newest_age(args.url)
    if age is None:
        print("skip: no readings received yet — not sending")
        return
    if age > args.max_age:
        print(f"skip: newest reading is {age / 60:.0f} min old (> {args.max_age / 60:.0f} min) — station silent, not sending")
        return

    stats = get_json(args.url.rstrip("/") + "/stats")

    if args.text and not args.save:
        text = build_text(stats)
        if args.dry_run:
            print(text)
            return
        status, body = post_json(
            f"{WAHA}/api/sendText",
            {"session": SESSION, "chatId": args.chat_id, "text": text},
            {"Content-Type": "application/json", "X-Api-Key": api_key()},
        )
        print(f"sent text to {args.chat_id}: HTTP {status} {body[:200]}")
        return

    img = draw_chart(stats)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    png = buf.getvalue()
    if args.save:
        with open(args.save, "wb") as fh:
            fh.write(png)
        print(f"saved {args.save} ({len(png)} bytes)")
    if args.dry_run:
        print(build_caption(stats))
        return
    status, body = post_json(
        f"{WAHA}/api/sendImage",
        {"session": SESSION, "chatId": args.chat_id,
         "file": {"mimetype": "image/png", "filename": "oyster-wind.png",
                  "data": base64.b64encode(png).decode()},
         "caption": build_caption(stats)},
        {"Content-Type": "application/json", "X-Api-Key": api_key()},
    )
    print(f"sent image to {args.chat_id}: HTTP {status} {body[:200]}")


if __name__ == "__main__":
    main()
