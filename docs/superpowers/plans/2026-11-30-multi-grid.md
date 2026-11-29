# Multi-grid on Postgres Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run several grids at once, one per market, from the one vault, with state in Postgres and margin, sizing and liquidation numbers that are the same on the page as in the bot's checks.

**Architecture:** One process. Each grid is an `Engine` (the existing class, one instance per grid id) with its own queue; a `GridManager` owns them. Per market there is one `MarketFeed` (fills, trades, book checks); one gRPC subscription covers every market with a named filter each; one `AccountReader` serves every grid's position from a single settled read. Every engine step is saved to Postgres in one transaction before its chain transaction is sent. One pure module, `src/margin.ts`, computes sizing, margin and liquidation for the bot and the page.

**Tech Stack:** TypeScript (Node 22, ESM, `nodenext`), vitest, `pg` 8 with plain SQL migrations, Postgres 14 (installed locally, cluster `main`, port 5433), React 19 + Vite + Tailwind for the page.

**Spec:** `docs/superpowers/specs/2026-11-30-multi-grid-design.md` and `docs/multi-grid-data-model.md`. Read both before any task.

## Global Constraints

- **A live grid is trading from the main checkout.** Work only in a git worktree (`.worktrees/multi-grid`, branch `feat/multi-grid` off `feat/grid-terminal`). Never run `npm run build` in the main checkout, never signal the live process (`node dist/main.js`), never run a `scripts/` file that sends transactions. Task 9 (cutover) is the only task that touches the live process and it starts by asking the user.
- **Memory first, chain second.** No transaction is sent before the state that expects it is committed. A failed commit sends nothing.
- **A counter order is never placed twice, and never for a fill that did not happen.** This now holds across grids: a fill on one market never changes another market's grid.
- **One grid's trouble never stops another grid.**
- **One live grid per account and market**, enforced by the database's unique index.
- **Prices are ticks and sizes are base lots (`bigint` in SQL, `number` in TypeScript, all far below 2^53); USD amounts are `numeric(24,8)`.**
- **Every number about margin, sizing or liquidation shown on the page comes from `src/margin.ts`**, the same function the bot enforces with. No second formula anywhere.
- **Wording on the page:** a per-grid liquidation price is always labelled "Est. liq. price (this grid's budget)". Phoenix's own figures are always labelled as Phoenix's.
- The pure grid maths in `src/grid.ts` does not change except where a task says so. The existing 255 tests keep passing after every task.
- Integration tests that need Postgres read `TEST_DATABASE_URL` and are skipped when it is unset; `npm test` with no database still passes.
- Commit after every task; commit messages `feat:` / `fix:` / `refactor:` / `docs:` in the repo's style, no attribution lines.

## How Phoenix margins an account (measured on the live vault, 2026-11-30)

The plan's maths rests on these; they came from Phoenix's trader view for the live vault with a 10-level, 2.77 SOL grid resting and no position.

- The account is cross margin: one collateral balance, one equity, for every market.
- **Initial margin of a market = worst-side base quantity × mark price ÷ max leverage.** Resting orders count: six 2.77 SOL sells at a 71.90 mark and 25x gave Phoenix's `initialMargin` of $47.80. Worst side = the larger of (position + resting buys) and (−position + resting sells), each floored at 0.
- **Maintenance margin = 50% of initial** (`riskFactors.maintenanceBps` 5000). **Cancel margin = 75%** (`cancelOrderBps` 7500): below it Phoenix cancels the account's orders. Liquidation starts when equity falls below maintenance.
- `leverageTiers[0].maxSizeBaseLots` is the largest position the top leverage applies to.
- Phoenix reports per account `collateralBalance`, `portfolioValue`, `initialMargin`, `maintenanceMargin`, `cancelMargin`, `riskState`, and per position `liquidationPrice`.

**Budgets under cross margin.** Each grid has a margin budget `B`. Its **budget left** is `B − fees + funding + cash + inventory × price` (what the grid would be worth if its budget were its own account). Its **budget liquidation price** on a side is the price at which, with every resting order of that side filled, budget left equals that position's maintenance margin. If every grid's price stays inside its own budget liquidation prices and the budgets fit the collateral, the account's equity is above its maintenance margin, so the account is not liquidated. The real liquidation is therefore at or beyond those prices. That is what the page says, in those terms.

## Review Focus

1. **A transaction touching two subscribed orderbooks.** Expected: no fill from it is applied to either grid from the stream; both markets get an early book check. (Task 6)
2. **The database is down or a commit fails while grids run.** Expected: the fill is not applied, nothing is sent, the process stays up, and the next book check recovers. (Task 4)
3. **A second bot process started on the same vault.** Expected: it exits with a clear message before reading or sending anything. (Task 2)
4. **One grid halts, or Phoenix cancels every order of the account.** Expected: only grids whose own market shows the problem halt; an account alert says why. (Tasks 7, 12)
5. **Collateral falls below the sum of budgets, or a new grid asks for more than is unallocated.** Expected: Start is refused with the numbers; an existing shortfall is a red alert, never silent. (Tasks 5, 12)
6. **Restart while a transaction is unconfirmed.** Expected: its `order_tx` row is settled against the chain before the first book check. (Task 8)

## File Structure

| File | Responsibility |
|---|---|
| `src/store/migrations/001_init.sql` | the schema of the data model |
| `src/store/pg.ts` | pool, migrations, advisory lock, `withTx` |
| `src/store/store.ts` | the `Store` interface and its row types: the only shape the rest of the code sees |
| `src/store/pgStore.ts` | `Store` on Postgres |
| `src/store/memoryStore.ts` | `Store` in memory, for unit tests and the dev server |
| `src/store/import.ts`, `scripts/import-json.ts` | one-off import of `grid.json` and `rpc-usage.jsonl` |
| `src/margin.ts` | sizing, margin, budget and liquidation maths (pure; imported by the page too). Replaces `src/risk.ts` |
| `src/engine.ts` | unchanged role, one instance per grid; async save, `starting` status, sync marks |
| `src/account.ts` | `AccountReader`: one settled trader read for all markets, cached by slot |
| `src/feed.ts` | `MarketFeed`: one market's fills, trades, prices and book checks |
| `src/stream.ts` | one subscription, a named filter per market, rewritten in place |
| `src/manager.ts` | `GridManager`: owns engines and feeds, Start/Stop, budgets, account guard |
| `src/meter.ts` | counts as today; persists through the store; knows the market of a call |
| `src/alerts.ts`, `src/live.ts`, `src/server.ts`, `src/main.ts` | per-grid alerts, per-market trades, the new routes, wiring |
| `web/src/lib/estimates.ts` | thin wrapper over `src/margin.ts` for the setup form |
| `web/src/components/GridsStrip.tsx`, `modals/HistoryModal.tsx`, `modals/AccountModal.tsx` | new page parts |

Deviations from the data-model document, to be written back into it in Task 1: `market` gains `tier_max_lots bigint`; `grid` gains `fill_slot bigint`; `grid.status` includes `starting` as designed.

---

## Phase 1: the store (one grid, on Postgres)

### Task 1: Schema, migrations and the database connection

**Files:**
- Create: `src/store/migrations/001_init.sql`, `src/store/pg.ts`
- Modify: `package.json` (add `pg@^8`, dev `@types/pg`), `src/config.ts`, `src/env.ts`, `.env.example`, `docs/multi-grid-data-model.md`
- Test: `test/store/pg.test.ts`

**Interfaces:**
- Produces:
  - `openDb(url: string): Db` where `interface Db { pool: pg.Pool; close(): Promise<void> }`
  - `migrate(db: Db, schema?: string): Promise<string[]>` returns the migrations it applied; idempotent; records them in `schema_migrations(name text primary key, applied_at timestamptz)`
  - `withTx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T>` commits, or rolls back and rethrows
  - `lockAccount(db: Db, accountId: number): Promise<{ release(): Promise<void> } | null>` takes `pg_try_advisory_lock` on a dedicated client held for the process's life; `null` when another session holds it
  - `Config.databaseUrl: string` from env `DATABASE_URL` (added to `ENV_KEYS`), hint `set DATABASE_URL in .env`; `Config.maxGrids: number` default `5`, min 1, max 20

- [ ] **Step 1: Start the local Postgres and create the databases** (worktree setup, once)

```bash
pg_ctlcluster 14 main start
sudo -u postgres psql -p 5433 -c "create role perps_grid login password 'perps_grid'" -c "create database perps_grid owner perps_grid" -c "create database perps_grid_test owner perps_grid"
export TEST_DATABASE_URL=postgres://perps_grid:perps_grid@127.0.0.1:5433/perps_grid_test
```
Expected: `CREATE ROLE`, `CREATE DATABASE` twice. If the cluster will not start, stop and report: do not install another Postgres.

- [ ] **Step 2: Write the failing tests** in `test/store/pg.test.ts` (`describe.skipIf(!process.env.TEST_DATABASE_URL)`; each test file creates and drops its own schema `t_<random>` and sets `search_path` to it through `openDb(url + "?options=-c search_path=<schema>")`)

```ts
it("migrate creates every table of the data model, and running it again applies nothing", async () => {
  expect(await migrate(db)).toEqual(["001_init.sql"]);
  expect(await migrate(db)).toEqual([]);
  const { rows } = await db.pool.query("select table_name from information_schema.tables where table_schema = current_schema() order by 1");
  expect(rows.map((r) => r.table_name)).toEqual(["account", "alert", "fill", "funding_payment", "grid", "grid_event", "grid_order", "market", "order_tx", "pnl_snapshot", "rpc_usage", "schema_migrations"]);
});
it("the database refuses a second live grid on one account and market, and allows one after a stop", async () => { /* insert account, market, grid(status running); second insert rejects with code 23505; update first to stopped; insert succeeds */ });
it("the database refuses the same fill twice for one grid", async () => { /* two inserts with the same (grid_id, seq) → 23505 */ });
it("a second holder of the account lock gets null; after release it gets the lock", async () => { /* two Db handles */ });
it("withTx rolls back on a throw", async () => { /* insert then throw → row absent */ });
```

- [ ] **Step 3: Run** `npx vitest run test/store/pg.test.ts` — Expected: FAIL (module not found).

- [ ] **Step 4: Write `001_init.sql`.** Exactly the tables, columns and indexes of `docs/multi-grid-data-model.md`, with these decisions:
  - ids `bigint generated always as identity`; timestamps `timestamptz`, stored from the bot's clock in ms (`to_timestamp(ms / 1000.0)`); USD `numeric(24,8)`; ticks/lots/slots `bigint`; `fill.price_ticks numeric(24,6)` (a close's average).
  - `grid.status text check (status in ('starting','running','stopped','halted'))`; `grid.level_ticks bigint[]`; `order_tx.levels int[]`.
  - `market.tier_max_lots bigint`, `grid.fill_slot bigint not null default 0`, `grid.max_leverage int`, `grid.maintenance_fraction numeric(12,8)` (frozen with the other market fields).
  - `create unique index grid_live_one_per_market on grid (account_id, symbol) where status in ('starting','running')`
  - `create unique index fill_once on fill (grid_id, seq)`; `create index fill_recent on fill (grid_id, at desc)`
  - `create index order_tx_open on order_tx (status) where status in ('sent','unknown')`
  - `create index grid_event_recent on grid_event (grid_id, at desc)`; `create index alert_open on alert (account_id) where dismissed_at is null`
  - foreign keys `on delete cascade` from `grid_order`, `fill`, `order_tx`, `grid_event`, `pnl_snapshot` to `grid`.
  - `rpc_usage` primary key `(minute, symbol, dimension, key)`.

- [ ] **Step 5: Implement `src/store/pg.ts` and the config fields.** `pg` returns `bigint` and `numeric` as strings: set type parsers for OIDs 20 and 1700 to `Number` once in `openDb` (every value is below 2^53; USD at 8 decimals is within a double's 15 digits for this service's sizes).

- [ ] **Step 6: Run** `npx vitest run test/store/pg.test.ts test/config.test.ts && npm run typecheck` — Expected: PASS.

- [ ] **Step 7: Write the three deviations into `docs/multi-grid-data-model.md`** (the diagram and the `grid` and `market` tables).

- [ ] **Step 8: Commit** `feat: Postgres schema, migrations and the account lock`

### Task 2: The `Store` interface, in memory and on Postgres

**Files:**
- Create: `src/store/store.ts`, `src/store/memoryStore.ts`, `src/store/pgStore.ts`
- Modify: `src/grid.ts` (`FillRecord` gains `seq?: string`; `GridConfig` gains `marginBudgetUsd?: number`; `GridState.status` gains `"starting"`)
- Test: `test/store/store.contract.ts` (shared cases), `test/store/memoryStore.test.ts`, `test/store/pgStore.test.ts`

**Interfaces:**
- Produces (`src/store/store.ts`):

```ts
export interface SyncMarks { checkedSlot: number; txSlot: number; fillSlot: number; lastLookAt: number }
export interface StoredGrid { id: number; accountId: number; state: GridState; sync: SyncMarks; stoppedAt: number | null }
export interface EventRow { id: number; gridId: number; kind: string; message: string; at: number }
export interface OrderTxRow { id: number; gridId: number; kind: "place" | "cancel" | "close"; signature: string; status: "sent" | "confirmed" | "failed" | "unknown"; levels: number[]; fast: boolean; computeUnits: number | null; microLamports: number | null; slot: number | null; error: string | null; sentAt: number; settledAt: number | null }
export interface AlertRow { id: number; accountId: number; gridId: number | null; kind: string; message: string; at: number }
export interface Store {
  ensureAccount(a: { vault: string; trader: string; signer: string }): Promise<number>;
  upsertMarkets(markets: PerpMarket[], now: number): Promise<void>;
  /** Inserts a grid as `state.status`; throws `LiveGridExists` when the market already has a live one. */
  createGrid(accountId: number, state: GridState, sync: SyncMarks): Promise<number>;
  /** One transaction: the grid row, its resting orders and its new fills, as the difference from the last save. */
  saveGrid(id: number, state: GridState, sync: SyncMarks): Promise<void>;
  loadGrids(accountId: number, statuses: GridState["status"][]): Promise<StoredGrid[]>;
  getGrid(id: number): Promise<StoredGrid | null>;
  listGrids(accountId: number, opts: { live?: boolean; limit: number; before?: number }): Promise<StoredGrid[]>;
  fills(gridId: number, opts: { limit: number; before?: number }): Promise<FillRecord[]>;
  addEvent(gridId: number, kind: string, message: string, at: number): Promise<void>;
  events(gridId: number, opts: { limit: number; before?: number }): Promise<EventRow[]>;
  orderTxSent(row: Omit<OrderTxRow, "id" | "status" | "slot" | "error" | "settledAt">): Promise<number>;
  orderTxSettled(signature: string, r: { status: "confirmed" | "failed" | "unknown"; slot?: number; error?: string; at: number }): Promise<void>;
  openOrderTxs(accountId: number): Promise<OrderTxRow[]>;
  addAlert(a: Omit<AlertRow, "id">): Promise<number>;
  dismissAlert(id: number, at: number): Promise<boolean>;
  openAlerts(accountId: number): Promise<AlertRow[]>;
  addFunding(accountId: number, rows: { symbol: string; at: number; paymentUsd: number; ratePct: number; positionSize: number }[]): Promise<void>;
  fundingSum(accountId: number, symbol: string, fromMs: number, toMs: number | null): Promise<number>;
  latestFundingAt(accountId: number): Promise<number | null>;
  addPnlSnapshot(gridId: number, at: number, markTicks: number, p: GridPnl): Promise<void>;
  pnlSnapshots(gridId: number, opts: { limit: number }): Promise<{ at: number; markTicks: number; pnl: GridPnl }[]>;
  addUsage(rows: { minute: number; symbol: string; dimension: "kind" | "purpose"; key: string; calls: number; bytes: number; billableCalls: number }[]): Promise<void>;
  usageSince(sinceMs: number): Promise<{ minute: number; symbol: string; dimension: "kind" | "purpose"; key: string; calls: number; bytes: number; billableCalls: number }[]>;
}
export class LiveGridExists extends Error {}
```

- `saveGrid` semantics, both implementations: `state.fills` is "the last 500"; a fill is new when its `seq` is not yet stored for the grid. Every `FillRecord` now carries `seq` (stream fills: the chain's `signature:eventIndex`; others: `` `${via}:${t}:${level or n}` `` made by the engine). `fill.quote_usd` and `fill.fee_usd` are computed with `notionalUsd` and the grid's fee rates at insert, so `sum(quote_usd)` re-derives `cash_usd`. `grid_order` rows are replaced by the difference of `state.resting`; all are deleted when status is `stopped` or `halted`. `stopped_at` is set on the first save with status `stopped`.
- `loadGrids` returns `state.fills` = the newest 500 fills, `state.appliedSeqs` = the newest 1,000 stream `seq`s.

- [ ] **Step 1: Write the contract tests** in `test/store/store.contract.ts` as `export function storeContract(make: () => Promise<Store>)`, run by both test files (the Postgres one skipped without `TEST_DATABASE_URL`):

```ts
it("a grid saved and loaded is the same grid", /* buildGrid → createGrid → loadGrids(["running"]) → state toEqual (fills, resting, config, sync) */);
it("saveGrid stores a fill once however many times the state carrying it is saved", /* applyFill, save, save → fills() has 1 */);
it("saveGrid rewrites only the resting orders that changed", /* fill at 99 → resting lacks level 9, has level 10 as counter */);
it("a stopped grid keeps its fills and loses its resting orders", ...);
it("createGrid refuses a second live grid on the market with LiveGridExists, and accepts one after the first stops", ...);
it("the sum of a grid's fill quotes is its cash, and of its fill fees its fees", /* 3 fills incl. a partial */ expect(sumQuote).toBeCloseTo(state.cashUsd, 6));
it("fills() pages newest first with before", ...);
it("order transactions go sent → settled, and openOrderTxs lists only sent and unknown", ...);
it("alerts: added, listed while open, gone once dismissed; dismissing twice is false", ...);
it("funding rows are idempotent by (symbol, hour) and sum over a window", ...);
it("usage rows add up when the same minute is written twice", ...);
```

- [ ] **Step 2: Run** `npx vitest run test/store` — Expected: FAIL.
- [ ] **Step 3: Implement `memoryStore.ts`** (maps and arrays; deep-copies on the way in and out).
- [ ] **Step 4: Implement `pgStore.ts`** with `withTx`; `pgStore` keeps the last saved state per grid id in memory to compute the difference, and falls back to "delete and reinsert the grid's orders" when it has none.
- [ ] **Step 5: Run** `npx vitest run test/store && npm run typecheck` — Expected: PASS (11 cases × 2).
- [ ] **Step 6: Commit** `feat: the store, in memory and on Postgres`

### Task 3: The engine saves through the store, before it sends

**Files:**
- Modify: `src/engine.ts`, `src/chain/send.ts`, `test/engine.test.ts`, `scripts/dev-server.ts`
- Test: `test/engine.test.ts`, `test/send.test.ts`

**Interfaces:**
- Consumes: `Store`, `SyncMarks` (Task 2).
- Produces (`EngineDeps` changes):
  - `save(s: GridState, sync: SyncMarks): Promise<void>` (was sync, state only; `null` is never saved any more)
  - `load(): Promise<{ state: GridState; sync: SyncMarks } | null>`
  - `log(line: { t: number; kind: string; msg: string }): void` (`kind` one of `start | fill | check | halt | stop | close | error`)
  - `Engine.state()` unchanged plus `sync: SyncMarks`
  - `SendCtx.onSigned?: (signature: string) => Promise<void>` awaited after signing and before the first send
- Status `starting`: `start()` saves the new grid as `starting`, and sets `running` in the same save that stores the trader id. `resume()` halts a loaded `starting` grid (kind `startup`) and cancels all, replacing the `traderId === null` test. `onFill`, `onPrice` and checks treat `starting` as "not yet": a fill that arrives during Start still waits in the queue and is applied once the grid is `running`.

- [ ] **Step 1: Write the failing tests** (`test/engine.test.ts`; the fake exchange's `save`/`load` become async and record the order of calls in `x.order: string[]`, pushing `"save"` and `"place"`):

```ts
it("a fill is saved before its counter order is sent", async () => { /* onFill → x.order.slice(-2) toEqual ["save", "place"] */ });
it("a save that fails applies nothing and sends nothing; the next check recovers the fill", async () => {
  // deps.save rejects once during onFill
  expect(x.txs).toHaveLength(0); expect(e.state().grid?.e).toBe(10); expect(x.checkRequests).toBe(1);
  await e.check(); expect(e.state().grid?.e).toBe(9); expect(placesOf(x.placed)).toEqual(["sell@10"]);
});
it("a grid is 'starting' until its trader id is known, then 'running'", async () => { /* statuses seen by save: ["starting", ..., "running"] */ });
it("resume of a grid saved as 'starting' cancels and halts", ...);          // replaces the traderId-null test
it("the sync marks survive a restart: a stream fill at or before the saved checked slot is dropped", ...);
it("every fill record carries a seq, unique within the grid", ...);
```
and in `test/send.test.ts`:
```ts
it("onSigned runs with the signature before anything is sent, and a throw from it sends nothing", ...);
```

- [ ] **Step 2: Run** `npx vitest run test/engine.test.ts test/send.test.ts` — Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `private async save()` awaits `deps.save(this.grid, marks)`; every call site awaits it. In `applyStreamFill`, on a rejected save: restore `this.grid = s0`, restore `fillSlot`, call `requestCheck()`, rethrow (the guard logs it). `log()` stays synchronous and never awaits. Update the dev server to the new deps with `memoryStore`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: all pass (the two tests named above replace their old versions).
- [ ] **Step 5: Commit** `feat: engine saves to the store before it sends; starting status; sync marks persisted`

### Task 4: The service runs on Postgres (still one grid)

**Files:**
- Modify: `src/main.ts`, `src/ctx.ts`, `src/meter.ts`, `src/alerts.ts`, `test/meter.test.ts`, `test/alerts.test.ts`
- Test: `test/meter.test.ts`, `test/alerts.test.ts`, `test/store/restart.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `Meter` constructor takes `{ sink: { add(rows): Promise<void>; since(ms): Promise<rows[]> }, pricing, now? }` instead of `file`; `load(): Promise<void>`; `flush(final?): Promise<void>`; `withPurpose(purpose, fn, symbol?)`; `record(kind, calls, bytes, purpose?, symbol?)`. Rows are the `addUsage` shape; `report(range)` is unchanged, plus `report(range, symbol)`.
  - `Alerts` takes the store: `raise(kind, message, at, gridId?)` and `dismiss(id)` become async; `list(inputs)` takes `grids: { id; symbol; status; haltReason }[]` and returns conditions per grid (`id: "halt:<gridId>"`).
  - `main.ts` startup order: config → `openDb` → `migrate` → `ensureAccount` → `lockAccount` (null → exit code 2 with `another perps-grid process is trading vault <vault>`) → markets → engine `resume()` from the store.

- [ ] **Step 1: Write the failing tests**

```ts
// test/store/restart.test.ts (Postgres; skipped without TEST_DATABASE_URL)
it("a second process on the same vault is refused before it reads or sends anything", ...);   // Review Focus 3
it("kill and restart: the grid resumes from Postgres with no duplicate order", async () => {
  // Engine A on pgStore + fake exchange: start, one fill; drop A. Engine B on the same store and exchange: resume()
  expect(x.placed).toHaveLength(21); expect(b.state().grid?.e).toBe(9); expect(b.state().grid?.status).toBe("running");
});
it("the database going away mid-run sends nothing and does not crash; when it returns a check recovers", ...);   // Review Focus 2: pool.end() then a fill; reopen; check
// test/meter.test.ts
it("a finished minute is written once to the sink with its market", ...);
// test/alerts.test.ts
it("an event alert survives a restart until it is dismissed", ...);
```

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** The hot path writes exactly one transaction per fill (`saveGrid`); events and usage rows go through a small in-order async queue that never blocks the engine and logs (does not throw) on failure.
- [ ] **Step 4: Measure the commit.** Add `scripts/bench-save.ts`: 200 `saveGrid` calls of a fill-sized change against `TEST_DATABASE_URL`, print p50/p99. Run it. Expected: p99 under 5 ms on the local cluster. If it is not, stop and report the numbers.
- [ ] **Step 5: Run** `npm test && npm run typecheck && npx tsc -p tsconfig.build.json --noEmit` — Expected: PASS.
- [ ] **Step 6: Commit** `feat: the service keeps its state, alerts and RPC usage in Postgres`

---

## Phase 2: several grids

### Task 5: One margin model for the bot and the page

**Files:**
- Create: `src/margin.ts`; delete `src/risk.ts`, `test/risk.test.ts`
- Modify: `src/phoenix/types.ts`, `src/phoenix/api.ts` (`PerpMarket.tierMaxLots` from `leverageTiers[0].maxSizeBaseLots`), `src/grid.ts` (`MarketParams.tierMaxLots?`), `src/engine.ts` (Start uses `startCheck`), `web/src/lib/estimates.ts`, `test/web/estimates.test.ts`
- Test: `test/margin.test.ts`

**Interfaces:**
- Produces (`src/margin.ts`, no imports beyond `./grid.js` types and `notionalUsd`):

```ts
/** Phoenix: maintenance is half of initial margin, orders are cancelled at three quarters. */
export const MAINTENANCE_OF_INITIAL = 0.5;
export const CANCEL_OF_INITIAL = 0.75;
export interface GridMargin {
  /** Worst case each side, in lots: inventory plus every resting order of that side, floored at 0. */
  longLots: number; shortLots: number;
  /** What Phoenix reserves for this grid now: max(longLots, shortLots) in base × price ÷ max leverage. */
  initialMarginUsd: number;
  /** budget − fees + funding + cash + inventory × price: the grid as if its budget were its own account. */
  budgetLeftUsd: number;
  /** Price at which, with every buy (sell) filled, budget left equals that position's maintenance margin. Null = none. */
  liqDown: number | null; liqUp: number | null;
  /** Largest one-side notional ÷ budget. */
  leverage: number;
}
export function gridMargin(g: GridState, priceTicks: number, budgetUsd: number): GridMargin;
export function startCheck(g: GridState, priceTicks: number, a: { collateralUsd: number; allocatedUsd: number }): { ok: true; margin: GridMargin } | { error: string };
/** A live grid's claim on the collateral: budget + matched − fees + funding (its floating P&L is not collateral yet). */
export function allocatedUsd(g: GridState): number;
```

- The formulas (the algorithm the tests alone do not fix), with `m = g.market.maintenanceFraction`, `q = lots ÷ 10^decimals`, `R = budget − feesUsd + fundingUsd + cashUsd`, inventory `p = gridPnl(g, null).positionLots`:
  - `longLots = max(0, p + Σ resting buys' remaining)`, `shortLots = max(0, −p + Σ resting sells' remaining)`
  - `initialMarginUsd = max(longLots, shortLots) in base × price ÷ maxLeverage`
  - `budgetLeftUsd = R + notionalUsd(market, priceTicks, p)`
  - `liqDown = (Σ resting buys' notional at their own prices − R) ÷ (q(longLots) × (1 − m))`, null when `longLots = 0` or the result ≤ 0
  - `liqUp = (R + Σ resting sells' notional at their own prices) ÷ (q(shortLots) × (1 + m))`, null when `shortLots = 0`
  - `startCheck` refuses, in this order, each with the numbers in the message: (1) no `marginBudgetUsd` > 0 in the config; (2) `max(longLots, shortLots) > tierMaxLots`; (3) budget > `collateralUsd − allocatedUsd` ("…the vault has $C on Phoenix, $A is set aside for the running grids, $U is free"); (4) the worst side's initial margin, taken at the higher of the mark and that side's average order price, > budget; (5) `liqDown > lower` or `liqUp < upper`; (6) a stop price at or beyond the liquidation price of its side. A market without `maxLeverage`/`maintenanceFraction` is refused ("margin rules unknown").

- [ ] **Step 1: Write the failing tests** (`test/margin.test.ts`; market `tickSize 100, baseLotsDecimals 2, maxLeverage 25, maintenanceFraction 0.02`; grid 90–110, 20 levels, `usdPerOrder 500`, mark 100.3 → 498 lots an order, 10 buys at 90…99, 10 sells at 101…110; budget 2000)

```ts
it("worst case is every order of one side", () => { expect(m.longLots).toBe(4980); expect(m.shortLots).toBe(4980); });
it("initial margin is Phoenix's: worst-side quantity at the price, over max leverage", () => expect(m.initialMarginUsd).toBeCloseTo((49.8 * 100.3) / 25, 6));   // 199.80
it("budget liquidation prices of a fresh grid", () => { expect(m.liqDown).toBeCloseTo((4.98 * 945 - 2000) / (49.8 * 0.98), 6); expect(m.liqUp).toBeCloseTo((2000 + 4.98 * 1055) / (49.8 * 1.02), 6); });   // 55.45 and 142.80
it("a fill does not move the budget liquidation price (fees aside): the cost just moved from orders to inventory", () => { /* applyFill buy@99 with makerFee 0 → liqDown equal to 9 decimals */ });
it("a completed round trip moves both liquidation prices away by its profit", ...);
it("fees and funding paid come out of the budget left", ...);
it("budget left is the budget plus the grid's total P&L at that price", () => expect(m2.budgetLeftUsd).toBeCloseTo(2000 + gridPnl(g2, T(97)).totalUsd, 9));
it("a short inventory nets against the resting buys: the long worst case stays the grid's lower half", ...);
it("the real numbers: six 2.77 SOL sells at a 71.90 mark and 25x reserve $47.80, as Phoenix reported", () => expect(liveLike.initialMarginUsd).toBeCloseTo(47.80, 1));
describe("startCheck", () => {
  it("refuses a budget larger than what is unallocated, naming collateral, set aside and free", ...);          // Review Focus 5
  it("refuses when the worst side's initial margin exceeds the budget", ...);
  it("refuses a liquidation price inside the range", ...);
  it("refuses a stop price beyond its side's liquidation price", ...);
  it("refuses a size above the market's top leverage tier", ...);
  it("refuses a grid with no budget, and a market whose margin rules are unknown", ...);
  it("passes the fresh grid above with $2,000 of $5,000 free", ...);
});
it("allocated is budget + matched − fees + funding, and ignores floating", ...);
```
and in `test/web/estimates.test.ts`:
```ts
it("the setup form's liquidation prices, margin and size are gridMargin's for the same grid", () => {
  // estimate(input) vs buildGrid + gridMargin with the same lower/upper/levels/investment/leverage/mark
  expect(est.liqDown).toBeCloseTo(m.liqDown!, 9); expect(est.liqUp).toBeCloseTo(m.liqUp!, 9); expect(est.initialMarginUsd).toBeCloseTo(m.initialMarginUsd, 9); expect(est.sizeBase).toBe(g.sizeLots / 100);
});
```

- [ ] **Step 2: Run** `npx vitest run test/margin.test.ts test/web/estimates.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement `src/margin.ts`; move the engine's Start to `startCheck`** (EngineDeps gains `allocated(): number`, the manager supplies it in Task 7; until then `() => 0`). Delete `src/risk.ts` and its test.
- [ ] **Step 4: Rewrite `web/src/lib/estimates.ts` as a wrapper**: it calls `buildGrid` and `gridMargin` (imported from `../../../src/…`, as `closePlan` already is) and keeps only the fee-per-trip figures of its own. `Estimate` gains `initialMarginUsd`, `maxLongBase`, `maxShortBase`, `leverageUsed`; `liqInsideRange` stays.
- [ ] **Step 5: Run** `npm test && npm run typecheck && npx tsc -p web --noEmit` — Expected: PASS.
- [ ] **Step 6: Commit** `feat: one margin model for the bot and the page, on Phoenix's own rules`

### Task 6: One stream for every market

**Files:**
- Modify: `src/stream.ts`, `test/stream.test.ts`

**Interfaces:**
- Produces:

```ts
export interface MarketSub { symbol: string; orderbook: string }
export function startFillStream(opts: {
  url: string; token: string; ourTrader: string; meter: Meter;
  onFill(symbol: string, f: StreamFill): void;
  onTrades?(symbol: string, t: MarketTrade[]): void;
  /** A transaction that matched more than one market: its fills were not applied. */
  onAmbiguous(symbols: string[], signature: string): void;
  onStatus?(s: StreamStatus): void; onBlockTime?(slot: number, ms: number): void; onBlock?(blockhash: string, height: number): void;
  onConnect(): void; log(msg: string): void; clientFactory?: …;
}): FillStream;
export interface FillStream { setMarkets(m: MarketSub[]): void; close(): void }
```
- The subscription has one transaction filter per market, named by its symbol. `setMarkets` rewrites the request on the open connection (the write the ping already uses) and is remembered for reconnects; with no markets the filter map is empty and the connection stays up for block updates. An update is routed by `u.filters`. Meter rows carry the symbol.

- [ ] **Step 1: Write the failing tests**

```ts
it("a fill is delivered with the symbol of the filter it matched", ...);
it("a transaction that matched two markets applies no fill and reports both symbols", ...);   // Review Focus 1
it("setMarkets rewrites the subscription without reconnecting, and the new set is used after a reconnect", ...);
it("with no markets the stream still reports blocks", ...);
```
- [ ] **Step 2: Run** `npx vitest run test/stream.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run test/stream.test.ts && npm run typecheck` (main.ts adapted to pass one market) — Expected: PASS.
- [ ] **Step 5: Commit** `feat: one fill stream for every market, routed by filter`

### Task 7: Account reader, market feeds and the grid manager

**Files:**
- Create: `src/account.ts`, `src/feed.ts`, `src/manager.ts`
- Modify: `src/book.ts` (`readPosition` split: `readAccount` returns every market), `src/live.ts` (trades per symbol), `src/main.ts`
- Test: `test/account.test.ts`, `test/feed.test.ts`, `test/manager.test.ts`

**Interfaces:**
- Consumes: `Engine`, `Store`, `startFillStream`, `startCheck`, `allocatedUsd`.
- Produces:

```ts
// src/account.ts
export interface AccountSnapshot { slot: number; collateralUsd: number; positions: Map<number, number> /* assetId → lots */ }
export class AccountReader { constructor(read: (minSlot: number) => Promise<AccountSnapshot>, now?: () => number); read(minSlot: number): Promise<AccountSnapshot>; last(): AccountSnapshot | null }
// one call in flight is shared by every caller it satisfies; a cached snapshot serves a request when its slot ≥ minSlot and it is under 1,000 ms old

// src/feed.ts
export class MarketFeed {
  constructor(o: { symbol: string; engine: Engine; checkEveryMs: number; offsetMs: number; soonMs?: number; setTimer?: …; onTrades(t: MarketTrade[]): void });
  onFill(f: StreamFill): void; onTrades(t: MarketTrade[]): void; onConnect(): void; checkSoon(): void; close(): void;
}
// src/manager.ts
export interface GridView { id: number; state: GridState; pnl: GridPnl | null; margin: GridMargin | null; view: EngineView; log: { t: number; msg: string }[] }   // EngineView: the type of Engine.state().view, exported from src/engine.ts in this task
export class GridManager {
  constructor(o: { store: Store; accountId: number; markets(): PerpMarket[]; maxGrids: number; engineDeps(symbol: string, gridId: () => number): EngineDeps; stream: FillStream; account: AccountReader; hub: LiveHub; bookCheckMs: number });
  resumeAll(): Promise<void>;
  start(cfg: GridConfig): Promise<{ ok: true; id: number } | { error: string }>;
  stop(id: number, opts: { close?: boolean }): Promise<{ ok: true; closed?: CloseResult } | { error: string; status: 404 }>;
  closePosition(symbol: string): Promise<CloseResult | { status: 400 | 409; error: string }>;
  live(): GridView[];
  allocated(): number;          // Σ allocatedUsd over grids whose status is starting or running
  routeFill(symbol: string, f: StreamFill): void; routeTrades(symbol: string, t: MarketTrade[]): void; ambiguous(symbols: string[]): void; connected(): void;
}
```
- `start` refuses: an unknown or inactive market; a market that already has a live grid (`a grid is already running on <symbol>; stop it first`, also when the store throws `LiveGridExists`); more than `maxGrids` live. It then creates the engine and feed and calls `stream.setMarkets` with the live set. A grid that stops or halts has its feed closed and the stream's markets updated; a halted grid keeps its engine until it is cleared (its Stop still works).
- Book checks of market `i` of `n` run every `bookCheckMs`, offset by `i × bookCheckMs ÷ n`.
- `GridView.margin` is `gridMargin(state, lastPrice, config.marginBudgetUsd)` when the grid has a budget and a price, else null.

- [ ] **Step 1: Write the failing tests**

```ts
// test/account.test.ts
it("three callers within one read share it", ...);  it("a cached snapshot is not used for a later minSlot", ...);  it("a read that fails is not cached", ...);
// test/manager.test.ts — two fake exchanges (SOL, BTC) behind one memoryStore
it("two grids on two markets run side by side", ...);
it("a fill on SOL changes only the SOL grid", async () => { /* routeFill("SOL", …) → BTC state toEqual before */ });
it("a second grid on a market with a live one is refused", ...);
it("the grid count is capped at maxGrids", ...);
it("a halt on SOL leaves BTC running, its feed and its stream filter in place", ...);   // Review Focus 4
it("an ambiguous transaction asks both markets for an early check and applies nothing", ...);
it("stopping one grid drops its market from the stream and keeps the other", ...);
it("resumeAll picks up every live grid from the store and checks each", ...);
it("the second grid's budget is checked against what the first left unallocated", ...);
it("one account read serves the checks of both markets", ...);
```
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** `main.ts` builds one `GridManager`; the global `symbol()` and the single `engine` are gone; `deps.place` and every read take the engine's own market.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: grid manager, market feeds and a shared account read: several grids at once`

### Task 8: Sent transactions are recorded, and settled at startup

**Files:**
- Modify: `src/manager.ts`, `src/ctx.ts`, `src/main.ts`
- Test: `test/manager.test.ts`, `test/store/restart.test.ts`

**Interfaces:**
- Consumes: `SendCtx.onSigned` (Task 3), `Store.orderTxSent/orderTxSettled/openOrderTxs`.
- Produces: `Ctx.send(req, tag: { gridId: number; kind: "place" | "cancel" | "close"; levels: number[] })`; `GridManager.settleOpenTxs(status: (sigs: string[]) => Promise<(TxStatus | null)[]>): Promise<void>` called by `main` before `resumeAll`. A row still unknown after the lookup stays `unknown`, and its grid's first check waits 2 s and reads at the current slot.

- [ ] **Step 1: Write the failing tests**

```ts
it("a place is recorded as sent, with its levels, before it is sent, and as confirmed with its slot after", ...);
it("a failed place is recorded with its error", ...);
it("at startup a transaction left as 'sent' is looked up: confirmed raises the grid's tx slot before the first check", ...);   // Review Focus 6
```
- [ ] **Step 2–4:** fail, implement, `npm test && npm run typecheck` pass.
- [ ] **Step 5: Commit** `feat: every sent transaction is recorded and settled on restart`

### Task 9: Import and cutover (gated on the user)

**Files:**
- Create: `src/store/import.ts`, `scripts/import-json.ts`, `docs/cutover.md`
- Test: `test/store/import.test.ts`

**Interfaces:**
- Produces: `importJson(store: Store, o: { accountId: number; grid: GridState | null; usageLines: string[]; market: PerpMarket }): Promise<{ gridId: number | null; fills: number; usageRows: number }>`; `scripts/import-json.ts` reads `data/grid.json` and `data/rpc-usage.jsonl`, refuses to run when the account already has any grid row, and prints the counts.
- A grid with no `marginBudgetUsd` (every grid from before this plan) never had a budget. It is imported with one of twice its initial margin at the import-time mark (`gridMargin(...).initialMarginUsd × 2`, rounded up to a dollar), and the import prints that figure so the operator sees what was assumed.

- [ ] **Step 1: Write the failing tests**

```ts
it("the live grid's file imports to one running grid with its resting orders and fills", /* fixture: a copy of the shape of data/grid.json with 2 fills */);
it("a file saved before P&L tracking imports through withPnlFields", ...);
it("importing twice is refused", ...);
it("usage lines become rows that report the same totals", ...);
```
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Write `docs/cutover.md`**: the exact commands, in order. Snapshot `/api/state` and Phoenix's trader view; `SIGTERM` the old process (orders stay); `npm run build` in the new checkout; `node dist/scripts/import-json.js`; start; check the log for `resumed … grid` and no `HALT`; compare orders and position with the snapshot; how to go back (start the old `dist` again: `grid.json` is untouched).
- [ ] **Step 6: Commit** `feat: import from grid.json and the cutover runbook`
- [ ] **Step 7: STOP. Ask the user** whether to cut the live bot over now, with the runbook. Do not run it without a yes. Work on Phase 3 continues either way.

---

## Phase 3: API and page

### Task 10: The API speaks in grids

**Files:**
- Modify: `src/server.ts`, `src/live.ts`, `src/main.ts`, `scripts/dev-server.ts`, `test/server.test.ts`, `test/live.test.ts`

**Interfaces:**
- Produces (`ServerDeps`): `state()`, `subscribe()`, `grids(q: { live?: boolean; before?: number })`, `grid(id)`, `fills(id, before?)`, `events(id, before?)`, `pnl(id)`, `start(cfg)`, `stop(id, opts)`, `closePosition`, `dismissAlert(id: number)`, `markets()`, `rpcUsage(range, symbol?)`, `page()`.
- Routes: exactly the table in the spec's "API" section. `/api/start` and `/api/stop` answer 404. Ids in paths must match `^\d{1,12}$`. Page size 100.
- `POST /api/grids` body: `{ symbol, lower, upper, levels, usdPerOrder, investment, stopBelow?, stopAbove? }`; `investment` (a positive number, required) becomes `marginBudgetUsd`.
- State push shape:

```ts
interface BotState {
  account: { vault: string; trader: string; collateralUsd: number | null; allocatedUsd: number; freeUsd: number | null; initialMarginUsd: number; at: number | null };
  grids: { id: number; grid: GridStateJson; pnl: GridPnl | null; margin: GridMargin | null; view: …; log: { t: number; msg: string }[] }[];
  alerts: Alert[];              // each with gridId: number | null
  live: { stream; streamSince; trades: Record<string, LiveTrade[]>; rpcProjected30dUsd };
  bookCheckSeconds: number; maxGrids: number;
}
```
`account.initialMarginUsd` is the sum of the live grids' `margin.initialMarginUsd`; `freeUsd = collateralUsd − allocatedUsd`.

- [ ] **Step 1: Write the failing tests** — one per route for the happy path and its refusals (bad id → 400, unknown id → 404, missing `investment` → 400 `investment must be a number`, old routes → 404), and `LiveHub` keeping trades per symbol.
- [ ] **Step 2–4:** fail, implement (the dev server runs two fake markets, SOL and BTC), `npm test && npm run typecheck` pass.
- [ ] **Step 5: Commit** `feat: grid routes and a state push that lists every grid`

### Task 11: The page shows several grids, and its margin numbers are the bot's

**Files:**
- Create: `web/src/components/GridsStrip.tsx`, `web/src/components/modals/HistoryModal.tsx`, `web/src/components/modals/AccountModal.tsx`, `web/src/lib/gridsView.ts`
- Modify: `web/src/lib/api.ts`, `web/src/App.tsx`, `web/src/components/GridPanel.tsx`, `Header.tsx`, `MarketPicker.tsx`, `BottomPanel.tsx`, `modals/StopModal.tsx`, `modals/LevelsModal.tsx`, `modals/FillsModal.tsx`, `modals/SetupModal.tsx`, `web/src/hooks/useBotState.ts`
- Test: `test/web/gridsView.test.ts`, `test/web/estimates.test.ts`

**Interfaces:**
- Consumes: Task 10's `BotState`; `Estimate` from Task 5.
- Produces (`web/src/lib/gridsView.ts`, pure):

```ts
export function gridFor(state: BotState | null, symbol: string): BotState["grids"][number] | null;     // the live or halted grid of that market
export function accountTotals(state: BotState): { totalPnlUsd: number; budgetsUsd: number; budgetLeftUsd: number };
export function stripChips(state: BotState): { id: number; symbol: string; status: string; totalUsd: number | null }[];   // halted first, then by symbol
```

What the page shows, and where each number comes from (the reviewer checks this table line by line):

| Place | Label | Source |
|---|---|---|
| Setup form | Investment · Available | `account.freeUsd` (not the whole collateral) |
| Setup form | Qty/Order | `Estimate.sizeBase` |
| Setup form | Max position (long / short) | `Estimate.maxLongBase` / `maxShortBase`, with their notional |
| Setup form | Margin Phoenix reserves | `Estimate.initialMarginUsd`, hint: "Phoenix sets aside margin for resting orders: the larger side's quantity at the mark price ÷ max leverage. It moves with the price." |
| Setup form | Est. liq. price (this grid's budget) | `Estimate.liqDown / liqUp`, hint below |
| Setup form | Create button | disabled with the reason when `investment > account.freeUsd` or the estimate is an error |
| Running panel | Margin budget · Budget left | `grid.config.marginBudgetUsd` · `margin.budgetLeftUsd` (red when below the position's maintenance) |
| Running panel | Margin Phoenix reserves | `margin.initialMarginUsd` |
| Running panel | Est. liq. price (this grid's budget) | `margin.liqDown / liqUp`, live |
| Position modal | Liquidation price (Phoenix) | Phoenix's `liquidationPrice` for the market, as today |
| Header | Collateral · Set aside · Free · P&L | `account.*`, `accountTotals` |
| Account modal | Phoenix's `collateralBalance`, `portfolioValue`, `initialMargin`, `maintenanceMargin`, `cancelMargin`, `riskState`, beside the bot's `collateralUsd`, `initialMarginUsd` | Phoenix's trader view (browser) and the state push |

The hint on every "Est. liq. price (this grid's budget)", verbatim:

> Worked out as if this grid had only its own budget, with every order on that side filled. Your account is cross margin: Phoenix liquidates only when the whole account's equity falls below its maintenance margin. While every grid stays inside its own prices here and the budgets fit your collateral, the account is not liquidated, so the real liquidation is at or beyond these prices. Phoenix's own figure for an open position is in the Position view.

- Layout: the strip and header of the spec's sketch. Selecting a chip selects its market. The panel shows `gridFor(state, symbol)` or the setup form. The market picker marks markets that have a grid. History lists stopped grids (market, dates, round trips, final total P&L) from `GET /api/grids`.
- Follow the repo's existing page rules: load the `frontend-design-guidelines` and `number-formatting` skills before writing components; reuse `Row`, `Hint`, `Dialog`, `usd`, `price`, `amount`.

- [ ] **Step 1: Write the failing tests** (`test/web/gridsView.test.ts`): `gridFor` picks the market's grid and ignores stopped ones; `accountTotals` sums; `stripChips` orders halted first; and in `estimates.test.ts`, "Available is what is free: an investment above it is an error naming the free amount".
- [ ] **Step 2–3:** fail, implement.
- [ ] **Step 4: Run** `npm test && npx tsc -p web --noEmit && npx vite build web` — Expected: PASS, build succeeds.
- [ ] **Step 5: Check it in the browser against the dev server** (`npx tsx scripts/dev-server.ts 8799`, two fake markets): start a grid on SOL and one on BTC; confirm each row of the table above shows a number and that the setup form's liquidation prices equal the running panel's right after Start; stop one and confirm the other keeps trading; open History and the Account modal. Screenshot each state.
- [ ] **Step 6: Commit** `feat: the terminal shows several grids, with the bot's own margin and liquidation numbers`

---

## Phase 4: budgets and the account guard

### Task 12: The account guard, funding rows and P&L snapshots

**Files:**
- Modify: `src/margin.ts`, `src/manager.ts`, `src/alerts.ts`, `src/engine.ts` (funding from the store), `src/phoenix/api.ts`
- Test: `test/margin.test.ts`, `test/manager.test.ts`

**Interfaces:**
- Produces:

```ts
// src/margin.ts
export interface AccountMargin { collateralUsd: number; allocatedUsd: number; freeUsd: number; equityUsd: number; initialMarginUsd: number; cancelMarginUsd: number; maintenanceMarginUsd: number }
export function accountMargin(grids: { g: GridState; priceTicks: number | null }[], collateralUsd: number): AccountMargin;
export type GuardFinding = { kind: "over-allocated"; shortUsd: number } | { kind: "margin-low"; equityUsd: number; cancelMarginUsd: number } | { kind: "grid-over-budget"; gridIndex: number; budgetLeftUsd: number; maintenanceUsd: number };
export function guard(a: AccountMargin, grids: { g: GridState; priceTicks: number | null }[]): GuardFinding[];
```
- `equityUsd = collateralUsd + Σ floating` of the live grids; `initialMarginUsd = Σ gridMargin.initialMarginUsd`; cancel and maintenance are `CANCEL_OF_INITIAL` and `MAINTENANCE_OF_INITIAL` of it.
- Findings: `over-allocated` when `freeUsd < 0`; `margin-low` when `equityUsd < 1.25 × cancelMarginUsd`; `grid-over-budget` when a grid's `budgetLeftUsd` is below `MAINTENANCE_OF_INITIAL ×` its position's initial margin.
- The manager runs `guard` after every account read and on every price that moves a grid's P&L by more than 1% of its budget. Each finding is a condition alert (it clears by itself), kinds `over-allocated`, `margin-low`, `grid-over-budget`, with the numbers in the message. The guard stops nothing.
- When every order of the account disappears with no position change, each grid still halts by its own rule (kind `book`); if `margin-low` held within the last 60 s, the halt alerts' messages end with "Phoenix cancels an account's orders when its equity falls below its cancel margin."
- Funding: at each book check the manager fetches funding history newer than `latestFundingAt`, `addFunding`s it, and sets each live grid's `fundingUsd` to `fundingSum(symbol, startedAt, null)`. `EngineDeps.funding` reads the store.
- A P&L snapshot is added after each book check and at stop.

- [ ] **Step 1: Write the failing tests**

```ts
it("equity is collateral plus the grids' floating P&L; margins are Phoenix's fractions of the summed initial margin", ...);
it("budgets above the collateral are reported with the shortfall", ...);                       // Review Focus 5
it("equity within a quarter of the cancel margin is reported", ...);
it("a grid whose budget left is under its position's maintenance is reported, the others are not", ...);
it("a healthy account has no findings", ...);
it("the guard alerts and stops nothing", /* manager: both grids still running */);
it("all orders gone on both markets with margin low: each grid halts on its own, and the alert says why", ...);   // Review Focus 4
it("funding is stored once per market and hour and summed from the grid's start", ...);
it("a snapshot is written at each check and at stop", ...);
```
- [ ] **Step 2–4:** fail, implement, `npm test && npm run typecheck` pass.
- [ ] **Step 5: Commit** `feat: account guard, stored funding and P&L snapshots`

### Task 13: Docs, and a check against Phoenix's own numbers

**Files:**
- Modify: `README.md`, `docs/superpowers/specs/2026-11-30-multi-grid-design.md` (status: built; what changed from the design), `.env.example`
- Create: `scripts/check-margin.ts`

- [ ] **Step 1: `scripts/check-margin.ts`** (read-only: the state from the running bot's `/api/state` and Phoenix's public trader view). For the account it prints the bot's `initialMarginUsd` beside Phoenix's `initialMargin`, and `collateralUsd` beside `collateralBalance`; for each market the bot's worst-side quantity beside Phoenix's `limitOrderMargin` implied quantity. Exit code 1 when initial margin differs by more than 3%.
- [ ] **Step 2: README**: setup (`DATABASE_URL`, creating the database), running several grids, what the budget and the two kinds of liquidation price mean (the paragraph "Budgets under cross margin" above, in the README's voice), the new routes, the cutover pointer.
- [ ] **Step 3: Run** `npm test && npm run typecheck && npx tsc -p tsconfig.build.json --noEmit && npx tsc -p web --noEmit` — Expected: PASS.
- [ ] **Step 4: Commit** `docs: multi-grid setup, budgets and liquidation prices explained`
- [ ] **Step 5: After the cutover (Task 9) has happened**, run `npx tsx scripts/check-margin.ts` against the live bot with one grid, then with two. Expected: exit 0 both times. A difference above 3% means the margin model is wrong for some case: stop, report both sets of numbers, and do not adjust the formula to fit without understanding why.

---

## Assumptions to confirm during the work

- **Realised P&L and fees land in the collateral balance.** `allocatedUsd` treats matched profit, fees and funding as already in `collateralUsd`. Task 13's check after a few round trips confirms or refutes it; if Phoenix keeps realised P&L out of the collateral until some settlement, `allocatedUsd` must drop the matched term.
- **Initial margin nets a position against the opposite side's orders** the way `longLots`/`shortLots` do. Measured so far only with no position. Task 13's check with an inventory settles it.
- **Yellowstone tags each update with every filter it matched** and accepts a rewritten request on the open stream. Task 6's tests use the client's types; the first run against the real endpoint (the dev stream script, read-only) confirms it before Task 7 relies on it.
