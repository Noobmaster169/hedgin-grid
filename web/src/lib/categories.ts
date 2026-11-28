// Market categories for the picker, as on Phoenix (pure).
export type Category = "all" | "crypto" | "equities" | "commodities" | "forex" | "other";
export const CATEGORIES: { id: Exclude<Category, "other">; label: string }[] = [
  { id: "all", label: "All" },
  { id: "crypto", label: "Crypto" },
  { id: "equities", label: "Equities" },
  { id: "commodities", label: "Commodities" },
  { id: "forex", label: "Forex" },
];

// Phoenix leaves its currency pairs without an asset class; six letters of two ISO currencies is a pair
const FIAT = new Set(["USD", "EUR", "GBP", "JPY", "CHF", "AUD", "CAD", "NZD", "CNH", "HKD", "SGD", "KRW", "MXN"]);
const isPair = (s: string) => s.length === 6 && FIAT.has(s.slice(0, 3)) && FIAT.has(s.slice(3));

export function categoryOf(m: { symbol: string; assetClass?: string }): Category {
  if (m.assetClass === "crypto" || m.assetClass === "equities" || m.assetClass === "commodities") return m.assetClass;
  return isPair(m.symbol) ? "forex" : "other";
}

export const inCategory = (m: { symbol: string; assetClass?: string }, c: Category) => c === "all" || categoryOf(m) === c;
