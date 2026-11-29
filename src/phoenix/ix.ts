import type { AccountMeta, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { type IxCtx, base } from "../vault/ix.js";
import { type VaultProgram, strategyPda } from "../vault/program.js";
import { findPhoenixPda, phoenixTraderAddress } from "./accounts.js";

/** Phoenix's global accounts plus the trader-index tail every market call needs. */
export interface PhoenixExchange {
  perpAssetMap: PublicKey;
  tail: AccountMeta[];
}

type Empty = Record<string, never>;
type Methods = VaultProgram["methods"];
/** One order as the vault program takes it, sized in Phoenix ticks and lots (src/orders.ts builds them). */
export type PhoenixOrder =
  | { kind: "limit"; params: Parameters<Methods["phoenixPlaceLimitOrder"]>[0] }
  | { kind: "market"; params: Parameters<Methods["phoenixPlaceMarketOrder"]>[0] };

const phoenixSplineAddress = (orderbook: PublicKey) => findPhoenixPda([Buffer.from("spline"), orderbook.toBuffer()]);

function marketAccounts(c: IxCtx, ex: PhoenixExchange, orderbook: PublicKey) {
  const traderAccount = phoenixTraderAddress(c.vault);
  return { ...base(c), strategy: strategyPda(c.vault, traderAccount), traderAccount, perpAssetMap: ex.perpAssetMap, orderbook, splineCollection: phoenixSplineAddress(orderbook) };
}

export function phoenixOrderIx(c: IxCtx, ex: PhoenixExchange, orderbook: PublicKey, order: PhoenixOrder): Promise<TransactionInstruction> {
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
