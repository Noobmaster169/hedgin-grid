// THROWAWAY: size of the perp asset map (cost of reading the mark).
import { Connection } from "@solana/web3.js";
import { loadPhoenixExchange } from "../src/copied/venues/phoenix/exchange.js";
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const ex = await loadPhoenixExchange(conn);
const info = await conn.getAccountInfo(ex.perpAssetMap, { dataSlice: { offset: 0, length: 0 } });
const t = await conn.getAccountInfo(ex.tail[0]!.pubkey, { dataSlice: { offset: 0, length: 0 } });
console.log("perpAssetMap", ex.perpAssetMap.toBase58(), "space", (info as any)?.space ?? "n/a", "tail accounts", ex.tail.length);
const full = await conn.getAccountInfo(ex.perpAssetMap);
console.log("perpAssetMap bytes", full?.data.length);
