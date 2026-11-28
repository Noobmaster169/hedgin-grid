// THROWAWAY: in recent PlaceMultiLimitOrder txs, find book orders whose sequence number appears in the tx events.
import { Connection, PublicKey } from "@solana/web3.js";
import { decodeOrderbook } from "@ellipsis-labs/rise";
import { readFileSync } from "node:fs";
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const ob = decodeOrderbook((await conn.getAccountInfo(new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2")))!.data);
const all = [...ob.bids.map((o) => ({ side: "bid", o })), ...ob.asks.map((o) => ({ side: "ask", o }))];
const MAX = (1n << 64n) - 1n;
const seqOf = (side: string, s: bigint) => (side === "bid" ? MAX - s : s);
const bySeq = new Map(all.map((x) => [seqOf(x.side, x.o.orderId.orderSequenceNumber), x]));
console.log("book orders", all.length, "seq sample", [...bySeq.keys()].slice(0, 3).map(String));
const dump = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
let hits = 0;
for (const t of dump) {
  for (const l of t.logs) {
    const b = Buffer.from(l.hex, "hex");
    for (let i = 8; i + 8 <= b.length; i++) {
      const v = b.readBigUInt64LE(i);
      const x = bySeq.get(v);
      if (x && v > 1000n) { hits++; if (hits < 8) console.log(t.signature.slice(0, 10), "offset", i, "tag?", "seq", v.toString(), x.side, "px", x.o.orderId.priceInTicks.toString(), "traderId", x.o.order.traderPositionId.traderId, "ctx", b.subarray(Math.max(0, i - 12), i + 8).toString("hex")); }
    }
  }
}
console.log("hits", hits);
