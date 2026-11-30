# Screen packs (format v1)

Custom, animated, audio-reactive screens for the pi-Stomp LCD (320×240).

- **Phase 1 (this repo, shipped):** pack format, editor + live preview in Pistomp-Mobile (Settings → Custom screens), import/export, storage on the Pi, per-pedalboard and default assignments.
- **Phase 2 (pi-stomp):** a `ScreenPackPanel` that draws packs on the LCD (stage mode, per-pedalboard).
- **Phase 3:** apply `style` to pi-stomp's own screens; upstream to TreeFallSound/pi-stomp.

This document is the contract between the phone preview (`src/screens/render.ts`, Canvas) and the LCD renderer (pygame). Validation lives in two places that must agree: `src/screens/validate.ts` and `validate_pack()` in `scripts/pistomp-screens-api.py`.

## File

One JSON document, `<id>.pspack.json`, max ~4 MB. Images are embedded as data URIs. **Packs contain no code**, so they are safe to share.

```json
{
  "format": "pistomp-screen",
  "version": 1,
  "id": "chrono-core",
  "name": "Chrono Core",
  "author": "…", "description": "…", "license": "MIT",
  "motion": "animated",
  "fps": 20,
  "background": "#0e1014",
  "layers": [ … ],
  "style": { "palette": { "accent": "#ffaa28" }, "hide": [] },
  "assets": { "logo": "data:image/png;base64,…" }
}
```

| Field | Rule |
|---|---|
| `id` | `^[a-z0-9][a-z0-9-]{0,39}$`, matches the file name |
| `name` | 1–60 chars |
| `motion` | `static` (default) or `animated` — see below |
| `fps` | 5–30, frame cap on the pedal when animated (default 15) |
| colours | `#rgb`, `#rrggbb` or `#rrggbbaa` only |
| `assets` | ≤ 16, keys `^[A-Za-z0-9_.-]{1,40}$`, values `data:image/(png\|jpeg\|gif);base64,…`, ≤ 1.5 M chars each |
| `layers` | ≤ 64, drawn first → last (last is on top) |

## Static vs animated

Every LCD update is audible as a faint tick on high-gain pedalboards (SPI traffic coupling into the audio; pi-Stomp's own UI does the same). Measured on a Pi 5 with a high-gain board: a static screen adds +0.1 dB of output noise; animation adds +3.4 dB (a small meter at 12 fps) to +7.9 dB (Chrono Core at 30 fps). Rendering without sending costs nothing — it's the SPI traffic. Details: `tools/lcd-lab/README.md`.

- **`static` (default):** draw at t = 0 with silent audio when the screen is shown, and again only when the pedalboard, snapshot or footswitch states change. `animate`, `bind`, `arcs` and `{in%}`/`{out%}` don't move.
- **`animated`:** redraw at `fps`, pushing only the regions that changed. The editor shows a high-gain warning when this is chosen.

A background image is just an `image` layer at 0,0 320×240 at the bottom of the stack; the editor's *Background image* picker crops any photo to fit and stores it as a JPEG.

## Layers

Every layer: `id` (unique, `^[A-Za-z0-9_-]{1,40}$`), `kind`, `x`, `y` (−320…640), optional `label`, `visible` (default true), `opacity` (0–1), `glow {color, radius 0–24}`, `animate[]` (≤ 4), `bind[]` (≤ 4).

| kind | anchor | fields |
|---|---|---|
| `rect` | top-left | `w`, `h`, `fill?`, `stroke?`, `strokeWidth?`, `radius?` |
| `ring` | centre | `r`, `width`, `color`, `segments?` (0 = solid, ≤ 120), `gap?` (0–0.9, default 0.3), `dimColor?` |
| `core` | centre | `r`, `color` (centre), `edge` — radial gradient disc |
| `text` | top-left / centre / right per `align` | `text` (≤ 120, tokens below), `size` 6–96, `color`, `align?`, `bold?`, `mono?` |
| `meter` | top-left | `w`, `h`, `source` `in`\|`out`, `segments` 1–64, `color`, `peakColor?`, `offColor?`. Vertical when `h ≥ w` |
| `arcs` | centre | `r0`, `r1`, `color`, `density` 0–60 bolts/s |
| `image` | top-left | `asset`, `w`, `h`, `frames?` (sprite sheet, frames left→right), `fps?` |
| `footswitches` | top-left | `w`, `h`, `onColor`, `offColor`, `textColor?` — one box per footswitch |

Text tokens: `{pedalboard}`, `{snapshot}`, `{bpm}`, `{in%}`, `{out%}`.

## Animation

| type | `speed` | `amount` |
|---|---|---|
| `spin` | degrees / second (rings, rects, images rotate about their centre) | — |
| `pulse` | cycles / second | scale swing, default 0.1: `scale × (1 + amount·sin(2π·speed·t))` |
| `blink` | cycles / second | on-fraction, default 0.5: hidden when `frac(speed·t) ≥ amount` |

Spin accumulates phase frame to frame (`phase += speed × speedMul × dt`) so audio-driven speed changes stay smooth.

## Audio bindings

Sources, all 0–1: `in` (input peak), `out` (output peak), `onset` (pick attack — fast-decaying jump in the input level).

`bind: [{ "source": "in", "target": "scale", "amount": 1.1 }]`, amount 0–4. Several bindings to one target add up (`Σ amount·level`).

| target | effect |
|---|---|
| `scale` | size × (1 + Σ) |
| `opacity` | opacity × ((1 − s) + min(s, Σ)), s = min(1, Σ amount) |
| `glow` | glow radius × (1 + Σ) (adds a white 12·Σ glow when the layer has none) |
| `speed` | animation speed × (1 + Σ) |
| `value` | segmented ring: fraction of segments lit = min(1, Σ). Meter: extra gain × (1 + Σ) |
| `density` | arcs: spawn drive = min(1, Σ) (default drive is `in`) |

## Rendering rules for the LCD (Phase 2)

- Clear to `background`, draw visible layers in order. Static packs: draw once per board/snapshot/footswitch change. Animated packs: respect `fps`.
- Push only changed regions over SPI (the tuner already does this), and offer a "quiet mode" that freezes animation — LCD redraws are audible at high gain.
- Arc bolts: random angle, 7-point jagged polyline from `r0` to `r1`, life 0.18 s, ≤ 24 alive.
- Footswitches: real footswitch names and states; on = tinted fill + outline in `onColor`.

## Storage on the Pi

`pistomp-screens-api` (127.0.0.1:8768, nginx `/pistomp/screens/`):

| | |
|---|---|
| `GET /packs` | `{packs: [{id, name, author, builtin, updated}]}` |
| `GET /packs/<id>` | the pack |
| `POST /packs/<id>` | save (validated; built-ins are read-only) |
| `POST /packs/<id>/delete` | delete (also clears its assignments) |
| `GET /assignments` | `{default: id\|null, pedalboards: {bundlePath: id}}` |
| `POST /assignments` | `{pedalboard: bundlePath\|null, packId: id\|null}` (`null` pedalboard = default) |
| `GET /health` | status |

Files: user packs in `/home/pistomp/data/screens/packs/`, assignments in `/home/pistomp/data/screens/assignments.json`, built-ins in `/opt/pistomp-mobile/screens-builtin/`. POSTs must be same-origin `application/json`.
