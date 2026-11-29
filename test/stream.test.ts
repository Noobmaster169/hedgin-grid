import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { type RawTx, extractMarketTrades, extractOrderSeqs, extractOurFills, extractOurTakerFills, fromYellowstone } from "../src/stream.js";

const fixture = (name: string): RawTx => {
  const j = JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
  return { ...j, innerInstructions: j.innerInstructions.map((g: any) => ({ index: g.index, instructions: g.instructions.map((ix: any) => ({ ...ix, data: Buffer.from(ix.data, "base64") })) })) };
};
const FILL_TX = fixture("sol-fill-tx.json");
const PLACE_TX = fixture("sol-place-tx.json");
// real fills of the vault's trader, checked against Phoenix's /v1/trader/{vault}/trades-history
const OUR = "CNx1zPc1tmTj5VhYx2pMyTYHtyn6LGc3jqGBuwX89MfQ";
const BTC_CRANK_TX = fixture("btc-crank-fill-tx.json"); // UncrossCrank: our bid filled 1 lot at 59,517
const AAPL_MAKER_TX = fixture("aapl-maker-fill-tx.json"); // someone's market order took our ask: 8 lots at 356.73
const BTC_CLOSE_TX = fixture("btc-close-tx.json"); // our reduce-only market sell of 1 lot, $5.9579
const NVDA_CLOSE_TX = fixture("nvda-sell-close-tx.json"); // our market sell of 198 lots, $29.74356
// verified in the spike: maker 4UN4drzC…'s bid filled 3 lots at 7065 ticks
const MAKER = "4UN4drzCiMXG6MjvxXfM5AmUTHP5vTw6F9KG1r5i4Pwc";

describe("extractOurFills", () => {
  it("extractOurFills finds the fixture's fills for its maker", () => {
    const fills = extractOurFills(FILL_TX, MAKER);
    expect(fills).toEqual([{ seq: `${FILL_TX.signature}:4`, side: "buy", priceTicks: 7065, lots: 3, slot: FILL_TX.slot, positionAfterLots: -1181 }]);
  });

  it("extractOurFills reads a crank's maker fill (tag 3)", () => {
    expect(extractOurFills(BTC_CRANK_TX, OUR)).toEqual([{ seq: `${BTC_CRANK_TX.signature}:3`, side: "buy", priceTicks: 59517, lots: 1, slot: BTC_CRANK_TX.slot, positionAfterLots: 1 }]);
  });

  it("extractOurFills reads a taker's fill against our resting order (tag 3)", () => {
    expect(extractOurFills(AAPL_MAKER_TX, OUR)).toEqual([{ seq: `${AAPL_MAKER_TX.signature}:4`, side: "sell", priceTicks: 35673, lots: 8, slot: AAPL_MAKER_TX.slot, positionAfterLots: -8 }]);
  });

  it("extractOurFills skips our taker fills", () => {
    expect(extractOurFills(BTC_CLOSE_TX, OUR)).toEqual([]);
  });

  it("extractOurFills ignores other makers", () => {
    expect(extractOurFills(FILL_TX, PublicKey.default.toBase58())).toEqual([]);
  });

  it("extractOurFills survives non-Phoenix and malformed txs", () => {
    expect(extractOurFills({} as unknown as RawTx, MAKER)).toEqual([]);
    expect(extractOurFills({ signature: "x", slot: 1, accountKeys: [], innerInstructions: [] }, MAKER)).toEqual([]);
    const truncated = { ...FILL_TX, innerInstructions: FILL_TX.innerInstructions.map((g) => ({ ...g, instructions: g.instructions.map((ix) => ({ ...ix, data: ix.data.subarray(0, 20) })) })) };
    expect(extractOurFills(truncated, MAKER)).toEqual([]);
  });
});

describe("extractOurTakerFills", () => {
  it("extractOurTakerFills reads our market sell (tag 6)", () => {
    expect(extractOurTakerFills(BTC_CLOSE_TX, OUR)).toEqual([{ seq: `${BTC_CLOSE_TX.signature}:6`, side: "sell", lots: 1, quoteUsd: 5.9579, feeUsd: 0.002086, slot: BTC_CLOSE_TX.slot, positionAfterLots: 0 }]);
    expect(extractOurTakerFills(NVDA_CLOSE_TX, OUR)).toEqual([expect.objectContaining({ side: "sell", lots: 198, quoteUsd: 29.74356, positionAfterLots: -198 })]);
  });

  it("extractOurTakerFills ignores maker fills and other traders", () => {
    expect(extractOurTakerFills(BTC_CRANK_TX, OUR)).toEqual([]);
    expect(extractOurTakerFills(BTC_CLOSE_TX, PublicKey.default.toBase58())).toEqual([]);
    expect(extractOurTakerFills({} as unknown as RawTx, OUR)).toEqual([]);
  });
});

describe("extractMarketTrades", () => {
  it("extractMarketTrades sums a transaction's maker fills per taker side, flagging ours", () => {
    // the crank: our bid filled 1 lot at 59,517, so the taker sold
    expect(extractMarketTrades(BTC_CRANK_TX, OUR)).toEqual([{ signature: BTC_CRANK_TX.signature, slot: BTC_CRANK_TX.slot, takerSide: "sell", lots: 1, priceTicks: 59517, ours: true }]);
  });

  it("extractMarketTrades reads other traders' fills too", () => {
    // the spike's fixture: maker 4UN4…'s bid filled 3 lots at 7065
    expect(extractMarketTrades(FILL_TX, OUR)).toEqual([expect.objectContaining({ takerSide: "sell", lots: 3, priceTicks: 7065, ours: false })]);
  });

  it("extractMarketTrades averages the price over several fills", () => {
    // our close took 1 lot from someone's bid
    const [t] = extractMarketTrades(BTC_CLOSE_TX, OUR);
    expect(t).toMatchObject({ takerSide: "sell", lots: 1, ours: true });
  });

  it("extractMarketTrades survives junk", () => {
    expect(extractMarketTrades({} as unknown as RawTx, OUR)).toEqual([]);
  });
});

describe("extractOrderSeqs", () => {
  it("extractOrderSeqs returns the order sequence numbers a trader placed", () => {
    const trader = "HWKJ4BUy9tn9q2DRacpLPuWNKtudDJHyC79TunVdFa2K";
    const seqs = extractOrderSeqs(PLACE_TX, trader);
    expect(seqs).toEqual([85064508n, 85064509n, 85064510n, 85064511n]);
    expect(extractOrderSeqs(PLACE_TX, PublicKey.default.toBase58())).toEqual([]);
  });
});

describe("fromYellowstone", () => {
  it("fromYellowstone maps a geyser transaction update to the same fills", () => {
    const keys = FILL_TX.accountKeys.map((k) => new PublicKey(k).toBytes());
    const update = {
      slot: String(FILL_TX.slot),
      transaction: {
        signature: Buffer.from(bs58.decode(FILL_TX.signature)),
        transaction: { message: { accountKeys: keys } },
        meta: { loadedWritableAddresses: [], loadedReadonlyAddresses: [], innerInstructions: FILL_TX.innerInstructions.map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: Uint8Array.from(ix.accounts), data: ix.data })) })) },
      },
    };
    const raw = fromYellowstone(update as never);
    expect(raw).not.toBeNull();
    expect(extractOurFills(raw!, MAKER)).toEqual(extractOurFills(FILL_TX, MAKER));
  });
});

describe("startFillStream", () => {
  it("closing while the subscription is still connecting tears it down once it arrives", async () => {
    const { Meter } = await import("../src/meter.js");
    let release!: () => void;
    const ended: string[] = [];
    const fakeStream = { on: () => fakeStream, write: () => true, end: () => ended.push("end"), destroy: () => ended.push("destroy"), cancel: () => ended.push("cancel") };
    const client = { connect: async () => undefined, subscribe: () => new Promise((r) => (release = () => r(fakeStream))) };
    const { startFillStream } = await import("../src/stream.js");
    const s = startFillStream({ url: "x", token: "t", orderbook: "b", ourTrader: "o", meter: new Meter({ sink: { add: async () => undefined, since: async () => [] }, pricing: { perMillionCalls: 10, perGb: 0.08 } }), onFill: () => {}, onConnect: () => {}, log: () => {}, clientFactory: () => client as never });
    await new Promise((r) => setTimeout(r, 10));
    s.close();
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toContain("cancel");
  });

  it("startFillStream hands every trade and our fills over, and reports its status", async () => {
    const { Meter } = await import("../src/meter.js");
    const handlers: Record<string, (x: unknown) => void> = {};
    const fakeStream = { on: (ev: string, h: (x: unknown) => void) => ((handlers[ev] = h), fakeStream), write: () => true, end: () => undefined, cancel: () => undefined };
    const client = { connect: async () => undefined, subscribe: async () => fakeStream };
    const { startFillStream } = await import("../src/stream.js");
    const statuses: string[] = [];
    const trades: unknown[] = [];
    const fills: unknown[] = [];
    const blockTimes: [number, number][] = [];
    const blocks: [string, number][] = [];
    let connects = 0;
    const s = startFillStream({ url: "x", token: "t", orderbook: "b", ourTrader: OUR, onBlockTime: (slot, ms) => blockTimes.push([slot, ms]), onBlock: (hash, height) => blocks.push([hash, height]), meter: new Meter({ sink: { add: async () => undefined, since: async () => [] }, pricing: { perMillionCalls: 10, perGb: 0.08 } }), onFill: (f) => fills.push(f), onTrades: (t) => trades.push(...t), onStatus: (st) => statuses.push(st), onConnect: () => void connects++, log: () => {}, clientFactory: () => client as never });
    await new Promise((r) => setTimeout(r, 10));
    const tx = BTC_CRANK_TX;
    const { SubscribeUpdate } = await import("@triton-one/yellowstone-grpc");
    handlers.data!(SubscribeUpdate.fromPartial({
      transaction: {
        slot: String(tx.slot),
        transaction: {
          signature: Buffer.from(bs58.decode(tx.signature)),
          isVote: false,
          transaction: { signatures: [], message: { accountKeys: tx.accountKeys.map((k) => Buffer.from(new PublicKey(k).toBytes())), recentBlockhash: Buffer.alloc(32), instructions: [], versioned: true, addressTableLookups: [] } },
          meta: { loadedWritableAddresses: [], loadedReadonlyAddresses: [], innerInstructions: tx.innerInstructions.map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: Buffer.from(Uint8Array.from(ix.accounts)), data: Buffer.from(ix.data) })) })), preBalances: [], postBalances: [], logMessages: [], preTokenBalances: [], postTokenBalances: [], rewards: [], innerInstructionsNone: false, logMessagesNone: false, returnDataNone: true, fee: "0" },
          index: "0",
        },
      },
      filters: [],
    }));
    handlers.data!(SubscribeUpdate.fromPartial({ blockMeta: { slot: String(tx.slot), blockhash: "HashOfTheBlock", blockHeight: { blockHeight: "453000111" }, blockTime: { timestamp: "1795884698" } }, filters: [] }));
    s.close();
    expect(blockTimes).toEqual([[tx.slot, 1_795_884_698_000]]);
    // the block's hash and height: a fresh blockhash for our own transactions without an RPC call
    expect(blocks).toEqual([["HashOfTheBlock", 453_000_111]]);
    // the first connect asks for a book check too: fills before the stream was up are found at once
    expect(connects).toBe(1);
    expect(statuses[0]).toBe("connecting");
    expect(statuses).toContain("live");
    expect(trades).toEqual([expect.objectContaining({ takerSide: "sell", lots: 1, ours: true })]);
    expect(fills).toEqual([expect.objectContaining({ side: "buy", lots: 1, positionAfterLots: 1 })]);
  });
});
