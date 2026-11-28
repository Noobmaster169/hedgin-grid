import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { BorshInstructionCoder } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { bookMidTicks, bookTopTicks, ourOrders, traderIdFromSeqs } from "../src/book.js";
import { USDC } from "../src/copied/ix/common.js";
import type { PhoenixExchange } from "../src/copied/ix/phoenix.js";
import type { PerpMarket } from "../src/copied/types.js";
import { PROGRAM_ID, delegatePda, getProgram } from "../src/copied/vault/program.js";
import { cancelAllTx, limitOrderParams, marketCloseTx, placeLimitTx } from "../src/orders.js";

const BOOK = gunzipSync(readFileSync(new URL("./fixtures/sol-orderbook.bin.gz", import.meta.url)));

describe("ourOrders", () => {
  it("ourOrders returns only that trader's orders", () => {
    expect(ourOrders(BOOK, 213)).toEqual([
      { side: "buy", priceTicks: 7047, remainingLots: 2827 },
      { side: "buy", priceTicks: 7029, remainingLots: 5655 },
    ]);
  });

  it("ourOrders returns [] for an absent trader id", () => {
    expect(ourOrders(BOOK, 999_999)).toEqual([]);
  });

  it("bookTopTicks returns best bid and ask", () => {
    expect(bookTopTicks(BOOK)).toEqual({ bidTicks: 7058, askTicks: 7086 });
  });

  it("bookMidTicks is the middle of best bid and best ask", () => {
    expect(bookMidTicks(BOOK)).toBe((7058 + 7086) / 2);
  });
});

describe("traderIdFromSeqs", () => {
  it("traderIdFromSeqs finds the trader of an order by its sequence number", () => {
    // bids store !seq; trader 213's bid 7047 has seq 85064492
    expect(traderIdFromSeqs(BOOK, [1n, 85064492n])).toBe(213);
    expect(traderIdFromSeqs(BOOK, [1n, 2n])).toBeNull();
  });
});

const market = { symbol: "SOL", marketPubkey: Keypair.generate().publicKey.toBase58(), tickSize: 1, baseLotsDecimals: 2 } as PerpMarket;
const ex: PhoenixExchange = { canonicalMint: Keypair.generate().publicKey, globalVault: Keypair.generate().publicKey, perpAssetMap: Keypair.generate().publicKey, withdrawQueue: Keypair.generate().publicKey, tail: [] };
function ixCtx() {
  const conn = new Connection("http://127.0.0.1:1");
  const vault = Keypair.generate().publicKey;
  const signer = Keypair.generate().publicKey;
  return { program: getProgram(conn), vault, depositMint: USDC, signer, delegate: delegatePda(vault, signer) };
}

describe("orders", () => {
  it("limitOrderParams is post-only, slides, and keeps exact ticks and lots", () => {
    const p = limitOrderParams({ kind: "place", level: 3, side: "sell", priceTicks: 7065, lots: 49 });
    expect(p.priceInTicks.toString()).toBe("7065");
    expect(p.numBaseLots.toString()).toBe("49");
    expect(p.side).toEqual({ ask: {} });
    expect(p).toMatchObject({ postOnly: true, slide: true, reduceOnly: false, cancelExisting: false });
    expect("cancelProvide" in p.selfTradeBehavior).toBe(true);
  });

  it("placeLimitTx builds one vault limit instruction", async () => {
    const c = ixCtx();
    const tx = await placeLimitTx(c, ex, market, { kind: "place", level: 3, side: "buy", priceTicks: 7065, lots: 49 });
    expect(tx.label).toBe("place");
    expect(tx.ixs).toHaveLength(1);
    expect(tx.ixs[0]!.programId.equals(PROGRAM_ID)).toBe(true);
    const decoded = (c.program.coder.instruction as BorshInstructionCoder).decode(tx.ixs[0]!.data) as { name: string; data: { params: { priceInTicks: { toString(): string } } } } | null;
    expect(decoded?.name).toBe("phoenixPlaceLimitOrder");
    expect(decoded?.data.params.priceInTicks.toString()).toBe("7065");
    expect(tx.ixs[0]!.keys.some((k) => k.pubkey.equals(new PublicKey(market.marketPubkey)))).toBe(true);
  });

  it("cancelAllTx builds one vault cancel-all instruction", async () => {
    const c = ixCtx();
    const tx = await cancelAllTx(c, ex, market);
    expect(tx.label).toBe("cancel");
    expect(((c.program.coder.instruction as BorshInstructionCoder).decode(tx.ixs[0]!.data) as { name: string } | null)?.name).toBe("phoenixCancelOrders");
  });

  it("marketCloseTx is a reduce-only fill-or-kill market order 50 bps through the top", async () => {
    const c = ixCtx();
    const sell = await marketCloseTx(c, ex, market, "sell", 49, { bidTicks: 7058, askTicks: 7086 });
    expect(sell.label).toBe("close");
    const d = (c.program.coder.instruction as BorshInstructionCoder).decode(sell.ixs[0]!.data) as { name: string; data: { params: Record<string, { toString(): string } | boolean> } };
    expect(d.name).toBe("phoenixPlaceMarketOrder");
    expect(d.data.params.reduceOnly).toBe(true);
    expect(d.data.params.numBaseLots!.toString()).toBe("49");
    expect(d.data.params.minBaseLotsToFill!.toString()).toBe("49");
    expect(d.data.params.priceInTicks!.toString()).toBe("7022");
    const buy = await marketCloseTx(c, ex, market, "buy", 30, { bidTicks: 7058, askTicks: 7086 });
    const b = (c.program.coder.instruction as BorshInstructionCoder).decode(buy.ixs[0]!.data) as unknown as { data: { params: { priceInTicks: { toString(): string } } } };
    expect(b.data.params.priceInTicks.toString()).toBe(String(Math.ceil(7086 * 1.005)));
  });
});

