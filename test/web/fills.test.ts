import { describe, expect, it } from "vitest";
import { mergeFills } from "../../web/src/lib/fills.js";

const M = { tickSize: 100, baseLotsDecimals: 2 }; // SOL: tick $0.01, lot 0.01 SOL
const usd = (v: number) => `$${v.toFixed(2)}`;
const phx = (signature: string, delta: string, price: string, ts: string, liquidity: "maker" | "taker" = "maker") => ({ timestamp: `2026-11-28T${ts}Z`, marketSymbol: "SOL", signature, baseLotsDelta: delta, price, liquidity, instructionType: "UncrossCrank", fees: "0.0003", realizedPnl: "0" });
const T = (s: string) => Date.parse(`2026-11-28T${s}Z`);

describe("mergeFills", () => {
  it("mergeFills shows a streamed fill with Phoenix's price and block time, and the bot's counter order", () => {
    const rows = mergeFills([phx("A", "0.94", "70.34", "17:45:05")], [{ t: T("17:45:06"), side: "buy", priceTicks: 7034, lots: 94, counter: { side: "sell", priceTicks: 7044 }, sig: "A" }], M, usd);
    expect(rows).toEqual([{ key: "A:buy:0", t: T("17:45:05"), side: "buy", price: 70.34, size: 0.94, note: "sell @ $70.44 placed", source: "phoenix", fee: 0.0003 }]);
  });

  it("mergeFills puts a book-check fill at its real price and time once Phoenix has it", () => {
    const book = { t: T("17:46:30"), since: T("17:45:30"), side: "buy" as const, priceTicks: 7005, lots: 94, counter: { side: "sell" as const, priceTicks: 7015 }, via: "book" as const };
    const [row] = mergeFills([phx("B", "0.94", "70.05", "17:46:23")], [book], M, usd);
    expect(row).toMatchObject({ t: T("17:46:23"), price: 70.05, note: "sell @ $70.15 placed · the stream missed it", source: "phoenix" });
    // outside its window it is not that fill
    expect(mergeFills([phx("B", "0.94", "70.05", "17:45:00")], [book], M, usd).map((r) => r.source)).toEqual(["bot", "phoenix"]);
  });

  it("mergeFills keeps the bot's row until Phoenix has indexed the fill", () => {
    const rows = mergeFills([], [{ t: T("18:00:00"), side: "sell", priceTicks: 7015, lots: 94, counter: { side: "buy", priceTicks: 7005 }, sig: "C" }], M, usd);
    expect(rows).toEqual([{ key: "C:sell:bot0", t: T("18:00:00"), side: "sell", price: 70.15, size: 0.94, note: "buy @ $70.05 placed", source: "bot", fee: null }]);
  });

  it("mergeFills shows Phoenix's fills the bot never recorded, by how they traded", () => {
    const rows = mergeFills([phx("D", "-2.82", "70.17", "17:52:50", "taker"), phx("E", "0.94", "70.24", "17:45:13")], [], M, usd);
    expect(rows.map((r) => [r.side, r.size, r.note])).toEqual([
      ["sell", 2.82, "market order"],
      ["buy", 0.94, "limit order filled"],
    ]);
  });

  it("mergeFills matches each of several fills in one transaction once", () => {
    const rows = mergeFills(
      [phx("F", "0.94", "70.10", "17:50:00"), phx("F", "0.94", "70.00", "17:50:00")],
      [
        { t: T("17:50:01"), side: "buy", priceTicks: 7010, lots: 94, counter: { side: "sell", priceTicks: 7020 }, sig: "F" },
        { t: T("17:50:01"), side: "buy", priceTicks: 7000, lots: 94, counter: { side: "sell", priceTicks: 7010 }, sig: "F" },
      ],
      M,
      usd,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.source === "phoenix" && r.note.endsWith("placed"))).toBe(true);
  });

  it("mergeFills names closes and partial fills", () => {
    const rows = mergeFills(
      [phx("G", "-0.94", "70.17", "17:52:50", "taker")],
      [
        { t: T("17:52:51"), side: "sell", priceTicks: 7017, lots: 94, counter: null, via: "close", sig: "G" },
        { t: T("17:40:00"), side: "buy", priceTicks: 7000, lots: 10, counter: null, sig: "H" },
      ],
      M,
      usd,
    );
    expect(rows.map((r) => r.note)).toEqual(["position close (market)", "partial fill"]);
  });

  it("mergeFills names a long or short grid's opening order", () => {
    const rows = mergeFills([], [{ t: T("17:52:51"), side: "buy", priceTicks: 7017, lots: 94, counter: null, via: "open", sig: "O" }], M, usd);
    expect(rows.map((r) => r.note)).toEqual(["grid opening (market)"]);
  });
});
