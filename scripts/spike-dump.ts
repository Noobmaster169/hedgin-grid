// THROWAWAY: dump Phoenix log-ix payloads of a few SOL book txs, save them as a fixture.
import { Connection, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { writeFileSync } from "node:fs";
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", { commitment: "confirmed", disableRetryOnRateLimit: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PHX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih", LOG = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const book = new PublicKey(process.argv[2] ?? "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
const sigs = await conn.getSignaturesForAddress(book, { limit: Number(process.argv[3] ?? 60) });
const out: unknown[] = [];
for (const s of sigs) {
  if (s.err) continue;
  await sleep(700);
  let tx;
  try { tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }); } catch { await sleep(3000); continue; }
  if (!tx?.meta) continue;
  const keys = [...tx.transaction.message.staticAccountKeys.map((k) => k.toBase58()), ...(tx.meta.loadedAddresses?.writable ?? []).map(String), ...(tx.meta.loadedAddresses?.readonly ?? []).map(String)];
  const outerIx = tx.transaction.message.compiledInstructions.map((ix) => ({ program: keys[ix.programIdIndex], data: Buffer.from(ix.data).toString("hex").slice(0, 16), accounts: ix.accountKeyIndexes.map((i) => keys[i]) }));
  const logs = (tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions.map((ix) => ({ outer: g.index, ix }))).filter(({ ix }) => keys[ix.programIdIndex] === PHX && ix.accounts.length === 1 && keys[ix.accounts[0]!] === LOG).map(({ outer, ix }) => ({ outer, hex: Buffer.from(bs58.decode(ix.data)).toString("hex") }));
  out.push({ signature: s.signature, slot: tx.slot, outerIx, logs, logMessages: tx.meta.logMessages });
}
writeFileSync(process.argv[4] ?? "/tmp/claude-0/-root-solana-solhedge-research-perps-grid/fcf04430-0b67-4479-aad9-a436d9ef50e0/scratchpad/dump.json", JSON.stringify(out, null, 1));
console.log("saved", out.length);
