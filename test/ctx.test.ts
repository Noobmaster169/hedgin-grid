import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { NOT_HOLDING_LOCK, createCtx, placeResult, purposeOf } from "../src/ctx.js";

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
    const out = await ctx.send({ label: "place", ixs });
    expect(out).toEqual({ kind: "failed", error: "not sending: this process does not hold the lock on the vault" });
    expect(ctx.meter.report("1h").totals.calls).toBe(0);
    // with the lock held it does reach the RPC (which is not there: the call fails, but it is made)
    may = true;
    await ctx.send({ label: "place", ixs }).catch(() => undefined);
    expect(ctx.meter.report("1h").totals.calls).toBeGreaterThan(0);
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
