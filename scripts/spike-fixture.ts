// THROWAWAY: save one confirmed transaction in the normalized shape stream.ts parses.
import { Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { writeFileSync } from "node:fs";
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const tx = await conn.getTransaction(process.argv[2]!, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
if (!tx?.meta) throw new Error("no tx");
const accountKeys = [...tx.transaction.message.staticAccountKeys.map((k) => k.toBase58()), ...(tx.meta.loadedAddresses?.writable ?? []).map(String), ...(tx.meta.loadedAddresses?.readonly ?? []).map(String)];
const innerInstructions = (tx.meta.innerInstructions ?? []).map((g) => ({ index: g.index, instructions: g.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: Buffer.from(bs58.decode(ix.data)).toString("base64") })) }));
writeFileSync(process.argv[3]!, JSON.stringify({ signature: process.argv[2], slot: tx.slot, accountKeys, innerInstructions }, null, 1));
console.log("saved", accountKeys.length, "keys", innerInstructions.length, "groups");
