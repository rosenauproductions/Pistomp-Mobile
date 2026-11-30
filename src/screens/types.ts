/**
 * Screen pack format v1 — see docs/SCREEN-PACKS.md.
 *
 * A pack is one JSON document (`*.pspack.json`). It is declarative only: no
 * code, so packs are safe to share. The same document is rendered by the
 * phone preview (Canvas) and, from Phase 2, by pi-stomp on the pedal LCD
 * (pygame).
 */

export const PACK_FORMAT = "pistomp-screen";
export const PACK_VERSION = 1;
export const SCREEN_W = 320;
export const SCREEN_H = 240;

/** Live inputs a layer can react to. All normalised 0–1. */
export type AudioSource = "in" | "out" | "onset";

/** Layer properties an audio source can drive. */
export type BindTarget = "scale" | "opacity" | "glow" | "speed" | "value" | "density";

export interface Binding {
  source: AudioSource;
  target: BindTarget;
  /** How strongly the source moves the target (0–4). */
  amount: number;
}

export type AnimationType = "spin" | "pulse" | "blink";

export interface Animation {
  type: AnimationType;
  /** spin: degrees/second · pulse/blink: cycles/second. */
  speed: number;
  /** pulse: scale swing (0–1) · blink: duty cycle (0–1) · spin: unused. */
  amount?: number;
}

export interface Glow {
  color: string;
  /** Blur radius in pixels (0–24). */
  radius: number;
}

interface LayerBase {
  /** Unique within the pack. */
  id: string;
  /** Human label in the editor. */
  label?: string;
  /** Anchor in screen pixels (centre for round layers, top-left otherwise). */
  x: number;
  y: number;
  visible?: boolean;
  opacity?: number;
  glow?: Glow;
  animate?: Animation[];
  bind?: Binding[];
}

export interface RectLayer extends LayerBase {
  kind: "rect";
  w: number;
  h: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  radius?: number;
}

export interface RingLayer extends LayerBase {
  kind: "ring";
  r: number;
  width: number;
  color: string;
  /** 0 = solid ring; otherwise number of segments. */
  segments?: number;
  /** Fraction of each segment left dark (0–0.9). */
  gap?: number;
  /** Colour for every 3rd "off" segment when segmented (optional). */
  dimColor?: string;
}

export interface CoreLayer extends LayerBase {
  kind: "core";
  r: number;
  /** Centre colour. */
  color: string;
  /** Edge colour of the radial gradient. */
  edge: string;
}

export interface TextLayer extends LayerBase {
  kind: "text";
  /** May contain {tokens} — see TEXT_TOKENS. */
  text: string;
  size: number;
  color: string;
  align?: "left" | "center" | "right";
  bold?: boolean;
  mono?: boolean;
}

export interface MeterLayer extends LayerBase {
  kind: "meter";
  w: number;
  h: number;
  source: "in" | "out";
  segments: number;
  color: string;
  peakColor?: string;
  offColor?: string;
}

export interface ArcsLayer extends LayerBase {
  kind: "arcs";
  /** Inner and outer radius of the bolts. */
  r0: number;
  r1: number;
  color: string;
  /** Bolts per second at full level (0–60). */
  density: number;
}

export interface ImageLayer extends LayerBase {
  kind: "image";
  /** Key into pack.assets. */
  asset: string;
  w: number;
  h: number;
  /** Sprite sheet: frames laid out horizontally, played at fps. */
  frames?: number;
  fps?: number;
}

export interface FootswitchesLayer extends LayerBase {
  kind: "footswitches";
  w: number;
  h: number;
  onColor: string;
  offColor: string;
  textColor?: string;
}

export type Layer =
  | RectLayer
  | RingLayer
  | CoreLayer
  | TextLayer
  | MeterLayer
  | ArcsLayer
  | ImageLayer
  | FootswitchesLayer;

export type LayerKind = Layer["kind"];

/**
 * "Total interface control" for pi-stomp's own screens (applied by the LCD in
 * Phase 3). The stage screen itself is fully defined by `layers`.
 */
export interface PedalUiStyle {
  palette?: {
    background?: string;
    text?: string;
    accent?: string;
    tileOn?: string;
    tileOff?: string;
  };
  /** Built-in pi-stomp elements to hide, e.g. "snapshot", "footswitchLabels". */
  hide?: string[];
}

export interface ScreenPack {
  format: typeof PACK_FORMAT;
  version: typeof PACK_VERSION;
  /** [a-z0-9-], 1–40 chars. */
  id: string;
  name: string;
  author?: string;
  description?: string;
  license?: string;
  /**
   * "static" (default): drawn when the pedalboard, snapshot or footswitches
   * change, and otherwise left alone — no extra LCD noise. "animated": redrawn
   * at `fps`; every LCD update is a faint tick on high-gain pedalboards, so
   * continuous animation becomes an audible buzz there.
   */
  motion?: "static" | "animated";
  /** Frame cap on the pedal when animated (5–30). */
  fps?: number;
  background: string;
  layers: Layer[];
  style?: PedalUiStyle;
  /** name → data:image/(png|jpeg|gif);base64,… */
  assets?: Record<string, string>;
}

export interface FootswitchState {
  name: string;
  on: boolean;
}

/** Everything a frame needs besides the pack itself. */
export interface RenderEnv {
  /** Seconds since the screen started. */
  t: number;
  audio: { in: number; out: number; onset: number };
  data: {
    pedalboard: string;
    snapshot: string;
    bpm?: number;
    footswitches: FootswitchState[];
  };
}

/** Tokens available in text layers. */
export const TEXT_TOKENS = ["{pedalboard}", "{snapshot}", "{bpm}", "{in%}", "{out%}"] as const;

export function isAnimated(pack: Pick<ScreenPack, "motion">): boolean {
  return pack.motion === "animated";
}

export const LAYER_KINDS: LayerKind[] = [
  "rect",
  "ring",
  "core",
  "text",
  "meter",
  "arcs",
  "image",
  "footswitches",
];
