import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { type RawTx, extractOrderSeqs, extractOurFills, fromYellowstone } from "../src/stream.js";

const fixture = (name: string): RawTx => {
  const j = JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
  return { ...j, innerInstructions: j.innerInstructions.map((g: any) => ({ index: g.index, instructions: g.instructions.map((ix: any) => ({ ...ix, data: Buffer.from(ix.data, "base64") })) })) };
};
const FILL_TX = fixture("sol-fill-tx.json");
const PLACE_TX = fixture("sol-place-tx.json");
// verified in the spike: maker 4UN4drzC…'s bid filled 3 lots at 7065 ticks
const MAKER = "4UN4drzCiMXG6MjvxXfM5AmUTHP5vTw6F9KG1r5i4Pwc";

describe("extractOurFills", () => {
  it("extractOurFills finds the fixture's fills for its maker", () => {
    const fills = extractOurFills(FILL_TX, MAKER);
    expect(fills).toEqual([{ seq: `${FILL_TX.signature}:4`, side: "buy", priceTicks: 7065, lots: 3, slot: FILL_TX.slot, positionAfterLots: -1181 }]);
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
    const s = startFillStream({ url: "x", token: "t", orderbook: "b", ourTrader: "o", meter: new Meter({ file: "/dev/null", pricing: { perMillionCalls: 10, perGb: 0.08 } }), onFill: () => {}, onReconnect: () => {}, log: () => {}, clientFactory: () => client as never });
    await new Promise((r) => setTimeout(r, 10));
    s.close();
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toContain("cancel");
  });
});
