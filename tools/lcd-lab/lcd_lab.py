#!/usr/bin/env python3
"""lcd-lab: show Pistomp-Mobile screen packs on the pi-Stomp LCD, and measure
what animating them costs (CPU, JACK DSP load, xruns, input noise).

    ./lcdlab show [pack]          # live on the LCD until Ctrl-C
    ./lcdlab bench                # run the standard scenarios, print a report
    ./lcdlab bench --no-lcd       # render-only (no LCD, pi-Stomp UI untouched)

While the LCD is in use, pi-Stomp's own UI service is stopped (audio keeps
running; footswitches/encoders pause) and it is restarted on exit.
See README.md.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

os.environ.setdefault("SDL_VIDEODRIVER", "dummy")
os.environ.setdefault("SDL_AUDIODRIVER", "dummy")  # never let SDL touch the sound card
os.environ.setdefault("PYGAME_HIDE_SUPPORT_PROMPT", "1")

import pygame  # noqa: E402

from screenpack_pygame import ScreenRenderer, init_fonts, simulated_audio  # noqa: E402

SERVICE = "mod-ala-pi-stomp"
PI_STOMP_DIRS = ["/opt/pistomp/pi-stomp", "/home/pistomp/pi-stomp"]
PACK_DIRS = [
    "/home/pistomp/data/screens/packs",
    "/opt/pistomp-mobile/screens-builtin",
    os.path.join(HERE, "..", "..", "src", "screens", "builtin"),
]
ASSIGNMENTS = "/home/pistomp/data/screens/assignments.json"
MOD = "http://127.0.0.1"
PEAKS = "http://127.0.0.1:8766/peaks"
DEMO_DATA = {
    "pedalboard": "Grungy",
    "snapshot": "Default",
    "footswitches": [{"name": "Drive", "on": True}, {"name": "Delay", "on": False}, {"name": "Reverb", "on": True}],
}
CLK_TCK = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100


# ── helpers ─────────────────────────────────────────────────────────────────


def log(msg: str) -> None:
    print(msg, flush=True)


def load_pack(ref: str) -> dict:
    if os.path.isfile(ref):
        with open(ref, encoding="utf-8") as f:
            return json.load(f)
    for d in PACK_DIRS:
        p = os.path.join(d, f"{ref}.pspack.json")
        if os.path.isfile(p):
            with open(p, encoding="utf-8") as f:
                return json.load(f)
    raise SystemExit(f"Screen pack '{ref}' not found (looked in {', '.join(PACK_DIRS)})")


def http_json(url: str, timeout: float = 0.5):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
        try:
            return json.loads(body)
        except ValueError:
            return body.strip()
    except Exception:
        return None


def pi_model() -> str:
    try:
        with open("/proc/device-tree/model", encoding="utf-8", errors="replace") as f:
            return f.read().strip("\x00\n ")
    except OSError:
        return "unknown"


def cpu_temp() -> float | None:
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            return round(int(f.read()) / 1000, 1)
    except OSError:
        return None


def throttled() -> str | None:
    try:
        out = subprocess.run(["vcgencmd", "get_throttled"], capture_output=True, text=True, timeout=2).stdout
        return out.strip().split("=")[-1] or None
    except Exception:
        return None


def pids_by_name(names: tuple[str, ...]) -> dict[str, int]:
    found: dict[str, int] = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/comm") as f:
                comm = f.read().strip()
        except OSError:
            continue
        if comm in names and comm not in found:
            found[comm] = int(entry)
    return found


def proc_jiffies(pid: int) -> int | None:
    try:
        with open(f"/proc/{pid}/stat") as f:
            parts = f.read().rsplit(")", 1)[1].split()
        return int(parts[11]) + int(parts[12])  # utime + stime
    except (OSError, IndexError, ValueError):
        return None


def system_jiffies() -> tuple[int, int]:
    with open("/proc/stat") as f:
        vals = [int(v) for v in f.readline().split()[1:]]
    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
    return sum(vals), idle


class CpuSampler:
    """CPU % (of one core) for this process, mod-host and jackd, plus total system %."""

    WATCH = ("mod-host", "jackd", "mod-ui")

    def __init__(self) -> None:
        self.pids = {"lcd-lab": os.getpid(), **pids_by_name(self.WATCH)}
        self.t0 = time.monotonic()
        self.j0 = {k: proc_jiffies(p) for k, p in self.pids.items()}
        self.s0 = system_jiffies()

    def result(self) -> dict:
        dt = max(1e-6, time.monotonic() - self.t0)
        out = {}
        for k, p in self.pids.items():
            j1 = proc_jiffies(p)
            if j1 is None or self.j0.get(k) is None:
                continue
            out[f"cpu_{k}"] = round((j1 - self.j0[k]) / CLK_TCK / dt * 100, 1)
        tot1, idle1 = system_jiffies()
        dtot, didle = tot1 - self.s0[0], idle1 - self.s0[1]
        out["cpu_system"] = round((1 - didle / dtot) * 100, 1) if dtot else None
        return out


def pct(values: list[float], q: float) -> float | None:
    if not values:
        return None
    v = sorted(values)
    return round(v[min(len(v) - 1, int(len(v) * q))], 2)


# ── pi-Stomp service + LCD ──────────────────────────────────────────────────


class PiStompUi:
    """Stops pi-Stomp's UI service while we own the LCD; always restarts it."""

    def __init__(self) -> None:
        self.stopped = False

    def stop(self) -> None:
        log(f"Pausing pi-Stomp's UI ({SERVICE}) — audio keeps running, footswitches pause.")
        r = subprocess.run(["sudo", "-n", "systemctl", "stop", SERVICE], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit(f"Couldn't stop {SERVICE}: {r.stderr.strip() or r.stdout.strip()}")
        self.stopped = True
        time.sleep(1.0)

    def start(self) -> None:
        if not self.stopped:
            return
        log(f"Restarting pi-Stomp's UI ({SERVICE})…")
        subprocess.run(["sudo", "-n", "systemctl", "start", SERVICE], capture_output=True, text=True)
        self.stopped = False


def open_lcd(flip: bool | None, spi_mhz: float | None):
    home = next((d for d in PI_STOMP_DIRS if os.path.isdir(d)), None)
    if home is None:
        raise SystemExit("pi-stomp not found — run this on the Pi (or use --no-lcd)")
    sys.path.insert(0, home)
    import board  # type: ignore
    import digitalio  # type: ignore
    from uilib.box import Box  # type: ignore
    from uilib.lcd_ili9341 import LcdIli9341  # type: ignore

    model = pi_model()
    pi5 = "Raspberry Pi 5" in model
    # Same settings pi-stomp uses: Pi 5 (tre) 50 MHz unflipped, others 66.67 MHz flipped.
    use_flip = (not pi5) if flip is None else flip
    hz = spi_mhz * 1e6 if spi_mhz else (50_000_000 if pi5 else 66_666_667)
    disp = LcdIli9341(board.SPI(), digitalio.DigitalInOut(board.CE0), digitalio.DigitalInOut(board.D6), None, hz, use_flip)
    log(f"LCD: {model}, SPI {disp.baudrate / 1e6:.2f} MHz, flip={use_flip}")
    return disp, Box


# ── live data for `show` ────────────────────────────────────────────────────


class LiveData:
    def __init__(self) -> None:
        self.data = dict(DEMO_DATA)
        self.last_poll = 0.0
        self.slow = 0.0

    def refresh(self) -> dict:
        now = time.monotonic()
        if now - self.last_poll < 2.0:
            return self.data
        self.last_poll = now
        bundle = http_json(f"{MOD}/pedalboard/current")
        if isinstance(bundle, str) and bundle.startswith("/"):
            title = os.path.basename(bundle.rstrip("/")).replace(".pedalboard", "")
            info = http_json(f"{MOD}/pedalboard/info/?bundlepath={urllib.parse.quote(bundle)}", 1.5)
            fs = []
            if isinstance(info, dict):
                title = info.get("title") or title
                for p in (info.get("plugins") or [])[:3]:
                    fs.append({"name": str(p.get("instance", "?")).split("/")[-1], "on": not p.get("bypassed", False)})
            self.data = {"pedalboard": title, "snapshot": "", "footswitches": fs or DEMO_DATA["footswitches"], "bundle": bundle}
        return self.data

    def audio(self, dt: float) -> dict:
        p = http_json(PEAKS, 0.2)
        if not isinstance(p, dict):
            return {"in": 0.0, "out": 0.0, "onset": 0.0}
        lin = max(p.get("inL", 0), p.get("inR", 0))
        lout = max(p.get("outL", 0), p.get("outR", 0))
        self.slow += (lin - self.slow) * min(1.0, dt * 6)
        return {"in": lin, "out": lout, "onset": max(0.0, min(1.0, (lin - self.slow) * 4))}


def pick_pack_for_current_board(data: dict) -> str:
    try:
        with open(ASSIGNMENTS, encoding="utf-8") as f:
            a = json.load(f)
    except (OSError, ValueError):
        a = {}
    return (a.get("pedalboards") or {}).get(data.get("bundle", ""), None) or a.get("default") or "chrono-core"


# ── frame loop ──────────────────────────────────────────────────────────────


def run_frames(renderer, seconds, fps, push, audio_fn, data_fn, static=False):
    """Render (and push) frames for `seconds`, or until Ctrl-C. Returns timings."""
    render_ms, push_ms, px = [], [], []
    frames = 0
    period = 1.0 / fps if fps else 0.1
    t_start = time.monotonic()
    next_t = last = t_start
    last_data = None
    try:
        while True:
            now = time.monotonic()
            if now - t_start >= seconds:
                break
            data = data_fn()
            if static and frames > 0 and repr(data) == last_data:
                # Static screen: only redraw when the pedalboard/snapshot/footswitches change.
                time.sleep(max(0.0, min(0.2, seconds - (now - t_start))))
                continue
            last_data = repr(data)
            t, dt, last = now - t_start, now - last, now
            if static:
                t, audio = 0.0, {"in": 0.0, "out": 0.0, "onset": 0.0}
            else:
                audio = audio_fn(t, dt)
            st = renderer.frame({"t": t, "audio": audio, "data": data})
            render_ms.append(st.render_ms)
            px.append(st.dirty_px)
            if push is not None:
                p0 = time.perf_counter()
                for r in st.dirty:
                    push(r)
                push_ms.append((time.perf_counter() - p0) * 1000)
            frames += 1
            next_t += period
            sleep = next_t - time.monotonic()
            if sleep > 0:
                time.sleep(sleep)
            else:
                next_t = time.monotonic()  # running late: don't try to catch up
    except KeyboardInterrupt:
        pass  # Ctrl-C ends the run; still report what was measured
    elapsed = time.monotonic() - t_start
    return {"frames": frames, "fps_actual": round(frames / elapsed, 1) if elapsed else 0, "render_ms": render_ms, "push_ms": push_ms, "px": px}


# ── commands ────────────────────────────────────────────────────────────────


def cmd_show(args) -> None:
    init_fonts()
    ui = PiStompUi()
    live = LiveData()
    data = live.refresh()
    pack = load_pack(args.pack or pick_pack_for_current_board(data))
    fps = args.fps or min(30, max(5, pack.get("fps", 15)))
    # Packs are static unless they say "motion": "animated" (or you force it).
    static = args.static or (pack.get("motion") != "animated" and not args.animate and args.fps is None)
    renderer = ScreenRenderer(pack, dirty=not args.full)
    try:
        ui.stop()
        disp, Box = open_lcd(args.flip, args.spi_mhz)

        def push(r):
            disp.update(renderer.surface, Box.xywh(r.x, r.y, r.w, r.h))

        def audio_fn(t, dt):
            return simulated_audio(t) if args.audio == "sim" else live.audio(dt)

        mode = "static (redrawn only when the board/snapshot changes)" if static else f"{fps} fps"
        log(f"Showing '{pack['name']}' — {mode}, {'simulated' if args.audio == 'sim' else 'live'} audio. Ctrl-C to stop.")
        res = run_frames(renderer, args.seconds or 1e9, fps, push, audio_fn, live.refresh, static=static)
        log(
            f"\n{res['frames']} frames, {res['fps_actual']} fps actual, render p50/p95 "
            f"{pct(res['render_ms'], .5)}/{pct(res['render_ms'], .95)} ms, SPI p50/p95 "
            f"{pct(res['push_ms'], .5)}/{pct(res['push_ms'], .95)} ms, "
            f"{int(statistics.mean(res['px'])) if res['px'] else 0} px/frame"
        )
    except KeyboardInterrupt:
        log("\nStopped.")
    finally:
        ui.start()


SCENARIOS = [
    # name, pack, mode, fps
    # mode: pistomp (their UI, we only measure) | none (UI paused, LCD idle) | static (one frame)
    #       dirty (push changed regions) | full (push whole frames) | offscreen[-full] (render, no SPI)
    ("pi-Stomp UI (baseline)", None, "pistomp", 0),
    ("LCD idle, UI paused", None, "none", 0),
    ("Chrono Core, static", "chrono-core", "static", 0),
    ("Big Board 12 fps", "big-board", "dirty", 12),
    ("Chrono Core 10 fps", "chrono-core", "dirty", 10),
    ("Chrono Core 20 fps", "chrono-core", "dirty", 20),
    ("Chrono Core 30 fps", "chrono-core", "dirty", 30),
    ("Chrono Core 20 fps, full frames", "chrono-core", "full", 20),
    ("Chrono Core 30 fps, no SPI (CPU only)", "chrono-core", "offscreen", 30),
]


def start_monitor(seconds: float):
    fd, path = tempfile.mkstemp(prefix="lcd-lab-mon-", suffix=".json")
    os.close(fd)
    proc = subprocess.Popen(
        [sys.executable, os.path.join(HERE, "jack_monitor.py"), str(seconds), path],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    return proc, path


def finish_monitor(proc, path) -> dict:
    try:
        _, err = proc.communicate(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()
        return {"available": False, "error": "monitor timed out"}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        data = {"available": False, "error": (err or "no monitor output").strip()[-200:]}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    return data


def cmd_bench(args) -> None:
    init_fonts()
    ui = PiStompUi()
    secs = args.seconds or (8 if args.quick else 15)
    scenarios = list(SCENARIOS)
    if args.pack:
        user = load_pack(args.pack)
        for f in (10, 20, 30):
            scenarios.append((f"{user['name']} {f} fps", args.pack, "dirty", f))
    if args.no_lcd:
        # Render-only: same animated scenarios, nothing pushed, pi-Stomp UI left running.
        scenarios = [scenarios[0]] + [
            (f"{n} (no LCD)" if m != "offscreen" else n, p, "offscreen-full" if m == "full" else "offscreen", f)
            for n, p, m, f in scenarios[1:]
            if m in ("dirty", "full", "offscreen")
        ]

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir = os.path.expanduser(os.path.join(args.out, stamp))
    os.makedirs(out_dir, exist_ok=True)
    log(f"lcd-lab bench — {len(scenarios)} scenarios × {secs}s on {pi_model()}")
    log(f"Results → {out_dir}")
    if not args.no_lcd:
        log("For the noise columns: unplug the guitar (or turn it to 0) and keep the input gain where you play.")

    disp = Box = None
    rows = []
    try:
        for i, (name, pack_ref, mode, fps) in enumerate(scenarios, 1):
            if mode != "pistomp" and not args.no_lcd and not ui.stopped:
                ui.stop()
                disp, Box = open_lcd(args.flip, args.spi_mhz)
            log(f"[{i}/{len(scenarios)}] {name} …")
            mon, mon_path = start_monitor(secs)
            time.sleep(0.3)
            cpu = CpuSampler()
            temp0 = cpu_temp()
            timing = {"frames": 0, "fps_actual": None, "render_ms": [], "push_ms": [], "px": []}
            if mode in ("pistomp", "none"):
                time.sleep(secs)
            else:
                renderer = ScreenRenderer(load_pack(pack_ref), dirty=mode not in ("full", "offscreen-full"))
                push = None
                if mode in ("static", "dirty", "full") and disp is not None:
                    surf = renderer.surface

                    def push(r, surf=surf):
                        disp.update(surf, Box.xywh(r.x, r.y, r.w, r.h))

                timing = run_frames(
                    renderer, secs, fps or 1, push, lambda t, dt: simulated_audio(t), lambda: DEMO_DATA, static=(mode == "static")
                )
            usage = cpu.result()
            audio = finish_monitor(mon, mon_path)
            row = {
                "scenario": name,
                "mode": mode,
                "fps_target": fps or None,
                "fps_actual": timing["fps_actual"] if mode not in ("pistomp", "none") else None,
                "render_ms_p50": pct(timing["render_ms"], 0.5),
                "render_ms_p95": pct(timing["render_ms"], 0.95),
                "spi_ms_p50": pct(timing["push_ms"], 0.5),
                "spi_ms_p95": pct(timing["push_ms"], 0.95),
                "px_per_frame": int(statistics.mean(timing["px"])) if timing["px"] else None,
                **usage,
                "dsp_load_avg": audio.get("dsp_load_avg"),
                "dsp_load_max": audio.get("dsp_load_max"),
                "xruns": audio.get("xruns"),
                "temp_c": cpu_temp() or temp0,
            }
            for label, a in (audio.get("inputs") or {}).items():  # in1, in2, out1, out2
                row[f"{label}_rms_dbfs"] = a.get("rms_dbfs")
                row[f"{label}_peak_dbfs"] = a.get("peak_dbfs")
                row[f"{label}_tones"] = ", ".join(f"{t['hz']:.0f} Hz {t['dbfs']}" for t in a.get("tones", [])[:3])
            if not audio.get("available"):
                row["audio_note"] = audio.get("error")
            rows.append(row)
            log("    " + summarise_row(row))
    except KeyboardInterrupt:
        log("\nInterrupted — writing what we have.")
    finally:
        ui.start()

    write_reports(rows, out_dir, args, secs)


def summarise_row(r: dict) -> str:
    bits = []
    if r.get("fps_actual") is not None:
        bits.append(f"{r['fps_actual']} fps")
    if r.get("render_ms_p50") is not None:
        bits.append(f"render {r['render_ms_p50']} ms")
    if r.get("spi_ms_p50") is not None:
        bits.append(f"SPI {r['spi_ms_p50']} ms")
    if r.get("cpu_lcd-lab") is not None:
        bits.append(f"lab CPU {r['cpu_lcd-lab']}%")
    if r.get("dsp_load_avg") is not None:
        bits.append(f"DSP {r['dsp_load_avg']}/{r['dsp_load_max']}%")
    if r.get("xruns") is not None:
        bits.append(f"xruns {r['xruns']}")
    if r.get("in1_rms_dbfs") is not None:
        bits.append(f"in noise {r['in1_rms_dbfs']}/{r.get('in2_rms_dbfs')} dBFS")
    if r.get("out1_rms_dbfs") is not None:
        bits.append(f"out noise {r['out1_rms_dbfs']}/{r.get('out2_rms_dbfs')} dBFS")
    return ", ".join(bits) or (r.get("audio_note") or "")


def write_reports(rows: list[dict], out_dir: str, args, secs: float) -> None:
    if not rows:
        log("No results.")
        return
    keys: list[str] = []
    for r in rows:
        for k in r:
            if k not in keys:
                keys.append(k)
    with open(os.path.join(out_dir, "results.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=keys)
        w.writeheader()
        w.writerows(rows)
    meta = {"model": pi_model(), "seconds": secs, "throttled": throttled(), "args": vars(args)}
    with open(os.path.join(out_dir, "results.json"), "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "rows": rows}, f, indent=2, default=str)

    ref = next((r for r in rows if r["mode"] == "none"), None) or next((r for r in rows if r["mode"] == "pistomp"), None)

    def delta(r, k):
        if not ref or r.get(k) is None or ref.get(k) is None:
            return ""
        d = r[k] - ref[k]
        return f" ({d:+.1f})" if abs(d) >= 0.05 else ""

    def cell(v):
        return "—" if v is None or v == "" else str(v)

    lines = [
        f"# lcd-lab results — {meta['model']}",
        "",
        f"{len(rows)} scenarios × {secs}s. Throttled flags: {meta['throttled'] or 'n/a'}. "
        f"Noise Δ is vs “{ref['scenario']}”." if ref else "",
        "",
        "| Scenario | fps | render ms p50/p95 | SPI ms p50/p95 | px/frame | lab CPU % | mod-host CPU % | system CPU % | DSP load avg/max % | xruns | input noise L / R dBFS | output noise L / R dBFS | strongest tones (out 1) |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        fps = f"{r['fps_actual']}/{r['fps_target']}" if r.get("fps_target") else ("1 frame" if r["mode"] == "static" else "—")
        def noise(prefix):
            if r.get(f"{prefix}1_rms_dbfs") is None:
                return "—"
            return (
                f"{cell(r.get(f'{prefix}1_rms_dbfs'))}{delta(r, f'{prefix}1_rms_dbfs')} / "
                f"{cell(r.get(f'{prefix}2_rms_dbfs'))}{delta(r, f'{prefix}2_rms_dbfs')}"
            )

        lines.append(
            "| "
            + " | ".join(
                [
                    r["scenario"],
                    fps,
                    f"{cell(r.get('render_ms_p50'))}/{cell(r.get('render_ms_p95'))}",
                    f"{cell(r.get('spi_ms_p50'))}/{cell(r.get('spi_ms_p95'))}",
                    cell(r.get("px_per_frame")),
                    cell(r.get("cpu_lcd-lab")),
                    cell(r.get("cpu_mod-host")),
                    cell(r.get("cpu_system")),
                    f"{cell(r.get('dsp_load_avg'))}/{cell(r.get('dsp_load_max'))}",
                    cell(r.get("xruns")),
                    noise("in"),
                    noise("out"),
                    cell(r.get("out1_tones") or r.get("in1_tones")),
                ]
            )
            + " |"
        )
    notes = sorted({r["audio_note"] for r in rows if r.get("audio_note")})
    if notes:
        lines += ["", "Audio measurements unavailable: " + "; ".join(notes)]
    text = "\n".join(lines) + "\n"
    with open(os.path.join(out_dir, "summary.md"), "w", encoding="utf-8") as f:
        f.write(text)
    log("\n" + text)
    log(f"Saved: {out_dir}/summary.md, results.csv, results.json")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--flip", dest="flip", action="store_true", default=None, help="rotate 180° (if the image is upside down)")
        p.add_argument("--no-flip", dest="flip", action="store_false")
        p.add_argument("--spi-mhz", type=float, default=None, help="override SPI clock (default: what pi-stomp uses)")
        p.add_argument("--seconds", type=float, default=None)

    s = sub.add_parser("show", help="show a screen pack live on the LCD")
    s.add_argument("pack", nargs="?", help="pack id or .pspack.json path (default: this pedalboard's screen)")
    s.add_argument("--fps", type=int, default=None)
    s.add_argument("--audio", choices=["live", "sim"], default="live")
    s.add_argument("--full", action="store_true", help="push full frames instead of changed regions")
    s.add_argument("--static", action="store_true", help="draw once; redraw only when the board/snapshot changes")
    s.add_argument("--animate", action="store_true", help="animate a static pack anyway (at its fps or --fps)")
    common(s)
    s.set_defaults(func=cmd_show)

    b = sub.add_parser("bench", help="measure animation cost")
    b.add_argument("--pack", default=None, help="also bench this pack at 10/20/30 fps")
    b.add_argument("--quick", action="store_true", help="8 s per scenario instead of 15")
    b.add_argument("--no-lcd", action="store_true", help="render only; leave the LCD and pi-Stomp UI alone")
    b.add_argument("--out", default="~/lcd-lab-results")
    common(b)
    b.set_defaults(func=cmd_bench)

    args = ap.parse_args()

    def _term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _term)
    if os.geteuid() == 0:
        log("Note: run as the pistomp user, not root — JACK and the LCD are set up for pistomp.")
    args.func(args)


if __name__ == "__main__":
    main()
