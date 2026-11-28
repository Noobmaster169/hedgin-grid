# perps-grid: a minimal futures grid bot on Phoenix, traded from a Hedgin vault

Date: 2026-11-27. Status: design, awaiting approval.

## Intent

The smallest working futures grid bot on Phoenix perps. A user sets up a grid in a web page and
presses Start. The backend places post-only limit orders across a price range, watches for its own
fills, and on each fill places the opposite order one level away (buy at $99 fills → sell at $100;
sell at $100 fills → buy at $99). The profit is the spread between levels, collected each time price
oscillates through them. CEXs offer this as "futures grid trading"; this proves it works on Phoenix.

**The bar is "it works", kept simple.** Every feature beyond the loop above is out unless the loop
needs it to be correct.

## Goals

- One grid, on one market, traded from one Hedgin vault as its delegate, started and stopped from a
  web page.
- Fill → counter order within about one slot of the fill being confirmed.
- Runs for days unattended without missing a fill or placing a counter order twice.
- Cheap data: around $8/month of Triton bandwidth on the busiest market (SOL), pennies on quiet ones.

## Non-goals

- Several grids or several markets at once.
- Take-profit, stop-loss, trailing, auto range shifting, geometric spacing, long-only or short-only
  grid modes.
- Margin management. The vault's Phoenix collateral is topped up with delta-neutral's
  `margin add`. The page only shows collateral and position.
- Closing the position when the grid stops. Stop cancels the grid's orders and leaves the
  position as it is.
- PnL accounting beyond a count of completed round trips and the sum of their spread.
- Authentication or multi-user access. The page is served on 127.0.0.1 only, like delta-neutral's dashboard.

## Anti-goals (a failure even if it "works")

- Placing a counter order for a fill that didn't happen, or twice for one fill. That leaves an
  unintended position.
- Data costs in the hundreds of dollars a month, for example from subscribing to the 1.18 MB orderbook account.
- Depending on Phoenix's HTTP/WS API for the live loop. Its latency is the reason for this design.
  A one-off lookup at startup is fine.

## Constraints

- **Trades through the Hedgin vault program** (`r2ahBQ6gbPCJ9FxBymYcXuwXi8NmenRry7SE7QR7FAt`) as the
  vault's delegate, exactly as `../delta-neutral` does: `phoenixPlaceLimitOrder`,
  `phoenixCancelOrders`. The vault's Phoenix trader is `PDA(["trader", vault, [0,0]])` under the
  Phoenix program.
- **Don't run it on a vault and market that delta-neutral also trades.** delta-neutral's cancel removes
  every order the vault has on the market, and the grid's cancel does the same.
- **RPC provider: Triton.** HTTPS RPC for reads and sends, and Dragon's Mouth (Yellowstone gRPC)
  for the fill stream. Pricing: $10/M calls + $0.08/GB, streams $0.08/GB only.
- Node ≥ 22, TypeScript, ESM, vitest. Same stack and conventions as delta-neutral.

## Measured facts this design rests on (mainnet, 2026-11-27)

| Market | Orderbook account | Book updates | Transactions on the book |
|---|---|---|---|
| SOL | 1,185,216 bytes | ~2.2 slots/s | ~3.1 tx/s |
| BTC | 1,185,216 bytes | ~1.5 slots/s | ~2.1 tx/s |
| ETH, SPY | 1,185,216 bytes | ~0.03/s | ~0.03 tx/s |

A Phoenix trade transaction is about 5 KB as RPC JSON.

- The vault's trader account is **not** current while the trader is active. Phoenix writes fills into
  it only on settle (see delta-neutral's `readSettledTrader`), so it can't be used to detect fills.
- Every fill is emitted as a `TradeEvent { slot, timestamp, tradeSequenceNumber, makerFill { price
  (ticks), quantity (signed base lots) }, maker (trader address) }`. The decoder is
  `getTradeEventDecoder` in `@ellipsis-labs/rise`.
- `decodeOrderbook` (rise) gives every resting order with `traderPositionId.traderId` (a u32 index,
  not an address), `numBaseLotsRemaining`, and its order id (price in ticks + sequence number).

## Approaches considered

**How fills are detected** (all priced on SOL, Triton rates):

| Approach | ≈ $/month | Delay | Verdict |
|---|---|---|---|
| `accountSubscribe` on the orderbook | ~$720 | ~1 slot | rejected: 1.18 MB per update |
| Poll `getAccountInfo(orderbook)` every 1 s / 5 s | ~$330 / ~$70 | ~1 s / ~2.5 s | rejected, but kept as the fallback |
| Phoenix API (trader view / trader-state WS) | free | seconds | rejected: the latency is why we're on RPC |
| `logsSubscribe(mentions: trader)` | cheap | – | rejected: the taker's transaction likely never touches the maker's trader account |
| **Dragon's Mouth tx stream, filtered to the orderbook, + full book check every 60 s** | **~$2.50 + ~$5.50** | **under 1 slot** | **chosen** |

**Chosen and why.** The stream delivers only what happened: ~4 KB per transaction against
1.18 MB per book read. Each fill event names its maker, so fills are exact (partial fills included,
and a cancel can't pass for a fill). Streams can drop. A full book read at startup, after every stream
reconnect and every 60 s compares the grid with the book and repairs anything missed. That bounds a
missed fill at one minute for about $5/month. The user approved this approach.

**Where the code lives:** a standalone project in `perps-grid/` that copies the modules it needs from
delta-neutral, rather than a new command inside it. delta-neutral is a run-once CLI with no loop;
the grid is a long-running service. My call.

## The design

### Grid model (my calls, standard CEX "neutral" grid)

- Inputs: `symbol`, `lower`, `upper`, `levels` (number of grid intervals N ≥ 2), `usdPerOrder`.
- Level prices: `p_k = lower + k·(upper − lower)/N` for k = 0..N (arithmetic), each rounded to the
  market's tick. If two levels round to the same tick, Start is rejected.
- **Order size is the same for every order**: `usdPerOrder / mark at start`, floored to base lots.
  A fixed size means every buy and its counter sell are the same size, so a round trip is flat.
  Rejected if it's below one base lot.
- **At start**: the level nearest the mark stays empty. Every level below it gets a buy and every
  level above it gets a sell, so N orders in all. Starting flat, the sells above open a short and the
  buys below open a long as they fill. That's the neutral grid.
- **The whole grid state is one number: `e`, the index of the empty level.** The orders that should be
  resting are always buys at every level below `e` and sells at every level above it. With `e0` = the
  empty level at Start and `size` = the order size, a pure grid always satisfies
  **position = size × (e0 − e)**. This is the invariant everything below relies on.
- **On a fill** (from the stream):
  - When a buy at level k is fully filled (k = e−1), `e` becomes k and a sell is placed at k+1.
  - When a sell at level k is fully filled (k = e+1), `e` becomes k and a buy is placed at k−1.
  - A partial fill only reduces the level's remaining size. Nothing is placed until it's fully filled.
  - Fills are applied in `tradeSequenceNumber` order.
- **Counter orders use `slide: true`** (my call; delta-neutral uses `false`). Post-only only fails when
  price has already moved through the level, for example a counter sell at k+1 when the best bid is
  already ≥ k+1. With slide, Phoenix rests the order at the best price that doesn't cross instead. For us
  that price is *better* than the level: a sell slides above the level, a buy below. So a counter order
  never fails post-only, there is never a "pending" level, and the layout always matches `e`. The engine
  stores each level's actual resting price and matches fills to it.
- Price outside the range: orders on that side are all filled, so the grid simply sits there. Nothing
  special is done.
- Round-trip profit = (level spacing × size) − fees, counted each time a counter order fills.
  Shown on the page.

### Components

```
web/                  one static page: form, Start/Stop, levels table, fill log
src/server.ts         127.0.0.1 HTTP: GET /api/state, POST /api/start, POST /api/stop, static files
src/grid.ts           PURE: build levels, the initial orders, applyFill(), reconcile(book) → actions
src/engine.ts         the one loop: owns grid state, serializes every action, persists state
src/stream.ts         Dragon's Mouth subscription → our TradeEvents
src/book.ts           getAccountInfo(orderbook) → decodeOrderbook → our resting orders
src/meter.ts          counts every RPC call and gRPC byte, by kind and purpose; flushes data/rpc-usage.jsonl
web/rpc.html          the RPC usage page
src/orders.ts         place limit (post-only) / cancel all via the vault program; copied from delta-neutral
src/chain/, src/vault/, src/ix/, src/venues/phoenix/   copied from delta-neutral as needed
data/grid.json        current grid config + level states, rewritten after every change
```

### Data flow

```
Page ──POST /start──▶ engine: validate → build grid → place N orders → save grid.json
                                   ▲
Triton gRPC tx stream ──TradeEvent(maker = our trader)──┤ applyFill → place counter order → save
Every 60 s / on reconnect / on startup: read book + settled position ┘ reconcile → repair or halt → save
Page ──POST /stop──▶ engine: cancel all on the market → grid stopped → save
```

**Everything goes through one serialized queue in `engine.ts`**: stream fills, the book check, start
and stop. No two actions ever run at once. This is how a fill seen by both the stream and the book
check gets one counter order, not two.

### The fill stream (`src/stream.ts`)

- Client: `@triton-one/yellowstone-grpc`, with Triton endpoint and `x-token`.
- Subscription: `transactions: { grid: { accountInclude: [orderbook], vote: false, failed: false } }`
  at `commitment: CONFIRMED`. `confirmed`, not `processed`: a rolled-back slot must not trigger a counter order.
- From each transaction, decode Phoenix's fill events from its inner instructions. Keep those where
  `maker` = our trader address. Hand `{ priceTicks, baseLots, tradeSequenceNumber, slot }` to the engine.
- Ignore duplicates by `tradeSequenceNumber`. The engine keeps a set of the ones already applied.
- Reconnect with backoff, and trigger a book check after every reconnect.
- **Must be proven first:** exactly how a `TradeEvent` is packaged inside the transaction (instruction
  discriminator or event tag, which inner instruction). Prove it against a real mainnet SOL transaction.

### The book check (`src/book.ts`, `grid.reconcile`)

- `getAccountInfo(orderbook, base64)` → `decodeOrderbook` → keep orders whose `traderId` is our trader's id.
- **Our trader id**: look it up once at startup. Possible sources are Phoenix's API, where speed
  doesn't matter, or the order the first Start places. Cache it in `grid.json`. **Must be proven
  first.**
- **A missing order is never taken as proof of a fill.** Phoenix can also remove orders without a fill
  (risk-engine cancel, liquidation, ADL), and a stale trader id would make every order look missing.
  **The settled position is the truth.** Each book check also reads the position with delta-neutral's
  `readSettledTrader`, a simulation that returns a small account at the cost of one call.
- Reconcile:
  1. `e* = e0 − trunc(position / size)`, truncated toward zero so a partial fill doesn't move it.
  2. If `e*` is outside 0..N, or the position isn't within one order of `size × (e0 − e*)`, **halt**.
     The position changed outside the grid, through liquidation, ADL or a manual trade.
  3. If `e* ≠ e`, the stream missed fills: set `e = e*`. This also settles the case where both sides
     filled during an outage, because only the net position matters.
  4. Compare the layout for `e` with our orders on the book:
     - Place any order that's missing. This repairs risk-engine cancels too: the position didn't move,
       so the order is simply put back.
     - An order on the book that the layout doesn't want → **halt**. The grid never cancels single
       orders, which keeps it simple.
  5. **Sanity stop:** if the layout expects orders but the book shows **none** of ours while the
     position hasn't moved, **halt**. That's the signature of a wrong trader id, and re-placing would
     double every order.
- **Halt** = cancel all on the market, mark the grid stopped with the reason, and show the reason in red
  on the page. The position is left as it is. It's my call to stop and ask rather than guess.
- Cost: ~1.57 MB per book read (base64). At 60 s that's ≈ 70 GB/month ≈ $5.50, and the position read is
  negligible. Startup and reconnects add a little.

### Placing and cancelling (`src/orders.ts`)

- Limit orders as delta-neutral's `toOrderParams`, but with `slide: true`: post-only, `reduceOnly: false`,
  `selfTradeBehavior: cancelProvide`. Start's initial orders slide too.
- A send that fails for any other reason (RPC error, blockhash expired) is left to the next book check,
  which re-places it if the position says it's still wanted. There's no retry loop of its own.
- The resting-order cap per trader (reportedly 64) limits `levels` to at most 60. Start rejects more.
- One order per transaction, sent through delta-neutral's `chain/send.ts` (simulate, then send and
  confirm). Placing N orders at Start is N sequential transactions. That's slower but simple. Packing several
  per transaction is left to the builder if Start is too slow.
- **A counter order that fails** (for example, post-only rejected because price jumped through the
  level): log it, keep the level marked "pending", and retry at the next book check. Never retry in a tight loop.
- Stop: `phoenixCancelOrders({ all })` on the market. That's why the vault/market can't be shared
  with delta-neutral.

### State and restarts

- `data/grid.json` holds `{ config, traderId, size, e0, e, levels: [{ price, restingPriceTicks,
  remainingLots }], appliedTradeSeqs (the last ~1,000), roundTrips, spreadUsd, startedAt, haltReason }`.
  Rewrite it atomically (write a temp file, then rename) after every change.
- On process start, if `grid.json` holds a running grid, load it, run a book check, then subscribe.
  The grid survives restarts without the page.
- Only one grid can exist. Start is rejected while one is running.

### Page (`web/`)

Copy delta-neutral's pattern: static HTML/JS/CSS served by `server.ts`, polling `GET /api/state` every 2 s.

```
perps-grid          vault 7xK…  collateral $1,240  position SOL −0.40 @ 151.20
┌ New grid ───────────────────────────────────────┐
│ market [SOL]  lower [140]  upper [160]          │
│ levels [20]   $ per order [50]   [Start]        │
└─────────────────────────────────────────────────┘
running since 21:04 · mark 151.3 · 7 round trips · +$3.41 spread   [Stop]
 level   price   order
  20     160.0   sell 0.33
  ...
  12     152.0   sell 0.33
  11     151.0   — empty —
  10     150.0   buy 0.33
  ...
fills
  21:31:02  buy  0.33 @ 150.0  → sell @ 151.0 placed
```

Collateral and position come from delta-neutral's `readTrader` (settled read). They're read when the page asks,
at most every 10 s. They're display only.

### RPC usage tracking (user requirement)

Every byte and call to Triton is metered, so the user can watch usage and cost grow over time.

- **The only two doors to Triton, both metered in `src/meter.ts`:**
  - **HTTP RPC.** The `Connection` is built with a custom `fetch` (web3.js `ConnectionConfig.fetch`). It
    reads the JSON-RPC `method` from each request body, counting each entry of a batch, and the response
    size in bytes. This covers reads, simulations, `sendTransaction`, blockhashes and confirmation polls.
    The copied `chain/send.ts` confirms by polling `getSignatureStatuses`, so no web3.js websocket is
    ever opened. Keep it that way: nothing may build its own `Connection` or call Triton around the meter.
  - **gRPC stream.** Count each update as the bytes of its encoded protobuf message, split into
    transaction updates, pings and other. Also count every connect and reconnect.
- **The kinds tracked**, each with calls and bytes:
  - per JSON-RPC method: `getAccountInfo`, `simulateTransaction`, `sendTransaction`,
    `getLatestBlockhash`, `getSignatureStatuses`, …
  - a **purpose** tag on each call (`book-check`, `position`, `place-order`, `cancel`, `confirm`, `startup`,
    `page`), so it's clear *why* the bytes were spent and not only which method spent them
  - `grpc:transactions`, `grpc:ping`, `grpc:reconnects`
- **Estimated cost** at Triton's published rates: $10 per million HTTP calls + $0.08/GB on all bytes,
  gRPC included. The rates live in `config.json` (`pricing`) so they can be changed. Payload bytes are a
  lower bound of what Triton bills, which adds HTTP/TLS overhead and may count compression differently.
  The page says "estimate" and Triton's own dashboard is the real bill.
- **Storage:** totals in memory, flushed every minute as one line to `data/rpc-usage.jsonl`:
  `{ minute, byKind: { kind: { calls, bytes } }, byPurpose: {…} }`. On restart, the history is reloaded
  so the numbers keep growing across restarts. One line a minute is ~0.5M lines a year; no pruning is needed for now.
- **API:** `GET /api/rpc-usage?range=1h|24h|7d|30d` returns totals, the per-kind and per-purpose
  breakdowns, and a time series grouped per minute, hour or day depending on the range.
- **Separate page, `web/rpc.html`**, linked from the grid page's header:

```
perps-grid › RPC usage                     since 2026-11-27 21:04 · est. cost $0.41
range [1h] [24h] [7d] [30d]                       projected 30 days: $7.90
┌ bytes over time, stacked: grpc / book-check / position / orders / other ┐
│ ▁▁▂▂▂▃▂▂▂▂▃▃▂▂▂▂▂▂▂▃▂▂▂▂ …                                                │
└───────────────────────────────────────────────────────────────────────────┘
kind                     calls        bytes      est. $
grpc:transactions     812,400      3.10 GB      0.25
getAccountInfo            961      1.51 GB      0.12
simulateTransaction     1,030      4.2 MB       0.01
sendTransaction            44     0.1 MB       0.00
getSignatureStatuses      190      0.2 MB       0.00
…
by purpose: book-check 1.51 GB · stream 3.10 GB · position 4 MB · orders 1 MB
```

  It refreshes every 10 s. The projected monthly cost = the last 24 h × 30, or the range so far if shorter.
- Tests: the meter's request/response parsing (single and batch) and grouping are pure and unit-tested.

### Config and secrets

`.env` (never committed): `VAULT_ADDRESS`, `DELEGATE_PRIVATE_KEY` (or `DELEGATE_KEYPAIR_PATH`),
`RPC_URL` (Triton HTTPS), `GRPC_URL`, `GRPC_TOKEN` (Triton Dragon's Mouth). `config.json` is optional:
`priorityFee`, `bookCheckSeconds` (300; was 60 before the fill stream decoded every fill layout), `port` (8787), `pricing` (`{ perMillionCalls: 10, perGb: 0.08 }`).

### Testing

- `grid.ts` is pure and unit-tested. Cover level building and rounding, the initial orders around the mark, applyFill
  for buy, sell, partial and duplicate fills. For reconcile, cover:
  - missed fills recovered from the position
  - both sides filled during an outage
  - a risk-engine cancel, with the position unchanged, gets re-placed
  - the position moved off the grid → halt
  - an unexpected order → halt
  - all of our orders gone with the position unchanged → halt
- The engine is tested against a fake stream, a fake book, a fake position and fake orders. Include the case where
  the stream and the book check report the same fill, which must produce one counter order.
- The two unproven points (event packaging, trader id) get a throwaway script run against
  mainnet before the stream and book code is written.
- End-to-end on mainnet with a tiny grid: 3 levels, minimum size, a range tight around the mark on a
  liquid market. Watch at least one fill → counter order happen live.

## Left to the builder

- How to pack orders per transaction at Start, if one per transaction is too slow.
- Backoff numbers, log format and page styling.
- Which delta-neutral modules to copy and how to trim them.
- The fallback if a "must be proven first" point fails: poll the book every 5 s (~$70/month, ~2.5 s delay)
  in place of the stream. Raise it with the user before switching.

## Spike findings (2026-11-28)

Proven against mainnet SOL transactions over a public RPC; scripts in `scripts/spike-*.ts`, fixtures in `test/fixtures/`.

**(a) Fill events.** The rise `TradeEvent` is *not* what Phoenix emits per fill. It is the orderbook header's
64-entry trade ring, which skips trades and lags by thousands of slots, so it is useless for fill detection.
Phoenix's real events are self-CPI inner instructions: program = Phoenix, one account = the log authority
`GdxfTLSs…`. Each outer instruction emits a pair:
- header: disc `f70786cbb5479947`, u32 0, u32 `n`, then `n` × u16 event lengths
- body: disc `8de6d6f209d1cfaa`, u32 0, u32 `n`, then `n` events back to back, each starting with a u8 tag

**Tag 5 = a maker fill** (102 bytes, little-endian):

| Offset | Type | Field |
|---|---|---|
| 1 | u64 | maker order seq (unused) |
| 9 | u8 | maker side: 0 = the maker's bid filled (maker bought), 1 = the maker's ask filled (maker sold) |
| 10 | u64 | price, ticks |
| 18 | u64 | base lots filled |
| 26 | u64 | quote lots |
| 34 | [32] | maker trader address |
| 66 | u32 | unused |
| 70 | i64 | maker's base-lot position after the fill |

This was checked on 9 fills against the position-change events (tag 37): the side and the position change
agreed every time. Dedupe key = `signature:eventIndex`; the stream's `tradeSequenceNumber` doesn't exist in this format.

**Tag 44 = an order packet** (variable length). Its last 40 bytes are the trader address (32) and the order
sequence number (u64).

**(b) Trader id.** The resting order's `traderPositionId.traderId` can't be derived from the address with the
SDK, and the API's `slotIndex` is something else: it changed between two calls for the same trader. Proven
method: take the order sequence numbers from the tag-44 events of **our own placement transaction**
(`getTransaction(signature)`, ~5 KB). Find those sequence numbers in the decoded book; book bids store `!seq`
(u64::MAX − seq), asks store `seq`. The match's `traderId` is ours. Checked on trader 244: 4 of 4 orders matched.
It may be the trader's active-buffer slot and change if Phoenix evicts the trader. The reconcile sanity halt
covers that, and it is re-resolved on every Start.

**(c) Mark cost.** The `perpAssetMap` is **1,622,064 bytes**. Reading it every 10 s for the page would cost
about $34/month, so it is read **once per Start** (`startup` purpose) to size orders. The page's mark is the
book mid from the latest book check, which costs nothing extra. Collateral and position come from the settled
trader account, which needs no asset map.
