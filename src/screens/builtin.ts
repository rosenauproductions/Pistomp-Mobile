import chronoCore from "./builtin/chrono-core.pspack.json";
import bigBoard from "./builtin/big-board.pspack.json";
import type { ScreenPack } from "./types";

/** Packs shipped with the app (read-only; duplicate to edit). */
export const BUILTIN_PACKS: ScreenPack[] = [chronoCore as ScreenPack, bigBoard as ScreenPack];

export function isBuiltinPack(id: string): boolean {
  return BUILTIN_PACKS.some((p) => p.id === id);
}
