export type AssetClass = "crypto" | "equities" | "commodities" | "other";

export interface PerpMarket {
  symbol: string;
  assetId: number;
  marketPubkey: string;
  splinePubkey: string | null;
  active: boolean;
  isolatedOnly: boolean;
  /** Fractions: 0.00035 = 3.5 bps. */
  takerFee: number;
  makerFee: number;
  /** Raw Phoenix market params, as `@ellipsis-labs/rise` expects them. */
  tickSize: number;
  baseLotsDecimals: number;
  openInterestCapBase: number;
  maxLeverage: number;
  /** Maintenance margin as a fraction of notional, from Phoenix's risk factors. */
  maintenanceFraction: number;
  /** The largest position (base lots) the top leverage tier applies to; absent when Phoenix lists no tiers. */
  tierMaxLots?: number;
  assetClass: AssetClass;
  /** Display name, e.g. "Apple". */
  name: string;
  /** Logo on Phoenix's CDN, or null. */
  logoUri: string | null;
}
