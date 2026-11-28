import { describe, expect, it } from "vitest";
import { viewForSymbol } from "../../web/src/hooks/traderViewState.js";

describe("trader view per market", () => {
  it("a view loaded for another market is never shown", () => {
    const v = { symbol: "SOL", collateral: 1, equity: 1, position: { size: 2.1, entry: 70, pnl: 0, value: 147, liq: null, funding: 0 }, at: 0 };
    expect(viewForSymbol(v, "ETH")).toBeNull();
    expect(viewForSymbol(v, "SOL")).toBe(v);
    expect(viewForSymbol(null, "SOL")).toBeNull();
  });
});

import { liveView, traderStateKey } from "../../web/src/hooks/traderViewState.js";

describe("live trader view", () => {
  const v = { collateral: 100, equity: 110, position: { size: 2, entry: 70, pnl: 10, value: 150, liq: 40, funding: 0.1 }, at: 0 };

  it("liveView moves P&L, value and equity with the mark since Phoenix's last read", () => {
    expect(liveView(v, 75, 76)).toEqual({ ...v, equity: 112, position: { ...v.position, pnl: 12, value: 152 } });
    expect(liveView({ ...v, position: { ...v.position, size: -2, value: 150 } }, 75, 76)!.position).toMatchObject({ pnl: 8, value: 152 });
  });

  it("liveView leaves the view as Phoenix read it without both marks", () => {
    expect(liveView(v, undefined, 76)).toBe(v);
    expect(liveView(v, 75, undefined)).toBe(v);
    expect(liveView(null, 75, 76)).toBeNull();
  });

  it("traderStateKey changes with collateral or positions, not with anything else", () => {
    const msg = (collateral: string, lots: string, slot: number) => ({ channel: "traderState", slot, subaccounts: [{ subaccountIndex: 0, sequence: 1, collateral, positions: [{ symbol: "SOL", basePositionLots: lots, entryPriceTicks: "7000" }], orders: [{ x: slot }] }] });
    expect(traderStateKey(msg("1", "42", 1))).toBe(traderStateKey(msg("1", "42", 2)));
    expect(traderStateKey(msg("2", "42", 1))).not.toBe(traderStateKey(msg("1", "42", 1)));
    expect(traderStateKey(msg("1", "0", 1))).not.toBe(traderStateKey(msg("1", "42", 1)));
  });
});
