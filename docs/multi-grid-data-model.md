# Multi-grid data model (Postgres)

The data the multi-grid service keeps, entity by entity: what each one is, what is in it, who writes
it, who reads it and when. It replaces `data/grid.json` (one grid, rewritten whole on every change) and
`data/rpc-usage.jsonl`.

Design: [superpowers/specs/2026-11-30-multi-grid-design.md](superpowers/specs/2026-11-30-multi-grid-design.md).

## The rules the model follows

1. **The chain is the truth; the database is the bot's memory of it.** A grid's position and its
   resting orders live on Phoenix. The database holds what the bot believes and what it did. Every
   book check compares the two and corrects the database, never the other way round.
2. **Memory first, chain second.** A step is committed to the database before its transaction is
   sent. If the process dies between the two, the database says an order rests that doesn't: the next
   book check finds it missing and places it. The opposite order (send, then record) could place an
   order twice, which is the one failure the grid must never have.
3. **One writer.** Exactly one bot process trades an account. It takes a Postgres advisory lock on
   the account at startup and exits if it can't. Nothing is sent to the chain while the lock is not held;
   a process that loses it and cannot take it back within 30 s exits.
4. **Integers for what the chain counts in integers.** Prices are ticks and sizes are base lots
   (`bigint`), as Phoenix stores them. USD amounts derived from them are `numeric(24,8)`.
5. **History is kept.** Fills, sent transactions, events and funding are append-only. Nothing is
   capped at "the last 500".

## Entity diagram

```mermaid
erDiagram
    ACCOUNT ||--o{ GRID : "runs"
    MARKET ||--o{ GRID : "is traded by"
    GRID ||--o{ GRID_ORDER : "believes rest"
    GRID ||--o{ FILL : "was filled by"
    GRID ||--o{ ORDER_TX : "sent"
    GRID ||--o{ GRID_EVENT : "logged"
    GRID ||--o{ PNL_SNAPSHOT : "was worth"
    ACCOUNT ||--o{ ALERT : "must see"
    GRID |o--o{ ALERT : "raised"
    ACCOUNT ||--o{ FUNDING_PAYMENT : "paid or received"
    MARKET ||--o{ FUNDING_PAYMENT : "on"
    MARKET ||--o{ RPC_USAGE : "cost"

    ACCOUNT {
        bigint id PK
        text vault UK "the Hedgin vault"
        text trader "its Phoenix trader account"
        text signer "the delegate's public key"
        text label
        timestamptz created_at
    }
    MARKET {
        text symbol PK "SOL, BTC, ..."
        int asset_id
        text orderbook "the market's account"
        bigint tick_size
        int base_lots_decimals
        numeric maker_fee
        numeric taker_fee
        int max_leverage
        numeric maintenance_fraction
        bigint tier_max_lots "largest position the top leverage applies to"
        boolean active
        timestamptz refreshed_at
    }
    GRID {
        bigint id PK
        bigint account_id FK
        text symbol FK
        text status "starting, running, stopped, halted"
        numeric lower_usd
        numeric upper_usd
        int levels
        numeric usd_per_order
        numeric stop_below_usd "null = none"
        numeric stop_above_usd "null = none"
        numeric margin_budget_usd "its budget, set aside while live or halted"
        bigint tick_size "frozen at start"
        int base_lots_decimals "frozen at start"
        numeric maker_fee "frozen at start"
        numeric taker_fee "frozen at start"
        int max_leverage "frozen at start"
        numeric maintenance_fraction "frozen at start"
        bigint_array level_ticks "levels + 1 prices, ascending"
        bigint size_lots
        int e0 "empty level at start"
        int e "empty level now"
        bigint base_position_lots "position before the grid"
        int trader_id "our id on this book"
        int round_trips
        numeric spread_usd
        numeric cash_usd
        numeric fees_usd
        numeric funding_usd
        boolean closed "inventory closed at stop"
        text halt_kind "position, order, book, startup"
        bigint halt_position_lots "position the halting check read"
        text halt_reason
        text stopped_by "user, stop-below, stop-above"
        bigint checked_slot
        bigint tx_slot
        bigint fill_slot "last stream fill applied"
        timestamptz last_look_at
        timestamptz started_at
        timestamptz stopped_at
    }
    GRID_ORDER {
        bigint grid_id PK, FK
        int level PK
        text side "buy or sell"
        bigint price_ticks "differs from the level when it slid"
        bigint remaining_lots
        boolean is_counter "placed against a fill"
        timestamptz placed_at
    }
    FILL {
        bigint id PK
        bigint grid_id FK
        text seq UK "signature:event index, unique per grid"
        text signature
        bigint slot
        text side
        numeric price_ticks "an average for a close"
        bigint lots
        text via "stream, book, stop, close"
        text counter_side
        bigint counter_price_ticks
        numeric quote_usd "signed: + sell, - buy"
        numeric fee_usd
        bigint position_after_lots
        timestamptz found_since "book and stop fills only"
        timestamptz at
    }
    ORDER_TX {
        bigint id PK
        bigint grid_id FK
        text kind "place, cancel, close"
        text signature UK
        text status "sent, confirmed, failed, unknown"
        int_array levels "the levels a place carried"
        boolean fast "sent without simulating"
        int compute_units
        bigint micro_lamports
        bigint slot
        text error
        timestamptz sent_at
        timestamptz settled_at
    }
    GRID_EVENT {
        bigint id PK
        bigint grid_id FK
        text kind "start, fill, check, halt, stop, close, error"
        text message
        timestamptz at
    }
    PNL_SNAPSHOT {
        bigint grid_id PK, FK
        timestamptz at PK
        numeric mark_ticks
        bigint position_lots
        numeric matched_usd
        numeric fees_usd
        numeric funding_usd
        numeric floating_usd
        numeric total_usd
    }
    ALERT {
        bigint id PK
        bigint account_id FK
        bigint grid_id FK "null for an account alert"
        text kind
        text message
        timestamptz at
        timestamptz dismissed_at
    }
    FUNDING_PAYMENT {
        bigint account_id PK, FK
        text symbol PK, FK
        timestamptz at PK "the funding hour"
        numeric payment_usd "- paid, + received"
        numeric rate_pct
        numeric position_size
    }
    RPC_USAGE {
        timestamptz minute PK
        text symbol PK "empty for shared calls"
        text dimension PK "kind or purpose"
        text key PK "method or purpose name"
        bigint calls
        bigint bytes
        bigint billable_calls
    }
```

## The entities

### `account`

A vault the bot trades and the key it signs with. There is one row per vault the bot has traded (a
process trades the one in `.env`); the table exists so the schema does not have to change when there
are several (and so that every other row says whose it is).

| Column | Meaning |
|---|---|
| `vault` | the Hedgin vault's address (unique) |
| `trader` | the vault's Phoenix trader account, derived from the vault |
| `signer` | the delegate's **public** key. The private key stays in the environment and is never stored |
| `label` | a name for the page |

- **Written** at startup: the row for `VAULT_ADDRESS` is created if missing (its trader and signer kept current).
- **Read** at startup, and by every query that scopes to an account.
- The process holds `pg_advisory_lock(account.id)` for as long as it runs (rule 3).

### `market`

Phoenix's settings for a market, as last read from its API. A cache, not a source of truth for a
running grid: a grid copies the six fields it calculates with into its own row when it starts, so a
change on Phoenix never silently changes a running grid's maths.

- `tier_max_lots` is `leverageTiers[0].maxSizeBaseLots`: the largest position the top leverage
  (`max_leverage`) applies to. Start refuses a grid whose worst side is larger.
- **Written** at startup and once an hour from `GET /v1/view/exchange/markets` (upsert by `symbol`).
- **Read** by the market picker, by Start (to build the grid and check margin), and by the feed to
  know which orderbook account to subscribe to.

### `grid`

One run of the strategy on one market, from Start to its end. A stopped grid stays as a record; a new
Start on the same market is a new row. This is today's `GridState` minus its three lists.

| Group | Columns | Notes |
|---|---|---|
| What the user set | `lower_usd`, `upper_usd`, `levels`, `usd_per_order`, `stop_below_usd`, `stop_above_usd`, `margin_budget_usd` | never change after Start |
| Frozen market | `tick_size`, `base_lots_decimals`, `maker_fee`, `taker_fee`, `max_leverage`, `maintenance_fraction` | copied from `market` at Start; the last two are the margin rules the budget is checked with |
| Layout | `level_ticks`, `size_lots`, `e0` | computed once by `buildGrid` |
| Where it is | `e`, `status`, `trader_id`, `base_position_lots` | `e` moves with every full fill |
| Money | `round_trips`, `spread_usd`, `cash_usd`, `fees_usd`, `funding_usd`, `closed` | the P&L inputs; total = spread − fees + funding + floating |
| Why it ended | `halt_kind`, `halt_reason`, `halt_position_lots`, `stopped_by`, `stopped_at` | `halt_position_lots` (migration 002): the position a book, order or startup halt read; a halted grid's stop closes it less the base, and nothing when the position is no longer it. Null before migration 002 or when not read: the position the grid expects stands in |
| Sync marks | `checked_slot`, `tx_slot`, `fill_slot`, `last_look_at` | before the multi-grid version these lived in memory and were lost on restart. `fill_slot` is the slot of the last stream fill applied (0 before any) |

- **One live grid per account and market**: a unique index on `(account_id, symbol)` where `status`
  is `starting` or `running`. Phoenix nets positions per market and the vault can only cancel all of a
  market's orders at once, so two grids on one market cannot be told apart.
- **Written** by the grid's runner inside the same transaction as the rows that explain the change (a
  fill and its counter order, a book check's corrections, a stop).
- A halted grid is not in that index, but the bot refuses a Start on a market whose grid is halted
  ("clear the halted grid first"), so a market never has a halted row behind a newer grid.
- **Read** at startup (every `starting`/`running`/`halted` grid is loaded), by the page (the history list
  reads the `grid` rows alone, as summaries; the detail reads everything). Start's margin check does not
  read the table: it uses the grids in memory (see [The margin figures](#the-margin-figures)).

`status` moves like this:

```mermaid
stateDiagram-v2
    [*] --> starting: Start accepted, row inserted
    starting --> running: orders placed, trader id known
    starting --> halted: orders placed but not found, or the process died mid-start
    running --> halted: position, order or book the grid cannot explain
    running --> stopped: the user's Stop, or a stop price
    halted --> stopped: the user clears it
    stopped --> [*]
```

`starting` is new. Today a grid that is mid-Start is a `running` grid with no trader id; giving it its
own status makes "the process died during Start" a state the database can show.

### `grid_order`

The orders the bot believes rest on the book for a grid: one row per level, except the empty level.
Today's `resting` map.

- `price_ticks` can differ from the level's price: a post-only order that would cross slides to the
  best price that doesn't.
- `is_counter` marks an order placed against a fill. When it fills, a round trip is complete.
- **Written** on every fill (the filled level's row is deleted, the counter level's row inserted), on
  a partial fill (`remaining_lots` reduced), and by a book check (rows rewritten to match the book).
  All rows of a grid are deleted when it stops or halts, since cancel-all removed the orders.
- **Read** at startup to rebuild the runner's state, by the page's Grid levels view, and by the chart.

### `fill`

Every fill of every grid, for good. Today's `fills` (capped at 500) and `appliedSeqs` (capped at
1,000) in one table.

- `seq` is the fill's identity on chain: transaction signature and event index. A fill is refused
  twice in memory, before anything is written, by the grid's applied seqs: the `seq`s of its newest 1,000
  stream fills, rebuilt from these rows at startup. The unique index on `(grid_id, seq)` makes a second
  insert of the same fill do nothing. Fills found by a check have no chain identity and get a generated
  `seq` (`book:<time>:<level>`).
- `slot` and `position_after_lots` are in the schema but not written yet (null).
- `via` says how the bot learned of it: `stream` (the fill stream), `book` (a book check found the
  level filled), `stop` (it landed as the grid stopped), `close` (the market order that closed the
  position).
- `quote_usd` and `fee_usd` are what the grid's `cash_usd` and `fees_usd` are sums of, so the totals
  on `grid` can always be re-derived and checked.
- **Written** in the transaction that applies the fill.
- **Read** by the page's fills list and chart markers (newest first, paged), and by reports.

### `order_tx`

Every transaction the bot sends for a grid, and what became of it. New: today a sent transaction
exists only in the log.

- A row is inserted with `status = 'sent'` **before** the bytes go out, and updated when the
  transaction confirms, fails, or its status can't be read (`unknown`, today's `mayLand`).
- **Why it exists.** Three uses: on restart, rows still `sent` or `unknown` are looked up on chain
  before the first book check, so the check knows which orders may yet land; the page can show what a
  halt or a failed close actually sent; and `compute_units` / `micro_lamports` / `fast` give the real
  cost and speed of the hot path.
- **Read** at startup, by the grid detail view, and by cost reports.

### `grid_event`

The grid's log: today's 200 lines in memory plus `service.log`. One row per thing worth telling the
operator (a start, a fill and its counter order, a check's findings, a halt and its reason).

- **Written** wherever the engine logs today. **Read** by the page's activity list (paged) and when
  working out what happened after the fact.

### `pnl_snapshot`

A grid's P&L at a moment, one row per book check (every 5 minutes) and one at stop. It is the only
derived table: everything in it can be recomputed from `grid`, `fill` and a price.

- **Why it exists.** A P&L curve over time needs the price at each moment, which the bot does not
  otherwise keep.
- **Written** after each book check and when a grid stops, through a queue off the grid's path. **Read**
  by the page's P&L chart (`GET /api/grids/:id/pnl`, the newest 1,000).

### `alert`

What the page shows in red until someone dismisses it. `kind` is one of `stop-triggered`,
`close-failed`, `close-unconfirmed`, `missed-while-live` and `duplicate-grid`. Before the multi-grid
version these lived in memory and were lost on restart.

- Conditions that clear by themselves are worked out from the current state and are not rows: `halt`,
  `resume-failed`, `stream-down` (down for two minutes while a grid runs) and the account guard's
  `over-allocated`, `margin-low` and `grid-over-budget`.
- An alert the store could not take is still shown until it is dismissed or the process restarts.
- Fills a book check finds after the stream skipped a transaction on that grid's market (one touching more
  than one orderbook) since the grid's last look raise no `missed-while-live`; one `check` event is written
  to `grid_event` instead. The window is one look.
- **Written** when the event happens; `dismissed_at` set by the page. **Read** on every state push
  (`dismissed_at is null`).

### `funding_payment`

Phoenix's funding events for the account, one per market per hour, copied from its funding history.

- Keyed by `(account_id, symbol, at)`, so re-reading the same page of history changes nothing.
- A grid's `funding_usd` is the sum of this table for its market since `started_at`. Funding is paid on
  the whole position of a market, so with one grid per market it is the grid's, including the funding of a
  position held on that market before the grid started.
- **Written** when a grid's book check asks for its funding, at most once a minute for the whole account:
  Phoenix's history from an hour before the newest stored row (from the oldest grid's start when there is
  none), for the markets in `market`; a row already stored is left as it is. **Read** to refresh
  `grid.funding_usd`.

### `rpc_usage`

Calls and bytes by minute, replacing `rpc-usage.jsonl`. `dimension` is `kind` (a JSON-RPC method or a
gRPC message type) or `purpose` (book-check, place-order, …); `symbol` attributes a row to a market
(empty for calls no market owns, such as the vault read), so the page can say what each grid costs.

- **Written** once a minute (the finished minute's counters, upserted). **Read** by the RPC usage
  page and the header's monthly projection.

## How the entities are used

### A fill and its counter order

One database transaction, then one chain transaction. The commit is on the hot path, so the database
must be on the same host or network; it is a single small transaction (2.3–2.8 ms at the median on a local
Postgres, with `synchronous_commit = off`: a commit survives a crash of the bot, and an operating-system or
Postgres crash can lose the last fraction of a second, which the next book check corrects from the chain).
If the `order_tx` insert fails, nothing is sent.

```mermaid
sequenceDiagram
    participant S as Fill stream
    participant R as Grid runner
    participant DB as Postgres
    participant C as Phoenix
    S->>R: fill (signature, event, side, price, lots, position after)
    Note over R: a seq among its applied seqs is dropped here
    R->>DB: BEGIN
    R->>DB: UPDATE grid (e, cash, fees, round trips, spread)
    R->>DB: DELETE grid_order (filled level), INSERT grid_order (counter level)
    R->>DB: INSERT fill (unique seq)
    R->>DB: COMMIT
    R->>DB: INSERT order_tx (place, status sent), after signing
    R->>C: send the counter order (fast path, no RPC call first)
    Note over R: the runner takes the next fill at once
    R-->>DB: INSERT grid_event (queued)
    C-->>R: confirmed or failed
    R-->>DB: UPDATE order_tx (status, slot) (queued)
```

### A book check

```mermaid
sequenceDiagram
    participant T as Timer (5 min, or a reconnect, or a failed order)
    participant F as Market feed
    participant R as Grid runner
    participant DB as Postgres
    participant C as Phoenix
    T->>F: check this market
    F->>C: read the orderbook once (1.6 MB)
    F->>C: read the account's settled trader once
    F->>R: this grid's orders, its market's position
    R->>R: reconcile (the position is the truth)
    R->>DB: BEGIN, UPDATE grid, rewrite grid_order, INSERT fill (via book) for missed levels, COMMIT
    R->>C: place the missing orders, four per transaction
    R-->>DB: INSERT pnl_snapshot (queued)
```

The trader read is per account, not per grid: one read holds every market's position.

### Startup

1. Connect, migrate, ensure the `account` row, take its advisory lock; exit (code 2) if another process
   holds it.
2. Refresh `market`, and read the account once (the collateral and every position).
3. Look up every `order_tx` still `sent` or `unknown` and settle it.
4. Load every grid whose status is `starting`, `running` or `halted`. Of two live rows on one market, the
   starting or running one with the highest id is kept and the others are stored as stopped without
   touching the chain (a `duplicate-grid` alert). A `starting` grid is halted and its orders cancelled (the
   process died mid-Start). Each running grid runs a book check; a grid that cannot be loaded is listed with
   a `resume-failed` alert.
5. Subscribe the stream to the orderbooks of the starting and running grids, and of the halted ones for
   their price only.

### Start and Stop

- **Start** is checked first, against the grids in memory and a fresh account read (nothing is written
  for a refused Start). It cancels anything left on the market, inserts the `grid` row as `starting` (the
  unique index refuses a second live grid on the market) with its `grid_order` rows, commits, then sends
  the placements, each transaction's `order_tx` row inserted just before it goes out. When the placements
  confirm and the trader id is known, the row becomes `running`.
- **Stop** waits for sends on their way, cancels all, reads the position once to book fills that
  landed in that moment (`via = 'stop'`), deletes the `grid_order` rows, sets `stopped`, and closes
  the position if asked (`via = 'close'`).

## The margin figures

None of the margin figures is stored; `src/margin.ts` works them out from the rows above, the grids in
memory and the newest account read (collateral and each market's position with its virtual quote, read
from the chain, never from the database).

- A grid's **budget left** = `margin_budget_usd` − `fees_usd` + `funding_usd` + `cash_usd` + its inventory
  (worked out from `e`, `e0` and `size_lots`, less `base_position_lots`; 0 once `closed`) × the grid's
  price.
- **Set aside** = Σ budget left over the account's `starting`, `running` and `halted` grids. A halted
  grid keeps its budget set aside until it is stopped.
- **Equity** = the collateral + Σ over the grids' markets of the position's virtual quote + its lots ×
  price (Phoenix's own unrealised P&L). A market with no grid is not counted.
- **Free** = equity − set aside. Start refuses a budget more than free (to the cent).
- The **initial margin Phoenix reserves** for a grid uses `max_leverage` and its `grid_order` rows; the
  **budget liquidation prices** use `maintenance_fraction`. Both are the grid's frozen copies, not
  `market`'s. A halted or stopped grid has no `grid_order` rows, so only its inventory counts.

## Indexes and sizes

| Index | For |
|---|---|
| `grid (account_id, symbol)` unique where status in (`starting`, `running`) | one live grid per market |
| `grid (account_id, status)` | startup load, the page's list |
| `fill (grid_id, seq)` unique | applying each fill once |
| `fill (grid_id, at desc)` | the fills list, paged |
| `order_tx (status)` where status in (`sent`, `unknown`) | startup settle |
| `grid_event (grid_id, at desc)` | the activity list |
| `alert (account_id)` where `dismissed_at is null` | every state push |

A busy grid fills a few hundred times a day. At 500 fills a day across all grids, a year is under
200,000 `fill` rows and about as many `order_tx` and `grid_event` rows; `rpc_usage` adds about 20 rows
a minute at most. Nothing needs partitioning or pruning at this size.

## Moving from the files

A one-off import, run once with the bot stopped (its orders stay on the book):

| From | To |
|---|---|
| `grid.json` (the grid) | one `grid` row |
| `grid.json` → `resting` | `grid_order` rows |
| `grid.json` → `fills` | `fill` rows: a stream fill whose signature matches exactly one of the file's `appliedSeqs` gets that as its `seq` (its chain identity, so a replay of it is refused); any other a generated one |
| `grid.json` → `appliedSeqs` | no rows of their own: they supply the imported fills' `seq`s above, and at startup the grid's applied seqs are rebuilt from its stream `fill` rows |
| `rpc-usage.jsonl` | `rpc_usage` rows |
| alerts and log lines in memory | not moved: the previous version lost them on any restart |

An imported grid's `cash_usd` and `fees_usd` are carried over as totals: they cannot be re-derived from
its imported `fill` rows, because the file keeps only its last 500 fills. A running or halted grid gets the
margin budget the owner gives with `--budget <usd>`, refused (nothing written) when it is below the margin the grid
needs or puts its estimated liquidation price inside its range: Start's own rules. The import prints the largest
sensible budget, the account's equity − the grid's net P&L so far (Free is then $0), and stores the market's
funding since the grid started, both read from Phoenix's public API.

The bot then starts against the database, loads the grid with the status it was imported with, and its
first book check confirms the import against the chain. `import-json --reset` (a dry count) and
`--reset --yes-delete` delete the account's rows again for a cutover after a rollback; see
[cutover.md](cutover.md).
