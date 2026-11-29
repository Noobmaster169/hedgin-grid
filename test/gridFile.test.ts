import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type GridState, buildGrid } from "../src/grid.js";
import { readGridFile, writeGridFile } from "../src/gridFile.js";
import type { PerpMarket } from "../src/phoenix/types.js";

const MARKET = { symbol: "SOL", assetId: 1, marketPubkey: "book", tickSize: 100, baseLotsDecimals: 2 } as PerpMarket;
const grid = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100.3, 0) as GridState;
const file = () => join(mkdtempSync(join(tmpdir(), "perps-grid-file-")), "grid.json");

describe("grid file", () => {
  it("a file an older version saved (the bare grid) loads with zero marks", () => {
    const f = file();
    writeFileSync(f, JSON.stringify(grid));
    expect(readGridFile(f)).toEqual({ state: grid, sync: { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 } });
  });

  it("a { grid, sync } file loads both", () => {
    const f = file();
    const sync = { checkedSlot: 5, txSlot: 6, fillSlot: 7, lastLookAt: 8 };
    writeGridFile(f, grid, sync);
    expect(readGridFile(f)).toEqual({ state: grid, sync });
  });

  it("no file, or an old file holding null, loads nothing", () => {
    const f = file();
    expect(readGridFile(f)).toBeNull();
    writeFileSync(f, "null");
    expect(readGridFile(f)).toBeNull();
  });
});
