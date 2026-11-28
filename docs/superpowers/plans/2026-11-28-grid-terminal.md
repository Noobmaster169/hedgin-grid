# Grid Terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace perps-grid's plain pages with a clean, chart-first React grid terminal in
`hedge_vault_app`'s style, with CEX-style closing when a grid stops.

**Architecture:** The bot keeps its engine and trading loop. The backend gains structured fills, halt kinds,
stop-with-close, a close-position endpoint and a markets endpoint, and it serves a Vite build. The browser
draws charts and market stats from Phoenix's public API and websocket, not Triton. Details beyond the
essentials live in modals.

**Tech Stack:** Node ≥ 22 / TypeScript backend (existing); Vite 6, React 19, Tailwind v4 (`@tailwindcss/vite`),
lightweight-charts 5, `@fontsource/geist-sans` and `@fontsource/geist-mono`; vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-grid-terminal-design.md` (it builds on
`2026-11-27-perps-grid-design.md`). Read both.

## Global Constraints

- The terminal adds **no Triton RPC traffic** except stop-with-close and close-position (one settled read,
  one book read, one market order, all metered). Charts, mark, stats and the position view come from
  `https://perp-api.phoenix.trade` and `wss://perp-api.phoenix.trade/v1/ws` in the browser.
- The server stays on 127.0.0.1 behind the existing Host/Origin/JSON guards. Its CSP gains `connect-src 'self'
  https://perp-api.phoenix.trade wss://perp-api.phoenix.trade` and `font-src 'self'`.
- Theme = `hedge_vault_app/src/app/globals.css:3-21` tokens: bg `#080c14`, surface `#0f151f`, border
  `rgba(255,255,255,.1)`, muted `rgba(255,255,255,.55)`, accent `#38bdf8`, warning `#fbbf24`, danger
  `#f87171`. Up `#34d399` / down `#f87171`. Geist Sans/Mono, text 11–13px, tabular digits.
- Main view = slim header + chart + one side panel (~320px) + one-line fills strip, with no page scroll on
  desktop. Every other detail goes in a modal (Esc and backdrop close it, focus is trapped).
- Number display: `--` for missing, never `-0.00` or `NaN`, prices never abbreviated (rules from `web/fmt.js`).
- Closing: reduce-only market order capped at **50 bps** from the top of book. Purpose `close` in the meter.
- Close position is refused (409) while a grid runs on that market.
- `npm run build` builds the backend and the UI. `npm start` serves `web/dist`.

## Review Focus

1. **Stop-with-close when the grid's part is zero** (the grid is flat). Expect no order sent and "nothing to
   close", with the grid still stopped. → Task 2 `stop with close when the grid is flat sends nothing`.
2. **The grid's part points the other way from the whole position** (base +1 SOL, grid −0.3, net +0.7).
   Closing −0.3 would mean buying, which grows the long, and a reduce-only order can't do it. Expect no order
   and the message "the grid's part offsets your other position; nothing to close". → Task 2 `grid part
   opposite to the net position is not closed`.
3. **The close order doesn't fill** (the price moved more than 50 bps, fill-or-kill). Expect the grid stopped,
   the error returned and shown, and the position unchanged. → Task 2 `a close that fails still leaves the grid
   stopped`.
4. **A drag handle dragged past the other one** (lower above upper). Expect the bounds swapped, so the range
   stays valid. → Task 5 `normalizeRange swaps crossed bounds`.
5. **Switching market while idle.** Expect the handles to reset to ±2 % of the new market's mark, not to stay
   at the old market's prices. → Task 5 `defaultRange is ±2 % of the mark`.

---

## File Structure

```
src/grid.ts            + haltKind on GridState; halt() takes a kind
src/engine.ts          + fill records, stop({close}), closePosition(symbol)
src/orders.ts          + marketCloseTx()
src/book.ts            + bookTopTicks() (pure), readTop()
src/server.ts          + /api/markets, /api/stop {close}, /api/close-position; serves web/dist with SPA fallback; CSP
src/main.ts            wires the new deps
web/                   Vite app (replaces index.html/app.js/rpc.*/style.css/fmt.js)
  index.html  vite.config.ts  tsconfig.json
  src/main.tsx  src/App.tsx  src/theme.css
  src/lib/{format,estimates,gridLines,phoenix-live,api}.ts
  src/hooks/{useBotState,useMarkets,useMarketStats,useCandles,useTraderView}.ts
  src/components/{Header,MarketPicker,Chart,GridPanel,FillsStrip,Dialog}.tsx
  src/components/modals/{StopModal,HaltModal,LevelsModal,FillsModal,PositionModal,RpcModal,SetupModal}.tsx
test/web/{format,estimates,gridLines}.test.ts
scripts/dev-server.ts  real-mark seeding, new endpoints
```

---

### Task 1: Structured fills and halt kinds in the engine

**Files:**
- Modify: `src/grid.ts`, `src/engine.ts`
- Test: `test/grid.test.ts`, `test/engine.test.ts`

**Interfaces:**
- Produces:
```ts
// grid.ts
export type HaltKind = "position" | "order" | "book" | "startup";
// GridState gains: haltKind: HaltKind | null; fills: FillRecord[]   (last 500, persisted with the grid)
export interface FillRecord { t: number; side: Side; priceTicks: number; lots: number; counter: { side: Side; priceTicks: number } | null }
// halt(s, reason, kind): the two "changed outside the grid" halts → "position"; unexpected order → "order";
//   empty book → "book"; Start/resume failures → "startup"
// engine.ts: Engine.state() still returns { grid, fills: logLines, view }; the records are grid.fills
```
- `Engine.applyStreamFill` appends one `FillRecord` per stream fill (full or partial) with `t = deps.now()`, and
  `counter` set when a counter order was placed.

- [ ] **Step 1: Write the failing tests.**
  - grid: `reconcile halt kinds name the cause`. Position off the grid → `state.haltKind === "position"`.
    Unexpected order → `"order"`. Empty book → `"book"`.
  - engine:
    - `a stream fill is recorded with its counter order`: after `onFill(buy @ 99)`,
      `state().grid.fills.at(-1)` equals
      `{ t, side: "buy", priceTicks: 9900, lots: 49, counter: { side: "sell", priceTicks: 10000 } }`.
    - `fill records persist in grid.json`: `saved.fills` has the record.
    - `fill records keep the last 500`.
    - `a failed Start halts with kind startup`.
- [ ] **Step 2:** Run `npx vitest run test/grid.test.ts test/engine.test.ts`. Expect FAIL.
- [ ] **Step 3:** Implement. `buildGrid` sets `haltKind: null, fills: []`. Resume of a grid saved without
  `fills` or `haltKind` defaults them.
- [ ] **Step 4:** Run the full suite `npx vitest run`. Expect PASS.
- [ ] **Step 5: Commit:** `feat: structured fill records and halt kinds`.

---

### Task 2: CEX-style closing in the engine

**Files:**
- Modify: `src/engine.ts`, `src/orders.ts`, `src/book.ts`
- Test: `test/engine.test.ts`, `test/book.test.ts`

**Interfaces:**
- Consumes: Task 1's `haltKind` and `basePositionLots`.
- Produces:
```ts
// EngineDeps gains:
closeMarket(symbol: string, side: Side, lots: number): Promise<{ ok: true; signature: string; slot: number } | { ok: false; error: string }>;
// Engine:
stop(opts?: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult }>;
closePosition(symbol: string): Promise<CloseResult | { error: string; status: 400 | 409 }>;
export type CloseResult = { lots: number; side: Side; signature: string } | { nothing: string } | { error: string };
// book.ts
export function bookTopTicks(orderbookData: Uint8Array): { bidTicks: number; askTicks: number } | null;   // pure
export function readTop(conn: Connection, orderbook: PublicKey): Promise<{ bidTicks: number; askTicks: number }>;
// orders.ts
export function marketCloseTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, side: Side, lots: number, top: { bidTicks: number; askTicks: number }): Promise<TxRequest>;
//   label "close"; reduceOnly true; fill-or-kill (minBaseLotsToFill = lots);
//   limit = sell: floor(bid × 0.995), buy: ceil(ask × 1.005); selfTradeBehavior abort
```
- **What a close sends** (spec "Closing"):
  1. Read the settled position (`deps.readPosition(symbol, txSlot)`).
  2. Work out the amount:
     - **Stop/halt close:** the grid's part, `g = pos − basePositionLots`. When `haltKind === "position"`,
       use the whole position (`g = pos`).
     - **Close-position:** the whole position.
  3. Skip the order when there's nothing to close:
     - `g === 0` → `{ nothing: "nothing to close" }`;
     - grid part only, and `pos !== 0 && sign(g) !== sign(pos)` → `{ nothing: "the grid's part offsets your
       other position; nothing to close" }`.
  4. Otherwise send `side = g > 0 ? "sell" : "buy"` with `lots = min(|g|, |pos|)` through `deps.closeMarket`.
- `stop({ close: true })` cancels all orders first (as now), marks the grid stopped and saves, then closes.
  A close error is returned inside `closed`; it never un-stops the grid.
- `stop()` with no options behaves as today.
- `closePosition` returns 409 while a grid with that symbol is running, and 400 "no position" at zero.
  Otherwise it cancels all orders on the market, then closes the whole position.
- Every close logs `close: sell 0.28 @ market (reduce-only) → <sig>` or the error.

- [ ] **Step 1: Write the failing tests.**
  - book: `bookTopTicks returns best bid and ask` on the fixture → `{ bidTicks: 7058, askTicks: 7086 }`.
  - orders: `marketCloseTx is a reduce-only fill-or-kill market order 50 bps through the top`. Decode the
    instruction; its name is `phoenixPlaceMarketOrder`, `reduceOnly: true` and `numBaseLots == minBaseLotsToFill
    == 49`. For a sell with bid 7058, `priceInTicks == floor(7058 × 0.995) == 7022`.
  - engine (fake `closeMarket` records its calls; `x.position` changes when it's called):
    - `stop with close closes only the grid's part`: base +100 lots, the grid adds +49 → one call `("SOL", "sell", 49)`.
    - `stop with close after a position halt closes the whole position`: `haltKind: "position"`, position 149 →
      `sell 149`.
    - `stop with close when the grid is flat sends nothing` → `closed: { nothing: "nothing to close" }`, no call.
    - `grid part opposite to the net position is not closed`: base +100, grid −49, net +51 → `{ nothing: /offsets/ }`.
    - `a close that fails still leaves the grid stopped`: `closeMarket` returns `{ ok: false, error: "not filled" }`
      → status `"stopped"`, `closed: { error: "not filled" }`.
    - `stop without close keeps the position`: no call.
    - `close position is refused while a grid runs on that market` → `{ status: 409 }`.
    - `close position at zero is a 400` → `{ status: 400, error: "no position" }`.
    - `close position flattens the whole position`: position −30 → `("SOL", "buy", 30)`, after one cancel.
- [ ] **Step 2:** Run the suite. Expect FAIL.
- [ ] **Step 3:** Implement. Copy the market-param shape from `src/copied/ix/phoenix.ts:103-114` into
  `marketCloseTx`, built from ticks and lots, without floats.
- [ ] **Step 4:** Run the suite. Expect PASS.
- [ ] **Step 5: Commit:** `feat: CEX-style close on stop and close-position`.

---

### Task 3: Server endpoints, wiring and serving the Vite build

**Files:**
- Modify: `src/server.ts`, `src/main.ts`, `src/meter.ts` (`Purpose` gains `"close"`), `package.json`
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: Task 2's `Engine.stop(opts)`, `Engine.closePosition`, `marketCloseTx`, `readTop`.
- Produces the HTTP API the UI uses:
  - `GET /api/state` → `{ grid, fills /* log lines */, view, vault, trader, bookCheckSeconds }`.
    `grid.fills` holds the records. The UI converts ticks with `grid.market`.
  - `GET /api/markets` → `{ symbol, tickSize, baseLotsDecimals, makerFee, takerFee, maxLeverage }[]` (active only).
  - `POST /api/stop {close?: boolean}` → `{ ok: true, closed? }`.
  - `POST /api/close-position {symbol}` → 200 `CloseResult` | 400 | 409 `{ error }`.
  - `GET /api/rpc-usage?range=` is unchanged.
- `ServerDeps`:
  - `stop(opts)` replaces `stop()`.
  - Gains `markets(): unknown[]` and `closePosition(symbol): Promise<{ status: number; body: unknown }>`.
- `page(path)` serves `web/dist`:
  - Allowed paths match `/^\/(index\.html|assets\/[\w.-]+\.(js|css|woff2?|svg))$/`.
  - Any other GET that isn't under `/api/` and has no file extension falls back to `index.html`.
- `main.ts`:
  - `closeMarket` = `withPurpose("close")`: `readTop` and `marketCloseTx`, then `ctx.send`.
  - `ctx.send` purpose: `purposeOf` maps label `"close"` → `"close"`.
- `package.json` scripts:
  - `"build": "tsc -p tsconfig.build.json && vite build web"`
  - `"dev:web": "vite web"`

- [ ] **Step 1: Write the failing tests:**
  - `POST /api/stop forwards close` (`{close:true}` reaches the deps).
  - `POST /api/close-position validates the symbol and passes the status through` (409 → 409).
  - `GET /api/markets returns the list`.
  - `unknown non-api paths fall back to index.html`.
  - `asset paths are served with their content type`.
  - `CSP allows Phoenix's API and websocket`: the response header contains `wss://perp-api.phoenix.trade`.
  - `purposeOf maps close`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the suite and `npx tsc --noEmit`. Expect PASS.
- [ ] **Step 5: Commit:** `feat: terminal API (markets, stop-with-close, close-position) and Vite serving`.

---

### Task 4: Vite + React + Tailwind scaffold with the theme and formatting

**Files:**
- Create: `web/index.html`, `web/vite.config.ts`, `web/tsconfig.json`, `web/src/main.tsx`, `web/src/App.tsx`
  (an empty shell for now), `web/src/theme.css`, `web/src/lib/format.ts`, `web/src/lib/api.ts`
- Delete: `web/index.html` (old), `web/app.js`, `web/rpc.html`, `web/rpc.js`, `web/style.css`, `web/fmt.js`,
  `test/fmt.test.ts` → move it to `test/web/format.test.ts`
- Modify: `vitest.config.ts` (include `test/**/*.test.ts`, which already covers `test/web`), root `tsconfig.json` excludes `web`

**Interfaces:**
- Produces:
  - `format.ts`: the same exports as `fmt.js` (`usd`, `price`, `amount`, `int`, `bytes`, `time`, `ago`, `short`), typed.
  - `api.ts`:
    - `getState()`, `getMarkets()`, `getRpcUsage(range)`
    - `start(cfg)`, `stop(close: boolean)`, `closePosition(symbol)`
    - all `fetch` with JSON. A non-2xx response throws `Error(body.error)`.
  - `theme.css`:
    - `@import "tailwindcss"` with the Global Constraints tokens as `@theme` colors (`background`, `surface`,
      `border`, `muted`, `accent`, `warning`, `danger`, `up`, `down`)
    - Geist via `@fontsource/geist-sans/400.css`, `500.css` and `@fontsource/geist-mono/400.css`
    - body `font-feature-settings: "tnum"`
  - `vite.config.ts`: `root: "web"`, `build.outDir: "dist"`, plugins react + tailwind, and `server.proxy["/api"]`
    → `http://127.0.0.1:8788` with `changeOrigin: true`, plus a `headers.origin` rewrite so the Origin guard
    passes.

- [ ] **Step 1:** `npm i react react-dom lightweight-charts @fontsource/geist-sans @fontsource/geist-mono` and
  `npm i -D vite @vitejs/plugin-react tailwindcss @tailwindcss/vite @types/react @types/react-dom`.
- [ ] **Step 2:** Move the fmt test to `test/web/format.test.ts`, importing `../../web/src/lib/format.js`.
  Run it. Expect FAIL (module missing).
- [ ] **Step 3:** Port `fmt.js` to `format.ts`, typed, with no behaviour change. Write the scaffold.
- [ ] **Step 4:** Run `npx vitest run test/web` (PASS), then `npm run build`. Expect `web/dist/index.html` and
  hashed assets.
- [ ] **Step 5: Commit:** `feat: React terminal scaffold with hedge_vault_app theme`.

---

### Task 5: Pure UI logic (estimates, grid lines, ranges) and the Phoenix live client

**Files:**
- Create: `web/src/lib/estimates.ts`, `web/src/lib/gridLines.ts`, `web/src/lib/phoenix-live.ts` (copied from
  `hedge_vault_app/src/lib/phoenix-live.ts`, with its `Candle` import replaced by a local type
  `{ time: number; open: number; high: number; low: number; close: number; volume?: number }`)
- Test: `test/web/estimates.test.ts`, `test/web/gridLines.test.ts`

**Interfaces:**
- Produces:
```ts
// estimates.ts — spec "Estimates"
export interface Estimate { spacing: number; sizeBase: number; profitPerTrip: number; pctPerTrip: number; marginNeeded: number }
export function estimate(i: { lower: number; upper: number; levels: number; usdPerOrder: number; mark: number; makerFee: number; baseLotsDecimals: number; maxLeverage: number }): Estimate | { error: string };
// gridLines.ts
export interface PriceLine { price: number; color: string; style: "dashed" | "dotted" | "solid"; title: string }
export interface Marker { time: number; position: "belowBar" | "aboveBar"; shape: "arrowUp" | "arrowDown"; color: string; text: string }
export function linesForGrid(grid: GridStateJson): PriceLine[];   // resting buy = up dashed, sell = down dashed, empty = muted dotted; lower/upper titled "lower"/"upper"
export function previewLines(lower: number, upper: number, levels: number): PriceLine[];   // faint dotted, lower/upper solid accent
export function markersForFills(grid: GridStateJson): Marker[];   // time = floor(t/1000), sorted ascending
export function defaultRange(mark: number): { lower: number; upper: number };   // ±2 %
export function normalizeRange(a: number, b: number): { lower: number; upper: number };   // swaps when crossed
```
  `GridStateJson` is the JSON shape of the backend's `GridState`, declared in `web/src/lib/api.ts`.
- `estimate` errors use the same messages as `buildGrid`: levels 2–60, lower < upper, the mark inside the range,
  size ≥ 1 lot.

- [ ] **Step 1: Write the failing tests:**
  - `estimate matches the spec formulas`:
    - inputs L=69, U=72, N=12, A=20, P=70.65, f=0.0001, d=2, maxLev=10
    - `spacing 0.25`, `sizeBase 0.28`
    - `profitPerTrip ≈ 0.25×0.28 − 0.0001×0.28×(2×70.375+0.25) ≈ 0.06605`
    - `marginNeeded 24`
  - `estimate rejects what buildGrid rejects` (levels 1, mark outside, size < 1 lot).
  - `linesForGrid colours resting orders and marks the empty level`.
  - `markersForFills puts buys below and sells above, ascending by time`.
  - `normalizeRange swaps crossed bounds`: (72, 69) → { lower: 69, upper: 72 }.
  - `defaultRange is ±2 % of the mark`: 100 → { 98, 102 }.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement and copy `phoenix-live.ts`.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5: Commit:** `feat: terminal estimates, grid lines and Phoenix live client`.

---

### Task 6: Chart with candles, grid lines, fill markers and range handles

**Files:**
- Create: `web/src/components/Chart.tsx`, `web/src/hooks/useCandles.ts`

**Interfaces:**
- Consumes: Task 5's `PriceLine`, `Marker`, `phoenixSocket()`, `phoenixGet`, `markCandle`.
- Produces:
  - `<Chart symbol priceDecimals lines markers handles?={ lower, upper, onChange(lower, upper) } />`
  - `useCandles(symbol, tf)` → `{ candles, status }`:
    - REST `GET /v1/candles/{symbol}?timeframe={5m|15m|1h|4h|1d}&limit=500`, with times ms → s
    - plus the WS `candles` channel for the forming bar
    - REST polls every 5 s while the socket isn't `live`
- Chart options are copied from `hedge_vault_app/src/components/manage/price-chart.tsx:685-709`: candles
  borderless up/down, volume histogram on an overlay scale with `scaleMargins.top 0.82`. The price formatter is
  from `:524-548`.
- Timeframe tabs `5m 15m 1H 4H 1D`, default `15m`, remembered in localStorage under `pg:tf`.
- **Handles:**
  - Two solid accent price lines, width 2, titled "lower" and "upper".
  - A pointerdown within 6px of a handle's y (`series.priceToCoordinate`) starts a drag.
  - pointermove → `coordinateToPrice` → `onChange(normalizeRange(...))`, which also disables chart scrolling
    during the drag.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Mount it temporarily in `App.tsx` with `SOL` and preview lines. Run `npm run build` and the dev
  server (Task 10 isn't done yet, so the bot or the old dev server is fine). Screenshot at 1440×900 with headless
  Chrome. Expect real SOL candles and dotted preview lines.
- [ ] **Step 3: Commit:** `feat: terminal chart with grid lines, fill markers and range handles`.

---

### Task 7: Header, market picker and live stats

**Files:**
- Create: `web/src/components/Header.tsx`, `web/src/components/MarketPicker.tsx`, `web/src/hooks/useMarkets.ts`,
  `web/src/hooks/useMarketStats.ts`, `web/src/hooks/useBotState.ts`

**Interfaces:**
- `useBotState()` polls `/api/state` every 2 s and returns `{ state, error }`.
- `useMarkets()` loads `/api/markets` once.
- `useMarketStats(symbol)`:
  - REST `GET /v1/markets/stats/latest`, then the WS `marketStats` channel
  - returns `{ mark, change24h, funding1h, volume24h }`
  - the subscription shape is copied from `hedge_vault_app/src/hooks/use-phoenix-live.ts:67-98`
- Header contents, left to right:
  - the symbol button (opens the MarketPicker modal; disabled while a grid runs)
  - mark, 24h change (up/down colour), funding /1h
  - the status dot (idle grey / running up / halted danger; clicking halted opens the Halt modal)
  - the RPC 30-day projection (clicking it opens the RPC modal)
- MarketPicker: a search input plus a list of `symbol · mark · 24h`, keyboard navigable.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Build and screenshot. Expect the header with live SOL stats and the picker modal opening.
- [ ] **Step 3: Commit:** `feat: terminal header, market picker and live stats`.

---

### Task 8: Grid panel, Dialog, Stop/Halt/Setup modals

**Files:**
- Create: `web/src/components/GridPanel.tsx`, `web/src/components/Dialog.tsx`,
  `web/src/components/modals/{StopModal,HaltModal,SetupModal}.tsx`

**Interfaces:**
- Consumes: `estimate`, `defaultRange`, `api.start` / `api.stop`, and `handles` state lifted to `App`.
- `Dialog`: `<Dialog open onClose title>children</Dialog>`. Esc and a backdrop click close it, focus is trapped,
  and `aria-modal`.
- **GridPanel states:**
  - **Idle:**
    - range inputs, synced with the chart handles
    - levels and $ per order inputs
    - the estimate line `≈ $0.07 / round trip · 0.33 % · margin ≈ $24`, with ⓘ opening Setup
    - the error text, and Start (disabled when there's an error)
    - the leftover-position row (Task 9)
  - **Running:**
    - range, levels and $ per order, round trips, spread, position (opens Position), since
    - `Grid levels ›` opens the levels modal, and **Stop** opens the Stop modal
  - **Halted:** a danger banner with the first sentence of `haltReason`, and **Details** opening the Halt modal.
- **StopModal:**
  - radio **Close the grid's position at market** (default) / **Keep the position open**
  - the close line shows the grid's part (`position − basePositionLots` from `view.positionLots`, in base) and ≈ USD
  - on confirm it calls `api.stop(close)` and shows `closed` (signature, nothing or error) before closing
- **HaltModal:**
  - the full reason, then the same radio
  - the close label reads **Close whole position** when `haltKind === "position"`
  - it calls `api.stop(close)`

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Build. With the dev server (Task 10) or the bot, screenshot idle (with an estimate), running,
  and the Stop modal open.
- [ ] **Step 3: Commit:** `feat: grid panel with CEX-style stop and halt modals`.

---

### Task 9: Fills strip and the Levels / Fills / Position / RPC modals

**Files:**
- Create: `web/src/components/FillsStrip.tsx`, `web/src/hooks/useTraderView.ts`,
  `web/src/components/modals/{LevelsModal,FillsModal,PositionModal,RpcModal}.tsx`

**Interfaces:**
- **FillsStrip:**
  - the newest 5 `grid.fills`: `time side size @ price → counter @ price`
  - `all ›` opens FillsModal; "no fills yet" when empty
- **FillsModal:** every fill record plus the engine's log lines (`state.fills`), merged by time and newest first.
  Notices are muted.
- **LevelsModal:** the levels table, the same content as today's page.
- **useTraderView(trader, open)** reads Phoenix `GET /v1/view/trader/{trader}` every 10 s while `open`, and returns
  that market's position: size, entry, unrealised P&L, liquidation price, plus collateral. It's display only.
- **PositionModal:**
  - shows the fields above
  - **Close position** calls `api.closePosition(symbol)`, after confirming "Close the whole <SYM> position at
    market (reduce-only)?"
  - disabled with the hint "stop the grid first" while a grid runs on that market
- **Leftover-position row** on the idle and halted GridPanel: shown when `useTraderView` reports a non-zero
  position on the last grid's symbol (or the picker's symbol when there's no grid). It opens PositionModal.
- **RpcModal:** a port of today's `rpc.html`/`rpc.js`:
  - range buttons, totals and the 30-day projection
  - the stacked bars by the 5 purpose groups, adding `close` to "orders"
  - the by-purpose and by-kind tables, and the estimate note

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Build and screenshot each modal open.
- [ ] **Step 3: Commit:** `feat: fills strip and levels, fills, position and RPC modals`.

---

### Task 10: Dev server parity and final screenshots

**Files:**
- Modify: `scripts/dev-server.ts`, `README.md`

**Interfaces:**
- At startup the dev server fetches Phoenix's SOL market (`/v1/view/exchange/markets`) and its mark
  (`/v1/markets/stats/latest`). Its fake market, mark and price walk use those real values.
- It implements `markets`, `stop(opts)` and `closePosition` over the in-memory exchange: `closeMarket` flattens
  `position`.
- README: replace the "Run" pages section with the terminal (main view and modals), and add `npm run dev:web`
  for UI work.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** `npm run build`, start the dev server, and take headless-Chrome screenshots at 1440×900 and
  390×844 of three states:
  - idle, with handles
  - running, after at least one fill marker
  - halted: the dev server gets a dev-only `POST /api/dev/halt`, which pushes a stray buy above the empty
    level into the fake book and runs `engine.check()`

  Expect no overflow and no page scroll on desktop, with the chart taking most of the width.
- [ ] **Step 3:** Run `npm test` and `npx tsc --noEmit`. Expect all green.
- [ ] **Step 4: Commit:** `chore: dev server parity and README for the terminal`.
