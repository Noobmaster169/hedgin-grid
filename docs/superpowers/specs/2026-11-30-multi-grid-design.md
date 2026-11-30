# Multi-grid: several grids at once, one per market, on Postgres

Date: 2026-11-30
Status: built (branch `feat/multi-grid`). Where the build departed from this document, the body is
corrected and [What changed while building](#what-changed-while-building) says what and why.

Data model, entity by entity, with diagrams: [../../multi-grid-data-model.md](../../multi-grid-data-model.md).

## Intent

The service runs one grid on one market. It should run several at once, each on its own market,
from the same vault, started and stopped independently from the same terminal.

Why now: the single grid works and has had its architecture fixed (batched start, a counter order
sent with no call first, stop prices, a margin check, real P&L). The next limit is that the engine,
the fill stream, the saved state, the API and the page all assume "the one grid". The longer-term
plan is a standalone product that coordinates many users' grids
([2026-11-30-grid-product-design.md](2026-11-30-grid-product-design.md)); its relayer is this service
with more accounts. So multi-grid is built in the shape the product needs: grids keyed by an id and an
account, per-market feeds shared by every grid on a market, and state in a database.

## Goals

- Several grids running at once, one per market, in one vault. Start, stop, halt and close act on one
  grid and leave the others alone.
- One fill stream covering every market that has a running or halted grid.
- State in Postgres instead of `grid.json` and `rpc-usage.jsonl`, with full history of fills,
  transactions sent, and events.
- Each grid has a margin budget; Start refuses a grid whose budget is more than the account's equity the
  other grids' budgets do not hold ("free").
- The hot path stays as fast as it is: a fill's counter order goes out without waiting on anything
  but one local database commit.
- A restart resumes every grid with no duplicate orders, as today.
- Costs scale with markets, not with grids: one stream and one book read per market.

## Non-goals

- Two grids on the same market. Phoenix nets a trader's position per market and the vault cancels a
  market's orders all at once, so two grids there cannot be told apart. It needs one Phoenix trader
  account per grid, which is what the product spec does.
- Several vaults in the page. The schema has an `account` table and every row is scoped to one, but
  the service still trades the one vault in `.env`.
- Authentication or remote access. The page stays on 127.0.0.1.
- New strategy modes (geometric spacing, long-only or short-only grids, trailing ranges).
- High availability. One process, one database, restart to recover.

## Anti-goals (a failure even if it "works")

- A counter order placed twice, or for a fill that didn't happen. Unchanged from the first design,
  and now it must also hold across grids: a fill on one market must never move another market's grid.
- One grid's trouble stopping the others. A halt on SOL leaves BTC running.
- A slower counter order. If the database commit on the hot path costs more than a few milliseconds,
  the design is wrong.
- Two processes trading the same vault.

## How it works today, and what the change touches

| Part | Today | Multi-grid |
|---|---|---|
| `Engine` (src/engine.ts) | "owns the one grid"; one queue | one `Engine` per grid (called `GridRunner` below), each with its own queue; a `GridManager` owns the set |
| Saved state | `data/grid.json`, rewritten whole after every change | Postgres; each step is one transaction of small row changes |
| Fill stream (src/stream.ts) | one subscription, one orderbook | one subscription, one named filter per market; the request is rewritten in place when a market is added or dropped |
| Book and position reads (src/book.ts) | per grid | one `MarketFeed` per market reads the book once for every grid on it; one account read per check holds every market's position |
| Send path (src/chain/send.ts) | one `HotPath` | unchanged: one per signer; fees are already remembered per set of accounts, so per market |
| `main.ts` | a global `symbol()`; `deps.place` takes no market | deps are built per grid and carry its market |
| API (src/server.ts) | `/api/start`, `/api/stop`, one grid in `/api/state` | grid ids in the routes; the state push carries a list |
| Page | one grid panel for the selected market | a grids list; the panel shows the selected market's grid, if it has one |
| Margin check (src/risk.ts) | the whole collateral behind the one grid | `src/margin.ts`, shared by the bot and the page: each grid has a budget; budgets must fit the account's equity |
| RPC meter (src/meter.ts) | a JSONL file | a table, with the market a call belongs to |

The pure grid maths (src/grid.ts) does not change: a grid is still one empty level, and the position
of its market still says where that level is. That is what makes this change mostly plumbing.

## Constraints

- **Cross margin.** All the vault's Phoenix collateral backs every position. A loss on one market
  reduces the margin of every grid, and a liquidation is of the account, not of a grid. Budgets
  (below) keep the grids from being started beyond the account's equity; they are the bot's bookkeeping,
  not a wall on Phoenix.
- **Compute.** One place order costs about 300k compute units through the vault program, so four per
  transaction. Starting three 20-level grids at once is 15 transactions; they are sent four at a time
  per grid.
- **Phoenix's risk engine may cancel orders** of every market at once when the account's margin is
  low. A grid whose orders are all gone while its position did not move halts at its next book check
  (re-placing them would only be cancelled again); its halt alert says that Phoenix cancels below the
  cancel margin when the guard found margin low just before. The account guard's `margin-low` alert
  (below) is the warning ahead of it.
- **One signer.** Every grid's transactions are signed by the same delegate key. Solana has no
  per-account nonce, so they are sent in parallel without ordering between them.

## Approaches

Three ways to hold the state and run the grids were considered.

**A. One process, a runner per grid, Postgres as the store (chosen).** Each grid is an in-memory
state machine (today's `Engine`, given an id) with its own queue. Every step writes its row changes
to Postgres in one transaction, then sends its chain transaction. Feeds are shared per market.
- For: the hot path adds one local commit and nothing else; the grid logic and its 250 tests carry
  over; the same shape serves the product's relayer.
- Against: memory and database must be kept in step by discipline (every state change goes through
  one function that does both).

**B. One process per grid, each with its own `grid.json`.** Run the existing service N times on N
ports.
- For: no code change.
- Against: N streams (N times the bandwidth), N book reads of the same market if two ever share one,
  N pages, no shared margin view, and two processes that both "cancel all" the same vault are one
  typo away from each other. It also does nothing for the product.

**C. Postgres as the only state: stateless workers that load a grid, apply an event and save it.**
- For: any worker can handle any grid; scaling out is adding workers.
- Against: a database round trip to load the grid before every counter order, and row locks instead
  of an in-memory queue. That puts the database in front of the one thing that must be fast. It is
  the right design at a scale this service is far from.

A is chosen. B is the stopgap it replaces; C is where A can go later, one grid at a time, if the
product ever needs more than one relayer process.

**Database access: `pg` and SQL files (chosen) over an ORM.** The schema is ten tables and the
queries are short. Numbered `.sql` migrations applied at startup and a thin typed module per entity
are less to learn and to debug than Prisma or Drizzle, and add one dependency. This is a builder's
call; nothing in the design depends on it.

## Design

### Pieces

```mermaid
flowchart LR
    subgraph page [Terminal]
      UI[Grids list, grid panel, chart]
    end
    subgraph svc [perps-grid process]
      API[HTTP + server-sent events]
      GM[GridManager]
      R1[GridRunner SOL]
      R2[GridRunner BTC]
      F1[MarketFeed SOL]
      F2[MarketFeed BTC]
      ST[Fill stream: one subscription]
      AR[Account reader]
      TX[Sender + HotPath]
      DBL[Store]
    end
    PG[(Postgres)]
    PH[Phoenix on Solana]
    UI <--> API --> GM
    GM --> R1 & R2
    ST -- fills, trades, blocks --> F1 & F2
    F1 --> R1
    F2 --> R2
    R1 & R2 --> TX --> PH
    F1 & F2 -- book read --> PH
    AR -- settled trader read --> PH
    AR --> F1 & F2
    R1 & R2 --> DBL --> PG
    PH -- gRPC --> ST
```

- **GridManager** owns the runners. It creates one at Start, loads them at startup, and is what the
  API talks to. It also holds the account-level checks: budgets at Start, and the account guard.
- **GridRunner** (in the code, one `Engine` per grid) is today's `Engine` for one grid id: the queue,
  the pending counter orders, the stop prices, the P&L. Its dependencies are built for its market, so
  nothing in it asks "which grid?".
- **MarketFeed** is everything per market: it receives the stream's fills and trades for that market
  and hands them to the market's runner; it runs the market's book checks (timer, reconnect, a failed
  order, an unexplained position) and reads the book once per check.
- **Account reader** does the settled trader read. One read returns every market's position and the
  collateral, so a check of three markets in the same second is one read, not three. It caches by
  slot: a read at slot S serves any request for "S or later".
- **Fill stream** is one gRPC subscription with one named transaction filter per market. A transaction
  is routed by the Phoenix orderbooks among its account keys: its fills and trades are delivered to a
  market only when it touches exactly one known orderbook and that market is followed. One that touches
  several is not applied from the stream; each followed market among them gets a book check about 2 s
  later (counted as `grpc:ambiguous`). Adding or dropping a market rewrites the subscription on the open
  connection, with no reconnect; a new market's filter takes effect a moment later, so its feed checks the
  book 2 s after it is added.
- **Sender** is unchanged.
- **Store** is the only code that talks to Postgres.

### One fill, end to end

1. The stream delivers a transaction that touches this market's orderbook and no other. The feed decodes
   the vault's maker fills from it (as today) and passes each to the market's runner.
2. The runner applies the fill to its in-memory grid (pure: `applyFill`).
3. One database transaction: update the `grid` row, swap the two `grid_order` rows, insert the fill. A
   repeat of a fill is refused before this, in memory, by the grid's applied seqs (the newest 1,000 stream
   fills' chain identities, rebuilt from the `fill` rows at startup); the unique `(grid_id, seq)` index
   makes a second insert do nothing.
4. The counter order is signed, its `order_tx` row is inserted as `sent` (if that insert fails, nothing is
   sent), and it is sent on the fast path. The runner takes its next fill. The event is written through a
   queue off the hot path.
5. When the send settles, `order_tx` is updated (through the same queue); the grid's `tx_slot` moves with
   its next save.

Step 3 before step 4 is the rule that keeps a restart safe (data model, rule 2). If the commit fails,
the fill is not applied and nothing is sent: the runner reloads its grid from the database and asks
for a book check, which finds the fill from the position.

### What is shared and what is per grid

| Shared by the account | Shared by a market | Per grid |
|---|---|---|
| the stream connection, the settled trader read, the collateral, the signer, the blockhash | the orderbook read, the trades list, the book-check timer, the priority fee | the state, the queue, the stop prices, the P&L, halts |

### Margin budgets and the account guard

A grid is started with an **investment**, as the page already asks for. Today it only sizes the
orders; from now on it is stored as the grid's `margin_budget_usd`.

All of it is `src/margin.ts`, one pure module the bot and the page both import.

- **Budget left** is what a grid would be worth if its budget were its own account: budget − fees +
  funding + the fills' quote + inventory × price (the budget plus the grid's total P&L).
- **Set aside** (`allocatedUsd`) is the budget left of every starting, running and halted grid, plus the
  initial margin of every position on a market with no such grid (`outsideMarginUsd`, at Phoenix's mark ÷ max
  leverage).
- **Equity** is the collateral plus Phoenix's own unrealised P&L of every position (each position's virtual
  quote + its lots at the price: the grid's price on a grid's market, Phoenix's mark elsewhere), from the
  settled account read.
- **Free** is equity − set aside. A grid's own trading moves its budget left and the equity by the same
  amount, so free does not move with it. While a position outside the grids cannot be priced, equity and free
  are not known: the page shows `--`, Start is refused and `over-allocated` is not raised.
- **At Start** (`startCheck`), before anything on the market is touched: the market's margin rules must be
  known; the worst side must fit Phoenix's top leverage tier; the budget must fit free (to the cent); the
  budget must cover the margin the grid needs (each side's worst case at the higher of the price and that
  side's average order price ÷ max leverage); the grid's budget liquidation prices (each side with every
  order filled, budget left = that position's maintenance margin at the market's maintenance fraction)
  must lie outside its range; and a stop price must lie inside them. While every grid stays inside its own
  budget liquidation prices, free ≥ 0 and any position outside the grids stays within the margin set aside
  for it, the account should be above maintenance, so Phoenix's real liquidation should be at or beyond those prices. This rests on the
  bot's reading of Phoenix's margin rules (unrealised profit counted in full, maintenance from Phoenix's
  published risk factors); `npm run check-margin` compares it with Phoenix's own figures, which are the ones
  that count.
- **The account guard** runs after every good account read, after each book check, and when a trade moves
  a grid's P&L by more than 1 % of its budget; it waits while any grid's book check or resume is in flight
  (up to 60 s). It raises alerts that clear by themselves: `over-allocated` (free below −1 cent),
  `margin-low` (equity below 1.25 × the estimated cancel margin, three quarters of the initial margin
  Phoenix reserves for the grids) and `grid-over-budget` (a grid's budget left below its inventory's
  maintenance margin, which is exactly its budget liquidation price). It does not stop anything by itself:
  which grid to stop is the operator's call, and each grid's own stop prices are the automatic control, a
  halted grid's included (except after a halt caused by the position changing outside the grid).
- A halt for "position changed outside the grid" stays per market. A liquidation shows up that way on
  every market it touched.

### API

| Route | Does |
|---|---|
| `GET /api/state` | the account's totals, its starting, running and halted grids (each with its P&L, margin, view and newest 100 fills), alerts, stream status |
| `GET /api/events` | the same state as server-sent events, pushed whole on every change |
| `GET /api/grids?status=live` | the starting, running and halted grids |
| `GET /api/grids?status=all&before=…` | every grid, newest first, 100 a page, as summaries |
| `POST /api/grids` | start one (the body is today's Start body plus `investment`, the budget) |
| `GET /api/grids/:id` | one grid in full |
| `GET /api/grids/:id/fills?before=…` | its fills, paged |
| `GET /api/grids/:id/events?before=…` | its log, paged |
| `GET /api/grids/:id/pnl` | its P&L snapshots, for the chart |
| `POST /api/grids/:id/stop` | stop it, with the close choice |
| `POST /api/close-position`, `/api/alerts/dismiss`, `/api/markets`, `/api/rpc-usage` | as today |

`/api/start` and `/api/stop` are removed, not kept as aliases: the page and the bot ship together.

The state push sends the full list while there are a handful of grids. It becomes per-grid changes
only if the list grows large enough to matter, which is the product's concern, not this one's.

### The page

- A **grids strip** above the chart: one chip per live grid (market, status, total P&L). Clicking one
  selects its market.
- The **grid panel** is unchanged in content. It shows the selected market's grid if it has one, and
  the setup form if it doesn't.
- The **market picker** marks the markets that have a grid.
- The **header** adds the account's totals: collateral, set aside, free and total P&L; clicking them opens
  the Account view, the bot's figures beside Phoenix's.
- A **history** view lists stopped grids with their final P&L.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ SOL-PERP 72.14  +1.2%  collateral $1,240 · set aside $700 · free $558 · P&L  │
├──────────────────────────────────────────────────────────────────────────────┤
│ [SOL running +$12.10] [BTC running +$7.85] [NVDA halted −$1.55]   History ›  │
├───────────────────────────────────────────────┬──────────────────────────────┤
│                                               │ Futures Grid        Neutral  │
│                 chart (SOL)                   │ SOLUSD Perp   Running        │
│                                               │ Total P&L        +$12.10     │
│                                               │  Grid profit     +$14.02     │
│                                               │  Fees             −$0.61     │
│                                               │  Funding          −$0.09     │
│                                               │  Floating P&L     −$1.22     │
│                                               │ [Grid levels]  [Stop]        │
└───────────────────────────────────────────────┴──────────────────────────────┘
```

### Configuration

`.env` gains `DATABASE_URL`. `config.json` keeps `dataDir` only for the import and gains `maxGrids`
(default 5, at most 20): the most grids that may be starting, running or halted at once.

## Order of work

Each phase ends with the service running and tested.

1. **Store.** Postgres, migrations, the `Store` module, the import from `grid.json` and
   `rpc-usage.jsonl`. Still one grid; the engine saves through the store. Proves the hot-path commit
   time and the restart behaviour before anything else changes.
2. **Runtime.** `GridRunner` from `Engine`, `GridManager`, `MarketFeed`, the account reader, the
   stream with one filter per market. Several grids run; the API still exposes them crudely.
3. **API and page.** The routes above, the grids strip, history.
4. **Budgets and the account guard.**

## What is left to the builder

- The shape of the `Store` module and how the engine tests get one (an in-memory implementation of
  the same interface is the obvious choice, so the 250 existing tests stay fast and need no database).
- How integration tests get a Postgres (a container, or a local instance with a throwaway schema).
- Whether a runner keeps its last N fills in memory for the state push or reads them from the store.
- Stagger of the book checks across markets.
- The exact safety factor of the account guard.

## To verify before building on it

- **Stream routing.** Settled: the fill events do not say which market they belong to, so a transaction
  touching two orderbooks is not applied from the stream at all; its markets get an early book check.
  Still to measure on the live account: how often that happens (`grpc:ambiguous` on the RPC page).
- **Rewriting the subscription in place** adds a market without dropping updates for the others. Built on
  it; a new filter takes effect a moment later, and an early book check covers that moment.
- **Commit time** of the fill transaction against a local Postgres: 2.3–2.8 ms at the median, 4.6–5.8 ms
  at p99 (`scripts/bench-save.ts`), with `synchronous_commit = off`.
- **Phoenix's margin rules.** `scripts/check-margin.ts` compares the bot's figures with Phoenix's own on
  the live account: after the cutover with one grid, again with two, and after any change on Phoenix.

## Calls made here that are yours to overturn

- One grid per market. Lifting it is the product's job, not this one's.
- The investment becomes a stored budget and Start is refused beyond what is free of the
  account's equity. Before this, nothing
  stops two grids from each assuming the whole account.
- The account guard alerts and does not stop anything.
- `pg` with SQL files, no ORM.
- The old `/api/start` and `/api/stop` routes are removed.

## What changed while building

Decisions taken during the build (the ledger in `.superpowers/sdd/2026-11-30-multi-grid/progress.md`) that
depart from this document or settle what it left open. The body above is corrected to match.

- **Equity is Phoenix's own bookkeeping, and free = equity − set aside.** The plan had set aside = budget +
  matched profit − fees + funding, and free = collateral − set aside, which assumed realised P&L lands in the
  collateral. Instead equity = collateral + each grid market's virtual quote + lots × price (and, since the
  final review, every other position's at Phoenix's mark: see below) (from the settled
  account read), set aside = the grids' budgets left, free = equity − set aside. A grid's trading moves both
  by the same amount, so free does not move with it. Start's funds check uses the same equity. To be
  confirmed on the live account by `scripts/check-margin.ts`.
- **A halted grid keeps its budget set aside until it is stopped** (the design treated halted grids as not
  held back). Its position is still in the equity, so releasing its budget would have let a new grid take
  money the halted grid's position still needs.
- **A grid with no live price** (before its first trade or check, a halted grid after a restart, a failed
  resume) is valued at its own empty level's price on both sides, so free is exact and the other figures
  approximate until a price arrives.
- **Stopped and halted grids have no resting orders in the margin maths**: their orders were cancelled.
- **Start checks the margin the grid needs at the higher of the price and each side's average order price**
  (`requiredMarginUsd`), and the page shows the same figure ("Margin needed"): what is shown is what is
  enforced. A budget fits free to the cent (`FUNDS_TOLERANCE_USD`), on the page as at Start.
- **The account guard's thresholds**: `margin-low` at equity below 1.25 × the estimated cancel margin;
  `over-allocated` at free below −1 cent; `grid-over-budget` compares budget left with the inventory's
  maintenance at the market's own maintenance fraction, so it turns on exactly at the budget liquidation
  price. The guard also runs after each book check, and waits while any grid's book check or resume is in
  flight (counted per grid, at most 60 s each) so it never compares a read with a grid that has not applied
  it yet.
- **Fills are applied from the stream only when a transaction touches exactly one known Phoenix
  orderbook** and that market is followed. Yellowstone's filter tags were not used for routing; the account
  keys decide. A transaction touching several gets each followed market an early book check and is counted
  as `grpc:ambiguous`. If cranks often touch several books, those fills are countered about 2 s late; the
  rate is to be checked after the cutover.
- **No `missed-while-live` for fills the stream left to the book check.** Fills a book check finds after
  the stream skipped a transaction on that grid's market (one touching more than one orderbook) since the
  grid's last look raise no `missed-while-live` alert; one `check` event says where they came from. The
  window is one look: a skipped transaction before the grid's previous look quiets nothing.
- **A halted grid's market stays on the stream**, for its price only (no feed, no book checks), so its P&L,
  budget left and liquidation prices stay current.
- **Nothing is sent while the lock is not held.** On losing the vault's lock the process tries to take it
  back every 2 s for 30 s (stopping at once if another process holds it), sends nothing meanwhile, and exits
  (code 1, orders left on the book) if it cannot.
- **`synchronous_commit = off`** on the store's connections. A commit is still atomic and survives a crash
  of the bot; an operating-system or Postgres crash can lose the last fraction of a second of commits, which
  leaves the database behind the chain, the case the book check already corrects. Measured commit time of a
  fill: 2.3–2.8 ms median, 4.6–5.8 ms p99.
- **Start is refused over a halted grid** on the same market ("clear the halted grid first"), so no halted
  row is left behind a newer grid.
- **Stop prices**: a failed stop-price attempt is not repeated for 30 s; meanwhile the grid's book checks do
  nothing (a check would halt on the empty book or place orders beyond the stop). The stop is remembered as
  owed, and after the 30 s a book check or a trade beyond the stop tries it again. A failed close after a
  stop price is tried up to three more times, 2 s apart, unless it may still land.
- **A start whose row is left `starting` with no engine** (its reply was lost) is halted and then stopped
  through an engine of its own, so the market is free; one that cannot be stopped stays as a halted grid.
- **Two rows stored live for one market at startup**: the starting or running one with the highest id (else
  the newest) is kept and the others are closed in the store without touching the chain, with a `duplicate-grid` alert.
- **A grid that cannot be loaded at startup** is listed with a `resume-failed` alert; Stop retries the load,
  and Close position cancels its orders and closes the position through an engine.
- **The account is read whether or not a grid runs**: at startup and every `bookCheckSeconds`. The page
  blocks Create on funds only while its figure is no older than two `bookCheckSeconds`; the bot checks again
  at Start either way.
- **The state push carries each grid's newest 100 fills and no applied seqs**; history list rows are
  summaries (`GET /api/grids/:id` has the rest). Each push entry may carry a note (`resuming`,
  `resume-failed`, `view-error`); an entry whose stored state cannot be shown is listed with its config and
  status only.
- **Funding** is read from Phoenix's funding history at most once a minute for the whole account, stored as
  one row per market and hour, and summed per grid since its start.
- **The import can be undone for a second cutover**: `npm run import-json -- --reset` counts, and
  `-- --reset --yes-delete` deletes, the vault's records (see `docs/cutover.md`).
- **Positions outside the grids count** (final review). A position on a market with no starting, running or
  halted grid (one kept after its grid stopped, or one opened by hand) was left out of equity and margin, so
  free grew by a stopped grid's budget left while its kept loss vanished, and a Start could take money the
  account did not have. Now its gain or loss at Phoenix's mark price is in the equity and its initial margin is
  set aside (and in the account's margins): free = equity − the grids' budgets left − that margin.
  Phoenix's public marks are read only while such a position exists, at most once every 30 s, off every grid's
  path; a Start waits at most 5 s for a read in flight, and values a position on its own market at its start
  mark. A position that cannot be priced makes equity and free unknown (null in the push), refuses Start and
  silences `over-allocated`. `check-margin` compares the account rows again.
- **A halted grid's stop prices apply** (final review). A halt (Phoenix cancelling the account's orders below
  its cancel margin, say) used to leave the stop prices unwatched in exactly the drawdown they were set for.
  After a book, order or startup halt, a trade beyond a stop closes the grid's part of the position at market
  (from a fresh read relative to its base position, with the running stop's retries; its orders cancelled
  first only when the halt's cancel had failed) and stores the grid stopped. Unlike a running grid's stop it is
  stored stopped only once the close went through, so a failed close leaves it halted and owed (tried again by a
  trade beyond the stop after 30 s, 150 s after a close that may still land). After a halt caused by the
  position changing outside the grid the bot closes nothing and raises one alert per stop side.
- **A halt whose cancel-all fails** (final review) is tried three more times, 2 s apart; still failing, its
  stored reason ends with `(its orders could NOT be cancelled: press Stop to cancel them)` and its alert says
  the orders may still be on the book.
- **The import's budget is the owner's** (final review): `npm run import-json -- --budget <usd>` is required for
  a running or halted grid, and Start's two budget rules (margin needed, liquidation price outside the range,
  `budgetProblem`) refuse a budget before anything is written. The earlier rule, twice the initial margin at
  the mark, left the rest of the vault free and the old grid's estimated liquidation a dollar outside its range.
- **A supervisor restarts the bot** (final review): `npm run supervise` starts it again after a crash, a lost
  lock (exit 1) or a database unreachable at startup (exit 3, which was 2), with a 5–60 s backoff; it stops on
  exit 0 (asked to stop) and 2 (configuration, vault access, another process on the vault). Without it a
  database outage that cost the lock left every grid's orders resting unmanaged.
