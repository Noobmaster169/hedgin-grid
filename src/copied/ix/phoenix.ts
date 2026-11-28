import { baseUnitsToBaseLotsWithMarketParams, priceUsdToTicksWithMarketParams } from "@ellipsis-labs/rise";
import type { AccountMeta, PublicKey, TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import type { PerpMarket } from "../types.js";
import { strategyPda } from "../vault/program.js";
import { findPhoenixPda, phoenixTraderAddress } from "../venues/phoenix/accounts.js";
import { type IxCtx, USDC, base, vaultAta } from "./common.js";

/** Phoenix's global accounts plus the trader-index tail every market or collateral call needs. */
export interface PhoenixExchange {
  canonicalMint: PublicKey;
  globalVault: PublicKey;
  perpAssetMap: PublicKey;
  withdrawQueue: PublicKey;
  tail: AccountMeta[];
}

type MarketParams = Pick<PerpMarket, "tickSize" | "baseLotsDecimals">;
type Empty = Record<string, never>;

/** USD value of one price tick. */
export const tickUsd = (m: MarketParams) => m.tickSize / 10 ** (6 - m.baseLotsDecimals);
export const phoenixSplineAddress = (orderbook: PublicKey) => findPhoenixPda([Buffer.from("spline"), orderbook.toBuffer()]);

function common(c: IxCtx) {
  const traderAccount = phoenixTraderAddress(c.vault);
  return { ...base(c), strategy: strategyPda(c.vault, traderAccount), traderAccount };
}

const collateral = (c: IxCtx, ex: PhoenixExchange) => ({
  ...common(c),
  usdcMint: USDC,
  canonicalMint: ex.canonicalMint,
  vaultUsdcTokenAccount: vaultAta(c, USDC),
  vaultCanonicalTokenAccount: vaultAta(c, ex.canonicalMint),
  globalVault: ex.globalVault,
});

/** Wraps idle USDC and deposits it as trader collateral. */
export const phoenixDepositIx = (c: IxCtx, ex: PhoenixExchange, usdc: bigint): Promise<TransactionInstruction> =>
  c.program.methods.phoenixDepositFunds(new BN(usdc.toString())).accountsPartial(collateral(c, ex)).remainingAccounts(ex.tail).instruction();

/** Withdraws collateral; Phoenix pays it out now (as USDC) or queues all of it. */
export const phoenixWithdrawIx = (c: IxCtx, ex: PhoenixExchange, usdc: bigint): Promise<TransactionInstruction> =>
  c.program.methods
    .phoenixWithdrawFunds(new BN(usdc.toString()))
    .accountsPartial({ ...collateral(c, ex), perpAssetMap: ex.perpAssetMap, withdrawQueue: ex.withdrawQueue })
    .remainingAccounts(ex.tail)
    .instruction();

/** Unwraps what a queued withdrawal delivered later into USDC. */
export function phoenixEmberWithdrawIx(c: IxCtx, ex: Pick<PhoenixExchange, "canonicalMint">): Promise<TransactionInstruction> {
  const { authority, config, vault, strategy, delegate } = common(c);
  return c.program.methods
    .phoenixEmberWithdraw()
    .accountsPartial({
      authority,
      config,
      vault,
      strategy,
      delegate,
      usdcMint: USDC,
      canonicalMint: ex.canonicalMint,
      vaultUsdcTokenAccount: vaultAta(c, USDC),
      vaultCanonicalTokenAccount: vaultAta(c, ex.canonicalMint),
    })
    .instruction();
}

export type PerpOrder = { side: "long" | "short"; sizeBase: number; reduceOnly: boolean } & (
  | { kind: "limit"; price: number }
  | { kind: "market"; slippageBps: number }
);

/** A float as a plain decimal string; the SDK then floors it to lots or ticks exactly. */
const decimal = (n: number) => n.toFixed(9);

/**
 * Converts an order into program parameters; pure. Limit orders are always post-only and slide (perps-grid: a crossing order rests at the best non-crossing price). A market order
 * is capped at the mark moved by `slippageBps` against the trader and must fill in full.
 */
export function toOrderParams(o: PerpOrder, market: MarketParams, markTicks: bigint) {
  const numBaseLots = BigInt(baseUnitsToBaseLotsWithMarketParams(decimal(o.sizeBase), market));
  if (numBaseLots <= 0n) throw new Error(`size ${o.sizeBase} is below one base lot`);
  const shared = {
    side: o.side === "long" ? { bid: {} as Empty } : { ask: {} as Empty },
    numBaseLots: new BN(numBaseLots.toString()),
    matchLimit: null,
    clientOrderId: new BN(0),
    lastValidSlot: null,
    reduceOnly: o.reduceOnly,
    cancelExisting: false,
  };
  if (o.kind === "limit") {
    const ticks = BigInt(priceUsdToTicksWithMarketParams(decimal(o.price), market));
    if (ticks <= 0n) throw new Error(`price ${o.price} is below one tick`);
    return {
      kind: "limit" as const,
      params: { ...shared, priceInTicks: new BN(ticks.toString()), postOnly: true, slide: true, selfTradeBehavior: { cancelProvide: {} as Empty } },
    };
  }
  const bps = BigInt(Math.round(o.slippageBps));
  const limit = o.side === "long" ? (markTicks * (10_000n + bps) + 9_999n) / 10_000n : (markTicks * (10_000n - bps)) / 10_000n;
  return {
    kind: "market" as const,
    params: {
      ...shared,
      priceInTicks: new BN((limit > 0n ? limit : 1n).toString()),
      numQuoteLots: null,
      minBaseLotsToFill: new BN(numBaseLots.toString()),
      minQuoteLotsToFill: new BN(0),
      selfTradeBehavior: { abort: {} as Empty },
    },
  };
}

const marketAccounts = (c: IxCtx, ex: PhoenixExchange, orderbook: PublicKey) => ({
  ...common(c),
  perpAssetMap: ex.perpAssetMap,
  orderbook,
  splineCollection: phoenixSplineAddress(orderbook),
});

export function phoenixOrderIx(c: IxCtx, ex: PhoenixExchange, orderbook: PublicKey, order: ReturnType<typeof toOrderParams>): Promise<TransactionInstruction> {
  const method = order.kind === "market" ? c.program.methods.phoenixPlaceMarketOrder(order.params) : c.program.methods.phoenixPlaceLimitOrder(order.params);
  return method.accountsPartial(marketAccounts(c, ex, orderbook)).remainingAccounts(ex.tail).instruction();
}

/** Cancels every resting order the vault has on the market. */
export const phoenixCancelIx = (c: IxCtx, ex: PhoenixExchange, orderbook: PublicKey): Promise<TransactionInstruction> =>
  c.program.methods
    .phoenixCancelOrders({ all: {} as Empty })
    .accountsPartial(marketAccounts(c, ex, orderbook))
    .remainingAccounts(ex.tail)
    .instruction();
