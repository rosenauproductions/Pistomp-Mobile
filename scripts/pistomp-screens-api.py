#!/usr/bin/env python3
"""Screen pack storage for Pistomp-Mobile (docs/SCREEN-PACKS.md).

Packs live in /home/pistomp/data/screens/packs/<id>.pspack.json, next to the
pedalboards, plus assignments.json (default screen + per-pedalboard screens).
Built-in packs ship read-only in /opt/pistomp-mobile/screens-builtin/.

Listens on 127.0.0.1 only; nginx exposes it at /pistomp/screens/. POSTs must
be same-origin JSON (same guard as the audio/wifi helpers).

validate_pack() mirrors src/screens/validate.ts — keep them in sync. pi-stomp's
LCD renderer (Phase 2) can import it to check packs before drawing them.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
import tempfile
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import unquote, urlparse

HOST = "127.0.0.1"
PORT = int(os.environ.get("PISTOMP_SCREENS_PORT", "8768"))
DATA_DIR = os.environ.get("PISTOMP_SCREENS_DIR", "/home/pistomp/data/screens")
BUILTIN_DIR = os.environ.get("PISTOMP_SCREENS_BUILTIN", "/opt/pistomp-mobile/screens-builtin")
PACKS_DIR = os.path.join(DATA_DIR, "packs")
ASSIGN_FILE = os.path.join(DATA_DIR, "assignments.json")

PACK_FORMAT = "pistomp-screen"
PACK_VERSION = 1
MAX_PACK_CHARS = 4_000_000
MAX_BODY = MAX_PACK_CHARS + 64_000
MAX_LAYERS = 64
MAX_ANIMATIONS = 4
MAX_BINDINGS = 4
MAX_ASSETS = 16
MAX_ASSET_CHARS = 1_500_000
MAX_TEXT = 120
COORD_MIN, COORD_MAX = -320, 640

PACK_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
LAYER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
ASSET_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
DATA_URI_RE = re.compile(r"^data:image/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+=*$")

LAYER_KINDS = ["rect", "ring", "core", "text", "meter", "arcs", "image", "footswitches"]
ANIM_TYPES = ["spin", "pulse", "blink"]
BIND_SOURCES = ["in", "out", "onset"]
BIND_TARGETS = ["scale", "opacity", "glow", "speed", "value", "density"]
NUMS: dict[str, dict[str, tuple[float, float]]] = {
    "rect": {"w": (1, 640), "h": (1, 480)},
    "ring": {"r": (1, 400), "width": (1, 200)},
    "core": {"r": (1, 400)},
    "text": {"size": (6, 96)},
    "meter": {"w": (2, 320), "h": (2, 240), "segments": (1, 64)},
    "arcs": {"r0": (0, 400), "r1": (1, 400), "density": (0, 60)},
    "image": {"w": (1, 640), "h": (1, 480)},
    "footswitches": {"w": (10, 640), "h": (8, 240)},
}
COLORS: dict[str, list[str]] = {
    "rect": [],
    "ring": ["color"],
    "core": ["color", "edge"],
    "text": ["color"],
    "meter": ["color"],
    "arcs": ["color"],
    "image": [],
    "footswitches": ["onColor", "offColor"],
}
OPT_COLORS = ["fill", "stroke", "dimColor", "peakColor", "offColor", "textColor"]
PALETTE_KEYS = ["background", "text", "accent", "tileOn", "tileOff"]

_lock = threading.Lock()


# ── validation ────────────────────────────────────────────────────────────────


def _num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _color(v: Any) -> bool:
    return isinstance(v, str) and bool(COLOR_RE.match(v))


def _check_layer(raw: Any, i: int, ids: set[str], assets: dict[str, str], errs: list[str]) -> None:
    at = f"layers[{i}]"
    if not isinstance(raw, dict):
        errs.append(f"{at}: must be an object")
        return
    kind = raw.get("kind")
    if kind not in LAYER_KINDS:
        errs.append(f"{at}: unknown kind {json.dumps(kind)}")
        return
    where = f"{at} ({kind})"
    lid = raw.get("id")
    if not isinstance(lid, str) or not LAYER_ID_RE.match(lid):
        errs.append(f"{where}: id must be 1–40 letters, digits, - or _")
    elif lid in ids:
        errs.append(f'{where}: duplicate id "{lid}"')
    else:
        ids.add(lid)
    for k in ("x", "y"):
        v = raw.get(k)
        if not _num(v) or v < COORD_MIN or v > COORD_MAX:
            errs.append(f"{where}: {k} must be a number between {COORD_MIN} and {COORD_MAX}")
    for k, (lo, hi) in NUMS[kind].items():
        v = raw.get(k)
        if not _num(v) or v < lo or v > hi:
            errs.append(f"{where}: {k} must be {lo:g}–{hi:g}")
    for k in COLORS[kind]:
        if not _color(raw.get(k)):
            errs.append(f"{where}: {k} must be a #rgb / #rrggbb / #rrggbbaa colour")
    for k in OPT_COLORS:
        if k in raw and not _color(raw[k]):
            errs.append(f"{where}: {k} must be a colour")
    if "opacity" in raw and (not _num(raw["opacity"]) or not 0 <= raw["opacity"] <= 1):
        errs.append(f"{where}: opacity must be 0–1")
    if "glow" in raw:
        g = raw["glow"]
        if not isinstance(g, dict) or not _color(g.get("color")) or not _num(g.get("radius")) or not 0 <= g["radius"] <= 24:
            errs.append(f"{where}: glow needs a colour and radius 0–24")
    if kind == "text":
        if not isinstance(raw.get("text"), str) or len(raw["text"]) > MAX_TEXT:
            errs.append(f"{where}: text must be up to {MAX_TEXT} characters")
        if "align" in raw and raw["align"] not in ("left", "center", "right"):
            errs.append(f"{where}: align must be left, center or right")
    if kind == "meter" and raw.get("source") not in ("in", "out"):
        errs.append(f'{where}: source must be "in" or "out"')
    if kind == "ring":
        if "segments" in raw and (not _num(raw["segments"]) or not 0 <= raw["segments"] <= 120):
            errs.append(f"{where}: segments must be 0–120")
        if "gap" in raw and (not _num(raw["gap"]) or not 0 <= raw["gap"] <= 0.9):
            errs.append(f"{where}: gap must be 0–0.9")
    if kind == "image":
        if raw.get("asset") not in assets:
            errs.append(f'{where}: asset "{raw.get("asset")}" is not in the pack')
        if "frames" in raw and (not _num(raw["frames"]) or not 1 <= raw["frames"] <= 64):
            errs.append(f"{where}: frames must be 1–64")
        if "fps" in raw and (not _num(raw["fps"]) or not 1 <= raw["fps"] <= 30):
            errs.append(f"{where}: fps must be 1–30")
    if "animate" in raw:
        anims = raw["animate"]
        if not isinstance(anims, list) or len(anims) > MAX_ANIMATIONS:
            errs.append(f"{where}: animate must be a list of up to {MAX_ANIMATIONS}")
        else:
            for j, a in enumerate(anims):
                if not isinstance(a, dict) or a.get("type") not in ANIM_TYPES or not _num(a.get("speed")) or abs(a["speed"]) > 2000:
                    errs.append(f"{where}: animate[{j}] needs type spin/pulse/blink and speed")
                elif "amount" in a and (not _num(a["amount"]) or not 0 <= a["amount"] <= 1):
                    errs.append(f"{where}: animate[{j}].amount must be 0–1")
    if "bind" in raw:
        binds = raw["bind"]
        if not isinstance(binds, list) or len(binds) > MAX_BINDINGS:
            errs.append(f"{where}: bind must be a list of up to {MAX_BINDINGS}")
        else:
            for j, b in enumerate(binds):
                if (
                    not isinstance(b, dict)
                    or b.get("source") not in BIND_SOURCES
                    or b.get("target") not in BIND_TARGETS
                    or not _num(b.get("amount"))
                    or not 0 <= b["amount"] <= 4
                ):
                    errs.append(f"{where}: bind[{j}] needs source in/out/onset, a target and amount 0–4")


def validate_pack(raw: Any, raw_chars: int | None = None) -> list[str]:
    """Return a list of problems; empty means the pack is valid."""
    if raw_chars is not None and raw_chars > MAX_PACK_CHARS:
        return [f"Pack is too large ({raw_chars} > {MAX_PACK_CHARS} characters)"]
    if not isinstance(raw, dict):
        return ["Pack must be a JSON object"]
    errs: list[str] = []
    if raw.get("format") != PACK_FORMAT:
        errs.append(f'format must be "{PACK_FORMAT}"')
    if raw.get("version") != PACK_VERSION or isinstance(raw.get("version"), bool):
        errs.append(f"version must be {PACK_VERSION}")
    if not isinstance(raw.get("id"), str) or not PACK_ID_RE.match(raw["id"]):
        errs.append("id must be 1–40 lowercase letters, digits or -")
    name = raw.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 60:
        errs.append("name must be 1–60 characters")
    for k in ("author", "description", "license"):
        if k in raw and raw[k] is not None and (not isinstance(raw[k], str) or len(raw[k]) > 280):
            errs.append(f"{k} must be text up to 280 characters")
    if "motion" in raw and raw["motion"] not in ("static", "animated"):
        errs.append('motion must be "static" or "animated"')
    if "fps" in raw and (not _num(raw["fps"]) or not 5 <= raw["fps"] <= 30):
        errs.append("fps must be 5–30")
    if not _color(raw.get("background")):
        errs.append("background must be a colour")

    assets: dict[str, str] = {}
    if "assets" in raw:
        a = raw["assets"]
        if not isinstance(a, dict):
            errs.append("assets must be an object")
        else:
            if len(a) > MAX_ASSETS:
                errs.append(f"at most {MAX_ASSETS} assets")
            for k, v in a.items():
                if not ASSET_KEY_RE.match(k):
                    errs.append(f'asset name "{k}" is not allowed')
                elif not isinstance(v, str) or not DATA_URI_RE.match(v):
                    errs.append(f'asset "{k}" must be a base64 PNG, JPEG or GIF data URI')
                elif len(v) > MAX_ASSET_CHARS:
                    errs.append(f'asset "{k}" is too large')
                else:
                    assets[k] = v

    layers = raw.get("layers")
    if not isinstance(layers, list):
        errs.append("layers must be a list")
    else:
        if len(layers) > MAX_LAYERS:
            errs.append(f"at most {MAX_LAYERS} layers")
        ids: set[str] = set()
        for i, layer in enumerate(layers[:MAX_LAYERS]):
            _check_layer(layer, i, ids, assets, errs)

    if "style" in raw:
        s = raw["style"]
        if not isinstance(s, dict):
            errs.append("style must be an object")
        else:
            pal = s.get("palette")
            if pal is not None:
                if not isinstance(pal, dict):
                    errs.append("style.palette must be an object")
                else:
                    for k, v in pal.items():
                        if k not in PALETTE_KEYS:
                            errs.append(f"style.palette.{k} is not a known colour")
                        elif not _color(v):
                            errs.append(f"style.palette.{k} must be a colour")
            hide = s.get("hide")
            if hide is not None and (
                not isinstance(hide, list) or len(hide) > 32 or any(not isinstance(h, str) or len(h) > 40 for h in hide)
            ):
                errs.append("style.hide must be a list of element names")
    return errs


# ── storage ───────────────────────────────────────────────────────────────────


def _ensure_dirs() -> None:
    os.makedirs(PACKS_DIR, exist_ok=True)


def _pack_path(pack_id: str) -> str:
    return os.path.join(PACKS_DIR, f"{pack_id}.pspack.json")


def _builtin_path(pack_id: str) -> str:
    return os.path.join(BUILTIN_DIR, f"{pack_id}.pspack.json")


def _atomic_write(path: str, text: str) -> None:
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o664)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_json(path: str) -> Any:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _summaries(directory: str, builtin: bool) -> list[dict]:
    out: list[dict] = []
    if not os.path.isdir(directory):
        return out
    for fn in sorted(os.listdir(directory)):
        if not fn.endswith(".pspack.json"):
            continue
        pid = fn[: -len(".pspack.json")]
        if not PACK_ID_RE.match(pid):
            continue
        path = os.path.join(directory, fn)
        try:
            data = _read_json(path)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        mtime = datetime.fromtimestamp(os.path.getmtime(path), tz=timezone.utc).isoformat()
        out.append(
            {
                "id": pid,
                "name": str(data.get("name") or pid)[:60],
                "author": data.get("author") if isinstance(data.get("author"), str) else None,
                "builtin": builtin,
                "updated": mtime,
            }
        )
    return out


def list_packs() -> list[dict]:
    builtin = _summaries(BUILTIN_DIR, True)
    builtin_ids = {p["id"] for p in builtin}
    user = [p for p in _summaries(PACKS_DIR, False) if p["id"] not in builtin_ids]
    return builtin + user


def pack_exists(pack_id: str) -> bool:
    return os.path.isfile(_pack_path(pack_id)) or os.path.isfile(_builtin_path(pack_id))


def load_pack(pack_id: str) -> Any | None:
    for path in (_pack_path(pack_id), _builtin_path(pack_id)):
        if os.path.isfile(path):
            try:
                return _read_json(path)
            except (OSError, ValueError):
                return None
    return None


def load_assignments() -> dict:
    try:
        data = _read_json(ASSIGN_FILE)
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    default = data.get("default") if isinstance(data.get("default"), str) else None
    boards = data.get("pedalboards") if isinstance(data.get("pedalboards"), dict) else {}
    boards = {k: v for k, v in boards.items() if isinstance(k, str) and isinstance(v, str)}
    return {"default": default, "pedalboards": boards}


def save_assignments(data: dict) -> None:
    _ensure_dirs()
    _atomic_write(ASSIGN_FILE, json.dumps(data, indent=2, sort_keys=True))


# ── HTTP ──────────────────────────────────────────────────────────────────────


class Handler(BaseHTTPRequestHandler):
    server_version = "pistomp-screens-api/1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _json(self, code: int, body: object) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _same_origin_json_post(self) -> bool:
        """Only accept POSTs from the Pistomp-Mobile page itself (see pistomp-audio-api)."""
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            self._json(415, {"ok": False, "error": "Content-Type must be application/json"})
            return False
        origin = self.headers.get("Origin")
        if origin:
            origin_host = (urlparse(origin).hostname or "").lower()
            host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
            if origin_host not in (host, "localhost", "127.0.0.1", "::1"):
                self._json(403, {"ok": False, "error": "cross-origin request refused"})
                return False
        return True

    def _read_body(self) -> tuple[Any, int] | None:
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            self._json(413, {"ok": False, "error": "request too large"})
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            text = raw.decode("utf-8")
            return json.loads(text), len(text)
        except (UnicodeDecodeError, ValueError):
            self._json(400, {"ok": False, "error": "invalid JSON"})
            return None

    def do_OPTIONS(self):
        self.send_response(405)
        self.send_header("Allow", "GET, POST")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _parts(self) -> list[str]:
        path = urlparse(self.path).path
        return [unquote(p) for p in path.strip("/").split("/") if p]

    def do_GET(self):
        parts = self._parts()
        if parts == ["packs"]:
            self._json(200, {"packs": list_packs()})
            return
        if len(parts) == 2 and parts[0] == "packs":
            pid = parts[1]
            if not PACK_ID_RE.match(pid):
                self._json(400, {"ok": False, "error": "bad pack id"})
                return
            data = load_pack(pid)
            if data is None:
                self._json(404, {"ok": False, "error": "pack not found"})
                return
            self._json(200, data)
            return
        if parts == ["assignments"]:
            self._json(200, load_assignments())
            return
        if parts == ["health"]:
            self._json(200, {"ok": True, "dataDir": DATA_DIR, "packs": len(list_packs())})
            return
        self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        parts = self._parts()
        if not self._same_origin_json_post():
            return
        got = self._read_body()
        if got is None:
            return
        body, chars = got

        if len(parts) == 2 and parts[0] == "packs":
            pid = parts[1]
            if not PACK_ID_RE.match(pid):
                self._json(400, {"ok": False, "errors": ["bad pack id"]})
                return
            if os.path.isfile(_builtin_path(pid)):
                self._json(409, {"ok": False, "errors": ["Built-in packs are read-only — duplicate it first."]})
                return
            errs = validate_pack(body, chars)
            if not errs and body.get("id") != pid:
                errs = ["pack id in the URL and the file must match"]
            if errs:
                self._json(422, {"ok": False, "errors": errs[:50]})
                return
            with _lock:
                _ensure_dirs()
                _atomic_write(_pack_path(pid), json.dumps(body, separators=(",", ":")))
            self._json(200, {"ok": True, "id": pid})
            return

        if len(parts) == 3 and parts[0] == "packs" and parts[2] == "delete":
            pid = parts[1]
            if not PACK_ID_RE.match(pid):
                self._json(400, {"ok": False, "errors": ["bad pack id"]})
                return
            if os.path.isfile(_builtin_path(pid)):
                self._json(409, {"ok": False, "errors": ["Built-in packs can't be deleted."]})
                return
            with _lock:
                path = _pack_path(pid)
                if not os.path.isfile(path):
                    self._json(404, {"ok": False, "errors": ["pack not found"]})
                    return
                os.unlink(path)
                a = load_assignments()
                if a["default"] == pid:
                    a["default"] = None
                a["pedalboards"] = {k: v for k, v in a["pedalboards"].items() if v != pid}
                save_assignments(a)
            self._json(200, {"ok": True})
            return

        if parts == ["assignments"]:
            if not isinstance(body, dict):
                self._json(400, {"ok": False, "errors": ["expected an object"]})
                return
            board = body.get("pedalboard")
            pid = body.get("packId")
            if board is not None and (not isinstance(board, str) or not board or len(board) > 512 or "\x00" in board):
                self._json(400, {"ok": False, "errors": ["pedalboard must be a bundle path or null"]})
                return
            if pid is not None and (not isinstance(pid, str) or not PACK_ID_RE.match(pid) or not pack_exists(pid)):
                self._json(422, {"ok": False, "errors": ["unknown pack"]})
                return
            with _lock:
                a = load_assignments()
                if board is None:
                    a["default"] = pid
                elif pid is None:
                    a["pedalboards"].pop(board, None)
                else:
                    a["pedalboards"][board] = pid
                save_assignments(a)
            self._json(200, {"ok": True, **a})
            return

        self._json(404, {"ok": False, "error": "not found"})


def main() -> None:
    try:
        _ensure_dirs()
    except OSError as exc:
        sys.stderr.write(f"pistomp-screens-api: cannot create {PACKS_DIR} ({exc})\n")
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"pistomp-screens-api listening on http://{HOST}:{PORT} (data: {DATA_DIR})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
