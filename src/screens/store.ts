/**
 * Where screen packs live.
 *
 * - On Pi-Stomp: `pistomp-screens-api` behind nginx at /pistomp/screens/
 *   (packs in /home/pistomp/data/screens/, next to pedalboards).
 * - Elsewhere (local dev, MOD Desktop): browser localStorage, so the editor
 *   still works as a design tool.
 *
 * Built-in packs ship with the app and are read-only.
 */
import { isPiStompMode } from "../lib/runtimeMode";
import { BUILTIN_PACKS, isBuiltinPack } from "./builtin";
import type { ScreenPack } from "./types";
import { validatePack } from "./validate";

export interface PackSummary {
  id: string;
  name: string;
  author?: string;
  builtin: boolean;
  updated?: string;
}

export interface Assignments {
  /** Pack shown when a pedalboard has none of its own. */
  default: string | null;
  /** Pedalboard bundle path → pack id. */
  pedalboards: Record<string, string>;
}

export type SaveResult = { ok: true } | { ok: false; errors: string[] };

const LOCAL_KEY = "pistomp-mobile-screen-packs";
const LOCAL_ASSIGN_KEY = "pistomp-mobile-screen-assignments";
const EMPTY_ASSIGNMENTS: Assignments = { default: null, pedalboards: {} };

function api(path: string): string {
  return `/pistomp/screens${path.startsWith("/") ? path : `/${path}`}`;
}

function useApi(): boolean {
  return isPiStompMode();
}

function readLocal(): Record<string, ScreenPack> {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    return raw ? (JSON.parse(raw) as Record<string, ScreenPack>) : {};
  } catch {
    return {};
  }
}

function writeLocal(packs: Record<string, ScreenPack>): void {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(packs));
}

async function postJson(path: string, body: unknown): Promise<SaveResult> {
  try {
    const res = await fetch(api(path), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; errors?: string[]; error?: string };
    if (res.ok && data.ok !== false) return { ok: true };
    return { ok: false, errors: data.errors ?? [data.error ?? `HTTP ${res.status}`] };
  } catch (e) {
    return { ok: false, errors: [`Couldn't reach the Pi: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

export async function listPacks(): Promise<PackSummary[]> {
  const builtins: PackSummary[] = BUILTIN_PACKS.map((p) => ({
    id: p.id,
    name: p.name,
    author: p.author,
    builtin: true,
  }));
  let user: PackSummary[] = [];
  if (useApi()) {
    try {
      const res = await fetch(api("/packs"), { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data = (await res.json()) as { packs?: PackSummary[] };
        user = (data.packs ?? []).map((p) => ({ ...p, builtin: false }));
      }
    } catch {
      /* API down: show built-ins only */
    }
  } else {
    user = Object.values(readLocal()).map((p) => ({ id: p.id, name: p.name, author: p.author, builtin: false }));
  }
  user.sort((a, b) => a.name.localeCompare(b.name));
  return [...builtins, ...user.filter((p) => !isBuiltinPack(p.id))];
}

export async function getPack(id: string): Promise<ScreenPack | null> {
  const builtin = BUILTIN_PACKS.find((p) => p.id === id);
  if (builtin) return structuredClone(builtin);
  if (!useApi()) return readLocal()[id] ?? null;
  try {
    const res = await fetch(api(`/packs/${encodeURIComponent(id)}`), {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const v = validatePack(await res.json());
    return v.ok ? v.pack : null;
  } catch {
    return null;
  }
}

export async function savePack(pack: ScreenPack): Promise<SaveResult> {
  if (isBuiltinPack(pack.id)) {
    return { ok: false, errors: ["Built-in packs are read-only — duplicate it first."] };
  }
  const v = validatePack(pack, JSON.stringify(pack).length);
  if (!v.ok) return v;
  if (!useApi()) {
    try {
      const all = readLocal();
      all[pack.id] = pack;
      writeLocal(all);
      return { ok: true };
    } catch (e) {
      return { ok: false, errors: [`Browser storage is full or blocked: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  return postJson(`/packs/${encodeURIComponent(pack.id)}`, pack);
}

export async function deletePack(id: string): Promise<SaveResult> {
  if (isBuiltinPack(id)) return { ok: false, errors: ["Built-in packs can't be deleted."] };
  if (!useApi()) {
    const all = readLocal();
    delete all[id];
    writeLocal(all);
    return { ok: true };
  }
  return postJson(`/packs/${encodeURIComponent(id)}/delete`, {});
}

export async function getAssignments(): Promise<Assignments> {
  if (!useApi()) {
    try {
      const raw = localStorage.getItem(LOCAL_ASSIGN_KEY);
      return raw ? { ...EMPTY_ASSIGNMENTS, ...(JSON.parse(raw) as Assignments) } : { ...EMPTY_ASSIGNMENTS };
    } catch {
      return { ...EMPTY_ASSIGNMENTS };
    }
  }
  try {
    const res = await fetch(api("/assignments"), { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ...EMPTY_ASSIGNMENTS };
    return { ...EMPTY_ASSIGNMENTS, ...((await res.json()) as Assignments) };
  } catch {
    return { ...EMPTY_ASSIGNMENTS };
  }
}

/** pedalboard = bundle path, or null to set the default screen. packId null clears. */
export async function setAssignment(pedalboard: string | null, packId: string | null): Promise<SaveResult> {
  if (!useApi()) {
    const cur = await getAssignments();
    if (pedalboard == null) cur.default = packId;
    else if (packId == null) delete cur.pedalboards[pedalboard];
    else cur.pedalboards[pedalboard] = packId;
    localStorage.setItem(LOCAL_ASSIGN_KEY, JSON.stringify(cur));
    return { ok: true };
  }
  return postJson("/assignments", { pedalboard, packId });
}

/** A copy with a fresh id/name, safe to edit. */
export function duplicatePack(pack: ScreenPack, existingIds: string[]): ScreenPack {
  const base = `${pack.id.replace(/-copy(?:-\d+)?$/, "")}-copy`.slice(0, 34);
  let id = base;
  for (let n = 2; existingIds.includes(id); n++) id = `${base}-${n}`;
  return { ...structuredClone(pack), id, name: `${pack.name} (copy)`.slice(0, 60), author: undefined };
}

export function packFileName(pack: ScreenPack): string {
  return `${pack.id}.pspack.json`;
}
