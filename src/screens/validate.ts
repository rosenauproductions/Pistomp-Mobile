/**
 * Screen pack validation. Mirrors `validate_pack()` in
 * scripts/pistomp-screens-api.py — the server check is authoritative; this one
 * gives the editor immediate feedback. Keep the two in sync (docs/SCREEN-PACKS.md).
 */
import {
  LAYER_KINDS,
  PACK_FORMAT,
  PACK_VERSION,
  type Layer,
  type ScreenPack,
} from "./types";

export const LIMITS = {
  maxPackChars: 4_000_000,
  maxLayers: 64,
  maxAnimations: 4,
  maxBindings: 4,
  maxAssets: 16,
  maxAssetChars: 1_500_000,
  maxText: 120,
  coordMin: -320,
  coordMax: 640,
} as const;

export const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LAYER_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ASSET_KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const DATA_URI_RE = /^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+=*$/;

const ANIM_TYPES = ["spin", "pulse", "blink"];
const BIND_SOURCES = ["in", "out", "onset"];
const BIND_TARGETS = ["scale", "opacity", "glow", "speed", "value", "density"];

/** Required numeric fields per kind, with [min, max]. */
const NUMS: Record<string, Record<string, [number, number]>> = {
  rect: { w: [1, 640], h: [1, 480] },
  ring: { r: [1, 400], width: [1, 200] },
  core: { r: [1, 400] },
  text: { size: [6, 96] },
  meter: { w: [2, 320], h: [2, 240], segments: [1, 64] },
  arcs: { r0: [0, 400], r1: [1, 400], density: [0, 60] },
  image: { w: [1, 640], h: [1, 480] },
  footswitches: { w: [10, 640], h: [8, 240] },
};

/** Required colour fields per kind. */
const COLORS: Record<string, string[]> = {
  rect: [],
  ring: ["color"],
  core: ["color", "edge"],
  text: ["color"],
  meter: ["color"],
  arcs: ["color"],
  image: [],
  footswitches: ["onColor", "offColor"],
};

/** Optional colour fields (validated when present). */
const OPT_COLORS = ["fill", "stroke", "dimColor", "peakColor", "offColor", "textColor"];

export type ValidationResult =
  | { ok: true; pack: ScreenPack }
  | { ok: false; errors: string[] };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function checkLayer(
  raw: unknown,
  i: number,
  ids: Set<string>,
  assets: Record<string, string>,
  errs: string[],
): void {
  const at = `layers[${i}]`;
  if (!isObj(raw)) {
    errs.push(`${at}: must be an object`);
    return;
  }
  const kind = raw.kind;
  if (typeof kind !== "string" || !LAYER_KINDS.includes(kind as Layer["kind"])) {
    errs.push(`${at}: unknown kind ${JSON.stringify(kind)}`);
    return;
  }
  const where = `${at} (${kind})`;
  if (typeof raw.id !== "string" || !LAYER_ID_RE.test(raw.id)) {
    errs.push(`${where}: id must be 1–40 letters, digits, - or _`);
  } else if (ids.has(raw.id)) {
    errs.push(`${where}: duplicate id "${raw.id}"`);
  } else {
    ids.add(raw.id);
  }
  for (const k of ["x", "y"]) {
    const v = raw[k];
    if (!finite(v) || v < LIMITS.coordMin || v > LIMITS.coordMax) {
      errs.push(`${where}: ${k} must be a number between ${LIMITS.coordMin} and ${LIMITS.coordMax}`);
    }
  }
  for (const [k, [lo, hi]] of Object.entries(NUMS[kind])) {
    const v = raw[k];
    if (!finite(v) || v < lo || v > hi) errs.push(`${where}: ${k} must be ${lo}–${hi}`);
  }
  for (const k of COLORS[kind]) {
    if (typeof raw[k] !== "string" || !COLOR_RE.test(raw[k] as string)) {
      errs.push(`${where}: ${k} must be a #rgb / #rrggbb / #rrggbbaa colour`);
    }
  }
  for (const k of OPT_COLORS) {
    if (raw[k] !== undefined && (typeof raw[k] !== "string" || !COLOR_RE.test(raw[k] as string))) {
      errs.push(`${where}: ${k} must be a colour`);
    }
  }
  if (raw.opacity !== undefined && (!finite(raw.opacity) || raw.opacity < 0 || raw.opacity > 1)) {
    errs.push(`${where}: opacity must be 0–1`);
  }
  if (raw.glow !== undefined) {
    const g = raw.glow;
    if (!isObj(g) || typeof g.color !== "string" || !COLOR_RE.test(g.color) || !finite(g.radius) || g.radius < 0 || g.radius > 24) {
      errs.push(`${where}: glow needs a colour and radius 0–24`);
    }
  }
  if (kind === "text") {
    if (typeof raw.text !== "string" || raw.text.length > LIMITS.maxText) {
      errs.push(`${where}: text must be up to ${LIMITS.maxText} characters`);
    }
    if (raw.align !== undefined && !["left", "center", "right"].includes(raw.align as string)) {
      errs.push(`${where}: align must be left, center or right`);
    }
  }
  if (kind === "meter" && !["in", "out"].includes(raw.source as string)) {
    errs.push(`${where}: source must be "in" or "out"`);
  }
  if (kind === "ring") {
    if (raw.segments !== undefined && (!finite(raw.segments) || raw.segments < 0 || raw.segments > 120)) {
      errs.push(`${where}: segments must be 0–120`);
    }
    if (raw.gap !== undefined && (!finite(raw.gap) || raw.gap < 0 || raw.gap > 0.9)) {
      errs.push(`${where}: gap must be 0–0.9`);
    }
  }
  if (kind === "image") {
    if (typeof raw.asset !== "string" || !(raw.asset in assets)) {
      errs.push(`${where}: asset "${String(raw.asset)}" is not in the pack`);
    }
    if (raw.frames !== undefined && (!finite(raw.frames) || raw.frames < 1 || raw.frames > 64)) {
      errs.push(`${where}: frames must be 1–64`);
    }
    if (raw.fps !== undefined && (!finite(raw.fps) || raw.fps < 1 || raw.fps > 30)) {
      errs.push(`${where}: fps must be 1–30`);
    }
  }
  if (raw.animate !== undefined) {
    if (!Array.isArray(raw.animate) || raw.animate.length > LIMITS.maxAnimations) {
      errs.push(`${where}: animate must be a list of up to ${LIMITS.maxAnimations}`);
    } else {
      raw.animate.forEach((a, j) => {
        if (!isObj(a) || !ANIM_TYPES.includes(a.type as string) || !finite(a.speed) || Math.abs(a.speed) > 2000) {
          errs.push(`${where}: animate[${j}] needs type spin/pulse/blink and speed`);
        } else if (a.amount !== undefined && (!finite(a.amount) || a.amount < 0 || a.amount > 1)) {
          errs.push(`${where}: animate[${j}].amount must be 0–1`);
        }
      });
    }
  }
  if (raw.bind !== undefined) {
    if (!Array.isArray(raw.bind) || raw.bind.length > LIMITS.maxBindings) {
      errs.push(`${where}: bind must be a list of up to ${LIMITS.maxBindings}`);
    } else {
      raw.bind.forEach((b, j) => {
        if (
          !isObj(b) ||
          !BIND_SOURCES.includes(b.source as string) ||
          !BIND_TARGETS.includes(b.target as string) ||
          !finite(b.amount) ||
          b.amount < 0 ||
          b.amount > 4
        ) {
          errs.push(`${where}: bind[${j}] needs source in/out/onset, a target and amount 0–4`);
        }
      });
    }
  }
}

export function validatePack(raw: unknown, rawChars?: number): ValidationResult {
  const errs: string[] = [];
  if (rawChars !== undefined && rawChars > LIMITS.maxPackChars) {
    return { ok: false, errors: [`Pack is too large (${rawChars} > ${LIMITS.maxPackChars} characters)`] };
  }
  if (!isObj(raw)) return { ok: false, errors: ["Pack must be a JSON object"] };
  if (raw.format !== PACK_FORMAT) errs.push(`format must be "${PACK_FORMAT}"`);
  if (raw.version !== PACK_VERSION) errs.push(`version must be ${PACK_VERSION}`);
  if (typeof raw.id !== "string" || !PACK_ID_RE.test(raw.id)) {
    errs.push("id must be 1–40 lowercase letters, digits or -");
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0 || raw.name.length > 60) {
    errs.push("name must be 1–60 characters");
  }
  for (const k of ["author", "description", "license"]) {
    if (raw[k] !== undefined && (typeof raw[k] !== "string" || (raw[k] as string).length > 280)) {
      errs.push(`${k} must be text up to 280 characters`);
    }
  }
  if (raw.motion !== undefined && raw.motion !== "static" && raw.motion !== "animated") {
    errs.push('motion must be "static" or "animated"');
  }
  if (raw.fps !== undefined && (!finite(raw.fps) || raw.fps < 5 || raw.fps > 30)) {
    errs.push("fps must be 5–30");
  }
  if (typeof raw.background !== "string" || !COLOR_RE.test(raw.background)) {
    errs.push("background must be a colour");
  }

  const assets: Record<string, string> = {};
  if (raw.assets !== undefined) {
    if (!isObj(raw.assets)) {
      errs.push("assets must be an object");
    } else {
      const entries = Object.entries(raw.assets);
      if (entries.length > LIMITS.maxAssets) errs.push(`at most ${LIMITS.maxAssets} assets`);
      for (const [k, v] of entries) {
        if (!ASSET_KEY_RE.test(k)) errs.push(`asset name "${k}" is not allowed`);
        else if (typeof v !== "string" || !DATA_URI_RE.test(v)) {
          errs.push(`asset "${k}" must be a base64 PNG, JPEG or GIF data URI`);
        } else if (v.length > LIMITS.maxAssetChars) {
          errs.push(`asset "${k}" is too large`);
        } else {
          assets[k] = v;
        }
      }
    }
  }

  if (!Array.isArray(raw.layers)) {
    errs.push("layers must be a list");
  } else {
    if (raw.layers.length > LIMITS.maxLayers) errs.push(`at most ${LIMITS.maxLayers} layers`);
    const ids = new Set<string>();
    raw.layers.slice(0, LIMITS.maxLayers).forEach((l, i) => checkLayer(l, i, ids, assets, errs));
  }

  if (raw.style !== undefined) {
    const s = raw.style;
    if (!isObj(s)) {
      errs.push("style must be an object");
    } else {
      if (s.palette !== undefined) {
        if (!isObj(s.palette)) errs.push("style.palette must be an object");
        else {
          for (const [k, v] of Object.entries(s.palette)) {
            if (!["background", "text", "accent", "tileOn", "tileOff"].includes(k)) {
              errs.push(`style.palette.${k} is not a known colour`);
            } else if (typeof v !== "string" || !COLOR_RE.test(v)) {
              errs.push(`style.palette.${k} must be a colour`);
            }
          }
        }
      }
      if (s.hide !== undefined && (!Array.isArray(s.hide) || s.hide.some((h) => typeof h !== "string" || h.length > 40) || s.hide.length > 32)) {
        errs.push("style.hide must be a list of element names");
      }
    }
  }

  return errs.length ? { ok: false, errors: errs } : { ok: true, pack: raw as unknown as ScreenPack };
}

/** Parse + validate a pack file's text. */
export function parsePackText(text: string): ValidationResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  return validatePack(raw, text.length);
}
