// Labels and hints the page must word the same way everywhere it shows a margin or liquidation figure.

/** A grid's own liquidation price, worked out on its budget alone (src/margin.ts). Never Phoenix's figure. */
export const LIQ_LABEL = "Est. liq. price (this grid's budget)";
export const LIQ_HINT =
  "Worked out as if this grid had only its own budget, with every order on that side filled. Your account is cross margin: Phoenix liquidates only when the whole account's equity falls below its maintenance margin. While every grid stays inside its own prices here, the budgets fit the account and you hold no position outside your grids, the account should not be liquidated, so the real liquidation should be at or beyond these prices. This is the bot's reading of Phoenix's rules; Phoenix's own figure for an open position is in the Position view. Phoenix cancels an account's resting orders when its equity falls below three quarters of its initial margin, which a grid reaches a little before this price. Fees on the fills in between are not included.";

/** The bot's "Set aside" (`account.allocatedUsd`). */
export const SET_ASIDE_HINT = "What your grids' budgets hold right now: each budget plus what that grid has made or lost. A halted grid keeps its budget set aside until you stop it.";
/** The bot's "Free" and the setup form's "Available" (`account.freeUsd`). */
export const FREE_HINT =
  "The account's equity on Phoenix that no grid's budget holds, as the bot last worked it out. Your grids' own trading does not move it. It changes when you add or withdraw collateral, start or stop a grid, or when a position you already held on a grid's market gains or loses. The bot works it out again when you press Create.";

export const RESERVED_LABEL = "Margin Phoenix reserves";
export const RESERVED_HINT = "Phoenix sets aside margin for resting orders: the larger side's quantity at the latest price ÷ max leverage. It moves with the price.";

export const NEEDED_LABEL = "Margin needed";
export const NEEDED_HINT = "What this grid needs to open: its larger side valued at the higher of the current price and that side's average order price, ÷ max leverage. The bot refuses a grid whose investment is below this.";

/** Phoenix's liquidation price for the market's whole position, from its trader view. */
export const PHOENIX_LIQ_LABEL = "Liquidation price (Phoenix)";

/** "down / up", "none" for a side with no liquidation price, "--" while unknown. */
export function liqPair(down: number | null | undefined, up: number | null | undefined, fmt: (v: number) => string): string {
  if (down === undefined || up === undefined) return "--";
  return `${down === null ? "none" : fmt(down)} / ${up === null ? "none" : fmt(up)}`;
}
