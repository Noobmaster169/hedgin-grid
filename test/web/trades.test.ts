import { describe, expect, it } from "vitest";
import { combineFills, fromBot, fromPhoenix, mergeTrades } from "../../web/src/lib/trades.js";

const M = { tickSize: 100, baseLotsDecimals: 4 }; // BTC: 1 tick = $1, 1 lot = 0.0001
const phx = (sig: string, baseQty: string, price: string, ts = "2026-11-28T16:51:38Z") => ({ marketSymbol: "BTC", baseQty, quoteQty: "0", price, timestamp: ts, transactionSignature: sig, instructionType: "UncrossCrank" });

describe("trades", () => {
  it("fromPhoenix reads the taker's side from the sign of baseQty", () => {
    expect(fromPhoenix(phx("a", "-0.0001", "59516.99999999999"))).toEqual({ key: "a:sell", signature: "a", t: Date.parse("2026-11-28T16:51:38Z"), takerSide: "sell", size: 0.0001, price: 59516.99999999999, ours: false });
    expect(fromPhoenix(phx("b", "0.25", "10")).takerSide).toBe("buy");
  });

  it("fromBot converts lots and ticks with the market's units", () => {
    expect(fromBot({ signature: "a", t: 5, blockTime: null, takerSide: "sell", lots: 1, priceTicks: 59517, ours: true }, M)).toEqual({ key: "a:sell", signature: "a", t: 5, takerSide: "sell", size: 0.0001, price: 59517, ours: true });
  });

  it("fromBot times a trade by its block, and by its arrival only until the block time is known", () => {
    expect(fromBot({ signature: "a", t: 5_400, blockTime: 5_000, takerSide: "buy", lots: 1, priceTicks: 1, ours: false }, M).t).toBe(5_000);
    expect(fromBot({ signature: "a", t: 5_400, blockTime: null, takerSide: "buy", lots: 1, priceTicks: 1, ours: false }, M).t).toBe(5_400);
  });

  it("mergeTrades keeps one row per transaction and side, Phoenix's numbers, our flag, newest first", () => {
    const bot = [fromBot({ signature: "a", t: 2_000, blockTime: null, takerSide: "sell", lots: 1, priceTicks: 59517, ours: true }, M), fromBot({ signature: "c", t: 9_000, blockTime: null, takerSide: "buy", lots: 3, priceTicks: 59520, ours: false }, M)];
    const phoenix = [{ ...fromPhoenix(phx("a", "-0.0001", "59516.99")), t: 1_000 }, { ...fromPhoenix(phx("b", "0.5", "59510")), t: 500 }];
    const rows = mergeTrades(phoenix, bot, 10);
    expect(rows.map((r) => r.signature)).toEqual(["c", "a", "b"]);
    expect(rows[1]).toMatchObject({ price: 59516.99, ours: true, t: 1_000 });
  });

  it("combineFills sums Phoenix's per-maker rows of one transaction and side, price averaged by size", () => {
    // recorded on SOL: one taker sell took two resting bids at 70.80 (Phoenix: 0.77 + 0.14; the bot: 0.91)
    const rows = combineFills([fromPhoenix(phx("x", "-0.77", "70.8")), fromPhoenix(phx("x", "-0.14", "70.8")), fromPhoenix(phx("y", "1", "10")), fromPhoenix(phx("y", "3", "14"))]);
    expect(rows.map((r) => [r.key, Number(r.size.toFixed(10)), r.price])).toEqual([
      ["x:sell", 0.91, 70.8],
      ["y:buy", 4, 13],
    ]);
  });

  it("mergeTrades keeps the newest `limit`", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...fromPhoenix(phx(`s${i}`, "1", "1")), t: i }));
    expect(mergeTrades(many, [], 2).map((r) => r.signature)).toEqual(["s4", "s3"]);
  });
});
