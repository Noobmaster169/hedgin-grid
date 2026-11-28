// THROWAWAY: verify API slotIndex == orderbook traderId, by comparing resting orders.
import { Connection, PublicKey } from "@solana/web3.js";
import { decodeOrderbook } from "@ellipsis-labs/rise";
import { writeFileSync } from "node:fs";
const trader = process.argv[2]!;
const conn = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const [view, info] = await Promise.all([fetch(`https://perp-api.phoenix.trade/v1/view/trader/${trader}`).then((r) => r.json()), conn.getAccountInfo(new PublicKey("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2"))]);
const id = (view as any).slotIndex;
const ob = decodeOrderbook(info!.data);
const mine = [...ob.bids.map((o) => ["bid", o]), ...ob.asks.map((o) => ["ask", o])].filter(([, o]: any) => o.order.traderPositionId.traderId === id).map(([s, o]: any) => `${s} ${o.orderId.priceInTicks} x${o.order.numBaseLotsRemaining}`);
const api = Object.entries((view as any).limitOrders ?? {}).flatMap(([sym, os]: any) => sym === "SOL" ? os.map((o: any) => `${o.side} ${o.price?.ui} x${o.tradeSizeRemaining?.ui}`) : []);
console.log("slotIndex", id, "book orders for that id:", mine.length, mine.slice(0, 5), "\napi SOL orders:", api.length, api.slice(0, 5));
if (process.argv[3]) writeFileSync(process.argv[3], info!.data.toString("base64"));
