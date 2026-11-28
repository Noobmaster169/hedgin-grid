import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import type { TxRequest } from "./copied/chain/send.js";
import type { IxCtx } from "./copied/ix/common.js";
import { type PhoenixExchange, phoenixCancelIx, phoenixOrderIx } from "./copied/ix/phoenix.js";
import type { PerpMarket } from "./copied/types.js";
import type { PlaceAction } from "./grid.js";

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

export async function placeLimitTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, a: PlaceAction): Promise<TxRequest> {
  const order = { kind: "limit" as const, params: limitOrderParams(a) };
  return { label: "place", ixs: [await phoenixOrderIx(ix, ex, new PublicKey(market.marketPubkey), order)] };
}

/** Cancels every order the vault has on the market (why the vault/market can't be shared with delta-neutral). */
export async function cancelAllTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket): Promise<TxRequest> {
  return { label: "cancel", ixs: [await phoenixCancelIx(ix, ex, new PublicKey(market.marketPubkey))] };
}
