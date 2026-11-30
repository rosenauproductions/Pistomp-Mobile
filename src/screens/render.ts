/**
 * Canvas renderer for screen packs (phone preview). The pedal LCD renderer in
 * pi-stomp (Phase 2) implements the same rules — see docs/SCREEN-PACKS.md
 * "Rendering rules". Keep both in step.
 */
import {
  SCREEN_H,
  SCREEN_W,
  type ArcsLayer,
  type AudioSource,
  type BindTarget,
  type CoreLayer,
  type FootswitchesLayer,
  type ImageLayer,
  type Layer,
  type MeterLayer,
  type RectLayer,
  type RenderEnv,
  type RingLayer,
  type ScreenPack,
  type TextLayer,
} from "./types";

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Small deterministic PRNG (mulberry32) so previews and tests are repeatable. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Combined effect of a layer's bindings for one target, per the spec. */
export function bindingLevel(
  layer: Layer,
  target: BindTarget,
  audio: RenderEnv["audio"],
): { bound: boolean; value: number } {
  let bound = false;
  let value = 0;
  for (const b of layer.bind ?? []) {
    if (b.target !== target) continue;
    bound = true;
    value += b.amount * clamp01(audio[b.source as AudioSource] ?? 0);
  }
  return { bound, value };
}

export function fillTokens(text: string, env: RenderEnv): string {
  return text
    .replaceAll("{pedalboard}", env.data.pedalboard)
    .replaceAll("{snapshot}", env.data.snapshot)
    .replaceAll("{bpm}", env.data.bpm != null ? String(Math.round(env.data.bpm)) : "--")
    .replaceAll("{in%}", String(Math.round(clamp01(env.audio.in) * 100)))
    .replaceAll("{out%}", String(Math.round(clamp01(env.audio.out) * 100)));
}

interface Bolt {
  angle: number;
  life: number;
  seed: number;
}

interface LayerState {
  /** Accumulated spin in degrees (speed bindings make this non-linear in t). */
  spin: number;
  bolts: Bolt[];
  spawnCarry: number;
}

/**
 * Stateful renderer: keeps per-layer spin phase and arc bolts between frames so
 * audio-driven speed changes stay smooth. Call `frame()` once per tick.
 */
export class ScreenRenderer {
  private pack: ScreenPack;
  private state = new Map<string, LayerState>();
  private lastT: number | null = null;
  private images = new Map<string, HTMLImageElement>();

  constructor(pack: ScreenPack) {
    this.pack = pack;
  }

  setPack(pack: ScreenPack): void {
    this.pack = pack;
  }

  reset(): void {
    this.state.clear();
    this.lastT = null;
  }

  private st(id: string): LayerState {
    let s = this.state.get(id);
    if (!s) {
      s = { spin: 0, bolts: [], spawnCarry: 0 };
      this.state.set(id, s);
    }
    return s;
  }

  private image(asset: string): HTMLImageElement | null {
    const src = this.pack.assets?.[asset];
    if (!src || typeof Image === "undefined") return null;
    let img = this.images.get(src);
    if (!img) {
      img = new Image();
      img.src = src;
      this.images.set(src, img);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  }

  frame(ctx: CanvasRenderingContext2D, env: RenderEnv): void {
    const dt = this.lastT == null ? 0 : Math.min(0.25, Math.max(0, env.t - this.lastT));
    this.lastT = env.t;

    // Fill in the caller's coordinate space (the preview draws at 2× via setTransform).
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
    ctx.fillStyle = this.pack.background;
    ctx.fillRect(0, 0, SCREEN_W, SCREEN_H);
    ctx.restore();

    for (const layer of this.pack.layers) {
      if (layer.visible === false) continue;
      this.drawLayer(ctx, layer, env, dt);
    }
  }

  private drawLayer(ctx: CanvasRenderingContext2D, layer: Layer, env: RenderEnv, dt: number): void {
    const s = this.st(layer.id);
    const a = env.audio;
    const speedB = bindingLevel(layer, "speed", a);
    const speedMul = 1 + speedB.value;

    let scale = 1;
    let rotation = 0;
    let blinkOff = false;
    for (const anim of layer.animate ?? []) {
      if (anim.type === "spin") {
        s.spin = (s.spin + anim.speed * speedMul * dt) % 360;
        rotation = s.spin;
      } else if (anim.type === "pulse") {
        scale *= 1 + (anim.amount ?? 0.1) * Math.sin(2 * Math.PI * anim.speed * env.t);
      } else if (anim.type === "blink") {
        const phase = (env.t * anim.speed) % 1;
        if (phase >= (anim.amount ?? 0.5)) blinkOff = true;
      }
    }
    if (blinkOff) return;

    const scaleB = bindingLevel(layer, "scale", a);
    scale *= 1 + scaleB.value;

    let opacity = layer.opacity ?? 1;
    const opB = bindingLevel(layer, "opacity", a);
    if (opB.bound) {
      // Spec: opacity × ((1 − s) + min(s, Σ amount·level)), s = min(1, Σ amount).
      const s = Math.min(1, (layer.bind ?? []).filter((b) => b.target === "opacity").reduce((n, b) => n + b.amount, 0));
      opacity *= 1 - s + Math.min(s, opB.value);
    }
    if (opacity <= 0.001) return;

    ctx.save();
    ctx.globalAlpha = clamp01(opacity);
    if (layer.glow && layer.glow.radius > 0) {
      const glowB = bindingLevel(layer, "glow", a);
      ctx.shadowColor = layer.glow.color;
      ctx.shadowBlur = layer.glow.radius * (1 + glowB.value);
    } else {
      const glowB = bindingLevel(layer, "glow", a);
      if (glowB.bound && glowB.value > 0) {
        ctx.shadowColor = "#ffffff";
        ctx.shadowBlur = 12 * glowB.value;
      }
    }

    switch (layer.kind) {
      case "rect":
        this.rect(ctx, layer, scale, rotation);
        break;
      case "ring":
        this.ring(ctx, layer, scale, rotation, env);
        break;
      case "core":
        this.core(ctx, layer, scale);
        break;
      case "text":
        this.text(ctx, layer, scale, env);
        break;
      case "meter":
        this.meter(ctx, layer, env);
        break;
      case "arcs":
        this.arcs(ctx, layer, s, env, dt, scale);
        break;
      case "image":
        this.img(ctx, layer, scale, rotation, env);
        break;
      case "footswitches":
        this.footswitches(ctx, layer, env);
        break;
    }
    ctx.restore();
  }

  private rect(ctx: CanvasRenderingContext2D, l: RectLayer, scale: number, rotation: number) {
    const cx = l.x + l.w / 2;
    const cy = l.y + l.h / 2;
    ctx.translate(cx, cy);
    if (rotation) ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.roundRect(-l.w / 2, -l.h / 2, l.w, l.h, l.radius ?? 0);
    if (l.fill) {
      ctx.fillStyle = l.fill;
      ctx.fill();
    }
    if (l.stroke) {
      ctx.strokeStyle = l.stroke;
      ctx.lineWidth = l.strokeWidth ?? 1;
      ctx.stroke();
    }
  }

  private ring(ctx: CanvasRenderingContext2D, l: RingLayer, scale: number, rotation: number, env: RenderEnv) {
    ctx.translate(l.x, l.y);
    ctx.rotate((rotation * Math.PI) / 180);
    const r = l.r * scale;
    ctx.lineWidth = l.width;
    const segs = Math.round(l.segments ?? 0);
    if (segs <= 0) {
      ctx.strokeStyle = l.color;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
      return;
    }
    const valueB = bindingLevel(l, "value", env.audio);
    const lit = valueB.bound ? Math.round(clamp01(valueB.value) * segs) : segs;
    const step = (Math.PI * 2) / segs;
    const span = step * (1 - (l.gap ?? 0.3));
    for (let k = 0; k < segs; k++) {
      const dim = k >= lit || (l.dimColor != null && k % 3 === 0);
      ctx.strokeStyle = dim ? l.dimColor ?? "#202020" : l.color;
      const a0 = -Math.PI / 2 + k * step;
      ctx.beginPath();
      ctx.arc(0, 0, r, a0, a0 + span);
      ctx.stroke();
    }
  }

  private core(ctx: CanvasRenderingContext2D, l: CoreLayer, scale: number) {
    const r = Math.max(0.5, l.r * scale);
    const g = ctx.createRadialGradient(l.x, l.y, 0, l.x, l.y, r);
    g.addColorStop(0, l.color);
    g.addColorStop(1, l.edge);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(l.x, l.y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  private text(ctx: CanvasRenderingContext2D, l: TextLayer, scale: number, env: RenderEnv) {
    const size = l.size * scale;
    const family = l.mono ? "ui-monospace, Menlo, monospace" : "system-ui, sans-serif";
    ctx.font = `${l.bold ? "700 " : ""}${size}px ${family}`;
    ctx.fillStyle = l.color;
    ctx.textBaseline = "top";
    ctx.textAlign = l.align ?? "left";
    ctx.fillText(fillTokens(l.text, env), l.x, l.y);
  }

  private meter(ctx: CanvasRenderingContext2D, l: MeterLayer, env: RenderEnv) {
    const valueB = bindingLevel(l, "value", env.audio);
    // Spec: a value binding acts as extra gain on the meter's own source.
    const level = clamp01(env.audio[l.source] * (1 + (valueB.bound ? valueB.value : 0)));
    const n = Math.max(1, Math.round(l.segments));
    const vertical = l.h >= l.w;
    const lit = Math.round(level * n);
    const gap = 2;
    for (let k = 0; k < n; k++) {
      const on = k < lit;
      const peak = k >= Math.floor(n * 0.8);
      ctx.fillStyle = on ? (peak && l.peakColor ? l.peakColor : l.color) : l.offColor ?? "#1e2026";
      if (vertical) {
        const sh = (l.h - gap * (n - 1)) / n;
        const y = l.y + l.h - (k + 1) * sh - k * gap;
        ctx.fillRect(l.x, y, l.w, sh);
      } else {
        const sw = (l.w - gap * (n - 1)) / n;
        ctx.fillRect(l.x + k * (sw + gap), l.y, sw, l.h);
      }
    }
  }

  private arcs(
    ctx: CanvasRenderingContext2D,
    l: ArcsLayer,
    s: LayerState,
    env: RenderEnv,
    dt: number,
    scale: number,
  ) {
    const densB = bindingLevel(l, "density", env.audio);
    const drive = densB.bound ? clamp01(densB.value) : clamp01(env.audio.in);
    s.spawnCarry += l.density * drive * dt;
    const rand = rng(hash(l.id) ^ Math.floor(env.t * 1000));
    while (s.spawnCarry >= 1 && s.bolts.length < 24) {
      s.spawnCarry -= 1;
      s.bolts.push({ angle: rand() * Math.PI * 2, life: 0.18, seed: Math.floor(rand() * 1e9) });
    }
    if (s.spawnCarry >= 1) s.spawnCarry = 0;
    ctx.strokeStyle = l.color;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";
    for (const b of s.bolts) {
      const jr = rng(b.seed);
      ctx.beginPath();
      for (let k = 0; k <= 6; k++) {
        const rr = (l.r0 + ((l.r1 - l.r0) * k) / 6) * scale;
        const jit = k === 0 || k === 6 ? 0 : (jr() - 0.5) * 0.36;
        const x = l.x + Math.cos(b.angle + jit) * rr;
        const y = l.y + Math.sin(b.angle + jit) * rr;
        if (k === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      b.life -= dt;
    }
    s.bolts = s.bolts.filter((b) => b.life > 0);
  }

  private img(ctx: CanvasRenderingContext2D, l: ImageLayer, scale: number, rotation: number, env: RenderEnv) {
    const im = this.image(l.asset);
    const cx = l.x + l.w / 2;
    const cy = l.y + l.h / 2;
    ctx.translate(cx, cy);
    if (rotation) ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(scale, scale);
    if (!im) {
      ctx.strokeStyle = "#555";
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(-l.w / 2, -l.h / 2, l.w, l.h);
      return;
    }
    const frames = Math.max(1, Math.round(l.frames ?? 1));
    if (frames === 1) {
      ctx.drawImage(im, -l.w / 2, -l.h / 2, l.w, l.h);
      return;
    }
    const fw = im.naturalWidth / frames;
    const idx = Math.floor(env.t * (l.fps ?? 10)) % frames;
    ctx.drawImage(im, idx * fw, 0, fw, im.naturalHeight, -l.w / 2, -l.h / 2, l.w, l.h);
  }

  private footswitches(ctx: CanvasRenderingContext2D, l: FootswitchesLayer, env: RenderEnv) {
    const fs = env.data.footswitches.length ? env.data.footswitches : [{ name: "—", on: false }];
    const gap = 8;
    const bw = (l.w - gap * (fs.length - 1)) / fs.length;
    ctx.font = `700 ${Math.min(12, l.h * 0.45)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const glow = ctx.shadowBlur;
    fs.forEach((f, i) => {
      const x = l.x + i * (bw + gap);
      ctx.beginPath();
      ctx.roundRect(x, l.y, bw, l.h, 5);
      // Tinted fill and label without glow (an opaque shadow would show through
      // the translucent fill); only the outline of an "on" switch glows.
      ctx.shadowBlur = 0;
      ctx.fillStyle = f.on ? `${l.onColor.slice(0, 7)}33` : "#00000066";
      ctx.fill();
      ctx.shadowBlur = f.on ? glow : 0;
      ctx.lineWidth = 2;
      ctx.strokeStyle = f.on ? l.onColor : l.offColor;
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = f.on ? l.onColor : l.textColor ?? l.offColor;
      ctx.fillText(f.name.slice(0, 10).toUpperCase(), x + bw / 2, l.y + l.h / 2 + 1);
    });
  }
}

/** Simulated guitar envelope for previews without a Pi (picked notes + a chord). */
export function simulatedAudio(t: number): RenderEnv["audio"] {
  const loop = t % 4;
  const hits: [number, number][] = [
    [0.1, 0.55],
    [0.7, 0.45],
    [1.3, 0.6],
    [1.9, 0.95],
    [2.9, 0.5],
    [3.4, 0.7],
  ];
  let level = 0.06;
  let onset = 0;
  for (const [start, amp] of hits) {
    if (loop >= start) {
      const age = loop - start;
      level += amp * Math.exp(-age * 3.2);
      onset = Math.max(onset, amp * Math.exp(-age * 18));
    }
  }
  const lv = clamp01(level);
  return { in: lv, out: clamp01(lv * 0.85), onset: clamp01(onset) };
}
