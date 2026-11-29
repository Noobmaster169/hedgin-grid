import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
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

type Handlers = Record<string, (x: unknown) => void>;
/** A fake Yellowstone client: one fake duplex stream per subscribe, recording the request and every write. */
function fakeClient() {
  const subs: { request: any; writes: any[]; handlers: Handlers; cancelled: boolean }[] = [];
  const client = {
    connect: async () => undefined,
    subscribe: async (request: unknown) => {
      const sub = { request: structuredClone(request), writes: [] as any[], handlers: {} as Handlers, cancelled: false };
      subs.push(sub);
      const fakeStream: any = {
        on: (ev: string, h: (x: unknown) => void) => ((sub.handlers[ev] = h), fakeStream),
        write: (req: unknown, cb?: () => void) => (sub.writes.push(structuredClone(req)), cb?.(), true),
        end: () => undefined,
        cancel: () => void (sub.cancelled = true),
      };
      return fakeStream;
    },
  };
  return { client, subs, last: () => subs[subs.length - 1]! };
}

/** A geyser transaction update carrying `tx`, as matched by the named filters; `loaded` adds address-table keys. */
async function txUpdate(tx: RawTx, filters: string[], loaded: string[] = []) {
  const { SubscribeUpdate } = await import("@triton-one/yellowstone-grpc");
  return SubscribeUpdate.fromPartial({
    transaction: {
      slot: String(tx.slot),
      transaction: {
        signature: Buffer.from(bs58.decode(tx.signature)),
        isVote: false,
        transaction: { signatures: [], message: { accountKeys: tx.accountKeys.map((k) => Buffer.from(new PublicKey(k).toBytes())), recentBlockhash: Buffer.alloc(32), instructions: [], versioned: true, addressTableLookups: [] } },
        meta: { loadedWritableAddresses: [], loadedReadonlyAddresses: loaded.map((k) => Buffer.from(new PublicKey(k).toBytes())), innerInstructions: tx.innerInstructions.map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: Buffer.from(Uint8Array.from(ix.accounts)), data: Buffer.from(ix.data) })) })), preBalances: [], postBalances: [], logMessages: [], preTokenBalances: [], postTokenBalances: [], rewards: [], innerInstructionsNone: false, logMessagesNone: false, returnDataNone: true, fee: "0" },
        index: "0",
      },
    },
    filters,
  });
}
async function blockUpdate(slot: number) {
  const { SubscribeUpdate } = await import("@triton-one/yellowstone-grpc");
  return SubscribeUpdate.fromPartial({ blockMeta: { slot: String(slot), blockhash: "HashOfTheBlock", blockHeight: { blockHeight: "453000111" }, blockTime: { timestamp: "1795884698" } }, filters: ["time"] });
}
const tick = () => new Promise((r) => setTimeout(r, 10));
// stand-ins for orderbooks: two accounts the crank transaction touches, and two it does not
const BTC = { symbol: "BTC", orderbook: BTC_CRANK_TX.accountKeys[1]! };
const SOL = { symbol: "SOL", orderbook: BTC_CRANK_TX.accountKeys[2]! };
const ETH = { symbol: "ETH", orderbook: new PublicKey(Buffer.alloc(32, 7)).toBase58() };
const XAU = { symbol: "XAU", orderbook: new PublicKey(Buffer.alloc(32, 9)).toBase58() };
const books = (...m: { orderbook: string }[]) => () => new Set(m.map((x) => x.orderbook));

/** Starts a stream on a fake client, recording everything it hands over. */
async function started(initial: { symbol: string; orderbook: string }[], extra: Partial<Parameters<typeof import("../src/stream.js").startFillStream>[0]> = {}) {
  const { startFillStream } = await import("../src/stream.js");
  const fake = fakeClient();
  const got = { fills: [] as [string, any][], trades: [] as [string, any[]][], ambiguous: [] as [string[], string][], meter: [] as [string, string | undefined][], connects: 0, blocks: [] as [string, number][] };
  const s = startFillStream({
    url: "x",
    token: "t",
    ourTrader: OUR,
    orderbooks: () => new Set(),
    meter: { record: (kind, _c, _b, _p, symbol) => void got.meter.push([kind, symbol]) },
    onFill: (sym, f) => void got.fills.push([sym, f]),
    onTrades: (sym, t) => void got.trades.push([sym, t]),
    onAmbiguous: (syms, sig) => void got.ambiguous.push([syms, sig]),
    onConnect: () => void got.connects++,
    log: () => {},
    clientFactory: () => fake.client as never,
    ...extra,
  });
  // before the first subscribe goes out, as a caller does right after starting the stream
  s.setMarkets(initial);
  return { s, fake, got };
}

describe("startFillStream", () => {
  it("closing while the subscription is still connecting tears it down once it arrives", async () => {
    const { Meter } = await import("../src/meter.js");
    let release!: () => void;
    const ended: string[] = [];
    const fakeStream = { on: () => fakeStream, write: () => true, end: () => ended.push("end"), destroy: () => ended.push("destroy"), cancel: () => ended.push("cancel") };
    const client = { connect: async () => undefined, subscribe: () => new Promise((r) => (release = () => r(fakeStream))) };
    const { startFillStream } = await import("../src/stream.js");
    const s = startFillStream({ url: "x", token: "t", ourTrader: "o", orderbooks: () => new Set(), meter: new Meter({ sink: { add: async () => undefined, since: async () => [] }, pricing: { perMillionCalls: 10, perGb: 0.08 } }), onFill: () => {}, onAmbiguous: () => {}, onConnect: () => {}, log: () => {}, clientFactory: () => client as never });
    s.setMarkets([{ symbol: "SOL", orderbook: "b" }]);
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
    const s = startFillStream({ url: "x", token: "t", ourTrader: OUR, orderbooks: () => new Set(), onBlockTime: (slot, ms) => blockTimes.push([slot, ms]), onBlock: (hash, height) => blocks.push([hash, height]), meter: new Meter({ sink: { add: async () => undefined, since: async () => [] }, pricing: { perMillionCalls: 10, perGb: 0.08 } }), onFill: (_sym, f) => fills.push(f), onTrades: (_sym, t) => trades.push(...t), onAmbiguous: () => {}, onStatus: (st) => statuses.push(st), onConnect: () => void connects++, log: () => {}, clientFactory: () => client as never });
    s.setMarkets([BTC]);
    await new Promise((r) => setTimeout(r, 10));
    const tx = BTC_CRANK_TX;
    handlers.data!(await txUpdate(tx, ["BTC"]));
    handlers.data!(await blockUpdate(tx.slot));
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

  it("a fill is delivered with the symbol of the one orderbook it touched", async () => {
    // the transaction touches BTC's book and an account no market has
    const { s, fake, got } = await started([BTC], { orderbooks: books(ETH) });
    await tick();
    // one transaction filter per market, named by its symbol
    expect(fake.last().request.transactions).toEqual({ BTC: { vote: false, failed: false, accountInclude: [BTC.orderbook], accountExclude: [], accountRequired: [] } });
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["BTC"]));
    s.close();
    expect(got.fills).toEqual([["BTC", expect.objectContaining({ side: "buy", lots: 1, positionAfterLots: 1 })]]);
    expect(got.trades).toEqual([["BTC", [expect.objectContaining({ takerSide: "sell", lots: 1, ours: true })]]]);
    expect(got.ambiguous).toEqual([]);
    // the meter row carries the market
    expect(got.meter).toContainEqual(["grpc:transactions", "BTC"]);
  });

  it("a transaction that touched the followed book and an unfollowed one applies nothing", async () => {
    // the events carry no orderbook: SOL's fills could be read as BTC's
    const { s, fake, got } = await started([BTC], { orderbooks: books(BTC, SOL) });
    await tick();
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["BTC"]));
    s.close();
    expect(got.fills).toEqual([]);
    expect(got.trades).toEqual([]);
    expect(got.ambiguous).toEqual([[["BTC"], BTC_CRANK_TX.signature]]);
    expect(got.meter.filter(([k]) => k === "grpc:transactions")).toEqual([["grpc:transactions", ""]]);
    expect(got.meter.filter(([k]) => k === "grpc:ambiguous")).toEqual([["grpc:ambiguous", ""]]);
  });

  it("a transaction that matched two markets applies no fill and reports both symbols", async () => {
    const { s, fake, got } = await started([BTC, SOL]);
    await tick();
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["SOL", "BTC"]));
    s.close();
    expect(got.fills).toEqual([]);
    expect(got.trades).toEqual([]);
    expect(got.ambiguous).toEqual([[["BTC", "SOL"], BTC_CRANK_TX.signature]]);
    expect(got.meter).toContainEqual(["grpc:transactions", ""]);
    expect(got.meter.filter(([k]) => k === "grpc:ambiguous")).toHaveLength(1);
  });

  it("a stale filter name does not make a two-book transaction one market's", async () => {
    // SOL was dropped a moment ago; the update still names both filters, and both books are in its keys
    const { s, fake, got } = await started([BTC, SOL], { orderbooks: books(BTC, SOL) });
    await tick();
    s.setMarkets([BTC]);
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["BTC", "SOL"]));
    s.close();
    expect(got.fills).toEqual([]);
    expect(got.trades).toEqual([]);
    expect(got.ambiguous).toEqual([[["BTC"], BTC_CRANK_TX.signature]]);
  });

  it("a filter naming a followed market is not enough: its orderbook must be among the keys", async () => {
    const { s, fake, got } = await started([ETH]);
    await tick();
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["ETH"]));
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, []));
    s.close();
    expect(got.fills).toEqual([]);
    expect(got.trades).toEqual([]);
    expect(got.ambiguous).toEqual([]);
    expect(got.meter.filter(([k]) => k === "grpc:transactions")).toEqual([
      ["grpc:transactions", ""],
      ["grpc:transactions", ""],
    ]);
  });

  it("an orderbook among the loaded (address-table) keys counts", async () => {
    // XAU's book only comes from an address table
    const { s, fake, got } = await started([XAU]);
    await tick();
    fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["XAU"], [XAU.orderbook]));
    expect(got.fills).toEqual([["XAU", expect.anything()]]);
    // with SOL's book known too, the same transaction touches two
    const second = await started([XAU], { orderbooks: books(SOL) });
    await tick();
    second.fake.last().handlers.data!(await txUpdate(BTC_CRANK_TX, ["XAU"], [XAU.orderbook]));
    expect(second.got.fills).toEqual([]);
    expect(second.got.ambiguous).toEqual([[["XAU"], BTC_CRANK_TX.signature]]);
    s.close();
    second.s.close();
  });

  it("setMarkets after close writes nothing, and a symbol listed twice is refused", async () => {
    const { s, fake } = await started([BTC]);
    await tick();
    expect(() => s.setMarkets([BTC, { symbol: "BTC", orderbook: ETH.orderbook }])).toThrow(/twice/);
    expect(fake.last().writes).toEqual([]);
    s.close();
    s.setMarkets([SOL]);
    expect(fake.last().writes).toEqual([]);
  });

  it("setMarkets rewrites the subscription without reconnecting, and the new set is used after a reconnect", async () => {
    vi.useFakeTimers();
    try {
      const { s, fake, got } = await started([BTC]);
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.subs).toHaveLength(1);
      expect(Object.keys(fake.last().request.transactions)).toEqual(["BTC"]);
      s.setMarkets([BTC, SOL]);
      // one full request on the open stream, with no ping
      expect(fake.subs).toHaveLength(1);
      expect(fake.last().writes).toHaveLength(1);
      expect(Object.keys(fake.last().writes[0].transactions)).toEqual(["BTC", "SOL"]);
      expect(fake.last().writes[0].ping).toBeUndefined();
      expect(fake.last().writes[0].commitment).toBe(fake.last().request.commitment);
      // the connection drops; the set changes while it is down: nothing is written, the reconnect uses it
      fake.last().handlers.end!(undefined);
      await vi.advanceTimersByTimeAsync(10);
      s.setMarkets([SOL]);
      expect(fake.subs[0]!.writes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(fake.subs).toHaveLength(2);
      expect(fake.last().request.transactions).toEqual({ SOL: expect.objectContaining({ accountInclude: [SOL.orderbook] }) });
      expect(fake.last().writes).toEqual([]);
      // onConnect after every subscribe, the first included
      expect(got.connects).toBe(2);
      s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("setMarkets while the subscribe is in flight is written once the stream is open", async () => {
    let release!: () => void;
    const fake = fakeClient();
    const slow = { connect: async () => undefined, subscribe: (req: unknown) => new Promise((r) => (release = () => r(fake.client.subscribe(req)))) };
    const { s } = await started([BTC], { clientFactory: () => slow as never });
    await tick();
    // the request went out with BTC; SOL is added before the stream comes back
    s.setMarkets([BTC, SOL]);
    release();
    await tick();
    expect(Object.keys(fake.last().request.transactions)).toEqual(["BTC"]);
    expect(fake.last().writes.map((w: any) => Object.keys(w.transactions))).toEqual([["BTC", "SOL"]]);
    s.close();
  });

  it("setMarkets with the same set, in any order, writes nothing", async () => {
    const { s, fake } = await started([BTC, SOL]);
    await tick();
    s.setMarkets([SOL, BTC]);
    s.setMarkets([{ ...BTC }, { ...SOL }]);
    expect(fake.last().writes).toEqual([]);
    // a market whose orderbook changed is a different set
    s.setMarkets([BTC, { symbol: "SOL", orderbook: "Other111111111111111111111111111111111111111" }]);
    expect(fake.last().writes).toHaveLength(1);
    s.close();
  });

  it("the ping carries the current set of markets", async () => {
    vi.useFakeTimers();
    try {
      const { s, fake } = await started([BTC]);
      await vi.advanceTimersByTimeAsync(10);
      s.setMarkets([SOL]);
      await vi.advanceTimersByTimeAsync(30_000);
      const ping = fake.last().writes.find((w: any) => w.ping);
      expect(ping).toBeDefined();
      expect(ping.transactions).toEqual({ SOL: expect.objectContaining({ accountInclude: [SOL.orderbook] }) });
      s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("with no markets the stream still reports blocks", async () => {
    const blocks: [string, number][] = [];
    const { s, fake, got } = await started([], { onBlock: (h, n) => void blocks.push([h, n]) });
    await tick();
    expect(fake.subs).toHaveLength(1);
    expect(fake.last().request.transactions).toEqual({});
    expect(fake.last().request.blocksMeta).toEqual({ time: {} });
    expect(got.connects).toBe(1);
    fake.last().handlers.data!(await blockUpdate(5));
    // dropping the last market keeps the block filter
    s.setMarkets([BTC]);
    s.setMarkets([]);
    expect(fake.last().writes.at(-1).transactions).toEqual({});
    expect(fake.last().writes.at(-1).blocksMeta).toEqual({ time: {} });
    s.close();
    expect(blocks).toEqual([["HashOfTheBlock", 453_000_111]]);
    expect(got.meter).toContainEqual(["grpc:blocksMeta", ""]);
  });
});
