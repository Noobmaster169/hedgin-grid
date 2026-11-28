import { createHash } from "node:crypto";
import { decodePerpAssetMap, decodeTrader } from "@ellipsis-labs/rise";
import { type AccountInfo, type Connection, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { PHOENIX_API } from "../../constants.js";
import type { PhoenixExchange } from "../../ix/phoenix.js";
import type { PerpMarket } from "../../types.js";
import { getJson } from "../http.js";
import { PHOENIX_GLOBAL_CONFIG, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID, TRADER_DISCRIMINATOR, isPhoenixAccount, phoenixTraderAddress } from "./accounts.js";

export interface PerpPositionView {
  symbol: string;
  assetId: number;
  /** Whole base units: positive long, negative short. */
  sizeBase: number;
  entryPrice: number;
  notionalUsd: number;
  unrealizedUsd: number;
  /** Funding accrued and not yet settled; positive = owed to the trader. */
  fundingUsd: number;
}

export interface PerpOrderView {
  symbol: string;
  side: "long" | "short";
  price: number;
  remainingBase: number;
  reduceOnly: boolean;
}

export interface TraderView {
  slot: number;
  collateralUsd: number;
  /** Collateral plus unrealised PnL and unsettled funding, as Phoenix's own margin view computes it. */
  equityUsd: number;
  positions: PerpPositionView[];
  /** Resting limit orders, or null when Phoenix's API could not be read. */
  orders: PerpOrderView[] | null;
  marks: Map<string, { price: number; slot: number; ticks: bigint }>;
  top: Map<string, { bid: number; ask: number }>;
  /** Symbols with an open position whose mark is older than the allowed age. */
  staleMarks: string[];
  nativeSolCollateral: boolean;
  hasSplines: boolean;
  withdrawQueued: boolean;
}

/** An open position's mark must have been set within this many slots (~10 min) of the read. */
export const MAX_MARK_AGE_SLOTS = 1_500;
/** One quote lot is one USDC atom. */
const QUOTE = 1e6;
const UNUSED_MARKET_ACCOUNT = "11111111111111111111111111111111";

/**
 * Positions, collateral and equity from the trader account and the perp asset map; pure.
 * Equity is the keeper's formula: collateral + Σ (virtual quote + base × mark − base × funding since the snapshot).
 */
export function buildTraderView(
  traderKey: PublicKey,
  traderInfo: AccountInfo<Buffer>,
  assetMapInfo: AccountInfo<Buffer>,
  slot: number,
  markets: PerpMarket[],
): TraderView {
  if (!isPhoenixAccount(traderInfo, TRADER_DISCRIMINATOR)) throw new Error(`phoenix_decode: ${traderKey.toBase58()} is not a trader account`);
  if (!isPhoenixAccount(assetMapInfo)) throw new Error("phoenix_decode: perp asset map");
  const t = decodeTrader(traderInfo.data);
  const map = decodePerpAssetMap(assetMapInfo.data);
  const symbolOf = new Map(markets.map((m) => [m.assetId, m.symbol]));

  const marks: TraderView["marks"] = new Map();
  const params = new Map<number, { markQuotePerLot: bigint; lotScale: number; cumFunding: bigint; markSlot: number }>();
  for (const { value: a } of map.metadata.entries) {
    const p = a.staticMarketParams;
    // unused slots decode with asset id 0 and would shadow a real market
    if (String(p.marketAccount) === UNUSED_MARKET_ACCOUNT) continue;
    const assetId = Number(p.assetId);
    const ticks = BigInt(a.oraclePrice.markPrice.price.ticks);
    const tickSize = BigInt(p.tickSize);
    const lotScale = 10 ** Number(p.baseLotDecimals);
    const markSlot = Number(a.oraclePrice.markPrice.price.slot);
    params.set(assetId, { markQuotePerLot: ticks * tickSize, lotScale, cumFunding: BigInt(a.fundingAccumulator.cumulativeFundingRate), markSlot });
    const symbol = symbolOf.get(assetId);
    // price = quote lots per base lot × lots per base unit / 10^6
    if (symbol) marks.set(symbol, { price: (Number(ticks * tickSize) * lotScale) / QUOTE, slot: markSlot, ticks });
  }

  const collateral = BigInt(t.state.quoteLotCollateral);
  let equity = collateral;
  const positions: PerpPositionView[] = [];
  const staleMarks: string[] = [];
  for (const { key, value: p } of t.positions.entries) {
    const assetId = Number(key);
    const baseLots = BigInt(p.baseLotPosition);
    if (baseLots === 0n) continue;
    const m = params.get(assetId);
    const symbol = symbolOf.get(assetId) ?? `asset:${assetId}`;
    if (!m) throw new Error(`phoenix_asset_missing: ${assetId}`);
    const virtualQuote = BigInt(p.virtualQuoteLotPosition);
    const unrealized = virtualQuote + baseLots * m.markQuotePerLot;
    const funding = -baseLots * (m.cumFunding - BigInt(p.cumulativeFundingSnapshot));
    equity += unrealized + funding;
    if (m.markQuotePerLot === 0n || slot - m.markSlot > MAX_MARK_AGE_SLOTS) staleMarks.push(symbol);
    const sizeBase = Number(baseLots) / m.lotScale;
    positions.push({
      symbol,
      assetId,
      sizeBase,
      entryPrice: -Number(virtualQuote) / QUOTE / sizeBase,
      notionalUsd: (Math.abs(Number(baseLots)) * Number(m.markQuotePerLot)) / QUOTE,
      unrealizedUsd: Number(unrealized) / QUOTE,
      fundingUsd: Number(funding) / QUOTE,
    });
  }

  return {
    slot,
    collateralUsd: Number(collateral) / QUOTE,
    equityUsd: Number(equity > 0n ? equity : 0n) / QUOTE,
    positions,
    orders: null,
    marks,
    top: new Map(),
    staleMarks,
    nativeSolCollateral: BigInt(t.nativeSolCollateral) > 0n,
    hasSplines: t.numMarketsWithSplines > 0,
    withdrawQueued: t.withdrawQueueNode !== null,
  };
}

interface ApiOrder {
  side?: string;
  price?: { ui?: string };
  tradeSizeRemaining?: { ui?: string };
  isReduceOnly?: boolean;
  isStopLoss?: boolean;
  isConditionalOrder?: boolean;
}

/** Resting limit orders from Phoenix's trader view; null when the view is unusable. */
export function parseTraderOrders(view: unknown): PerpOrderView[] | null {
  if (!view || typeof view !== "object") return null;
  const bySymbol = (view as { limitOrders?: Record<string, ApiOrder[]> }).limitOrders ?? {};
  const out: PerpOrderView[] = [];
  for (const [symbol, orders] of Object.entries(bySymbol)) {
    for (const o of orders ?? []) {
      if (o.isStopLoss || o.isConditionalOrder) continue;
      const price = Number(o.price?.ui);
      const remainingBase = Number(o.tradeSizeRemaining?.ui);
      if (!Number.isFinite(price) || !Number.isFinite(remainingBase)) return null;
      out.push({ symbol, side: o.side === "bid" ? "long" : "short", price, remainingBase, reduceOnly: o.isReduceOnly === true });
    }
  }
  return out;
}

/** Best bid and ask of an orderbook response; null if either side is empty or the book is crossed. */
export function parseOrderbookTop(raw: unknown): { bid: number; ask: number } | null {
  const b = raw as { bids?: unknown; asks?: unknown } | null;
  if (!b || !Array.isArray(b.bids) || !Array.isArray(b.asks)) return null;
  const bid = Number((b.bids[0] as number[] | undefined)?.[0]);
  const ask = Number((b.asks[0] as number[] | undefined)?.[0]);
  if (!(bid > 0) || !(ask > 0) || bid >= ask) return null;
  return { bid, ask };
}

const UPDATE_TRADER_STATE = createHash("sha256").update("global:update_trader_state").digest().subarray(0, 8);

/** Phoenix's permissionless UpdateTraderState: settles a trader's live state into its account. */
export const updateTraderStateIx = (trader: PublicKey, ex: Pick<PhoenixExchange, "perpAssetMap" | "tail">) =>
  new TransactionInstruction({
    programId: PHOENIX_PROGRAM_ID,
    data: Buffer.from(UPDATE_TRADER_STATE),
    keys: [
      { pubkey: PHOENIX_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_LOG_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_GLOBAL_CONFIG, isSigner: false, isWritable: false },
      { pubkey: trader, isSigner: false, isWritable: true },
      { pubkey: ex.perpAssetMap, isSigner: false, isWritable: false },
      ...ex.tail,
    ],
  });

/**
 * The trader account as it is once settled. While a trader is active ("hot"), Phoenix applies fills to
 * its live state and writes them into the account only when the trader is settled or evicted, so the
 * stored account can be minutes behind. This simulates UpdateTraderState (never signed, never sent) and
 * returns the account as the simulation leaves it. Throws if the simulation fails: there is no fallback
 * to the stored account.
 */
export async function readSettledTrader(conn: Connection, trader: PublicKey, ex: Pick<PhoenixExchange, "perpAssetMap" | "tail">, payer: PublicKey, minContextSlot?: number) {
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: [updateTraderStateIx(trader, ex)] }).compileToV0Message();
  const r = await conn.simulateTransaction(new VersionedTransaction(message), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    // perps-grid: never read the position from a node older than the book it is checked against
    ...(minContextSlot ? { minContextSlot } : {}),
    accounts: { encoding: "base64", addresses: [trader.toBase58()] },
  });
  const a = r.value.accounts?.[0];
  if (r.value.err || !a) throw new Error(`Phoenix trader settle simulation failed: ${JSON.stringify(r.value.err ?? "no account returned")}`);
  const info: AccountInfo<Buffer> = { data: Buffer.from(a.data[0]!, "base64"), owner: new PublicKey(a.owner), lamports: a.lamports, executable: a.executable };
  return { info, slot: r.context.slot };
}

/**
 * The vault's trader: positions and collateral from the chain, settled first (see readSettledTrader);
 * resting orders and the top of book for `symbols` from Phoenix's API, which is advisory only. API
 * failures leave `orders` null / `top` without that symbol.
 */
export async function readTrader(
  conn: Connection,
  vault: PublicKey,
  ex: Pick<PhoenixExchange, "perpAssetMap" | "tail">,
  payer: PublicKey,
  markets: PerpMarket[],
  symbols: string[],
  fetchFn: typeof fetch = fetch,
): Promise<TraderView> {
  const trader = phoenixTraderAddress(vault);
  const [settled, { value }, ordersRaw, ...books] = await Promise.all([
    readSettledTrader(conn, trader, ex, payer),
    conn.getMultipleAccountsInfoAndContext([ex.perpAssetMap], "confirmed"),
    getJson(`${PHOENIX_API}/v1/view/trader/${trader.toBase58()}`, fetchFn, { timeoutMs: 5_000 }).catch(() => null),
    ...symbols.map((s) => getJson(`${PHOENIX_API}/v1/view/orderbook/${encodeURIComponent(s)}`, fetchFn, { timeoutMs: 5_000 }).catch(() => null)),
  ]);
  const mapInfo = value[0];
  if (!mapInfo) throw new Error("Phoenix asset map account not found");
  const view = buildTraderView(trader, settled.info, mapInfo, settled.slot, markets);
  view.orders = parseTraderOrders(ordersRaw);
  symbols.forEach((s, i) => {
    const top = parseOrderbookTop(books[i]);
    if (top) view.top.set(s, top);
  });
  return view;
}
