# Long and Short grid modes

Date: 2026-12-01
Status: design, approved for planning once reviewed.

## Intent

Every grid today is **neutral**: it starts flat at the current price, buys below and sells above, so it
goes long as the price falls and short as it rises. That only suits a market expected to swing around
the *current* price.

The operator's case, in their words: SOL dips from 100 to 95, but they believe 100 is the mean. A neutral
grid started at 95 takes 95 as its mean, so as the price reverts to 100 its sells fill and it goes **short**
into exactly the move they are betting on. They want a **Long** mode that opens a long when the grid opens,
lets the sells above close it piece by piece as the price climbs back, and keeps adding buys on the levels
below if the price keeps falling. **Short** is the mirror.

## Goals

- A **Mode** chosen at Start: Neutral (default, unchanged), Long, Short.
- **Long**: the grid is flat at the **top** of its range and never short inside it. At Start it buys, at
  market, one order's size for every sell above the price. Then it rests buys below and sells above, as a
  neutral grid does, around the level nearest the price.
- **Short**: flat at the **bottom** of its range, never long. At Start it sells one order's size for every
  buy below the price.
- The opened position is the grid's own: its P&L counts it, Stop's close closes it, the margin check
  and liquidation prices account for it.

## Non-goals

- Adopting a position the operator already holds (they chose "the grid opens it"). A position held before
  Start stays outside the grid as today (`basePositionLots`).
- A flat point chosen anywhere inside the range (rejected option B). Long = flat at the top, Short = at the
  bottom; the operator sets the range so its edge is the price they believe in.
- Changing a running grid's mode. Mode is fixed at Start.
- Geometric spacing, trailing ranges, take-profit.

## Anti-goals (a failure even if it works)

- A Long grid that can be short, or a Short grid long, because of the start's ordering (a sell filling
  before the long exists).
- A grid half-built: limit orders on the book but its opening position missing, or a position bought and
  no grid to manage it, without a halt that says so.
- Neutral grids behaving in any way differently from today.

## Approaches

Decided with the operator:

1. **Where the opening position comes from.** (A) the grid market-buys it at Start; (B) adopt a position
   already held; (C) adopt and buy the shortfall. **Chosen: A.**
2. **Where a Long grid is flat.** (A) the top of the range, never short; (B) a price the operator picks inside
   the range, short above it. **Chosen: A.**
3. **How Start opens it.** (a) one market order first, then the limit orders; (b) limit orders first, market
   order after: rejected, a sell could fill before the long exists and the grid would be short; (c) a
   post-only buy at the bid: rejected, it may never fill and the grid sits half-built while the price runs.
   **Chosen: (a).**

## Design

### The model (`src/grid.ts`)

The grid already holds `position = base + sizeLots × (e0 − e) + partials`, where `e0` is the level the grid
is flat at and `e` the empty level. Today `buildGrid` sets both to the level nearest the mark. A mode only
moves `e0`:

| Mode    | `e`                       | `e0`        | Opening position             |
|---------|---------------------------|-------------|------------------------------|
| neutral | level nearest the mark    | same as `e` | 0                            |
| long    | level nearest the mark    | `n` (top)   | +`sizeLots × (n − e)` (buy)  |
| short   | level nearest the mark    | `0` (bottom)| −`sizeLots × e` (sell)       |

`resting` is built around `e` (buys below, sells above), whatever the mode. `GridConfig` gets
`mode?: "neutral" | "long" | "short"` (absent = neutral, so saved grids read as neutral).

Everything that runs after Start already reads from `e0` and `e` and needs no change: `applyFill`,
`closesTrip` (in a long grid every sell is at or below `e0`, so every sell closes a trip; a buy opens one),
`expectedPosition`, `reconcile`, `missedFills`, `gridPnl`, `haltedPosition`. The builder confirms this with
tests rather than trusting it.

**Price at the edge.** A Long grid whose nearest level is the top has nothing to open (it is a buy-only
grid). It is allowed, and Start sends no market order. Same for Short at the bottom.

### Start (`src/engine.ts` `start`)

Order of steps, Long or Short only; neutral is unchanged:

1. As today: settle, read market and mark, `buildGrid`, the funds and margin check (`startCheck`), cancel
   anything left on the market, read the base position, save the grid as `starting`.
2. **Open:** one immediate order for the opening size, **not reduce-only**, priced at the **best ask plus
   at most `openMaxTicks` ticks** for a buy (best bid minus that for a sell), read from the book just before
   sending. Default 3 ticks, set in `config.json` (`openMaxTicks`, a whole number ≥ 0; 0 = the best price
   only). Not the close's 50 bps cap: the operator wants the entry at the current price, a few ticks at most.
   `minBaseLotsToFill = lots`, so it fills **whole or not at all** (as `marketCloseTx` already does): a book
   too thin within those ticks means nothing is bought and Start says so. A new dep `openMarket(symbol, side, lots)`
   beside `closeMarket`, and `marketOpenTx` beside `marketCloseTx` (same order, `reduceOnly: false`).
3. **Opening refused or failed** (not filled, nothing landed): nothing was bought and nothing was placed.
   The stored `starting` row ends as **`stopped`**, `closed: true`, with a new `stoppedBy: "open-failed"`
   and the reason in `haltReason`, and the error goes back to the page ("the opening buy of X SOL did not
   fill within 3 ticks of the best ask ($95.003): nothing was bought. The book is too thin there; try again or use a smaller size"). The operator can press Start again at once; the
   attempt stays in the grid history (rows are never deleted). *My call*: a halted `startup` row would make
   the operator press Stop on a grid that never held anything, and opening before the first save would
   risk a position with no grid after a crash.
4. **Opening sent but unconfirmed** (`mayLand`): the position is unknown, and the order may land after
   any read. Halt the grid as `startup` through `haltStart`, but store **no** halt position
   (`haltPositionLots: null`), so `haltedPosition` falls back to `expectedPosition` = base + opening. A
   close (Stop, or a stop price) then closes the opening if it landed and finds nothing to close if it did
   not; any other position is `NOT_EXPECTED` as today. Alert as the close's unconfirmed case does.
   *My call*, from the review: reading the position at once would store the base and leave a late-landing
   opening outside the grid with no stop protecting it.
5. **Opened:** record the fill (below), save, then place the limit orders and continue as today
   (`initialActions`, trader id, `running`). A failure from here on is the existing `haltStart`, whose close
   now also closes the opening position, because it is the grid's (position − base).

A restart while `starting` already halts as `startup` (`src/engine.ts:903`); its close covers an opening
position that landed.

### Recording the opening fill

As `recordClose` does for a close: read the taker fill (`takerFill`), book it with `withFill` at its
average price and its fee (taker), and add a `FillRecord` with a new `via: "open"` (chart marker and fills
list show it as the opening buy/sell). Seq `open:<signature>`.

If the fill can't be read, book it at the mark with the taker fee rate and log that the entry price is
estimated (the grid must still run; its P&L is then off by at most a few ticks).

**P&L.** `cashUsd` carries the real entry, so `totalUsd` is exact. `matchedUsd` counts each sell that
closes the opening inventory as one level's spread (`tripSpreadUsd` measures from the level below), not
from the actual entry; the difference lands in `floatingUsd`, so the parts still add up. My call: accept
this, it keeps "matched" meaning "grid spread earned".

### Margin and the Start check (`src/margin.ts`)

`gridMargin` reads the grid's position from `gridPnl`, which already includes `sizeLots × (e0 − e)`, so
`longLots` (position + every buy filled) and the liquidation prices come out right. But before the open,
`cashUsd` is 0, as if the inventory were free. For the Start check the builder books the opening position
at the mark (cash −notional for a long, + for a short, plus the taker fee) on the grid passed to
`startCheck`, so the budget, liquidation-inside-range and stop-beyond-liquidation checks see the real
grid. The page's estimate (`web/src/lib/estimates.ts`, `smallestBudgetUsd`) does the same.

A Long grid's worst side is long, always, with all `n` levels' worth of position once every buy fills
below a full opening: it needs a larger budget than a neutral grid of the same size. The existing messages
already say which side and why.

### Storage

Migration `003_grid_mode.sql`, which only widens and adds (no row is changed or removed):

- a `mode` column on the grids table (`text`, check in the three values, null = neutral), written and read by
  `pgStore` and `memoryStore` with the rest of the config. `e0` is already stored;
- `stopped_by` also allows `open-failed`;
- the fills table's `via` also allows `open`;
- the order-transaction `kind` also allows `open`.

`fillAmounts` (`src/store/store.ts:89`) charges the taker fee for `via` `open` as for `close`, so the stored
totals match the grid's `feesUsd`.

### API (`src/server.ts`)

`parseGridConfig` accepts `mode`: absent → neutral; otherwise one of the three strings, else
"mode must be neutral, long or short".

### The page (`web/`)

- Setup form: a three-way **Mode** switch (Neutral · Long · Short) above the range, Neutral selected.
  Hints: Long "Buys X SOL at market now; sells above close it as the price rises; flat at the top."
  Short the mirror.
- The confirm modal (`SetupModal`) shows a row **Opening order**: "Buy 0.42 SOL at market (≈ $40,
  at most 3 ticks above the best ask)" or "none" for neutral or a grid at its edge.
- The header badge (`GridPanel.tsx:37`, today hard-coded "Neutral") and the "Market" row show the grid's
  mode, its tooltip saying what the mode does.
- Fills list and chart: the opening fill shows as "open".

```
Futures Grid                                     [ Long ]
 Mode   ( Neutral | ●Long | Short )
 Lower  90      Upper 100     Grids 10
 ...
 Opening order   Buy 0.50 SOL now at ≤ best ask + 3 ticks (≈ $47.50)
```

## Constraints

- One grid per market per vault, as today; the opening order is the vault's own market order, through
  the delegate, like the close.
- The opening is a taker trade: it pays the taker fee and at most `openMaxTicks` ticks past the best
  price. This is the price of opening "now", as the operator chose. On a thin book a large opening may be
  refused rather than filled at a worse price; that is intended.
- The live bot runs from `dist` under `npm run supervise`; a deploy needs a build and a safe restart.
  Existing grids (all neutral) keep running unchanged; no saved grid, order or fill is removed.

## Tests (to the builder's plan, at least)

- `buildGrid` per mode: `e`, `e0`, resting sides, opening size; edges (price at top / bottom).
- Long: full walk up (every sell closes a trip, position reaches 0 at the top, no buy above), walk down
  (position grows by one order per level), `reconcile` and `missedFills` with a non-zero opening position.
- Engine Start: open refused (nothing placed, row ends `stopped` / `open-failed`, Start works again), open unconfirmed (startup halt,
  no halt position; Stop closes the opening if it landed late, nothing if it never landed), open then place fails (startup halt closes the opening), happy path
  ordering (open strictly before any limit order).
- `startCheck` with the opening booked: a Long grid needs more budget than the same neutral grid.
- Neutral unchanged: existing tests pass untouched.

## Left to the builder

- Naming and file layout.
- Exact wording of messages and hints.
- Whether `openMaxTicks` also shows on the page (the confirm row reads it from `/api/state` or a constant).
- Whether `marketOpenTx` and `marketCloseTx` share one function with a flag.
