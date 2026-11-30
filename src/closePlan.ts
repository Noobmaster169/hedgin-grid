/**
 * What a close sends, shared by the engine and the terminal's Stop modal so the size shown is the size
 * sent. `base` = the position held before the grid (close only the grid's part), or null for the whole
 * position. `expected`: given for a halted grid, the position when it halted (`haltedPosition`, its base included):
 * a position back at the base has nothing to close; any other position that is not `expected` changed since the
 * halt, so the grid's part is not known and nothing is closed. Pure, no imports (the web app imports it too).
 */
export type ClosePlan = { side: "buy" | "sell"; lots: number } | { nothing: string };

export const NOT_EXPECTED = "your position is not what it was when the grid halted, so the grid's part of it is not known and nothing is closed. Close it from the Position view if you want out";

export function closePlan(positionLots: number, base: number | null, expected?: number): ClosePlan {
  if (base !== null && expected !== undefined && positionLots !== expected && positionLots !== base) return { nothing: NOT_EXPECTED };
  const part = base === null ? positionLots : positionLots - base;
  if (part === 0 || positionLots === 0) return { nothing: "nothing to close" };
  if (base !== null && Math.sign(part) !== Math.sign(positionLots)) return { nothing: "the grid's part offsets your other position; nothing to close" };
  // never past flat: a reduce-only order can only shrink the position
  return { side: part > 0 ? "sell" : "buy", lots: Math.min(Math.abs(part), Math.abs(positionLots)) };
}
