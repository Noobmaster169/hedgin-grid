import { Keypair, PublicKey, TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { type ChainIo, HotPath, type TxRequest, sendTx, signatureStatuses } from "../src/chain/send.js";

const signer = Keypair.generate();
const account = Keypair.generate().publicKey;
const HASH_A = new PublicKey(new Uint8Array(32).fill(1)).toBase58();
const HASH_B = new PublicKey(new Uint8Array(32).fill(2)).toBase58();
const req = (over: Partial<TxRequest> = {}): TxRequest => ({
  label: "place",
  ixs: [new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [{ pubkey: account, isSigner: false, isWritable: true }], data: Buffer.from([1]) })],
  ...over,
});

/** A chain that confirms whatever is sent on the first poll, and counts every call. */
function fakeIo(over: Partial<ChainIo> = {}) {
  const calls = { latestBlockhash: 0, fee: 0, simulate: 0, send: 0, status: 0 };
  const sent: VersionedTransaction[] = [];
  const io: ChainIo = {
    latestBlockhash: async () => (calls.latestBlockhash++, { blockhash: HASH_A, lastValidBlockHeight: 1_000 }),
    priorityFeeMicroLamports: async () => (calls.fee++, 5_000),
    simulate: async (tx) => (calls.simulate++, sent.push(tx), { err: null, logs: [], unitsConsumed: 300_000 }),
    send: async () => (calls.send++, "sig"),
    status: async () => (calls.status++, { state: "confirmed", slot: 77 }),
    blockHeight: async () => 500,
    sleep: async () => undefined,
    ...over,
  };
  return { io, calls };
}

describe("sendTx", () => {
  it("without a hot path asks for the fee and a blockhash, simulates, then sends", async () => {
    const { io, calls } = fakeIo();
    const out = await sendTx({ io, signer, dryRun: false }, req());
    expect(out).toMatchObject({ kind: "confirmed", slot: 77 });
    expect(calls).toMatchObject({ fee: 1, simulate: 1, latestBlockhash: 2, send: 1 });
  });

  it("a failed simulation sends nothing", async () => {
    const { io, calls } = fakeIo({ simulate: async () => ({ err: { InstructionError: [2, "Custom"] }, logs: ["Program log: Error Message: post-only would cross"], unitsConsumed: 0 }) });
    const out = await sendTx({ io, signer, dryRun: false, hot: new HotPath() }, req({ fast: true }));
    expect(out).toMatchObject({ kind: "failed", error: expect.stringMatching(/post-only would cross/) });
    expect(calls.send).toBe(0);
  });

  it("a fast request of a known shape goes out with no call before the send", async () => {
    const { io, calls } = fakeIo();
    const hot = new HotPath();
    hot.noteBlock(HASH_B, 900);
    // the first of its shape simulates (with the streamed blockhash: no blockhash call at all)
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    expect(calls).toMatchObject({ fee: 1, simulate: 1, latestBlockhash: 0, send: 1 });
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    expect(calls).toMatchObject({ fee: 1, simulate: 1, latestBlockhash: 0, send: 2 });
  });

  it("a request that is not fast always simulates, even when its shape is known", async () => {
    const { io, calls } = fakeIo();
    const hot = new HotPath();
    await sendTx({ io, signer, dryRun: false, hot }, req());
    await sendTx({ io, signer, dryRun: false, hot }, req());
    expect(calls.simulate).toBe(2);
    expect(calls.fee).toBe(1); // the fee for the same accounts is remembered for a minute
  });

  it("a different number of instructions is a different shape", async () => {
    const { io, calls } = fakeIo();
    const hot = new HotPath();
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    const two = req({ fast: true });
    await sendTx({ io, signer, dryRun: false, hot }, { ...two, ixs: [...two.ixs, ...two.ixs] });
    expect(calls.simulate).toBe(2);
  });

  it("an unsimulated transaction that fails on chain makes the next one simulate again", async () => {
    let fail = false;
    const { io, calls } = fakeIo({ status: async () => (fail ? { state: "failed", error: "custom 6001" } : { state: "confirmed", slot: 1 }) });
    const hot = new HotPath();
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    fail = true;
    expect(await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }))).toMatchObject({ kind: "failed", error: "custom 6001" });
    expect(calls.simulate).toBe(1);
    fail = false;
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    expect(calls.simulate).toBe(2);
  });

  it("onSigned runs with the signature, units, price and fast flag before anything is sent, and a throw from it sends nothing", async () => {
    const order: string[] = [];
    const infos: unknown[] = [];
    const { io, calls } = fakeIo({ send: async (raw) => (order.push(`send:${bs58.encode(raw.subarray(1, 65))}`), "sig") });
    const out = await sendTx({ io, signer, dryRun: false, onSigned: async (info) => void (infos.push(info), order.push(`signed:${info.signature}`)) }, req());
    expect(out.kind).toBe("confirmed");
    const sig = (out as { signature: string }).signature;
    expect(order.slice(0, 2)).toEqual([`signed:${sig}`, `send:${sig}`]);
    // simulated at 300,000 units: 1.2 × that + 10,000; the fee as read (no hot path, no nonce)
    expect(infos).toEqual([{ signature: sig, computeUnits: 370_000, microLamports: 5_000, fast: false }]);
    // a fast send of a simulated shape: the simulation's units × 1.3 + 10,000, the price with its nonce
    const hot = new HotPath();
    await sendTx({ io, signer, dryRun: false, hot }, req({ fast: true }));
    infos.length = 0;
    await sendTx({ io, signer, dryRun: false, hot, onSigned: async (info) => void infos.push(info) }, req({ fast: true }));
    expect(infos).toEqual([{ signature: expect.any(String), computeUnits: 400_000, microLamports: 5_002, fast: true }]);
    const before = calls.send;
    await expect(
      sendTx({ io, signer, dryRun: false, onSigned: async () => {
        throw new Error("database down");
      } }, req()),
    ).rejects.toThrow(/database down/);
    expect(calls.send).toBe(before);
  });

  it("the same order twice on one blockhash still gets two signatures", async () => {
    const sigs: string[] = [];
    const { io } = fakeIo({ send: async (raw) => (sigs.push(Buffer.from(raw.subarray(1, 65)).toString("hex")), "sig") });
    const hot = new HotPath();
    hot.noteBlock(HASH_B, 900);
    const same = req({ fast: true });
    await sendTx({ io, signer, dryRun: false, hot }, same);
    await sendTx({ io, signer, dryRun: false, hot }, same);
    expect(new Set(sigs).size).toBe(2);
  });
});

describe("HotPath", () => {
  it("serves a streamed blockhash only while it is fresh, valid 150 blocks past its own", () => {
    let now = 1_000_000;
    const hot = new HotPath(() => now);
    expect(hot.blockhash()).toBeNull();
    hot.noteBlock(HASH_A, 900);
    expect(hot.blockhash()).toEqual({ blockhash: HASH_A, lastValidBlockHeight: 1_050 });
    now += 20_001;
    expect(hot.blockhash()).toBeNull();
  });

  it("forgets a fee after a minute", () => {
    let now = 0;
    const hot = new HotPath(() => now);
    hot.setFee("k", 9);
    expect(hot.fee("k")).toBe(9);
    expect(hot.fee("other")).toBeNull();
    now = 60_001;
    expect(hot.fee("k")).toBeNull();
  });

  it("ignores a block update with no hash or height", () => {
    const hot = new HotPath();
    hot.noteBlock("", 5);
    hot.noteBlock(HASH_A, 0);
    expect(hot.blockhash()).toBeNull();
  });
});

describe("signatureStatuses", () => {
  it("asks for 100 signatures a call, history searched, and says null for one the node does not know", async () => {
    const calls: { n: number; history: unknown }[] = [];
    const conn = {
      getSignatureStatuses: async (sigs: string[], o?: { searchTransactionHistory: boolean }) => {
        calls.push({ n: sigs.length, history: o?.searchTransactionHistory });
        return {
          context: { slot: 1 },
          value: sigs.map((s) =>
            s === "ok" ? { slot: 9, confirmations: null, err: null, confirmationStatus: "confirmed" as const }
            : s === "bad" ? { slot: 9, confirmations: null, err: { InstructionError: [2, { Custom: 1 }] }, confirmationStatus: "confirmed" as const }
            : s === "seen" ? { slot: 9, confirmations: 0, err: null, confirmationStatus: "processed" as const }
            : null,
          ),
        };
      },
    };
    const sigs = ["ok", "bad", "seen", ...Array.from({ length: 247 }, (_, i) => `x${i}`)];
    const out = await signatureStatuses(conn as never, sigs);
    expect(calls).toEqual([{ n: 100, history: true }, { n: 100, history: true }, { n: 50, history: true }]);
    expect(out).toHaveLength(250);
    expect(out.slice(0, 4)).toEqual([{ state: "confirmed", slot: 9 }, { state: "failed", error: '{"InstructionError":[2,{"Custom":1}]}' }, { state: "pending" }, null]);
  });
});
