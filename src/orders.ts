import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import type { TxRequest } from "./chain/send.js";
import type { IxCtx } from "./vault/ix.js";
import { type PhoenixExchange, type PhoenixOrder, phoenixCancelIx, phoenixOrderIx } from "./phoenix/ix.js";
import type { PerpMarket } from "./phoenix/types.js";
import type { PlaceAction, Side } from "./grid.js";

/** How far through the top of book a close may fill: 50 bps. */
export const CLOSE_SLIPPAGE_BPS = 50;

type Empty = Record<string, never>;

/**
 * Vault limit-order params straight from ticks and lots (no float round trip). Post-only with slide:
 * an order that would cross rests at the best price that doesn't (spec "Grid model").
 */
export function limitOrderParams(a: PlaceAction) {
  return {
    side: a.side === "buy" ? { bid: {} as Empty } : { ask: {} as Empty },
    priceInTicks: new BN(a.priceTicks),
    numBaseLots: new BN(a.lots),
    matchLimit: null,
    clientOrderId: new BN(0),
    lastValidSlot: null,
    reduceOnly: false,
    cancelExisting: false,
    postOnly: true,
    slide: true,
    selfTradeBehavior: { cancelProvide: {} as Empty },
  };
}

/**
 * One transaction placing every order of `actions` (all land or none). About 300k compute units an
 * order, so 4 is the most that fits under the 1.4M limit with room to spare (scripts/spike-batch.ts).
 */
export async function placeLimitTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, actions: PlaceAction[], opts: { fast?: boolean } = {}): Promise<TxRequest> {
  const book = new PublicKey(market.marketPubkey);
  const ixs = await Promise.all(actions.map((a) => phoenixOrderIx(ix, ex, book, { kind: "limit", params: limitOrderParams(a) } satisfies PhoenixOrder)));
  return { label: "place", ixs, fast: opts.fast };
}

/**
 * The limit of a long or short grid's opening order: the best ask plus `maxTicks` for a buy, the best bid less
 * `maxTicks` for a sell. Null when a sell's limit would be below one tick.
 */
export function openLimitTicks(side: Side, top: { bidTicks: number; askTicks: number }, maxTicks: number): number | null {
  const limit = side === "buy" ? top.askTicks + maxTicks : top.bidTicks - maxTicks;
  return limit >= 1 ? limit : null;
}

/** The opening order: as the close's, but not reduce-only and limited at `limitTicks` (`openLimitTicks`). Whole or nothing. */
export async function marketOpenTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, side: Side, lots: number, limitTicks: number): Promise<TxRequest> {
  return { label: "open", ixs: [await phoenixOrderIx(ix, ex, new PublicKey(market.marketPubkey), { kind: "market" as const, params: marketParams(side, lots, limitTicks, false) })] };
}

function marketParams(side: Side, lots: number, limitTicks: number, reduceOnly: boolean) {
  return {
    side: side === "buy" ? { bid: {} as Empty } : { ask: {} as Empty },
    numBaseLots: new BN(lots),
    matchLimit: null,
    clientOrderId: new BN(0),
    lastValidSlot: null,
    reduceOnly,
    cancelExisting: false,
    priceInTicks: new BN(Math.max(1, limitTicks)),
    numQuoteLots: null,
    minBaseLotsToFill: new BN(lots),
    minQuoteLotsToFill: new BN(0),
    selfTradeBehavior: { abort: {} as Empty },
  };
}

/**
 * A reduce-only, fill-or-kill market order for exactly `lots`, priced at most 50 bps through the top of
 * book (sell: bid × 0.995 floored, buy: ask × 1.005 ceiled). Built from ticks and lots, no floats.
 */
export async function marketCloseTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, side: Side, lots: number, top: { bidTicks: number; askTicks: number }): Promise<TxRequest> {
  const limit = side === "sell" ? Math.floor((top.bidTicks * (10_000 - CLOSE_SLIPPAGE_BPS)) / 10_000) : Math.ceil((top.askTicks * (10_000 + CLOSE_SLIPPAGE_BPS)) / 10_000);
  return { label: "close", ixs: [await phoenixOrderIx(ix, ex, new PublicKey(market.marketPubkey), { kind: "market" as const, params: marketParams(side, lots, limit, true) })] };
}

/** Cancels every order the vault has on the market (why the vault/market can't be shared with delta-neutral). */
export async function cancelAllTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket): Promise<TxRequest> {
  return { label: "cancel", ixs: [await phoenixCancelIx(ix, ex, new PublicKey(market.marketPubkey))] };
}
