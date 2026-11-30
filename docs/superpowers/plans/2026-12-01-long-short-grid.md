# Long and Short Grid Modes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A grid can start in Long or Short mode: it opens a position at the best price (a few ticks at most) at Start, is flat at the range's top (Long) or bottom (Short), and otherwise runs exactly like today's neutral grid.

**Architecture:** A mode only moves the grid's flat level `e0` (`src/grid.ts`); every post-Start path already works from `e0`/`e`. Start gains one step before the limit orders: a whole-or-nothing, non-reduce-only immediate order for `sizeLots × (e0 − e)`, priced at the best ask + `openMaxTicks` (buy) or best bid − `openMaxTicks` (sell). Storage, API and page carry the mode and the new `open` fill / `open-failed` stop.

**Tech Stack:** TypeScript (ESM, Node ≥ 22), vitest, Postgres (`pg`), React + Vite page in `web/`.

**Spec:** `docs/superpowers/specs/2026-12-01-long-short-grid-design.md`

## Global Constraints

- Neutral grids behave exactly as today; every existing test passes unchanged. `mode` absent = `"neutral"`.
- Long: `e0 = n` (top level); Short: `e0 = 0`; `e` = level nearest the mark in every mode; `resting` built around `e`.
- Opening size: Long buys `sizeLots × (n − e)`; Short sells `sizeLots × e`. Zero → no opening order.
- The opening order: `reduceOnly: false`, `minBaseLotsToFill = lots` (whole or nothing), limit = best ask + `openMaxTicks` (buy) / best bid − `openMaxTicks` (sell). **Not** the close's 50 bps.
- `openMaxTicks`: `config.json`, whole number ≥ 0, default 3.
- The opening is sent strictly **before** any limit order, and only after the grid row is saved as `starting`.
- Refused open (nothing landed) → row ends `status: "stopped"`, `closed: true`, `stoppedBy: "open-failed"`, reason in `haltReason`; Start can run again at once.
- Unconfirmed open (`mayLand`) → `haltStart` with `haltPositionLots: null`.
- Migration `003_grid_mode.sql` only adds/widens; no row is changed or removed.
- The live bot runs from `dist` under `npm run supervise`: deploy = `npm run build` + safe restart (not part of this plan's tasks).

## Review Focus

1. **Price at the edge:** a Long grid whose nearest level is the top (or Short at the bottom) sends no opening order and runs as a buy-only (sell-only) grid. → Task 1 test + Task 4 test.
2. **A position held before Start** (base ≠ 0) plus a Long opening: Stop's close closes exactly the opening + grid inventory, never the base. → Task 4 test.
3. **Empty ask side at Start** (Long) / empty bid (Short): the open is refused before sending, nothing bought, row `open-failed`. → Task 3 test (`openLimitTicks` returns null) + Task 4 test.
4. **Saved grids from before this change** resume as neutral with nothing changed. → Task 2 test (row with null `mode`).
5. **Book check right after the open** reads a position that includes the opening and does not halt the grid. → Task 4 test (txSlot bumped to the open's slot; `requestCheck` then `reconcile` no halt).

---

### Task 1: The mode in the grid model

**Files:**
- Modify: `src/grid.ts` (`GridConfig`, `buildGrid`, new exports)
- Test: `test/grid.test.ts`

**Interfaces:**
- Produces:
  - `export type GridMode = "neutral" | "long" | "short"`; `GridConfig.mode?: GridMode`
  - `export function openingOrder(s: Pick<GridState, "sizeLots" | "e0" | "e">): { side: Side; lots: number } | null` — `sizeLots × (e0 − e)`; `> 0` buy, `< 0` sell (abs lots), `0` null.
  - `export function withOpening(s: GridState, priceTicks: number, feeRate: number | undefined): GridState` — books `openingOrder(s)` at `priceTicks` with `withFill(..., { rate: feeRate })`; returns `s` unchanged when null. Used for the Start check and the page's estimate (opening priced at the mark, taker fee).
  - `FillRecord.via` widened to `"book" | "close" | "open"`; `GridState.stoppedBy` widened with `"open-failed"`.

- [ ] **Step 1: Write the failing tests** (`describe("modes")`, using the file's `CFG` 90–110 / 20 levels, mark 100.3 → `e = 10`, `SIZE = 49`)

```ts
const build = (mode: "long" | "short" | "neutral", mark = 100.3) => { const g = buildGrid({ ...CFG, mode }, M, mark, NOW); if ("error" in g) throw new Error(g.error); return g; };
it("long: flat at the top, resting around the mark", () => {
  const g = build("long");
  expect([g.e, g.e0]).toEqual([10, 20]);
  expect(initialActions(g).map((a) => (a.kind === "place" ? `${a.side}@${a.level}` : ""))).toEqual(initialActions(build("neutral")).map((a) => (a.kind === "place" ? `${a.side}@${a.level}` : "")));
  expect(openingOrder(g)).toEqual({ side: "buy", lots: 490 });
  expect(expectedPosition(g)).toBe(490);
});
it("short: flat at the bottom", () => { const g = build("short"); expect([g.e, g.e0]).toEqual([10, 0]); expect(openingOrder(g)).toEqual({ side: "sell", lots: 490 }); });
it("neutral and absent mode: no opening", () => { expect(openingOrder(build("neutral"))).toBeNull(); expect(openingOrder(grid())).toBeNull(); });
it("long at the top level opens nothing", () => expect(openingOrder(build("long", 109.9))).toBeNull());
it("short at the bottom level opens nothing", () => expect(openingOrder(build("short", 90.1))).toBeNull());
it("long walk up: every sell closes a trip, flat at the top, never short", () => {
  let s = build("long");
  for (let k = 11; k <= 20; k++) s = applyFill(s, fill("sell", T(80 + k + 10))).state; // levels 11..20 = $101..$110
  expect(s.roundTrips).toBe(10); expect(expectedPosition(s)).toBe(0); expect(s.e).toBe(20);
  expect(Object.values(s.resting).every((r) => r.side === "buy")).toBe(true);
});
it("long walk down adds one order per level", () => {
  let s = build("long");
  for (let k = 9; k >= 5; k--) s = applyFill(s, fill("buy", T(90 + k))).state;
  expect(expectedPosition(s)).toBe(490 + 5 * 49); expect(s.roundTrips).toBe(0);
});
it("reconcile with the opening position does not halt", () => {
  const s = build("long");
  expect(reconcile(s, bookOf(s), 490).state.status).toBe("running");
});
it("withOpening books the opening at the price and fee", () => {
  const g = withOpening(build("long"), T(100.3), 0.0005);
  expect(g.cashUsd).toBeCloseTo(-4.9 * 100.3, 6); expect(g.feesUsd).toBeCloseTo(4.9 * 100.3 * 0.0005, 6);
  expect(withOpening(build("neutral"), T(100.3), 0.0005)).toEqual(build("neutral"));
});
```

- [ ] **Step 2: Run** `npx vitest run test/grid.test.ts` — Expected: FAIL (`openingOrder` / `withOpening` not exported).

- [ ] **Step 3: Implement** in `src/grid.ts`: `GridMode`, `mode?` on `GridConfig`; in `buildGrid` compute `e` (today's nearest-level loop), build `resting` around `e`, and set `e0 = mode === "long" ? n : mode === "short" ? 0 : e`. Add `openingOrder`, `withOpening`; widen the two unions. Update the file's header comment: `e0` is the flat level, the mark's level only for neutral.

- [ ] **Step 4: Run** `npx vitest run test/grid.test.ts && npm run typecheck` — Expected: PASS, no type errors.

- [ ] **Step 5: Commit** `git commit -m "feat: a grid's mode (neutral, long, short) sets the level it is flat at; long/short open the gap at start"`

---

### Task 2: Storage — mode, `open` fills and txs, `open-failed`

**Files:**
- Create: `src/store/migrations/003_grid_mode.sql`
- Modify: `src/store/pgStore.ts` (config read ~303, write ~336–343), `src/store/memoryStore.ts` (if it filters these values), `src/store/store.ts:17,89-92`
- Test: `test/store/store.contract.ts`, `test/store/pgStore.test.ts` (if contract runs there)

**Interfaces:**
- Consumes: `GridMode`, widened `FillRecord.via` / `stoppedBy` (Task 1).
- Produces: `OrderTxRow.kind` includes `"open"`; `fillAmounts` charges `takerFee` when `via` is `"close"` or `"open"`.

- [ ] **Step 1: Write the failing tests** in the store contract:
  - `it("keeps a grid's mode")`: save `{ ...grid, config: { ...cfg, mode: "long" } }`, load → `config.mode === "long"`; a grid saved with no mode loads with `mode` absent (not `"neutral"`, not null).
  - `it("keeps an open fill and an open-failed stop")`: add a `FillRecord` with `via: "open"`, `seq: "open:sig1"`; set `status: "stopped"`, `stoppedBy: "open-failed"` → both load back as written.
  - In `test/store` (pure): `fillAmounts(M, { ...f, via: "open" }).feeUsd === notional × takerFee`.

- [ ] **Step 2: Run** `npx vitest run test/store` — Expected: FAIL (column missing / check constraint violation / maker fee).

- [ ] **Step 3: Write `003_grid_mode.sql`:**

```sql
-- a grid's mode: null = neutral (every grid before this column)
alter table grid add column mode text check (mode in ('neutral', 'long', 'short'));
alter table grid drop constraint grid_stopped_by_check, add constraint grid_stopped_by_check check (stopped_by in ('user', 'stop-below', 'stop-above', 'open-failed'));
alter table fill drop constraint fill_via_check, add constraint fill_via_check check (via in ('stream', 'book', 'stop', 'close', 'open'));
alter table order_tx drop constraint order_tx_kind_check, add constraint order_tx_kind_check check (kind in ('place', 'cancel', 'close', 'open'));
```

  Confirm the auto-generated constraint names first with `\d grid`, `\d fill`, `\d order_tx` on the test database; use the real names.

- [ ] **Step 4: Wire `mode`** through `pgStore` read (`present({... mode: g.mode })`) and write (`col("mode", s.config.mode)`), and `memoryStore`; widen `OrderTxRow.kind`; `fillAmounts` taker for `open`.

- [ ] **Step 5: Run** `npx vitest run test/store && npm run typecheck` — Expected: PASS.

- [ ] **Step 6: Commit** `git commit -m "feat: the store keeps a grid's mode, open fills and transactions, and the open-failed stop"`

---

### Task 3: The opening order — config, transaction, dep

**Files:**
- Modify: `src/config.ts` (schema), `src/orders.ts`, `src/engine.ts` (`EngineDeps` only), `src/main.ts` (~132, wiring)
- Test: `test/config.test.ts`, new `test/orders.test.ts`

**Interfaces:**
- Produces:
  - `config.openMaxTicks: number` (zod `z.number().int().min(0).default(3)`).
  - `export function openLimitTicks(side: Side, top: { bidTicks: number | null; askTicks: number | null }, maxTicks: number): number | null` in `src/orders.ts` — buy: `askTicks + maxTicks`; sell: `bidTicks − maxTicks` (null if that is < 1); null when the needed side is empty.
  - `export async function marketOpenTx(ix, ex, market, side, lots, limitTicks: number): Promise<TxRequest>` — same params as `marketCloseTx` but `reduceOnly: false`, `priceInTicks: limitTicks`, label `"open"`. (Sharing one builder with a flag is fine.)
  - `EngineDeps.openMarket(symbol: string, side: Side, lots: number): Promise<{ ok: true; signature: string; slot: number; limitTicks: number } | { ok: false; error: string; mayLand?: boolean; limitTicks?: number }>` — doc: whole-or-nothing, not reduce-only, limit `openLimitTicks`; `{ ok:false, error: "no asks on the book" }` without sending when `openLimitTicks` is null.
  - `EngineDeps.openMaxTicks?: number` (for messages; default 3).

- [ ] **Step 1: Write the failing tests**
  - `test/orders.test.ts`: `openLimitTicks("buy", { bidTicks: 9999, askTicks: 10001 }, 3) === 10004`; `("sell", same, 3) === 9996`; `("buy", { bidTicks: 9999, askTicks: null }, 3) === null`; `("sell", { bidTicks: 2, askTicks: 5 }, 3) === null`; `maxTicks 0` → exactly the best price.
  - `test/config.test.ts`: absent → `openMaxTicks === 3`; `-1` and `1.5` → `ConfigError`.

- [ ] **Step 2: Run** `npx vitest run test/orders.test.ts test/config.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** the schema field, `openLimitTicks`, `marketOpenTx`, the two `EngineDeps` members, and in `main.ts` the `openMarket` wiring beside `closeMarket`: `meter.withPurpose("open", …)`, `readTop` (if `readTop` cannot report an empty side today, make it return null for that side and keep `closeMarket`'s behaviour), `tag("open")`, `openMaxTicks: config.openMaxTicks`. Add `"open"` to the meter's purpose type if it is a union. Fake exchange (`test/fakeExchange.ts`): `openMarket` that moves `x.position`, records `x.opens.push({ side, lots })`, and returns `{ ok: true, signature: "open-sig", slot, limitTicks: 0 }`; `takerFill` keeps returning null unless a test overrides it.

- [ ] **Step 4: Run** `npx vitest run && npm run typecheck` — Expected: PASS (all existing tests too).

- [ ] **Step 5: Commit** `git commit -m "feat: an opening order, whole or nothing, at the best price plus openMaxTicks (default 3)"`

---

### Task 4: Start opens the position

**Files:**
- Modify: `src/engine.ts` (`start` ~343–405, `haltStart` ~418, new `recordOpen` beside `recordClose` ~195)
- Test: `test/engine.test.ts` (`describe("start in long or short mode")`)

**Interfaces:**
- Consumes: `openingOrder`, `withOpening` (Task 1); `deps.openMarket`, `deps.openMaxTicks` (Task 3).
- Produces: `haltStart(g, reason, opts?: { noHaltPosition?: boolean })`.

- [ ] **Step 1: Write the failing tests** (fake exchange, `CFG` with `mode: "long"`, mark 100.3 unless stated)
  - `it("opens before any limit order")`: after `start`, `x.opens` = `[{ side: "buy", lots: 490 }]`, it was recorded before the first `x.placed` entry (keep an event log in the fake), grid `running`, `x.position === 490`, `gridPnl(g, null).positionLots === 490`.
  - `it("records the opening fill")`: `deps.takerFill` returns `{ side: "buy", lots: 490, quoteUsd: 491.6, feeUsd: 0.25 }` → `g.cashUsd ≈ -491.6`, `g.feesUsd ≈ 0.25`, last fill `via: "open"`, `seq: "open:open-sig"`.
  - `it("books the opening at the mark when its fill can't be read")`: `takerFill` null → `cashUsd ≈ -(4.9 × 100.3)` and a log line containing `estimated`.
  - `it("a refused open buys nothing and leaves Start free")`: `openMarket` → `{ ok: false, error: "would not fill" }` → `start` returns `{ error }` mentioning `3 ticks`; no `x.placed`; saved grid `status "stopped"`, `stoppedBy "open-failed"`, `closed true`; a second `start` with a working `openMarket` succeeds.
  - `it("an unconfirmed open halts with no halt position")`: `openMarket` moves the position then returns `{ ok: false, mayLand: true, error: "x" }` → grid `halted`, `haltKind "startup"`, `haltPositionLots === null`; `stop({ close: true })` closes `sell 490`.
  - Same, but the position is **not** moved (never landed) → `stop({ close: true })` closes nothing.
  - `it("a placement failure after the open closes the opening")`: `failPlaces: 1` → startup halt; `stop({ close: true })` sells 490.
  - `it("leaves a position held before start out")`: `x.position = 300` before Start → after start `x.position === 790`; `stop({ close: true })` closes `sell 490`; `x.position === 300`.
  - `it("long at the top level sends no opening")`: mark 109.9 → `x.opens` empty, running.
  - `it("a book check after the open does not halt")`: after start, run the engine's book check (as existing tests do) → still `running`, `e === 10`.
  - `it("the Start check counts the opening")`: a budget that passes for the neutral grid but fails once the long grid's opening is booked → `start` returns the budget error and `x.opens` is empty. Pick the budget by computing `smallestBudgetUsd` for both in the test.
  - Neutral: existing start tests unchanged; `x.opens` stays empty.

- [ ] **Step 2: Run** `npx vitest run test/engine.test.ts` — Expected: new tests FAIL.

- [ ] **Step 3: Implement** in `start`:
  1. Pass `withOpening(built, markTicks, market.takerFee)` to `startCheck` (the stored grid is still `built`).
  2. After the `starting` save and the existing logs, `const open = openingOrder(g)`; if non-null: `log("start", "opening: buy 4.9 SOL at ≤ best ask + 3 ticks")`, call `deps.openMarket`.
     - `ok`: `txSlot = max(txSlot, r.slot)`; `await recordOpen(symbol, r.signature, markTicks)`; continue to `initialActions` as today.
     - `!ok && mayLand`: `deps.alert?.("close-unconfirmed", …opening…)`, `return haltStart(g, "the opening order was sent but not confirmed: …", { noHaltPosition: true })` — no limit order is placed.
     - `!ok`: set `this.grid = { ...g, status: "stopped", stoppedBy: "open-failed", closed: true, haltReason: msg }`, save, log, return `{ error: "the opening buy of 4.9 SOL did not fill within 3 ticks of the best ask: nothing was bought. …" }` (wording free; it must name the size and the tick count).
  3. `recordOpen`: like `recordClose` but always the grid's own: `withFill(g, f.side, avgTicks, f.lots, fee)`; on a null fill, `withOpening(g, markTicks, takerFee)` and log "…entry price estimated at the mark"; fill record `via: "open"`, `seq: "open:<sig>"`.
  4. `haltStart(..., { noHaltPosition })`: store `haltPositionLots: null` instead of reading it.

- [ ] **Step 4: Run** `npx vitest run && npm run typecheck` — Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "feat: a long or short grid opens its position at start, before any limit order; a refused open stops it as open-failed"`

---

### Task 5: API — accept the mode, expose `openMaxTicks`

**Files:**
- Modify: `src/server.ts:60-75` (`parseGridConfig`), `src/api.ts` (`ApiSources`, state), `src/main.ts:197`
- Test: `test/server.test.ts`, `test/api.test.ts`

**Interfaces:**
- Produces: `/api/state` field `openMaxTicks: number`; `parseGridConfig` sets `cfg.mode` only when given.

- [ ] **Step 1: Write the failing tests**: `parseGridConfig({ ...ok, mode: "long" }).mode === "long"`; no `mode` → `"mode" in cfg === false`; `mode: "up"` → `{ error: "mode must be neutral, long or short" }`. State includes `openMaxTicks` from the sources.
- [ ] **Step 2: Run** `npx vitest run test/server.test.ts test/api.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; `main.ts` passes `openMaxTicks: config.openMaxTicks` into `ApiSources`.
- [ ] **Step 4: Run** `npx vitest run && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: Start takes a mode; the state reports openMaxTicks"`

---

### Task 6: The page — Mode switch, opening row, badges

**Files:**
- Modify: `web/src/lib/estimates.ts` (`EstimateInput`, `Estimate`, `estimate`), `web/src/components/GridPanel.tsx` (`GridForm`, header badge :37, Market row :204, setup form, `api.start` :95), `web/src/components/modals/SetupModal.tsx`, `web/src/lib/api.ts` (start body, state type), the fills list / chart marker label for `via: "open"`
- Test: `test/web/estimates.test.ts`, `test/web/gridPanel.test.tsx`, `test/web/fills.test.ts`

**Interfaces:**
- Consumes: `GridMode`, `openingOrder`, `withOpening` (Task 1); state `openMaxTicks` (Task 5).
- Produces: `EstimateInput.mode?: GridMode`, `EstimateInput.takerFee?: number`; `Estimate.opening: { side: "buy" | "sell"; base: number; usd: number } | null`; `GridForm.mode: GridMode` (default `"neutral"`).

- [ ] **Step 1: Write the failing tests**
  - estimates: Long 90–110 / 20 grids at 100.3 → `opening.side "buy"`, `opening.base` = 10 × `sizeBase`; `maxLongBase` = 20 × `sizeBase`; `requiredMarginUsd` > the neutral estimate's; Neutral → `opening === null`. The estimate's grid goes through `withOpening(built, markTicks, takerFee)` before `gridMargin`, as Start does.
  - gridPanel: the switch shows Neutral · Long · Short, Neutral selected; choosing Long makes Start send `mode: "long"`; the header badge reads the running grid's mode (`Long`), and "Neutral" when `config.mode` is absent; the confirm modal has an "Opening order" row reading `Buy 4.9 SOL now at ≤ best ask + 3 ticks (≈ $491.47)` for Long and `None` for Neutral.
  - fills: a `via: "open"` fill is labelled `open`.
- [ ] **Step 2: Run** `npx vitest run test/web` — Expected: FAIL.
- [ ] **Step 3: Implement.** Hints (wording free): Long — "Buys at the current price now; the sells above close it as the price rises; flat at the top of the range." Short — the mirror. Neutral — today's "Buys below the price, sells above it".
- [ ] **Step 4: Run** `npx vitest run && npm run typecheck && npm run build` — Expected: PASS, build succeeds.
- [ ] **Step 5: Commit** `git commit -m "feat: the page picks a grid's mode, shows the opening order before Start and the mode on the grid"`

---

### Task 7: README

**Files:** Modify: `README.md` (the grid description and `config.json` keys)

- [ ] **Step 1:** Add a short "Modes" paragraph (Neutral / Long / Short, what each opens and where it is flat, the opening order's `openMaxTicks` and what a refusal means) and `openMaxTicks` to the config list.
- [ ] **Step 2: Commit** `git commit -m "docs: README describes long and short grids and openMaxTicks"`
