import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import type { SendCtx, TxOutcome } from "../src/chain/send.js";
import { NOT_HOLDING_LOCK, type TxLog, createCtx, openResult, placeResult, purposeOf, recordedSend } from "../src/ctx.js";

describe("purposeOf", () => {
  it("a cancel transaction is metered as cancel, every other send as place-order", () => {
    expect(purposeOf("cancel")).toBe("cancel");
    expect(purposeOf("place")).toBe("place-order");
  });

  it("purposeOf maps close", () => {
    expect(purposeOf("close")).toBe("close");
  });
});

describe("createCtx send", () => {
  it("sends nothing while the process may not send: no build, no simulation, no RPC call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ctx-"));
    const signer = Keypair.generate();
    writeFileSync(
      join(dir, ".env"),
      [`VAULT_ADDRESS=${Keypair.generate().publicKey.toBase58()}`, `DELEGATE_PRIVATE_KEY=${JSON.stringify([...signer.secretKey])}`, "RPC_URL=http://127.0.0.1:9/token", "DATABASE_URL=postgres://unused"].join("\n"),
    );
    let may = false;
    const ctx = createCtx(join(dir, "config.json"), join(dir, ".env"), { add: async () => undefined, since: async () => [] }, () => may);
    const ixs = [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: signer.publicKey, lamports: 1 })];
    const out = await ctx.send({ label: "place", ixs }, null);
    expect(out).toEqual({ kind: "failed", error: "not sending: this process does not hold the lock on the vault" });
    expect(ctx.meter.report("1h").totals.calls).toBe(0);
    // with the lock held it does reach the RPC (which is not there: the call fails, but it is made)
    may = true;
    await ctx.send({ label: "place", ixs }, null).catch(() => undefined);
    expect(ctx.meter.report("1h").totals.calls).toBeGreaterThan(0);
  });
});

describe("openResult", () => {
  it("confirmed is ok, with its limit", () => expect(openResult({ kind: "confirmed", signature: "s", slot: 9 }, 101)).toEqual({ ok: true, signature: "s", slot: 9, limitTicks: 101 }));
  it("a signed transaction whose fate is not certain may land", () => {
    expect(openResult({ kind: "failed", signature: "s", error: "blockhash expired" }, 101)).toMatchObject({ ok: false, mayLand: true });
    expect(openResult({ kind: "failed", signature: "s", error: "x", mayLand: true }, 101)).toMatchObject({ ok: false, mayLand: true });
  });
  it("a failure the chain reported, or one never sent, did not land", () => {
    expect(openResult({ kind: "failed", signature: "s", error: "custom program error: 0x1" }, 101)).toEqual({ ok: false, error: "custom program error: 0x1", limitTicks: 101 });
    expect(openResult({ kind: "failed", error: "simulation failed" }, 101)).toEqual({ ok: false, error: "simulation failed", limitTicks: 101 });
    expect(openResult({ kind: "failed", error: NOT_HOLDING_LOCK }, 101)).toEqual({ ok: false, error: NOT_HOLDING_LOCK, limitTicks: 101 });
    expect(openResult({ kind: "dryRun", logs: [], unitsConsumed: 0 }, 101)).toEqual({ ok: false, error: "simulated only (dry run): nothing was sent", limitTicks: 101 });
  });
});

describe("placeResult", () => {
  it("a place refused because the lock is not held may not be retried order by order", () => {
    // no landed: "no": the engine's per-order fallback would only send more of what is refused
    expect(placeResult({ kind: "failed", error: NOT_HOLDING_LOCK })).toEqual({ ok: false, error: NOT_HOLDING_LOCK });
  });

  it("a failed simulation or a chain error certainly did not land; an expired or unreadable send may have", () => {
    expect(placeResult({ kind: "failed", error: "custom program error" })).toEqual({ ok: false, error: "custom program error", landed: "no" });
    expect(placeResult({ kind: "failed", signature: "s", error: "custom program error" })).toEqual({ ok: false, error: "custom program error", landed: "no" });
    expect(placeResult({ kind: "failed", signature: "s", error: "blockhash expired before the transaction landed" })).toEqual({ ok: false, error: "blockhash expired before the transaction landed" });
    expect(placeResult({ kind: "failed", signature: "s", error: "timeout", mayLand: true })).toEqual({ ok: false, error: "timeout" });
    expect(placeResult({ kind: "confirmed", signature: "s", slot: 9 })).toEqual({ ok: true, signature: "s", slot: 9 });
    expect(placeResult({ kind: "dryRun", logs: [], unitsConsumed: 1 })).toEqual({ ok: false, error: "dry run", landed: "no" });
  });
});

describe("recordedSend", () => {
  const tag = { gridId: 4, kind: "place" as const, levels: [3, 4] };
  const info = { signature: "s1", computeUnits: 250_000, microLamports: 2_001, fast: true };
  /** A send that signs, records through the hook, then "sends" (into `wire`) and ends with `out`. */
  const sender = (out: TxOutcome, wire: string[]) => async (onSigned?: SendCtx["onSigned"]) => {
    if (out.kind === "failed" && !out.signature) return out;
    await onSigned?.(info);
    wire.push("s1");
    return out;
  };
  const log = () => {
    const l = { rows: [] as unknown[], settles: [] as unknown[], fail: false };
    const txs: TxLog = {
      sent: async (row) => {
        if (l.fail) throw new Error("database down");
        l.rows.push(row);
      },
      settled: (sig, r) => void l.settles.push([sig, r.status, r.slot, r.error]),
    };
    return { l, txs };
  };

  it("writes the row before sending, with the units and price used, and settles a confirmed send with its slot", async () => {
    const { l, txs } = log();
    const wire: string[] = [];
    const out = await recordedSend(sender({ kind: "confirmed", signature: "s1", slot: 77 }, wire), tag, txs, () => 1_000);
    expect(out).toEqual({ kind: "confirmed", signature: "s1", slot: 77 });
    expect(l.rows).toEqual([{ gridId: 4, kind: "place", signature: "s1", levels: [3, 4], fast: true, computeUnits: 250_000, microLamports: 2_001, sentAt: 1_000 }]);
    expect(l.settles).toEqual([["s1", "confirmed", 77, undefined]]);
  });

  it("a row that cannot be written sends nothing and is a failure that certainly did not land", async () => {
    const { l, txs } = log();
    l.fail = true;
    const wire: string[] = [];
    const out = await recordedSend(sender({ kind: "confirmed", signature: "s1", slot: 77 }, wire), tag, txs, () => 1_000);
    expect(wire).toEqual([]);
    expect(out).toEqual({ kind: "failed", error: "not sent: could not record the transaction: database down" });
    expect(placeResult(out)).toEqual({ ok: false, error: "not sent: could not record the transaction: database down", landed: "no" });
    expect(l.settles).toEqual([]);
  });

  it("a send that throws after its row was written is settled unknown, and the throw goes on", async () => {
    const { l, txs } = log();
    const wire: string[] = [];
    const send = async (onSigned?: SendCtx["onSigned"]): Promise<TxOutcome> => {
      await onSigned?.(info);
      wire.push("s1");
      throw new Error("socket hang up");
    };
    await expect(recordedSend(send, tag, txs, () => 1_000)).rejects.toThrow("socket hang up");
    expect(l.rows).toHaveLength(1);
    expect(l.settles).toEqual([["s1", "unknown", undefined, "socket hang up"]]);
  });

  it("failed is stored as failed; may-land and blockhash-expired as unknown; a failed simulation and an untagged send not at all", async () => {
    const cases: [TxOutcome, unknown[]][] = [
      [{ kind: "failed", signature: "s1", error: "custom program error" }, [["s1", "failed", undefined, "custom program error"]]],
      [{ kind: "failed", signature: "s1", error: "timeout", mayLand: true }, [["s1", "unknown", undefined, "timeout"]]],
      [{ kind: "failed", signature: "s1", error: "blockhash expired before the transaction landed" }, [["s1", "unknown", undefined, "blockhash expired before the transaction landed"]]],
      [{ kind: "failed", error: "simulation failed" }, []],
    ];
    for (const [out, settles] of cases) {
      const { l, txs } = log();
      await recordedSend(sender(out, []), tag, txs, () => 1_000);
      expect(l.settles).toEqual(settles);
      expect(l.rows).toHaveLength(settles.length);
    }
    const { l, txs } = log();
    const wire: string[] = [];
    await recordedSend(sender({ kind: "confirmed", signature: "s1", slot: 77 }, wire), null, txs, () => 1_000);
    expect(wire).toEqual(["s1"]);
    expect([l.rows, l.settles]).toEqual([[], []]);
  });

  it("the lock is checked again at the last moment before the bytes go out: lost by then, no row, nothing sent, the same refusal", async () => {
    for (const t of [tag, null]) {
      const { l, txs } = log();
      const wire: string[] = [];
      const out = await recordedSend(sender({ kind: "confirmed", signature: "s1", slot: 77 }, wire), t, txs, () => 1_000, () => false);
      expect(out).toEqual({ kind: "failed", error: NOT_HOLDING_LOCK });
      expect(placeResult(out)).toEqual({ ok: false, error: NOT_HOLDING_LOCK });
      expect([wire, l.rows, l.settles]).toEqual([[], [], []]);
    }
  });

  it("the lock lost while the row was being written: nothing sent, the row settled failed, the same refusal", async () => {
    const { l, txs } = log();
    let held = true;
    const sent = txs.sent;
    txs.sent = async (row) => {
      await sent(row);
      held = false;
    };
    const wire: string[] = [];
    const out = await recordedSend(sender({ kind: "confirmed", signature: "s1", slot: 77 }, wire), tag, txs, () => 1_000, () => held);
    expect(out).toEqual({ kind: "failed", error: NOT_HOLDING_LOCK });
    expect(wire).toEqual([]);
    expect(l.rows).toHaveLength(1);
    expect(l.settles).toEqual([["s1", "failed", undefined, NOT_HOLDING_LOCK]]);
  });
});
