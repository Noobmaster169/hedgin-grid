/** The perp side the pair takes: short when funding is positive, long when negative. */
export type Side = "short" | "long";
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
  assetClass: AssetClass;
  /** Display name, e.g. "Apple". */
  name: string;
  /** Logo on Phoenix's CDN, or null. */
  logoUri: string | null;
  /** Upcoming earnings, unix ms. */
  earningsMs: number[];
}

export interface PerpStat {
  symbol: string;
  timestampMs: number;
  markPrice: number;
  oraclePrice: number;
  /** Percent per year; positive = longs pay shorts. */
  annualizedFundingPct: number;
  openInterestBase: number;
  dayVolumeUsd: number;
}

/** A token Jupiter knows under some symbol. */
export interface TokenCandidate {
  symbol: string;
  name: string;
  mint: string;
  decimals: number;
  verified: boolean;
  liquidityUsd: number;
  token2022: boolean;
}
