import type { Layer } from "./types";

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Approximate editor bounds of a layer (for tap-to-select and the selection box). */
export function layerBounds(l: Layer): Bounds {
  switch (l.kind) {
    case "rect":
    case "meter":
    case "image":
    case "footswitches":
      return { x: l.x, y: l.y, w: l.w, h: l.h };
    case "ring":
      return { x: l.x - l.r - l.width / 2, y: l.y - l.r - l.width / 2, w: 2 * l.r + l.width, h: 2 * l.r + l.width };
    case "core":
      return { x: l.x - l.r, y: l.y - l.r, w: 2 * l.r, h: 2 * l.r };
    case "arcs":
      return { x: l.x - l.r1, y: l.y - l.r1, w: 2 * l.r1, h: 2 * l.r1 };
    case "text": {
      const w = Math.max(8, l.text.length * l.size * 0.6);
      const x = l.align === "center" ? l.x - w / 2 : l.align === "right" ? l.x - w : l.x;
      return { x, y: l.y, w, h: l.size * 1.2 };
    }
  }
}

/**
 * Layer to select under a point: the smallest visible layer that contains it
 * (so a core inside rings and arcs is still reachable), topmost on ties.
 */
export function hitTest(layers: Layer[], px: number, py: number): Layer | null {
  let best: Layer | null = null;
  let bestArea = Infinity;
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i];
    if (l.visible === false) continue;
    const b = layerBounds(l);
    if (px < b.x || px > b.x + b.w || py < b.y || py > b.y + b.h) continue;
    const area = b.w * b.h;
    if (area < bestArea) {
      best = l;
      bestArea = area;
    }
  }
  return best;
}
