import { z } from "zod";
import { PHOENIX_API } from "../constants.js";
import type { AssetClass, PerpMarket } from "./types.js";
import { getJson } from "./http.js";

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
  leverageTiers: z.array(z.object({ maxLeverage: num, maxSizeBaseLots: num.optional() })).default([]),
  riskFactors: z.object({ maintenanceBps: num.optional(), maintenance: num.optional() }).nullish(),
  metadata: z
    .object({
      assetClass: z.string().nullish(),
      name: z.string().nullish(),
      logoUri: z.string().nullish(),
    })
    .nullish(),
});

const ASSET_CLASSES: AssetClass[] = ["crypto", "equities", "commodities"];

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
      ...(m.leverageTiers[0]?.maxSizeBaseLots !== undefined ? { tierMaxLots: m.leverageTiers[0].maxSizeBaseLots } : {}),
      assetClass: cls && ASSET_CLASSES.includes(cls) ? cls : "other",
      name: m.metadata?.name ?? m.symbol,
      // only Phoenix's own CDN: the page's content policy allows no other image host
      logoUri: m.metadata?.logoUri?.startsWith("https://phoenixcdn.trade/") ? m.metadata.logoUri : null,
    });
  }
  return out;
}

export async function fetchPhoenixMarkets(fetchFn: typeof fetch = fetch): Promise<PerpMarket[]> {
  return parsePhoenixMarkets(await getJson(`${PHOENIX_API}/v1/view/exchange/markets`, fetchFn));
}

const fundingPage = z.object({
  events: z.array(z.object({ timestamp: z.string(), symbol: z.string(), fundingPayment: numish })),
  nextCursor: z.string().nullish(),
  hasMore: z.boolean().default(false),
});
const FUNDING_PAGE = 100;
const FUNDING_MAX_PAGES = 10;

/** The sum of one market's funding payments at or after `sinceMs` in a page of Phoenix's history (newest first), and whether older pages could hold more. Pure. */
export function sumFunding(raw: unknown, symbol: string, sinceMs: number): { usd: number; more: boolean; cursor: string | null } | null {
  const r = fundingPage.safeParse(raw);
  if (!r.success) return null;
  let usd = 0;
  let reachedOlder = false;
  for (const e of r.data.events) {
    const t = Date.parse(e.timestamp);
    if (!Number.isFinite(t)) continue;
    if (t < sinceMs) reachedOlder = true;
    else if (e.symbol === symbol) usd += e.fundingPayment;
  }
  return { usd, more: r.data.hasMore && !reachedOlder && !!r.data.nextCursor, cursor: r.data.nextCursor ?? null };
}

/**
 * Funding the vault's position on `symbol` paid (−) or received (+) since `sinceMs`, from Phoenix's funding
 * history (one event per market per hour). Reads at most 10 pages; throws when the API can't be read.
 */
export async function fetchFundingSince(vault: string, symbol: string, sinceMs: number, fetchFn: typeof fetch = fetch): Promise<number> {
  let usd = 0;
  let cursor: string | null = null;
  for (let page = 0; page < FUNDING_MAX_PAGES; page++) {
    const raw = await getJson(`${PHOENIX_API}/v1/trader/${vault}/funding-history?limit=${FUNDING_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, fetchFn, { timeoutMs: 8_000 });
    const part = sumFunding(raw, symbol, sinceMs);
    if (!part) throw new Error("Phoenix funding history has an unexpected shape");
    usd += part.usd;
    if (!part.more) break;
    cursor = part.cursor;
  }
  return usd;
}

const statsLatest = z.object({ markets: z.array(z.object({ symbol: z.string(), mark_price: num }).passthrough()) });

/** One market's mark price (USD) in Phoenix's `GET /v1/markets/stats/latest`; null when it is not there. Pure. */
export function parseMark(raw: unknown, symbol: string): number | null {
  const r = statsLatest.safeParse(raw);
  if (!r.success) return null;
  const mark = r.data.markets.find((m) => m.symbol === symbol)?.mark_price;
  return mark !== undefined && mark > 0 ? mark : null;
}

/** The market's mark price (USD) from Phoenix's public API; throws when it can't be read. */
export async function fetchMark(symbol: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const mark = parseMark(await getJson(`${PHOENIX_API}/v1/markets/stats/latest`, fetchFn), symbol);
  if (mark === null) throw new Error(`Phoenix's market stats have no mark price for ${symbol}`);
  return mark;
}
