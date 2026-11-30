import { PACK_FORMAT, PACK_VERSION, type Layer, type LayerKind, type ScreenPack } from "./types";

export const KIND_LABELS: Record<LayerKind, string> = {
  rect: "Box / panel",
  ring: "Ring",
  core: "Glowing core",
  text: "Text",
  meter: "Level meter",
  arcs: "Lightning arcs",
  image: "Image / sprite",
  footswitches: "Footswitch row",
};

export function newLayer(kind: LayerKind, existingIds: string[], assetKeys: string[]): Layer {
  let n = 1;
  while (existingIds.includes(`${kind}-${n}`)) n++;
  const id = `${kind}-${n}`;
  switch (kind) {
    case "rect":
      return { id, kind, x: 40, y: 40, w: 120, h: 80, fill: "#1a1d24", stroke: "#464a52", strokeWidth: 2, radius: 8 };
    case "ring":
      return { id, kind, x: 160, y: 120, r: 50, width: 4, color: "#3dd68c", segments: 0 };
    case "core":
      return {
        id,
        kind,
        x: 160,
        y: 120,
        r: 20,
        color: "#ffffff",
        edge: "#3dd68c",
        glow: { color: "#3dd68c", radius: 12 },
        bind: [{ source: "in", target: "scale", amount: 1 }],
      };
    case "text":
      return { id, kind, x: 160, y: 110, text: "{pedalboard}", size: 16, color: "#e8ecf1", align: "center", bold: true };
    case "meter":
      return { id, kind, x: 20, y: 200, w: 280, h: 10, source: "in", segments: 20, color: "#3dd68c", peakColor: "#e85d5d" };
    case "arcs":
      return {
        id,
        kind,
        x: 160,
        y: 120,
        r0: 20,
        r1: 60,
        color: "#e8fbff",
        density: 25,
        glow: { color: "#3cdcff", radius: 6 },
        bind: [{ source: "onset", target: "density", amount: 1.5 }],
      };
    case "image":
      return { id, kind, x: 120, y: 80, w: 80, h: 80, asset: assetKeys[0] ?? "" };
    case "footswitches":
      return { id, kind, x: 12, y: 204, w: 296, h: 28, onColor: "#3dd68c", offColor: "#2a3340", textColor: "#8b96a8" };
  }
}

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 34);
  return s || "screen";
}

export function uniqueId(base: string, existing: string[]): string {
  let id = base.slice(0, 40);
  for (let n = 2; existing.includes(id); n++) id = `${base.slice(0, 36)}-${n}`;
  return id;
}

export function blankPack(existingIds: string[]): ScreenPack {
  return {
    format: PACK_FORMAT,
    version: PACK_VERSION,
    id: uniqueId("my-screen", existingIds),
    name: "My screen",
    motion: "static",
    background: "#000000",
    layers: [
      { id: "title", label: "Pedalboard name", kind: "text", x: 160, y: 20, text: "{pedalboard}", size: 22, color: "#ffffff", align: "center", bold: true },
      { id: "snapshot", label: "Snapshot", kind: "text", x: 160, y: 52, text: "{snapshot}", size: 14, color: "#3dd68c", align: "center" },
      { id: "footswitches", label: "Footswitches", kind: "footswitches", x: 12, y: 204, w: 296, h: 28, onColor: "#3dd68c", offColor: "#2a3340", textColor: "#8b96a8" },
    ],
  };
}
