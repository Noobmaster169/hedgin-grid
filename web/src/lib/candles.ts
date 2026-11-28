// Candle history paging (pure).
type Bar = { time: number };

/** An older page placed in front of what is loaded: ascending by time, one bar per time (the loaded bar wins). */
export function mergeOlder<T extends Bar>(loaded: readonly T[], older: readonly T[]): T[] {
  const seen = new Set(loaded.map((b) => b.time));
  return [...older.filter((b) => !seen.has(b.time)), ...loaded].sort((a, b) => a.time - b.time);
}
