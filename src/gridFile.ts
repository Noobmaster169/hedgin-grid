import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GridState } from "./grid.js";
import type { SyncMarks } from "./store/store.js";

const NO_MARKS: SyncMarks = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };

/** The grid and the engine's sync marks in one file (`{ grid, sync }`), replaced whole. */
export function writeGridFile(file: string, grid: GridState, sync: SyncMarks): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ grid, sync }, null, 1));
  renameSync(`${file}.tmp`, file);
}

/** `{ grid, sync }`, or the bare grid (or null) an older version saved: that one loads with zero marks. */
export function readGridFile(file: string): { state: GridState; sync: SyncMarks } | null {
  if (!existsSync(file)) return null;
  const j = JSON.parse(readFileSync(file, "utf8")) as { grid: GridState | null; sync?: SyncMarks } | GridState | null;
  if (!j) return null;
  if ("config" in j) return { state: j, sync: { ...NO_MARKS } };
  return j.grid ? { state: j.grid, sync: { ...NO_MARKS, ...j.sync } } : null;
}
