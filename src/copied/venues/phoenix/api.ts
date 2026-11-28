import { z } from "zod";
import { PHOENIX_API } from "../../constants.js";
import type { AssetClass, PerpMarket, PerpStat } from "../../types.js";
import { getJson } from "../http.js";

const num = z.number().finite();
const numish = z.union([num, z.string().regex(/^-?\d+(\.\d+)?$/).transform(Number)]);

const marketRow = z.object({
  symbol: z.string().min(1),
  assetId: num,
  marketStatus: z.string(),
  marketPubkey: z.string(),
  splinePubkey: z.string().nullish(),
  tickSize: num,
  baseLotsDecimals: num,
  takerFee: num,
  makerFee: num,
  isolatedOnly: z.boolean().default(false),
  openInterestCapBaseLots: numish,
  leverageTiers: z.array(z.object({ maxLeverage: num })).default([]),
  riskFactors: z.object({ maintenanceBps: num.optional(), maintenance: num.optional() }).nullish(),
  metadata: z
    .object({
      assetClass: z.string().nullish(),
      name: z.string().nullish(),
      logoUri: z.string().nullish(),
      earningsDates: z.array(z.string()).nullish(),
      earningsDatesV2: z.array(z.object({ date: z.string(), time: z.string().nullish() })).nullish(),
    })
    .nullish(),
});

const ASSET_CLASSES: AssetClass[] = ["crypto", "equities", "commodities"];

/** US session edges in UTC, close enough for a 48 h window: before open 13:30, after close 21:00. */
function earningsToMs(meta: z.infer<typeof marketRow>["metadata"]): number[] {
  const out: number[] = [];
  if (meta?.earningsDatesV2?.length) {
    for (const e of meta.earningsDatesV2) {
      const day = Date.parse(`${e.date}T00:00:00Z`);
      if (!Number.isFinite(day)) continue;
      const offsetMin = e.time === "amc" ? 21 * 60 : e.time === "bmo" ? 13 * 60 + 30 : 0;
      out.push(day + offsetMin * 60_000);
    }
  } else {
    for (const d of meta?.earningsDates ?? []) {
      const t = Date.parse(d);
      if (Number.isFinite(t)) out.push(t);
    }
  }
  return out.sort((a, b) => a - b);
}

/** The maintenance risk factor as a fraction (5000 bps = 0.5); 1 when Phoenix doesn't publish one, i.e. maintenance = initial margin. */
const maintenanceRisk = (r: { maintenanceBps?: number; maintenance?: number } | null | undefined) =>
  r?.maintenanceBps !== undefined ? r.maintenanceBps / 1e4 : r?.maintenance !== undefined ? r.maintenance / 100 : 1;

export function parsePhoenixMarkets(raw: unknown): PerpMarket[] {
  if (!Array.isArray(raw)) return [];
  const out: PerpMarket[] = [];
  for (const row of raw) {
    const r = marketRow.safeParse(row);
    if (!r.success) continue;
    const m = r.data;
    const cls = m.metadata?.assetClass as AssetClass | undefined;
    out.push({
      symbol: m.symbol,
      assetId: m.assetId,
      marketPubkey: m.marketPubkey,
      splinePubkey: m.splinePubkey ?? null,
      active: m.marketStatus === "active",
      isolatedOnly: m.isolatedOnly,
      takerFee: m.takerFee,
      makerFee: m.makerFee,
      tickSize: m.tickSize,
      baseLotsDecimals: m.baseLotsDecimals,
      openInterestCapBase: m.openInterestCapBaseLots / 10 ** m.baseLotsDecimals,
      maxLeverage: m.leverageTiers[0]?.maxLeverage ?? 1,
      // Phoenix: maintenance margin = initial margin (1 / max leverage) × the maintenance risk factor
      maintenanceFraction: maintenanceRisk(m.riskFactors) / (m.leverageTiers[0]?.maxLeverage ?? 1),
      assetClass: cls && ASSET_CLASSES.includes(cls) ? cls : "other",
      name: m.metadata?.name ?? m.symbol,
      // only Phoenix's own CDN: the dashboard's content policy allows no other image host
      logoUri: m.metadata?.logoUri?.startsWith("https://phoenixcdn.trade/") ? m.metadata.logoUri : null,
      earningsMs: earningsToMs(m.metadata),
    });
  }
  return out;
}

const statRow = z.object({
  symbol: z.string().min(1),
  timestamp_ms: numish,
  mark_price: num,
  oracle_price: num,
  annualized_funding_rate: num,
  open_interest: num,
  day_volume_usd: num,
});

export function parsePhoenixStats(raw: unknown): PerpStat[] {
  const rows = (raw as { markets?: unknown } | null)?.markets;
  if (!Array.isArray(rows)) return [];
  const out: PerpStat[] = [];
  for (const row of rows) {
    const r = statRow.safeParse(row);
    if (!r.success) continue;
    const s = r.data;
    out.push({
      symbol: s.symbol,
      timestampMs: s.timestamp_ms,
      markPrice: s.mark_price,
      oraclePrice: s.oracle_price,
      annualizedFundingPct: s.annualized_funding_rate,
      openInterestBase: s.open_interest,
      dayVolumeUsd: s.day_volume_usd,
    });
  }
  return out;
}

export async function fetchPhoenixMarkets(fetchFn: typeof fetch = fetch): Promise<PerpMarket[]> {
  return parsePhoenixMarkets(await getJson(`${PHOENIX_API}/v1/view/exchange/markets`, fetchFn));
}

export async function fetchPhoenixStats(fetchFn: typeof fetch = fetch): Promise<PerpStat[]> {
  return parsePhoenixStats(await getJson(`${PHOENIX_API}/v1/markets/stats/latest`, fetchFn));
}
