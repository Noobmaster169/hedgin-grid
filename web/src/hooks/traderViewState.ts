import type { TraderView } from "./useTraderView.js";

/** A view is shown only for the market it was loaded for (never a previous market's position under a new symbol). */
export const viewForSymbol = (v: (TraderView & { symbol: string }) | null, symbol: string): TraderView | null => (v && v.symbol === symbol ? v : null);
