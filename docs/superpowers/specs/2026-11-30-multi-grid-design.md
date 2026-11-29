# Multi-grid: several grids at once, one per market, on Postgres

Date: 2026-11-30
Status: proposed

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
- One fill stream covering every market that has a running grid.
- State in Postgres instead of `grid.json` and `rpc-usage.jsonl`, with full history of fills,
  transactions sent, and events.
- Each grid has a margin budget; Start refuses a grid the remaining collateral can't carry.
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
| `Engine` (src/engine.ts) | "owns the one grid"; one queue | one `GridRunner` per grid, each with its own queue; a `GridManager` owns the set |
| Saved state | `data/grid.json`, rewritten whole after every change | Postgres; each step is one transaction of small row changes |
| Fill stream (src/stream.ts) | one subscription, one orderbook | one subscription, one named filter per market; the request is rewritten in place when a market is added or dropped |
| Book and position reads (src/book.ts) | per grid | one `MarketFeed` per market reads the book once for every grid on it; one account read per check holds every market's position |
| Send path (src/chain/send.ts) | one `HotPath` | unchanged: one per signer; fees are already remembered per set of accounts, so per market |
| `main.ts` | a global `symbol()`; `deps.place` takes no market | deps are built per grid and carry its market |
| API (src/server.ts) | `/api/start`, `/api/stop`, one grid in `/api/state` | grid ids in the routes; the state push carries a list |
| Page | one grid panel for the selected market | a grids list; the panel shows the selected market's grid, if it has one |
| Margin check (src/risk.ts) | the whole collateral behind the one grid | each grid has a budget; budgets must fit the collateral |
| RPC meter (src/meter.ts) | a JSONL file | a table, with the market a call belongs to |

The pure grid maths (src/grid.ts) does not change: a grid is still one empty level, and the position
of its market still says where that level is. That is what makes this change mostly plumbing.

## Constraints

- **Cross margin.** All the vault's Phoenix collateral backs every position. A loss on one market
  reduces the margin of every grid, and a liquidation is of the account, not of a grid. Budgets
  (below) keep the grids from being started beyond the collateral; they are the bot's bookkeeping,
  not a wall on Phoenix.
- **Compute.** One place order costs about 300k compute units through the vault program, so four per
  transaction. Starting three 20-level grids at once is 15 transactions; they are sent four at a time
  per grid.
- **Phoenix's risk engine may cancel orders** of every market at once when the account's margin is
  low. Each grid's book check re-places its own; the account guard (below) is what notices the cause.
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
- **GridRunner** is today's `Engine` for one grid id: the queue, the pending counter orders, the stop
  prices, the P&L. Its dependencies are built for its market, so nothing in it asks "which grid?".
- **MarketFeed** is everything per market: it receives the stream's fills and trades for that market
  and hands them to the market's runner; it runs the market's book checks (timer, reconnect, a failed
  order, an unexplained position) and reads the book once per check.
- **Account reader** does the settled trader read. One read returns every market's position and the
  collateral, so a check of three markets in the same second is one read, not three. It caches by
  slot: a read at slot S serves any request for "S or later".
- **Fill stream** is one gRPC subscription with one named transaction filter per market. Yellowstone
  tags every update with the filters it matched, which is how a transaction is routed to its market.
  Adding or dropping a market rewrites the subscription on the open connection (the same call the
  ping already makes), with no reconnect.
- **Sender** is unchanged.
- **Store** is the only code that talks to Postgres.

### One fill, end to end

1. The stream delivers a transaction tagged with the market's filter. The feed decodes the vault's
   maker fills from it (as today) and passes each to the market's runner.
2. The runner applies the fill to its in-memory grid (pure: `applyFill`).
3. One database transaction: insert the fill (its chain identity is unique per grid, so a repeat
   fails here and the fill is dropped), swap the two `grid_order` rows, update the `grid` row, insert
   the `order_tx` row for the counter order as `sent`, insert the event.
4. The counter order is sent on the fast path and the runner takes its next fill.
5. When the send settles, `order_tx` and `grid.tx_slot` are updated.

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

- **At Start**, the margin check (`startRisk`) runs against the budget instead of the whole
  collateral, and the sum of the budgets of the live grids plus the new one must not exceed the
  collateral. So each grid is checked as if it had only its own share, which is the conservative
  reading of a shared account.
- **The account guard** runs with every account read. If the account's equity falls below the sum of
  the live grids' maintenance requirements times a safety factor, it raises an alert naming the
  account, not a grid. It does not stop anything by itself: which grid to stop is the operator's
  call, and each grid's own stop prices are the automatic control.
- A halt for "position changed outside the grid" stays per market. A liquidation shows up that way on
  every market it touched.

### API

| Route | Does |
|---|---|
| `GET /api/state` and `GET /api/events` | the account, its live grids (each with its P&L and view), alerts, stream status |
| `GET /api/grids?status=…` | grids, newest first, including stopped ones |
| `POST /api/grids` | start one (the body is today's Start body plus `investment`) |
| `GET /api/grids/:id` | one grid with its levels |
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
- The **header** adds the account's totals: collateral, the sum of budgets, and total P&L.
- A **history** view lists stopped grids with their final P&L.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ SOL-PERP 72.14  +1.2%   collateral $1,240 · budgeted $700 · P&L +$18.40      │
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

`.env` gains `DATABASE_URL`. `config.json` loses `dataDir` (kept only for the import) and gains
`maxGrids` (default 5), a cap so a mistake can't start twenty.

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

- **Stream routing.** That a transaction touching two orderbooks (rare) is tagged with both filters
  and that each maker fill in it can be assigned to its market. If the fill event does not say which
  market it belongs to, a transaction matching two filters is not applied from the stream at all: the
  two markets get an early book check instead, which is always correct.
- **Rewriting the subscription in place** adds a market without dropping updates for the others.
- **Commit time** of the fill transaction against a local Postgres under the default settings.

## Calls made here that are yours to overturn

- One grid per market. Lifting it is the product's job, not this one's.
- The investment becomes a stored budget and Start is refused beyond the collateral. Today nothing
  stops two grids from each assuming the whole account.
- The account guard alerts and does not stop anything.
- `pg` with SQL files, no ORM.
- The old `/api/start` and `/api/stop` routes are removed.
