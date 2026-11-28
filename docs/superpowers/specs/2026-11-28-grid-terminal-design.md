# perps-grid terminal: a clean, chart-first grid trading UI

Date: 2026-11-28. Status: design, awaiting approval. It builds on
`2026-11-27-perps-grid-design.md`; the bot (engine, stream, book check, meter) is unchanged except where noted.

## Intent

The current pages (a form, a table and a log) work but don't look or feel like a trading tool. The user
wants a **well-designed grid trading terminal** in the style of `hedge_vault_app`'s Phoenix screen
(`../../hedge_vault_app/src/components/manage/perps-tab.tsx`).

Their direction, in their words: *"I want charts shown. I want things clean. When things can be
abstracted, you can use like a modal for unnecessary details."* The interface is **for grid trading
only**.

## Goals

- **The chart is the main thing on screen.** It shows mark-price candles, the grid's levels as lines and
  fills as markers. You can set the grid's range by dragging the lower and upper lines.
- **A clean main view**: a slim header, the chart, one compact grid panel and a one-line fills strip.
  Everything else opens in a modal.
- **It looks like `hedge_vault_app`**: the same dark theme tokens, Geist fonts, density and chart styling.
- You can close the leftover position after a grid stops, from the terminal.
- The RPC usage view keeps everything it shows today, now as a modal.

## Non-goals

- A manual trading ticket (market/limit long/short). The terminal is for grid trading only.
- A live order book on the main view. It is dropped: the chart already shows our orders. It could be a
  modal later.
- Several grids, several markets at once, take-profit/stop-loss, drawing tools, indicators.
- Auth or public hosting. It is served on 127.0.0.1 by the bot, as today.
- Changing how the bot trades or detects fills.

## Anti-goals

- **Clutter.** Every number that isn't needed to run the grid goes in a modal, not on the main view.
- **Display reads that cost Triton money.** The chart, prices and market stats come from Phoenix's public
  API in the browser, as `hedge_vault_app` does. The terminal adds **no Triton RPC traffic**, other than the
  close-position transaction.
- **A UI that can make the grid halt by surprise.** Close position is disabled while a grid is running.

## Constraints

- The bot's server keeps serving the UI on 127.0.0.1 behind the existing Host/Origin/JSON guards. Running it
  stays one command: `npm start` after `npm run build`.
- The trading loop stays on-chain and metered, as in the first design. Phoenix's API is used only for display.
- Number display follows the number-formatting rules already in `web/fmt.js`: tabular mono digits, `--` for
  missing values, no `-0.00`.

## Approaches considered

1. **A React app in `perps-grid/web/` (Vite + React + Tailwind v4 + lightweight-charts 5)**, styled with
   `hedge_vault_app`'s tokens and reusing its plain helpers. **Chosen by the user.** It's the only way to get
   that app's quality without tying the bot to the product app. The cost is a frontend build step.
2. Plain HTML/JS with lightweight-charts from a CDN. No build, but every terminal piece would be hand-made,
   and it would look like a weaker copy, which is the problem being fixed.
3. A "Grid" tab inside `hedge_vault_app`. Rejected: it ties a local service holding a delegate key to the
   deployed product.

## The design

### Layout

```
┌ SOL-PERP ▾   70.65  +2.1%   funding 0.0012%/1h          ● running   RPC $0.41 ┐
│                                                          │ GRID              │
│                                                          │ 69.00 – 72.00     │
│        candle chart (most of the screen)                 │ 12 levels · $20   │
│        5m · 15m · 1H · 4H · 1D                           │                   │
│        grid levels as thin dashed lines                  │ round trips   7   │
│        fills as ▲ (buy) ▼ (sell) markers                 │ spread     +$3.41 │
│        lower/upper drag handles while setting up         │ position −0.28 ›  │
│                                                          │                   │
│                                                          │ [ Stop ]          │
├──────────────────────────────────────────────────────────┴───────────────────┤
│ 21:31  buy 0.28 @ 70.50 → sell @ 70.75  ·  21:29  sell 0.28 @ 70.75 …  all ›  │
└───────────────────────────────────────────────────────────────────────────────┘
```

- **Desktop:** the chart fills the space left of a fixed side panel (~320px). The page fits the window
  height with no page scroll.
- **Fills found only by the book check** (no price known) appear in the Fills modal as a notice
  ("book check: grid moved from level 9 to 8"), with no chart marker. My call.
- **Mobile** (< 900px): header, then the chart (~55vh), then the panel, then the strip, stacked.
- Panes are flush and split by 1px `border` lines, as in `hedge_vault_app`'s `TradeTerminal`.

### Header

- **Market picker:** a button with the symbol. Clicking it opens a searchable list of active Phoenix
  markets, showing symbol, price and 24h change. It's locked to the running grid's market while a grid runs.
- **Price stats:** mark price, 24h change and the 1h funding rate, live from Phoenix's `marketStats`
  websocket channel.
- **Grid status dot:** idle / running / halted. Halted is red, and clicking it opens the halt modal.
- **RPC estimated cost:** the 30-day projection from `/api/rpc-usage`. Clicking it opens the RPC modal.

### Chart

- **Candles:** `lightweight-charts` 5 candlesticks of the **mark price**.
  - History comes from Phoenix `GET /v1/candles/{symbol}?timeframe&limit&endTime`. REST `time` is in ms;
    divide by 1000.
  - The forming bar comes from the websocket `candles` channel.
  - Intervals: 5m, 15m (default), 1H, 4H, 1D. The chosen one is remembered in localStorage.
  - Copy `hedge_vault_app`'s chart options (`price-chart.tsx:685-709`): transparent background, white/55
    11px text, 4% grid, emerald `#34d399` / red `#f87171` candles, volume overlay. Copy its price
    formatter (`:524-548`).
- **Grid lines:** one price line per level.
  - Each level with a resting buy is a green dashed line, and each resting sell a red one.
  - The empty level is a faint grey line.
  - Lower and upper bounds are labelled on the axis.
  - The lines come from `/api/state` (`levelTicks`, `resting`, `e`).
- **Fill markers:** ▲ below the bar for a buy fill and ▼ above it for a sell, at the fill's price and time,
  using `createSeriesMarkers`. Only our grid's fills are shown, from the structured fill list (see Backend).
- **Range handles during setup:**
  - Two thick draggable lines, lower and upper, start at ±2 % of the mark. The levels in between preview live
    as faint lines.
  - Dragging a handle updates the form, and typing in the form moves the handle.
  - Drag uses pointer hit-testing on the chart's price scale (`series.priceToCoordinate` /
    `coordinateToPrice`), written fresh. `hedge_vault_app`'s version is tangled with LP tools.

### Grid panel (right)

- **Leftover position row (idle and halted)** (my call): when the vault holds a position on the last grid's
  market, or on the picked market if there was no grid, a row shows it: `position −0.28 SOL ›`. It opens the
  Position modal. The value comes from Phoenix's trader view in the browser, which is free and display only.
- **Idle:** a compact form with range (two price inputs, kept in sync with the chart handles), levels and
  $ per order, plus a primary **Start** button. Under it, one line of estimates:
  `≈ $0.25 / round trip · 0.36 % · margin ≈ $60` (formulas below). An **ⓘ** link opens the Setup details modal.
- **Running:**
  - A summary: range, levels and $ per order, round trips, spread earned, position size (clickable, opens the
    Position modal), and a "since" time.
  - A **Stop** button that opens the **Stop modal** (see Closing, below).
  - **Grid levels ›** opens the levels modal.
- **Halted:** a red banner with the short reason and **Details**, which opens the Halt modal. The Halt modal
  offers the same choices as Stop (see Closing).

### Fills strip (bottom)

- The latest 3–5 fills on one line, newest first: `time side size @ price → counter @ price`.
- **all ›** opens the Fills modal.
- When there are no fills, it shows "no fills yet".

### Modals (one shared Dialog component)

| Modal | Contents |
|---|---|
| Setup details | the estimate formulas with this grid's numbers, maker fee, order size in base, levels list preview |
| Grid levels | today's levels table: level, price, order side, remaining, slid price |
| Fills | every fill (time, side, size, price, counter order), newest first, plus engine notices (start, stop, book-check repairs) |
| Stop | the CEX-style choice: close the grid's position at market, or keep it (see Closing) |
| Position | size, entry price, unrealised P&L, liquidation price, collateral, **Close position** (whole position) |
| Halt | the full halt reason, what it means, and the same choice as Stop |
| RPC usage | everything today's `rpc.html` shows: totals, 30-day projection, ranges, stacked chart by purpose, by-purpose and by-kind tables |

- Modals close with Esc and on a backdrop click, and trap focus.

### Closing, as on a CEX (user decision)

The Binance and Bybit futures-grid experience: **the choice is made when the grid stops**.

- **Stop modal:**
  ```
  Stop grid
    ◉ Close the grid's position at market   (−0.28 SOL, ≈ $19.80, est. slippage ≤ 0.5 %)
    ○ Keep the position open
    [ Cancel ]                                  [ Stop grid ]
  ```
  - **Close** (the default) cancels all orders on the market, then sends one reduce-only market order for the
    **grid's part**: settled position − `basePositionLots`, opposite side. A position held before the grid is
    untouched.
  - **Keep** cancels the orders and leaves the position open.
- **Halt modal.** It offers the same two choices; its orders are cancelled first, as now. When the halt reason
  is that the position changed outside the grid, "the grid's part" no longer means anything, so the choices are
  **Close whole position** or **Keep**.
- **A kept position** shows as a row in the side panel (`position −0.28 SOL ›`). Its Position modal has
  **Close position**, which flattens the **whole** position on that market, like a CEX Positions tab. It is
  disabled while a grid is running on that market.
- **Every close:**
  - does one fresh, metered on-chain read of the settled position first, so the size is exact;
  - cancels any orders on the market;
  - sends a reduce-only market order capped at 50 bps from the mark (delta-neutral's `toOrderParams` market
    branch, fill-or-kill), metered as purpose `close`;
  - if the order doesn't fill (price moved more than 50 bps), reports the error and leaves the position. The
    user can press again.

### Estimates (pure, unit-tested)

Given lower `L`, upper `U`, levels `N`, $ per order `A`, mark `P`, maker fee `f` (a fraction; it may be
negative, which is a rebate):

| Estimate | Formula |
|---|---|
| spacing | `s = (U − L) / N` |
| order size | `q = floor(A / P × 10^d) / 10^d` base, with `d = baseLotsDecimals`, the same as `buildGrid` |
| profit per round trip | `s × q − f × q × (2·P_level + s)`; shown at mid-range, `P_level = (L + U) / 2 − s/2` |
| % per round trip | profit ÷ `(q × P_level)` |
| margin needed | `N × A ÷ maxLeverage`, a rough upper bound on notional at risk ÷ leverage |

- Invalid input (anything `buildGrid` would reject) shows the same error text under the form, and Start is
  disabled.

### Backend changes (`src/`)

1. **Structured fills.**
   - The engine keeps `fills: { t, side, priceTicks, lots, counter?: { side, priceTicks } }[]` (last 500)
     alongside the log lines.
   - It saves them in `grid.json`, so the chart markers survive restarts.
   - `/api/state` returns them, with prices converted to USD using the grid's tick size.
2. **`GET /api/markets`.** The active Phoenix markets from the startup list: `symbol`, `tickSize`,
   `baseLotsDecimals`, `makerFee`, `takerFee`, `maxLeverage`. These are needed for estimates and price
   precision.
3. **`POST /api/stop {close: boolean}`.** It replaces today's stop.
   - It stops a running or halted grid, cancelling all orders on the market.
   - With `close: true` it then closes the grid's part, or the whole position when the halt reason is "position
     changed outside the grid", as in Closing.
   - It returns `{ ok, closed?: { lots, signature } | { error } }`. A failed close still leaves the grid
     stopped, and the error is shown in the modal.
4. **`POST /api/close-position {symbol}`.** It flattens the whole position on `symbol`.
   - 409 while a grid runs on that market.
   - 400 "no position" at zero.
   - Otherwise it follows the Closing steps.
5. **`/api/state`** adds the vault's Phoenix trader address, which is already there, so the browser can read
   the trader view.
6. **Serving the build.** The server serves `web/dist/` (Vite output) instead of `web/*.html|js|css`.
   - The allowed-path pattern widens to Vite's hashed `assets/*.js|css` and `fonts/*.woff2`.
   - Unknown non-API paths fall back to `index.html`.

### Display data in the browser (no Triton)

- **Copy `hedge_vault_app/src/lib/phoenix-live.ts`.** It's the shared websocket with reference-counted
  subscriptions, replay on reconnect and backoff, plus `phoenixGet` and `markCandle`.
- **Copy the pure helpers needed from `lib/perps.ts`:** `priceDecimals`, `formatMarketPrice`,
  `fundingCountdown`, `formatSignedPercent`.
- **Content security policy:** the server's CSP gains `connect-src 'self' https://perp-api.phoenix.trade
  wss://perp-api.phoenix.trade`, and `font-src 'self'`. Fonts are bundled.
- **Position modal:** reads Phoenix `GET /v1/view/trader/{trader}` for entry, P&L and liquidation price,
  every 10 s while open. It's display only. The bot's own position truth is still the on-chain settled read.

### Frontend structure (`web/`)

```
web/
  index.html, vite.config.ts, src/main.tsx, src/App.tsx
  src/theme.css            hedge_vault_app tokens (globals.css :3-49) + Geist fonts (bundled, @fontsource)
  src/lib/phoenix-live.ts  copied
  src/lib/format.ts        port of web/fmt.js (+ its tests)
  src/lib/estimates.ts     pure estimate formulas (+ tests)
  src/lib/gridLines.ts     state → price lines / markers (pure, + tests)
  src/hooks/               useBotState (poll /api/state 2 s), useMarketStats, useCandles
  src/components/          Header, MarketPicker, Chart, GridPanel, FillsStrip, Dialog, modals/*
```

- The old `web/index.html|app.js|rpc.html|rpc.js|style.css` are removed. `fmt.js` and its test move to `src/lib/`.
- The Vite dev server proxies `/api` to the bot for UI work, rewriting Origin so the guard passes.
- **`scripts/dev-server.ts`** (my call) seeds its fake grid and price walk from Phoenix's **real** SOL
  mark and market settings, so the fake lines and markers sit on the real candles. It also gains
  `/api/markets`, structured fills and close-position. Screenshots are live, not pixel-repeatable, and that
  is accepted.

### Testing

- **Vitest** for the pure modules: estimates, gridLines, format, and the backend's structured fills,
  `/api/markets`, stop-with-close (closes only the grid's part; whole position after an outside-change halt;
  keep leaves it) and `/api/close-position` (409 while running, 400 at zero, reduce-only opposite side).
- **The UI is checked by headless Chrome screenshots** against the dev server at 1440×900 and 390×844, in
  three states: idle with drag handles, running with fills, and halted.

## Left to the builder

- Exact spacing, sizes and component breakdown, within the tokens and layout above.
- How candle history pages back when you scroll left. Simple is fine: load 500 bars per interval.
- Whether volume is shown. Default on, as in `hedge_vault_app`.
