// THROWAWAY: decode the SOL orderbook header (tradeList) from a small data slice.
import { Connection, PublicKey } from "@solana/web3.js";
import * as rise from "@ellipsis-labs/rise";
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const book = new PublicKey(process.argv[2] ?? "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
const r = rise as unknown as Record<string, any>;
console.log("exports", Object.keys(r).filter((k) => /OrderbookHeader|decodeOrderbook|TradeEvent|CircBuf/i.test(k)));
const full = await conn.getAccountInfo(book);
const data = full!.data;
console.log("disc", data.subarray(0, 8).toString("hex"));
const ob = r.decodeOrderbook(data);
const h = ob.header;
const tl = h.tradeList;
console.log("header keys", Object.keys(h), "tradeSeq", h.tradeSequenceNumber, "tradeList keys", Object.keys(tl));
console.log(JSON.stringify(tl, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 1500));
console.log("bids", ob.bids.length, "asks", ob.asks.length, "sample", JSON.stringify(ob.bids[0], (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const arr = Object.values(tl) as any[];
const sorted = [...arr].sort((a, b) => Number(b.tradeSequenceNumber - a.tradeSequenceNumber));
for (const t of sorted.slice(0, 6)) console.log(t.tradeSequenceNumber.toString(), "slot", t.slot.toString(), "px", t.makerFill.price.toString(), "qty", t.makerFill.quantity.toString(), "maker", String(t.maker));
console.log("oldest in ring", sorted.at(-1).tradeSequenceNumber.toString(), "slot", sorted.at(-1).slot.toString());
// header byte size: re-encode check via decoder read offset
const dec = r.getOrderbookHeaderDecoder();
const [, end] = dec.read(data, 0);
console.log("header bytes incl disc", end);
const ids = new Map<string, Set<number>>();
for (const side of [ob.bids, ob.asks]) for (const o of side) { const id = o.order.traderPositionId.traderId; ids.set(String(id), (ids.get(String(id)) ?? new Set()).add(1)); }
console.log("distinct traderIds", [...ids.keys()].slice(0, 10));
console.log("orderId sample", JSON.stringify(ob.bids[0].orderId, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
