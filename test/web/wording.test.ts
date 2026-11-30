import { describe, expect, it } from "vitest";
import { EQUITY_HINT, FREE_HINT, LIQ_HINT, RESERVED_HINT, RESERVED_LABEL, SET_ASIDE_HINT } from "../../web/src/lib/wording.js";

describe("the account's hints say what moves each figure", () => {
  it("Set aside keeps a halted grid's budget; Free names everything that moves it", () => {
    expect(SET_ASIDE_HINT).toBe("What your grids' budgets hold right now (each budget plus what that grid has made or lost), plus the margin of any other open position. A halted grid keeps its budget set aside until you stop it.");
    expect(FREE_HINT).toBe("The account's equity on Phoenix that no grid's budget and no other position's margin holds, as the bot last worked it out. Your grids' own trading does not move it. It changes when you add or withdraw collateral, start or stop a grid, or when a position outside your grids' own inventory gains or loses. The bot works it out again when you press Create.");
    expect(EQUITY_HINT).toBe("Collateral plus the gain or loss of every open position: your grids' at the bot's latest prices, any other position at Phoenix's mark price.");
  });
});

describe("the margin hints say what they rest on", () => {
  it("the grid's liquidation price is conditional and the bot's reading of Phoenix's rules", () => {
    expect(LIQ_HINT).toBe(
      "Worked out as if this grid had only its own budget, with every order on that side filled. Your account is cross margin: Phoenix liquidates only when the whole account's equity falls below its maintenance margin. While every grid stays inside its own prices here, the budgets fit the account and any position outside your grids stays within the margin set aside for it, the account should not be liquidated, so the real liquidation should be at or beyond these prices. This is the bot's reading of Phoenix's rules; Phoenix's own figure for an open position is in the Position view. Phoenix cancels an account's resting orders when its equity falls below three quarters of its initial margin, which a grid reaches a little before this price. Fees on the fills in between are not included.",
    );
  });

  it("the margin Phoenix reserves is at the latest price the bot has", () => {
    expect(RESERVED_LABEL).toBe("Margin Phoenix reserves (est.)");
    expect(RESERVED_HINT).toBe("Phoenix sets aside margin for resting orders: the larger side's quantity at the latest price ÷ max leverage. It moves with the price.");
  });
});
