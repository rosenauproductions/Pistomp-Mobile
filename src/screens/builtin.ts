import chronoCore from "./builtin/chrono-core.pspack.json";
import bigBoard from "./builtin/big-board.pspack.json";
import backdrop from "./builtin/backdrop.pspack.json";
import type { ScreenPack } from "./types";

/** Packs shipped with the app (read-only; duplicate to edit). */
export const BUILTIN_PACKS: ScreenPack[] = [
  backdrop as ScreenPack,
  bigBoard as ScreenPack,
  chronoCore as ScreenPack,
];

export function isBuiltinPack(id: string): boolean {
  return BUILTIN_PACKS.some((p) => p.id === id);
}
