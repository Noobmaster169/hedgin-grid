import { describe, expect, it } from "vitest";
import { FREE_HINT, SET_ASIDE_HINT } from "../../web/src/lib/wording.js";

describe("the account's hints say what moves each figure", () => {
  it("Set aside keeps a halted grid's budget; Free names everything that moves it", () => {
    expect(SET_ASIDE_HINT).toBe("What your grids' budgets hold right now: each budget plus what that grid has made or lost. A halted grid keeps its budget set aside until you stop it.");
    expect(FREE_HINT).toBe("The account's equity on Phoenix that no grid's budget holds, as the bot last worked it out. Your grids' own trading does not move it. It changes when you add or withdraw collateral, start or stop a grid, or when a position you already held on a grid's market gains or loses. The bot works it out again when you press Create.");
  });
});
