"""pygame renderer for Pistomp-Mobile screen packs (docs/SCREEN-PACKS.md).

Same rules as src/screens/render.ts (the phone preview), drawn the way the
pi-stomp LCD would: an opaque 320x240 surface, with dirty-region tracking so
only the parts that change need to go over SPI.

This is the Phase 2 renderer prototype; lcd_lab.py uses it to show packs on
the LCD and to benchmark them.
"""
from __future__ import annotations

import base64
import io
import math
import os
import random
import time
from dataclasses import dataclass, field

import pygame

W, H = 320, 240
DYNAMIC_TOKENS = ("{in%}", "{out%}", "{bpm}")
FONT_DIRS = ["/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/TTF", "/opt/pistomp/pi-stomp/fonts"]

try:  # numpy is optional: only glow needs it
    import numpy as np
except Exception:  # pragma: no cover
    np = None


def clamp01(v: float) -> float:
    return 0.0 if v < 0 else 1.0 if v > 1 else v


def parse_color(c: str) -> tuple[int, int, int, int]:
    h = c[1:]
    if len(h) == 3:
        r, g, b = (int(ch * 2, 16) for ch in h)
        return r, g, b, 255
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    a = int(h[6:8], 16) if len(h) == 8 else 255
    return r, g, b, a


def lerp_color(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


_FT = None  # pygame._freetype fallback module when pygame.font is unavailable


def init_fonts() -> None:
    """Initialise text rendering without pygame.init() (which would also open audio)."""
    global _FT
    if pygame.font.get_init() or _FT is not None:
        return
    try:
        pygame.font.init()
    except Exception:
        import pygame._freetype as ft  # what pi-stomp itself uses

        ft.init()
        _FT = ft


class _FtFont:
    def __init__(self, path, size):
        self._f = _FT.Font(path, size)

    def render(self, text, _aa, color):
        return self._f.render(text, fgcolor=color)[0]


class Fonts:
    def __init__(self) -> None:
        self._cache: dict[tuple[int, bool, bool], pygame.font.Font] = {}
        self._paths: dict[tuple[bool, bool], str | None] = {}
        names = {
            (False, False): "DejaVuSans.ttf",
            (True, False): "DejaVuSans-Bold.ttf",
            (False, True): "DejaVuSansMono.ttf",
            (True, True): "DejaVuSansMono-Bold.ttf",
        }
        for key, name in names.items():
            self._paths[key] = next(
                (os.path.join(d, name) for d in FONT_DIRS if os.path.isfile(os.path.join(d, name))), None
            )

    def get(self, size: int, bold: bool, mono: bool) -> pygame.font.Font:
        size = max(4, int(round(size)))
        key = (size, bold, mono)
        f = self._cache.get(key)
        if f is None:
            path = self._paths.get((bold, mono))
            if _FT is not None:
                f = _FtFont(path, size)
            else:
                f = pygame.font.Font(path, size)
                if path is None and bold:
                    f.set_bold(True)
            self._cache[key] = f
        return f


@dataclass
class LayerState:
    spin: float = 0.0
    bolts: list = field(default_factory=list)  # [angle, life, seed]
    spawn_carry: float = 0.0
    rect: pygame.Rect | None = None  # where it was drawn last frame (incl. glow)


@dataclass
class FrameStats:
    render_ms: float
    dirty: list[pygame.Rect]
    dirty_px: int


def is_dynamic(layer: dict) -> bool:
    if layer.get("animate") or layer.get("bind"):
        return True
    if layer["kind"] in ("arcs", "meter"):
        return True
    if layer["kind"] == "text" and any(t in layer.get("text", "") for t in DYNAMIC_TOKENS):
        return True
    return False


def binding(layer: dict, target: str, audio: dict) -> tuple[bool, float]:
    bound, value = False, 0.0
    for b in layer.get("bind") or []:
        if b["target"] != target:
            continue
        bound = True
        value += b["amount"] * clamp01(audio.get(b["source"], 0.0))
    return bound, value


def fill_tokens(text: str, env: dict) -> str:
    a, d = env["audio"], env["data"]
    bpm = d.get("bpm")
    return (
        text.replace("{pedalboard}", d.get("pedalboard", ""))
        .replace("{snapshot}", d.get("snapshot", ""))
        .replace("{bpm}", str(round(bpm)) if bpm is not None else "--")
        .replace("{in%}", str(round(clamp01(a["in"]) * 100)))
        .replace("{out%}", str(round(clamp01(a["out"]) * 100)))
    )


def simulated_audio(t: float) -> dict:
    """Same envelope as the phone preview: picked notes + a big chord, 4 s loop."""
    loop = t % 4
    level, onset = 0.06, 0.0
    for start, amp in ((0.1, 0.55), (0.7, 0.45), (1.3, 0.6), (1.9, 0.95), (2.9, 0.5), (3.4, 0.7)):
        if loop >= start:
            age = loop - start
            level += amp * math.exp(-age * 3.2)
            onset = max(onset, amp * math.exp(-age * 18))
    lv = clamp01(level)
    return {"in": lv, "out": clamp01(lv * 0.85), "onset": clamp01(onset)}


def merge_rects(rects: list[pygame.Rect], slack: int = 12) -> list[pygame.Rect]:
    """Union rects that overlap or nearly touch (fewer SPI transactions)."""
    out: list[pygame.Rect] = []
    for r in sorted((r for r in rects if r.w > 0 and r.h > 0), key=lambda r: (r.y, r.x)):
        grown = r.inflate(slack, slack)
        for i, o in enumerate(out):
            if grown.colliderect(o):
                out[i] = o.union(r)
                break
        else:
            out.append(r.copy())
    # One more pass: merging can create new overlaps.
    changed = True
    while changed:
        changed = False
        for i in range(len(out)):
            for j in range(i + 1, len(out)):
                if out[i].inflate(slack, slack).colliderect(out[j]):
                    out[i] = out[i].union(out[j])
                    del out[j]
                    changed = True
                    break
            if changed:
                break
    screen = pygame.Rect(0, 0, W, H)
    return [r.clip(screen) for r in out if r.clip(screen).w > 0]


class ScreenRenderer:
    """Renders a pack into an opaque 320x240 surface, tracking dirty regions."""

    def __init__(self, pack: dict, dirty: bool = True, glow: bool = True) -> None:
        init_fonts()
        self.pack = pack
        self.dirty_mode = dirty
        self.glow_enabled = glow and np is not None
        self.surface = pygame.Surface((W, H))
        self.bg = parse_color(pack["background"])[:3]
        self.fonts = Fonts()
        self.state: dict[str, LayerState] = {}
        self.static_cache: dict[str, tuple[pygame.Surface, tuple[int, int]] | None] = {}
        self.images: dict[str, pygame.Surface] = {}
        self.last_t: float | None = None
        self.last_data_key = None
        self.first = True

    # ── public ──────────────────────────────────────────────────────────────

    def frame(self, env: dict) -> FrameStats:
        start = time.perf_counter()
        dt = 0.0 if self.last_t is None else min(0.25, max(0.0, env["t"] - self.last_t))
        self.last_t = env["t"]

        data_key = repr(env["data"])
        full = self.first or not self.dirty_mode or data_key != self.last_data_key
        if data_key != self.last_data_key:
            self.static_cache.clear()
        self.last_data_key = data_key
        self.first = False

        items: list[tuple[pygame.Surface, tuple[int, int], int] | None] = []
        dirty: list[pygame.Rect] = []
        for layer in self.pack["layers"]:
            if layer.get("visible") is False:
                items.append(None)
                continue
            st = self.state.setdefault(layer["id"], LayerState())
            if is_dynamic(layer):
                item = self._render_layer(layer, env, dt, st)
                rect = pygame.Rect(item[1], item[0].get_size()) if item else None
                if st.rect:
                    dirty.append(st.rect)
                if rect:
                    dirty.append(rect)
                st.rect = rect
            else:
                if layer["id"] not in self.static_cache:
                    self.static_cache[layer["id"]] = self._render_layer(layer, env, dt, st)
                    full = True if self.dirty_mode else full
                item = self.static_cache[layer["id"]]
            items.append((item[0], item[1], item[2]) if item else None)

        regions = [pygame.Rect(0, 0, W, H)] if full else merge_rects(dirty)
        for region in regions:
            self.surface.set_clip(region)
            self.surface.fill(self.bg)
            for it in items:
                if it is None:
                    continue
                surf, pos, flags = it
                self.surface.blit(surf, pos, special_flags=flags)
        self.surface.set_clip(None)
        ms = (time.perf_counter() - start) * 1000
        return FrameStats(ms, regions, sum(r.w * r.h for r in regions))

    # ── layers ──────────────────────────────────────────────────────────────

    def _render_layer(self, layer: dict, env: dict, dt: float, st: LayerState):
        """Returns (surface, (x, y), blit_flags) or None. Glow is baked in."""
        a = env["audio"]
        _, speed_v = binding(layer, "speed", a)
        speed_mul = 1 + speed_v
        scale, rotation = 1.0, 0.0
        for anim in layer.get("animate") or []:
            if anim["type"] == "spin":
                st.spin = (st.spin + anim["speed"] * speed_mul * dt) % 360
                rotation = st.spin
            elif anim["type"] == "pulse":
                scale *= 1 + anim.get("amount", 0.1) * math.sin(2 * math.pi * anim["speed"] * env["t"])
            elif anim["type"] == "blink":
                if (env["t"] * anim["speed"]) % 1 >= anim.get("amount", 0.5):
                    return None
        _, sv = binding(layer, "scale", a)
        scale *= 1 + sv

        opacity = layer.get("opacity", 1.0)
        ob, ov = binding(layer, "opacity", a)
        if ob:
            s = min(1.0, sum(b["amount"] for b in layer["bind"] if b["target"] == "opacity"))
            opacity *= 1 - s + min(s, ov)
        if opacity <= 0.001:
            return None

        glow_color, glow_r = None, 0.0
        gb, gv = binding(layer, "glow", a)
        if layer.get("glow") and layer["glow"]["radius"] > 0:
            glow_color = parse_color(layer["glow"]["color"])[:3]
            glow_r = layer["glow"]["radius"] * (1 + gv)
        elif gb and gv > 0:
            glow_color, glow_r = (255, 255, 255), 12 * gv
        if not self.glow_enabled or layer["kind"] == "footswitches":
            glow_r = 0  # glowing labels turn to mush at 320x240

        drawn = self._draw_kind(layer, env, dt, st, scale, rotation)
        if drawn is None:
            return None
        surf, (x, y) = drawn
        if opacity < 1:
            surf.set_alpha(int(opacity * 255))
        if glow_r >= 1 and glow_color is not None:
            surf, (x, y) = self._with_glow(surf, (x, y), glow_color, glow_r)
        return surf, (int(x), int(y)), 0

    def _with_glow(self, surf, pos, color, radius):
        pad = int(math.ceil(radius * 1.5)) + 2
        w, h = surf.get_size()
        out = pygame.Surface((w + 2 * pad, h + 2 * pad), pygame.SRCALPHA)
        # Glow = the layer's alpha, tinted, blurred by down/up-scaling.
        alpha = pygame.surfarray.array_alpha(surf).astype(np.float32) / 255.0
        g = np.zeros((w + 2 * pad, h + 2 * pad, 3), np.float32)
        for i in range(3):
            g[pad : pad + w, pad : pad + h, i] = alpha * color[i]
        glow = pygame.surfarray.make_surface(g.astype(np.uint8))
        k = max(2.0, radius / 2.0)
        small = (max(1, int((w + 2 * pad) / k)), max(1, int((h + 2 * pad) / k)))
        glow = pygame.transform.smoothscale(pygame.transform.smoothscale(glow, small), (w + 2 * pad, h + 2 * pad))
        # Additive glow under the shape: blit glow (as add), then the shape.
        out.blit(glow, (0, 0))
        ga = pygame.surfarray.pixels_alpha(out)
        rgb = pygame.surfarray.pixels3d(out)
        ga[:] = np.clip(rgb.max(axis=2).astype(np.int32) * 2, 0, 255).astype(np.uint8)
        del ga, rgb
        out.blit(surf, (pad, pad))
        return out, (pos[0] - pad, pos[1] - pad)

    def _draw_kind(self, l, env, dt, st, scale, rotation):
        k = l["kind"]
        if k == "rect":
            w, h = max(1, int(l["w"] * scale)), max(1, int(l["h"] * scale))
            s = pygame.Surface((w, h), pygame.SRCALPHA)
            r = int(l.get("radius", 0) * scale)
            if l.get("fill"):
                pygame.draw.rect(s, parse_color(l["fill"]), (0, 0, w, h), border_radius=r)
            if l.get("stroke"):
                pygame.draw.rect(s, parse_color(l["stroke"]), (0, 0, w, h), max(1, int(l.get("strokeWidth", 1))), border_radius=r)
            if rotation:
                s = pygame.transform.rotate(s, -rotation)
            cx, cy = l["x"] + l["w"] / 2, l["y"] + l["h"] / 2
            return s, (cx - s.get_width() / 2, cy - s.get_height() / 2)

        if k == "ring":
            r = l["r"] * scale
            width = l["width"]
            rout, rin = r + width / 2, max(0.0, r - width / 2)
            size = int(math.ceil(rout * 2)) + 4
            s = pygame.Surface((size, size), pygame.SRCALPHA)
            c = size / 2
            segs = int(round(l.get("segments", 0)))
            color = parse_color(l["color"])
            if segs <= 0:
                pygame.draw.circle(s, color, (c, c), rout, max(1, int(round(width))))
            else:
                vb, vv = binding(l, "value", env["audio"])
                lit = round(clamp01(vv) * segs) if vb else segs
                step = 2 * math.pi / segs
                span = step * (1 - l.get("gap", 0.3))
                dim = parse_color(l["dimColor"]) if l.get("dimColor") else (32, 32, 32, 255)
                rot = math.radians(rotation)
                n = max(2, int(span * rout / 4))
                for seg in range(segs):
                    is_dim = seg >= lit or (l.get("dimColor") is not None and seg % 3 == 0)
                    a0 = -math.pi / 2 + seg * step + rot
                    outer = [(c + math.cos(a0 + span * i / n) * rout, c + math.sin(a0 + span * i / n) * rout) for i in range(n + 1)]
                    inner = [(c + math.cos(a0 + span * i / n) * rin, c + math.sin(a0 + span * i / n) * rin) for i in range(n, -1, -1)]
                    pygame.draw.polygon(s, dim if is_dim else color, outer + inner)
            return s, (l["x"] - c, l["y"] - c)

        if k == "core":
            r = max(1.0, l["r"] * scale)
            size = int(math.ceil(r * 2)) + 2
            s = pygame.Surface((size, size), pygame.SRCALPHA)
            c = size / 2
            center, edge = parse_color(l["color"]), parse_color(l["edge"])
            steps = max(4, min(24, int(r / 2)))
            for i in range(steps):
                rr = r * (1 - i / steps)
                col = lerp_color(edge, center, i / max(1, steps - 1))
                pygame.draw.circle(s, col, (c, c), rr)
            return s, (l["x"] - c, l["y"] - c)

        if k == "text":
            font = self.fonts.get(l["size"] * scale, bool(l.get("bold")), bool(l.get("mono")))
            s = font.render(fill_tokens(l["text"], env), True, parse_color(l["color"]))
            align = l.get("align", "left")
            x = l["x"] - (s.get_width() / 2 if align == "center" else s.get_width() if align == "right" else 0)
            return s, (x, l["y"])

        if k == "meter":
            vb, vv = binding(l, "value", env["audio"])
            level = clamp01(env["audio"][l["source"]] * (1 + (vv if vb else 0)))
            n = max(1, int(round(l["segments"])))
            w, h = int(l["w"]), int(l["h"])
            s = pygame.Surface((w, h), pygame.SRCALPHA)
            lit = round(level * n)
            gap = 2
            on_c, peak_c = parse_color(l["color"]), parse_color(l["peakColor"]) if l.get("peakColor") else None
            off_c = parse_color(l["offColor"]) if l.get("offColor") else (30, 32, 38, 255)
            vertical = h >= w
            for i in range(n):
                on = i < lit
                peak = i >= int(n * 0.8)
                col = (peak_c if (peak and peak_c) else on_c) if on else off_c
                if vertical:
                    sh = (h - gap * (n - 1)) / n
                    y = h - (i + 1) * sh - i * gap
                    pygame.draw.rect(s, col, (0, round(y), w, max(1, round(sh))))
                else:
                    sw = (w - gap * (n - 1)) / n
                    pygame.draw.rect(s, col, (round(i * (sw + gap)), 0, max(1, round(sw)), h))
            return s, (l["x"], l["y"])

        if k == "arcs":
            db, dv = binding(l, "density", env["audio"])
            drive = clamp01(dv) if db else clamp01(env["audio"]["in"])
            st.spawn_carry += l["density"] * drive * dt
            rnd = random.Random(hash(l["id"]) ^ int(env["t"] * 1000))
            while st.spawn_carry >= 1 and len(st.bolts) < 24:
                st.spawn_carry -= 1
                st.bolts.append([rnd.random() * 2 * math.pi, 0.18, rnd.randrange(1 << 30)])
            if st.spawn_carry >= 1:
                st.spawn_carry = 0
            r1 = l["r1"] * scale
            size = int(math.ceil(r1 * 2)) + 6
            c = size / 2
            if not st.bolts:
                return None
            s = pygame.Surface((size, size), pygame.SRCALPHA)
            color = parse_color(l["color"])
            for b in st.bolts:
                jr = random.Random(b[2])
                pts = []
                for i in range(7):
                    rr = (l["r0"] + (l["r1"] - l["r0"]) * i / 6) * scale
                    jit = 0 if i in (0, 6) else (jr.random() - 0.5) * 0.36
                    pts.append((c + math.cos(b[0] + jit) * rr, c + math.sin(b[0] + jit) * rr))
                pygame.draw.lines(s, color, False, pts, 2)
                b[1] -= dt
            st.bolts = [b for b in st.bolts if b[1] > 0]
            return s, (l["x"] - c, l["y"] - c)

        if k == "image":
            img = self._image(l["asset"])
            w, h = max(1, int(l["w"] * scale)), max(1, int(l["h"] * scale))
            if img is None:
                s = pygame.Surface((w, h), pygame.SRCALPHA)
                pygame.draw.rect(s, (85, 85, 85, 255), (0, 0, w, h), 1)
            else:
                frames = max(1, int(round(l.get("frames", 1))))
                if frames > 1:
                    fw = img.get_width() // frames
                    idx = int(env["t"] * l.get("fps", 10)) % frames
                    img = img.subsurface((idx * fw, 0, fw, img.get_height()))
                s = img if img.get_size() == (w, h) else pygame.transform.smoothscale(img, (w, h))
            if rotation:
                s = pygame.transform.rotate(s, -rotation)
            cx, cy = l["x"] + l["w"] / 2, l["y"] + l["h"] / 2
            return s, (cx - s.get_width() / 2, cy - s.get_height() / 2)

        if k == "footswitches":
            fs = env["data"].get("footswitches") or [{"name": "-", "on": False}]
            w, h = int(l["w"]), int(l["h"])
            s = pygame.Surface((w, h), pygame.SRCALPHA)
            gap = 8
            bw = (w - gap * (len(fs) - 1)) / len(fs)
            font = self.fonts.get(min(12, h * 0.45), True, False)
            on_c, off_c = parse_color(l["onColor"]), parse_color(l["offColor"])
            txt_c = parse_color(l["textColor"]) if l.get("textColor") else off_c
            for i, f in enumerate(fs):
                x = round(i * (bw + gap))
                rect = pygame.Rect(x, 0, round(bw), h)
                fill = (*on_c[:3], 51) if f["on"] else (0, 0, 0, 102)
                pygame.draw.rect(s, fill, rect, border_radius=5)
                pygame.draw.rect(s, on_c if f["on"] else off_c, rect, 2, border_radius=5)
                t = font.render(str(f["name"])[:10].upper(), True, on_c if f["on"] else txt_c)
                s.blit(t, (rect.centerx - t.get_width() / 2, rect.centery - t.get_height() / 2 + 1))
            return s, (l["x"], l["y"])
        return None

    def _image(self, key: str):
        if key in self.images:
            return self.images[key]
        uri = (self.pack.get("assets") or {}).get(key)
        img = None
        if uri:
            try:
                raw = base64.b64decode(uri.split(",", 1)[1])
                loaded = pygame.image.load(io.BytesIO(raw))
                # Normalise palette/24-bit images to 32-bit RGBA (smoothscale needs it,
                # and convert_alpha() would need a display we don't have).
                img = pygame.Surface(loaded.get_size(), pygame.SRCALPHA)
                img.blit(loaded, (0, 0))
            except Exception:
                img = None
        self.images[key] = img
        return img
