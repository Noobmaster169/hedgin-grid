// Simulate-only: how many vault place-limit instructions fit in one transaction (bytes and compute units).
// Nothing is signed or sent. Usage: npx tsx scripts/spike-batch.ts <midTicks> [symbol]
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createCtx } from "../src/ctx.js";
import { placeLimitTx } from "../src/orders.js";
import { fetchPhoenixMarkets } from "../src/phoenix/api.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ctx = createCtx(join(ROOT, "config.json"), join(ROOT, ".env"));
const mid = Number(process.argv[2]);
const symbol = process.argv[3] ?? "SOL";
if (!(mid > 0)) throw new Error("pass the book mid in ticks");
const market = (await fetchPhoenixMarkets()).find((m) => m.symbol === symbol)!;
const [ix, ex] = [await ctx.ix(), await ctx.exchange()];
console.log(`tail accounts: ${ex.tail.length}`);
for (const n of [1, 2, 3, 4, 5, 6, 8, 10]) {
  const ixs = [];
  for (let k = 0; k < n; k++) {
    const side = k % 2 ? ("sell" as const) : ("buy" as const);
    const priceTicks = Math.round(mid * (side === "buy" ? 0.97 - k * 0.002 : 1.03 + k * 0.002));
    ixs.push(...(await placeLimitTx(ix, ex, market, { kind: "place", level: k, side, priceTicks, lots: 1 })).ixs);
  }
  try {
    const msg = new TransactionMessage({
      payerKey: ctx.signer.publicKey,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }), ...ixs],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    const bytes = tx.serialize().length;
    const r = await ctx.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
    console.log(`${n} orders: ${bytes} bytes, ${r.value.err ? `sim error ${JSON.stringify(r.value.err)} ${(r.value.logs ?? []).slice(-3).join(" | ")}` : `${r.value.unitsConsumed} CU`}`);
  } catch (e) {
    console.log(`${n} orders: does not fit (${(e as Error).message.slice(0, 90)})`);
  }
}
process.exit(0);
