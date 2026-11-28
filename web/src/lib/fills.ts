import type { FillRecord } from "./api.js";

/** What a fill row says after its price: the counter order it placed, a close, or a partial fill (pure). */
export function fillNote(f: FillRecord, price: (ticks: number) => string): string {
  if (f.via === "close") return "position close (market)";
  if (!f.counter) return "partial fill";
  return `${f.counter.side} @ ${price(f.counter.priceTicks)}${f.via === "book" ? " · found by book check" : ""}`;
}
