# perps-grid

A futures grid bot on Phoenix perps, traded from a **Hedgin vault** as its delegate. It runs several grids at
once, one per market, from the same vault. For each grid you set a range, a number of levels and an
investment in the page. The bot places post-only limit orders across the range: buys below the price, sells
above. Every time one fills, it places the opposite order one level away (a buy at $99 fills → sell at $100).

The grids, their orders, fills and logs, the alerts and the RPC usage are kept in Postgres.

Design: [the first design](docs/superpowers/specs/2026-11-27-perps-grid-design.md), then
[multi-grid on Postgres](docs/superpowers/specs/2026-11-30-multi-grid-design.md) and its
[data model](docs/multi-grid-data-model.md). Next:
[a standalone grid product](docs/superpowers/specs/2026-11-30-grid-product-design.md) (user-owned grids in a
program, run by a relayer that can only place the grid's own orders).

## Setup

You need Node 22 or later and a Postgres database (14 or later is what it runs on).

Create the database once, as a Postgres superuser (for example with `sudo -u postgres` before each command):

```
psql -c "create role perps_grid login password 'perps_grid'"
psql -c "create database perps_grid owner perps_grid"
```

The bot creates its tables itself at startup. Then build:

```
npm ci && npm run build
```

`.env` (never commit or share it; `.env.example` lists every key):

```
VAULT_ADDRESS=<vault>
DELEGATE_PRIVATE_KEY=<base58 key or JSON byte array>   # or DELEGATE_KEYPAIR_PATH=<file>
RPC_URL=https://<name>.mainnet.rpcpool.com/<token>    # your Triton link, exactly as the dashboard gives it
DATABASE_URL=postgres://perps_grid:perps_grid@127.0.0.1:5432/perps_grid
```

The gRPC stream (Dragon's Mouth) is worked out from that link: the same host on port 443, with the link's
token sent as the `x-token` header. Set `GRPC_URL` / `GRPC_TOKEN` only to override it, for example to use
Riptide (`https://riptide.rpcpool.com:443`). Your Triton account needs Dragon's Mouth (shared gRPC) enabled;
if it isn't, the log shows `fill stream error` with a 403 / permission message.

The vault must already have Phoenix collateral, and its delegate needs the Phoenix permission. The bot checks
the delegation (it exists, has the Phoenix permission, has not expired) and the vault's Phoenix trader at
startup, and exits with the reason if one is missing. Add collateral with `delta-neutral`'s `margin add`.

> **Don't run a grid on a vault and market that `delta-neutral` also trades.** Both cancel *every* order the
> vault has on the market.

## Run

```
setsid nohup npm run supervise >> data/supervise.log 2>&1 < /dev/null &
                               # http://127.0.0.1:<port> (config.json "port", default 8787)
                               # from your computer: ssh -L <port>:localhost:<port> <host>
```

`npm run supervise` (`scripts/supervise.sh`) runs the bot (`node dist/main.js`, its output in
`data/service.log`) and starts it again whenever it exits on its own, after 5 s and up to 60 s between tries; it
stops when the bot was asked to stop (exit 0) or refused to start for a reason a restart cannot fix (exit 2: its
configuration, the vault's access, another process on the vault). Stop it with
`kill -TERM "$(cat data/supervise.pid)"`: it passes the signal to the bot and exits once the bot has.
`npm start` runs the bot alone, with no restart.

**One bot process per vault.** At startup the bot takes a lock on the vault in Postgres. A second process for
the same vault exits (code 2) with `another perps-grid process is trading vault <vault>`. Nothing is sent to
the chain while the lock is not held. If the bot loses its connection and with it the lock, it tries to take
the lock back every 2 s for 30 s; if it cannot, it exits (code 1), saying so, and leaves its orders on the
book; the supervisor starts it again and the new process picks every grid up. A database that cannot be
reached at startup exits with code 3, and the supervisor keeps trying.

Stopping the bot (Ctrl-C or SIGTERM) leaves every order on the book. While no bot runs, fills are not
countered and stop prices are not watched. On the next start, each grid's first book check finds the fills it
missed from the position and places the counter orders.

## Modes: Neutral, Long, Short

Each grid has a **mode**, chosen at Start and fixed for its life. All three place the same orders around the
price (buys below, sells above); they differ in where the grid is **flat**:

- **Neutral** (the default, and every grid started before modes): flat at the price it started at. It goes long
  as the price falls and short as it rises, so it suits a market expected to swing around today's price.
- **Long:** flat at the **top** of the range, never short inside it. At Start it first buys one order's size for
  every sell above the price, then places its orders. The sells close that long as the price climbs back; the
  buys below add to it if the price keeps falling. Use it when the price has dropped below where you think it
  belongs: set the top of the range at that price.
- **Short:** the mirror: flat at the **bottom**, never long. At Start it sells one order's size for every buy
  below the price.

**The opening order** is sent before any of the grid's limit orders. It is not reduce-only, fills whole or not
at all, and pays at most `openMaxTicks` ticks (default 3) past the best ask (the best bid for Short); it pays
the taker fee. If the book is too thin there, nothing is bought: the grid ends stopped ("Opening order did not
fill" in the History list) and you can press Create again. If the order is sent but its status can't be read,
the grid halts before placing anything; Stop with close then closes the opening if it landed. The opened
position is the grid's own: its P&L counts it from the price it was bought at, Stop's close and the stop prices
close it, and the margin check counts it, so a Long or Short grid needs a larger investment than a Neutral one
of the same size. A position you held before Start stays outside the grid, as always. A Long grid whose price
is already at the top level (or a Short one at the bottom) has nothing to open and just places its orders.

## Running several grids

There is at most one grid per market. Each is started and stopped on its own: a halt, a stop or a close on
one market leaves the others alone. `maxGrids` in `config.json` (default 5) caps how many grids may be
starting, running or halted at once.

**The terminal.**

- **Header:** market, live price, 24h change, funding, the fill stream's status, the account's
  **Collateral**, **Set aside**, **Free** and total **P&L** (click them for the Account view), and the RPC cost.
- **Grids strip** under the header: one chip per grid that is starting, running, halted or could not be loaded
  (market, status, total P&L). Clicking one selects its market. **History ›** lists the stopped grids, with
  their final P&L and what stopped them.
- **Market picker:** marks the markets that have a grid.
- **Chart:** mark-price candles from Phoenix (5m–1D). While you set up, drag the two blue lines to set the
  range; the levels preview between them. While a grid runs, its resting orders show as green and red dashed
  lines, and each fill shows as ▲ or ▼.
- **Grid panel:** the selected market's grid, or the setup form if it has none. The form has the range, the
  number of grids (levels), the **Investment** (the grid's budget, below), the leverage, optional stop prices,
  and live estimates; **i** explains each one. **Create**, then **Confirm**, starts it. While a grid runs: total
  P&L with its four parts, its budget figures, position, **Grid levels** and **Stop**.
- **Account view** (click Collateral / Set aside / Free in the header): the bot's own figures beside
  Phoenix's, one line each.
- **RPC cost** opens the RPC usage view: every Triton call and byte by purpose and by method, for
  1h/24h/7d/30d, with an estimated cost and a 30-day projection.
- **Deep links:** `#setup`, `#stop`, `#halt`, `#levels`, `#fills`, `#position`, `#rpc`, `#history`, `#account`
  and `#market` open those views.

Charts, prices and Phoenix's position view come from Phoenix's public API in your browser, so they cost no
Triton.

**Stop** works the CEX way: cancel every order of the grid's market, then either **close the grid's position
at market** (reduce-only, at most 0.5 % through the book) or **keep the position open**. A position you held
on that market before the grid started is not touched. A kept position shows in the positions table and the
Position view, with Phoenix's own size, entry, P&L and `Liquidation price (Phoenix)`; **Close position** there
flattens it, and is disabled while a grid runs on that market. Once its grid is stopped, a kept position is a
position outside your grids: its gain or loss and its margin count in the account's figures (below).

**Stop prices (optional)** are set with the grid: one below the range, one above. A trade at or beyond one (or,
at a book check, the book's mid) stops the grid, cancels its orders and closes the grid's position at market,
trying the close up to four times if the market moves away from it. A `stop-triggered` alert says what happened
and whether the close went through. If the stop itself fails (the database or the chain unreachable), it is
tried again after 30 s, on the next trade beyond the stop or the next book check; book checks of that grid do
nothing else meanwhile, and a fill that arrives then is booked but gets no counter order.

Stop prices keep applying after a halt, except when the halt was caused by the position changing outside the
grid. A halted grid's market stays on the stream, and a halted grid whose stop can close (a book, order or
startup halt) with a stop price keeps its periodic book check, which reads only the book's mid (so a stop applies
with the stream down); it uses that mid only when the book has both sides and a spread of at most 1 % of it. The
halt stores the position its check read. A trade at or beyond a stop, or that mid, closes the grid's part (that
position less the one held before the grid) at market (its orders were already cancelled by the halt; if that
cancel had failed, they are cancelled first) and stops the grid; a position already back where it was before
the grid has nothing to close, and the grid is stopped. If that close fails, the grid stays halted and the close is tried again
on the next trade beyond the stop after 30 s. After a halt caused by the position changing outside the grid
(the grid's part is then not known), the bot closes nothing: a `stop-triggered` alert, once per stop side, says
the stop was reached and that the position is yours to close from the Position view. The same holds when the
position is no longer what it was when the grid halted (a trade by hand, or fills that landed after the halt):
the bot closes nothing, the grid stays halted as a position halt (its halt alert gives both figures), and one
`stop-triggered` alert says the position is not what it was when the grid halted and that nothing was closed.

## Budgets and what the numbers mean

Your Phoenix account is **cross margin**: one collateral balance backs every grid, and Phoenix liquidates the
account, not a grid. The bot gives each grid a **budget** so that grids cannot be started beyond what the
account can carry. A budget is the bot's bookkeeping; Phoenix knows nothing of it.

Which figures are whose:
- **Phoenix's own:** the collateral, Phoenix's initial, maintenance and cancel margin and its risk state (in
  the Account view's Phoenix column), and `Liquidation price (Phoenix)` for an open position (Position view
  and positions table). These are what Phoenix enforces.
- **The bot's estimates:** everything else here, worked out by `src/margin.ts` from Phoenix's rules and the
  bot's last reads. The Account view shows them beside Phoenix's; they should agree to within a few percent
  (`npm run check-margin` compares them). If they don't, trust Phoenix.

### The figures

- **Investment / Margin budget.** What you put behind the grid when you create it, in USDC. The order size
  is Investment × Leverage ÷ number of grids. Phoenix has no per-position leverage; the leverage only sizes
  the orders.
- **Budget left.** What the grid would be worth if its budget were its own account: the budget, plus its
  grid profit, minus its fees, plus or minus its funding, plus the value of its open inventory at the latest
  price. It is the budget plus the grid's total P&L. Red when it is used up.
- **Set aside.** Every starting, running or halted grid's budget left, added up, plus the **margin of other
  positions**: the initial margin of each position on a market with no grid (one you kept after stopping its
  grid, or one you opened elsewhere), at Phoenix's mark price ÷ the market's max leverage. A halted grid keeps
  its budget set aside until you stop it.
- **Equity (est.).** The collateral plus the gain or loss of every open position, worked out from Phoenix's
  own bookkeeping of each position: your grids' markets at the bot's latest prices, any other position at
  Phoenix's mark price (its public `stats/latest`, read only while such a position is open, at most every
  30 s). While a position outside your grids cannot be valued (Phoenix's prices could not be read), equity and
  Free show `--`, with the line `A position outside your grids cannot be valued right now.`, and Start is
  refused until it can.
- **Free** (the setup form calls it **Available**). Equity − set aside: the account's equity that no grid's
  budget and no other position's margin holds, what a new grid's budget may take. Your grids' own trading does
  not move it: a grid's gain or loss moves its budget left and the equity by the same amount. It changes when
  you add or withdraw collateral, start or stop a grid, when a position you already held on a grid's market
  gains or loses, or when a position outside your grids gains or loses (by its gain or loss less the change
  in its margin).
  Between a fill and the next account read it can be off by roughly the fill's size × the distance from
  the fill price to the current price; the next read puts it right. The bot reads the account at startup,
  every `bookCheckSeconds` and at each book check, and works it out again when you press Create. The page
  blocks Create on funds only while its figure is fresh (no older than two `bookCheckSeconds`); the bot
  checks again either way. A budget may be at most one cent above Free (rounding). Fees and funding can
  move Free by small amounts while the bot's booking of them trails Phoenix's (funding is read at most once
  a minute).
- **Margin Phoenix reserves (est.).** Phoenix sets aside initial margin for resting orders as well as positions:
  the larger side's quantity at the latest price the bot has (Phoenix itself uses its mark price) ÷ the
  market's max leverage. A side is the position plus
  every resting order of that side (a long and the resting sells net). It moves with the price.
- **Margin needed.** What the grid needs to open: its larger side valued at the higher of the current price
  and that side's average order price, ÷ max leverage. Start is refused when the budget is below it.
- **Est. liq. price (this grid's budget).** Worked out as if this grid had only its own budget, with every
  order on that side filled: the price at which budget left falls to that position's maintenance margin
  (the market's maintenance fraction of the position's value). One price below, one above. Below shows
  "none" when the budget covers every buy filling at any price above zero (with every buy filled, budget
  left would still be above zero at a price of zero). Above shows "none" only when the grid cannot end up
  short: it has no sells left to fill beyond its long inventory. When an order fills, the price on the side
  that filled does not move (the cost just moves from orders to inventory); the other side moves a little
  further away. Fees move both a little closer; a completed round trip moves both away by its profit.
  - Because the account is cross margin, Phoenix liquidates only when the whole account's equity falls
    below its maintenance margin. While every grid's price stays inside its own estimated prices, the
    budgets fit the account (Free is not negative) and any position outside your grids stays within the
    margin set aside for it, the account should not be liquidated, so Phoenix's real liquidation should be
    at or beyond these prices. This rests on the bot's reading of Phoenix's margin rules (it counts
    unrealised profit in full and takes maintenance from Phoenix's published risk factors);
    `npm run check-margin` compares that reading with Phoenix's own figures, and Phoenix's figures are the
    ones that count.
  - Phoenix cancels an account's resting orders when its equity falls below three quarters of its initial
    margin (its cancel margin; the maintenance margin is half). Measured on a grid's budget alone, that
    point comes a little before its estimated liquidation price (on markets where maintenance is half the
    initial margin, as Phoenix publishes for the ones checked): expect the orders to be cancelled (and the
    grid to halt) before the liquidation.
  - Fees on the fills in between are not included.
- **Liquidation price (Phoenix).** Phoenix's own liquidation price for the market's whole open position,
  from its trader view, for the whole account. Use it for a position that is open now.
- **Initial margin, Maintenance margin (est.), Cancel margin (est.)** (Account view). The bot's are its
  grids' Margin Phoenix reserves (est.) added up (starting, running and halted grids) plus the margin of other
  positions, and half and three quarters of that. Phoenix's cover the whole account; resting orders on a
  market with no grid are counted by Phoenix only (the bot does not read them). The row **Margin of other
  positions (est.)** shows that part, with the markets, while there is one.

**Start is refused** (and nothing on the market is touched) when the market's margin rules are unknown, when a
position outside your grids cannot be valued (`cannot value your open <market> position right now …`), when
one side would be larger than Phoenix allows at its top leverage, when the budget is more than Free, when the
budget is below Margin needed, when an estimated liquidation price falls inside the grid's own range, or when
a stop price is at or beyond the estimated liquidation price it is meant to prevent. Each refusal says why
with the numbers.

### A worked example

SOL at $100.30, max leverage 25x, maintenance 2 % of a position's value (half of the 4 % initial margin).
Collateral $5,000, no other grids, no other positions. A grid from $90 to $110, 20 grids, Investment
$2,000 at 5x leverage:

- Each order is $2,000 × 5 ÷ 20 = $500, which at $100.30 is 4.98 SOL. Ten buys rest at $90, $91 … $99 and
  ten sells at $101 … $110; the $100 level is empty.
- Each side is 10 × 4.98 = 49.8 SOL. **Margin Phoenix reserves (est.):** 49.8 × $100.30 ÷ 25 = **$199.80**.
- **Margin needed:** the sells average $105.50, above the price, so 49.8 × $105.50 ÷ 25 = **$210.16**. The
  $2,000 budget is above it.
- **Est. liq. price (this grid's budget): $55.45 / $142.80.** Below: with every buy filled the grid is 49.8
  SOL long, bought for $4,706.10 (an average of $94.50). At $55.4483 its budget left, $2,000 − $4,706.10 +
  49.8 × $55.4483 ≈ $55.23, equals the position's maintenance margin, 2 % × 49.8 × $55.4483 ≈ $55.23. Above,
  the same with every sell filled: 49.8 SOL short, sold for $5,253.90.
- **Budget left** $2,000. **Set aside** $2,000. **Equity** $5,000. **Free** $3,000.
- The price falls to $95 and five buys fill ($99 … $95). The grid is 24.9 SOL long and $49.80 down.
  **Budget left** is $1,950.20, **set aside** $1,950.20, **equity** $4,950.20, and **Free is still
  $3,000**. Est. liq. price below is still $55.45; above has moved out to $143.29. Margin Phoenix reserves (est.)
  is now 49.8 × $95 ÷ 25 = $189.24.
- At $90.50 nine buys have filled (44.82 SOL long, $201.69 down): budget left $1,798.31, set aside
  $1,798.31, equity $4,798.31, Free still $3,000; Est. liq. price below still $55.45.

The fresh grid's figures are the ones `test/margin.test.ts` checks; the rest come from the same functions
(`gridMargin`, `accountMargin`), with fees and funding left at zero.

### A second example: a position outside the grids

Collateral $1,000, no grid, and a 10 SOL long you kept after stopping a SOL grid: Phoenix booked it at $100
(its virtual quote is −$1,000) and its mark is now $80, so it is $200 under water. Max leverage 25x.

- **Equity** $1,000 − $1,000 + 10 × $80 = **$800**, Phoenix's portfolio value.
- **Margin of other positions** 10 × $80 ÷ 25 = **$32**. **Set aside** $32. **Free** $800 − $32 = **$768**.
  Initial margin $32, maintenance $16, cancel $24.
- A new $1,000 grid on another market is refused: `the budget $1000.00 is more than the vault has free: the
  account's equity on Phoenix is about $800.00, $32.00 is set aside for your grids and for the margin of your
  other open positions, $768.00 is free.` A $700 one starts: set aside $732, Free $68.
- SOL falls to $70: equity $700, its margin $28, Free $672 (with no grid): it moved by the $100 loss less the
  $4 its margin fell.

These come from `accountMargin` and `startCheck` (`test/margin.test.ts` checks the first three lines).

## Alerts

Red lines under the header. Conditions clear by themselves once they no longer hold; events stay until you
dismiss them (across restarts).

Conditions:
- `halt`: the grid halted (below). Its orders were cancelled; the position is left open. If its cancel failed
  (it is tried four times, 2 s apart), the reason ends with `(its orders could NOT be cancelled: press Stop to
  cancel them)` and the alert says the orders may still be on the book: press **Stop**. **Clear it:** open the
  grid, **Details and clear**.
- `resume-failed`: a grid could not be loaded at startup, so its orders are not being managed. Press **Stop**
  to try again, or **Close position** to cancel its orders and close the position.
- `stream-down`: the fill stream has been down for 2 minutes while a grid runs. Fills reach the grids only
  through book checks (every `bookCheckSeconds`) until it reconnects. Nothing to do unless it lasts; check the RPC link and Triton.
- `over-allocated`: your grids' budgets (and the margin of any position outside them) no longer fit the
  account: set aside is more than the equity (by more than a cent). Add margin, stop a grid or reduce a
  position. It is not raised while a position outside your grids cannot be valued.
- `margin-low`: the account's equity is within a quarter of the bot's estimate of the cancel margin (below
  1.25 × it). Below the cancel margin Phoenix cancels every resting order of the account. Add margin or stop
  a grid.
- `grid-over-budget`: a grid has used up its budget: its budget left is below its position's maintenance
  margin, so it is past its Est. liq. price (this grid's budget) and leaning on the rest of the account.
  Stop it, or add margin and accept that it uses more than its budget.

The last three are the **account guard**. It runs after every good account read, after each book check, and
when a trade moves a grid's P&L by more than 1 % of its budget; while a grid's book check or resume is in
flight it waits for it (for at most 60 seconds), so both sides of its figures are in step, and again when
Phoenix's mark prices of positions outside your grids come in. **The guard stops nothing:** which grid to
stop is your call, and each grid's own stop prices are the automatic control (they keep applying after a
halt, except one caused by the position changing outside the grid). If a grid halts because its
orders were gone while margin was low, its halt alert adds that Phoenix cancels an account's orders when its
equity falls below its cancel margin.

Events:
- `stop-triggered`: a stop price was reached; the grid was stopped and says whether the close went through.
  For a halted grid it says the halted grid's position was closed, or that the close failed (the grid stays
  halted and the bot tries again), or, after a halt caused by the position changing outside the grid (or a
  position that changed while it was halted), that the bot will not close it for you. If it says stopping failed, press **Stop**.
- `close-failed`: a close at market failed; the position is still open. Close it from the Position view or
  try Stop's close again.
- `close-unconfirmed`: a close was sent but not confirmed. It may still land: check the position before
  retrying.
- `missed-while-live`: a book check found fills the stream did not report although it was live, and the
  stream had skipped no transaction on that market since the grid's last look. The grid is correct (the book
  check applied them), but the stream may not read some fill format: tell the developer. Fills in a
  transaction that touched several orderbooks (below) do not raise it.
- `duplicate-grid`: two grids were stored for one market at startup; the extra one was closed in the
  database without touching the market, and the other continues. Check that market's orders.

## Halts

A grid **halts** when something doesn't add up. It cancels all its orders and leaves the position as it is:
- the position changed outside the grid (a liquidation, ADL or a manual trade)
- an order on the book that the grid didn't place
- none of the grid's orders are on the book while the position didn't move (Phoenix's risk engine cancels
  every order of the account when its equity falls below its cancel margin)
- a Start that could not find its orders on the book after placing them, or the process stopped while the
  grid was starting

A check that would halt reads the book again 2 s later and halts only if it still disagrees. A Stop that
cancelled the orders but could not be saved (the database was unavailable) leaves the grid running in the bot
with nothing on the book; its next check halts it with `a Stop cancelled this grid's orders but could not be
saved (the database was unavailable); press Stop again`.

A halted grid stays in the grids strip. It keeps its budget set aside, keeps following its market's price
(so its P&L, budget left and Est. liq. price stay current, and its stop prices keep applying, see "Stop
prices" above), and counts towards `maxGrids`. A new grid on that
market is refused until you clear it. **Details and clear** gives the same choice as Stop: close the grid's
position at market, or keep it. After a halt caused by the position changing outside the grid, closing closes
the whole position. If the position is no longer what it was when the grid halted, closing closes nothing and
says so (the preview shows it): close it from the Position view.

## How the bot learns of fills

- **One gRPC stream (Triton's Dragon's Mouth) for every market** that has a starting, running or halted grid,
  one filter per market. The bot decodes Phoenix's fill events (tag 3 and tag 5 maker fills, tag 6 for its
  own market orders) and places the counter order within about a slot. Every fill event carries the position
  after it, so the position shown stays current without an RPC read; a position the grid can't explain
  triggers a book check about 2 s later. Adding or dropping a market rewrites the subscription on the open
  connection. A halted grid's market stays on the stream for its price only (and, with a stop price that can
  close, its periodic book check reads the book's mid for its stop prices).
- **A transaction that touches more than one Phoenix orderbook is not applied from the stream.** Its events
  do not say which market each fill belongs to, so the bot does not guess: each followed market among them
  gets a book check about 2 seconds later, which finds the fills from the position. Those fills are recorded as found by
  the book check (the fills list says "the stream missed it"), the grid's log says they came in a transaction that touched more than one market,
  and they raise no alert. The RPC usage view counts the skipped transactions as `grpc:ambiguous`. If that count is high, many fills are countered 2 s late instead of within a slot.
- **The book check is the safety net.** It runs every `bookCheckSeconds` per market (staggered across
  markets), at startup, each time the stream connects, about 2 s after a failed order, and as above. It reads
  the orderbook (1.6 MB) and the vault's settled account once (one read serves every market). The **position
  is the truth**: the grid works out where it should be from the position, records any fills the stream
  missed (in the fills list: "the stream missed it") and re-places any missing order. This covers orders Phoenix's risk engine
  cancelled too.
- **A counter order is sent with no RPC call first, and never waits for the one before it.** The blockhash
  comes from the stream's block updates, the priority fee is remembered for a minute, and the compute budget
  comes from the last simulation of the same kind of transaction. A book check, a stop and a close wait for
  sends still on their way, so an order is never placed twice.
- **Start places four orders per transaction** (`ordersPerTx`; an order costs about 300k compute units, so four fit under
  Solana's 1.4M), the transactions side by side. Start first cancels anything left on the market, and the
  stream follows the market before the orders are placed, so a fill during Start is handled like any other.
- **The page is pushed, not polled.** The bot sends its full state on every change over server-sent events
  (`GET /api/events`), each grid with its newest 100 fills (the rest are paged); the page polls
  `/api/state` only while that connection is down.

**P&L** is the whole picture, not the spread alone. Total = grid profit (completed round trips, at the real
tick prices; a fill completes one only when it reduces the grid's inventory) − Phoenix's fees + funding +
floating P&L (what the open inventory has gained or lost at the last traded price). Fees and the fills' quote
are booked per fill. Funding is read from Phoenix's funding history at most once a minute, kept per market and
hour, and summed for each grid since its start; it covers the whole position on that market, so a position
you held there before the grid adds its funding to the grid's.

## Durability

A grid's change is committed to Postgres **before** the transaction that depends on it is sent. If the bot
dies between the two, the database says an order rests that doesn't, and the next book check places it; an
order is never placed twice.

The database connection uses `synchronous_commit = off`, so a commit does not wait for the disk. A commit is
still atomic and survives a crash of the bot. An operating-system or Postgres crash can lose the last
fraction of a second of commits; the database is then behind the chain, and the next book check corrects the
grid from the chain (the position is the truth). What can be lost is fill history from those moments, not
orders.

## Settings

`config.json` is optional:

| Setting | Default | What it does |
|---|---|---|
| `bookCheckSeconds` | `300` | how often each market's full book and position check runs, and how often the account is read (at least 5) |
| `port` | `8787` | the page's port (the page listens on 127.0.0.1 only) |
| `maxGrids` | `5` | the most grids that may be starting, running or halted at once (1–20) |
| `openMaxTicks` | `3` | a Long or Short grid's opening order fills at most this many ticks past the best price, or not at all (a whole number, 0 = only at the best price) |
| `ordersPerTx` | `4` | orders placed per transaction at Start and after a book check (1–4; an order is about 300k compute units) |
| `priorityFee` | `"high"` | priority fee level for transactions (`low`, `medium`, `high`) |
| `pricing` | `{ "perMillionCalls": 10, "perGb": 0.08 }` | the rates the RPC page uses to estimate cost |
| `dataDir` | `"./data"` | where the previous version kept `grid.json` and `rpc-usage.jsonl`; read only by `npm run import-json` |

`vault`, `rpcUrl`, `grpcUrl`, `grpcToken`, `databaseUrl` and `keypairPath` may also be set in `config.json`;
the matching `.env` key wins.

`.env` (real environment variables of the same name win over the file):

| Key | What it is |
|---|---|
| `VAULT_ADDRESS` | the Hedgin vault the bot trades |
| `DELEGATE_PRIVATE_KEY` | the vault delegate's private key (base58, or the JSON byte array of a keypair file) |
| `DELEGATE_KEYPAIR_PATH` | instead of the key: a Solana keypair file |
| `RPC_URL` | your Triton RPC link |
| `DATABASE_URL` | the Postgres database |
| `GRPC_URL`, `GRPC_TOKEN` | optional: the gRPC endpoint and token, when not the RPC link's |

## API

The page's server answers only on 127.0.0.1, only to a local `Host`, and a POST must be JSON from the page
itself.

| Route | Does |
|---|---|
| `GET /api/state` | the account's totals, every starting, running and halted grid (each with its P&L, margin and newest 100 fills), alerts, stream status |
| `GET /api/events` | the same state as server-sent events, again on every change |
| `GET /api/grids?status=live` | the starting, running and halted grids |
| `GET /api/grids?status=all&before=<id>` | every grid, newest first, 100 a page before grid `<id>` |
| `POST /api/grids` | start a grid: `{ symbol, lower, upper, levels, usdPerOrder, investment, stopBelow?, stopAbove? }` |
| `GET /api/grids/:id` | one grid in full |
| `GET /api/grids/:id/fills?before=…` | its fills, newest first, paged |
| `GET /api/grids/:id/events?before=…` | its log, newest first, paged |
| `GET /api/grids/:id/pnl` | its P&L snapshots (one per book check and one at stop) |
| `POST /api/grids/:id/stop` | stop it: `{ close: true }` closes its position at market |
| `POST /api/close-position` | flatten the whole position on a market: `{ symbol }` |
| `POST /api/alerts/dismiss` | dismiss an event alert: `{ id }` |
| `GET /api/markets` | Phoenix's active markets |
| `GET /api/rpc-usage?range=1h\|24h\|7d\|30d&symbol=…` | RPC usage and cost |

## Moving from the single-grid version

The previous version kept one grid in `data/grid.json`. `npm run import-json -- --budget <usd>` copies it and
`data/rpc-usage.jsonl` into the database once, with the bot stopped. The budget is required for a running or
halted grid (the old bot had none) and is checked by Start's own rules; without it the import prints the
smallest budget it accepts and the largest sensible one (the account's equity on Phoenix − the grid's net P&L so
far, which leaves Free at $0; the whole collateral would not, as it already holds the grid's realised profit) and
writes nothing; `npm run import-json -- --reset` (then
`-- --reset --yes-delete`) clears the vault's records for a cutover after a rollback. The whole procedure,
with what to check at each step and how to go back: [docs/cutover.md](docs/cutover.md).

## Checking the bot's margin figures against Phoenix

```
npm run check-margin [-- bot url]      # default http://127.0.0.1:<config.json port, else 8787>
                                       # from source: npx tsx scripts/check-margin.ts [bot url]
```

It reads the running bot's `/api/state` and Phoenix's public trader view for the vault, and prints them side
by side: collateral (within 0.5 % or $0.05), equity and the initial, maintenance and cancel margins (within
3 % or $0.50), and each grid's initial margin beside Phoenix's for that market. It also shows Phoenix's
unrealised P&L beside its discounted one, and its effective collateral beside its collateral; those two rows
never fail. A position on a market with no grid is in both sides' figures; resting orders there are in
Phoenix's only, so they make the margin rows differ. While the bot reports a position outside its grids that it
cannot price, the account's equity and margin rows are shown only. It is read-only: it sends nothing and
holds no key. Exit code 0 when every checked row is within tolerance, 1 when one is not (it names it), 2 when
it could not read the bot or Phoenix.

If Phoenix's unrealised P&L and its discounted one differ, Phoenix margins against a discounted profit: while
a grid is in profit the bot's Equity and Free are then a little high, and one grid's profit covers less of
another's loss than the estimate above assumes. Tell the developer.

A position you held on a market before starting a grid there makes that market's row and the account's margin
rows differ on a healthy account: Phoenix counts the whole position, the bot only the grid's part. The script
cannot tell that case from a real difference, so run it with no such position, or read those rows knowing it.

Run it after the cutover with one grid, again with two, and after any change Phoenix makes to its margin
rules. A row out of tolerance means one of the bot's assumptions about Phoenix's rules is wrong: trust
Phoenix's figures, and find out why before changing anything.

## First live run (checklist)

1. Start a tiny grid on SOL: 3 levels, a range of about ±0.3 % around the price, and a small investment. Two
   orders should appear (`orders placed; trader id N` in the log).
2. Wait for a fill: the log shows `fill: … → …`, and the counter order should be placed within about a second.
3. Start a second tiny grid on another market. Both run; a fill on one does not move the other.
4. Kill the process and start it again. Both grids resume with no duplicate orders, and the RPC totals keep
   growing.
5. Run `npm run check-margin`: exit 0.
6. Press Stop on each. Their orders are gone from the book and the positions are unchanged.
7. After about an hour, the RPC page's 30-day projection should be near the design's estimate (about $8 on
   SOL).

## Development

`npm test`, `npm run typecheck`, `npm run build`. The store's Postgres tests run only with
`TEST_DATABASE_URL` set (a database they may create schemas in); without it they are skipped.

- **UI work:** `npm run dev:web` runs Vite with hot reload and proxies `/api` to a running bot (`BOT_URL`,
  default `http://127.0.0.1:8788`). `npx tsx scripts/dev-server.ts` serves the built terminal on port 8799 over
  a fake exchange seeded from the real SOL market, with no chain, no keys and no database.
  `POST /api/dev/halt` forces a halt there.
- `scripts/spike-*.ts` are the throwaway scripts that proved the Phoenix event format (see the first spec's
  "Spike findings"); `scripts/diag-*.ts` are read-only diagnostics of the stream.
- The code is this project's own: `src/chain` (send pipeline), `src/vault` (the Hedgin vault program),
  `src/phoenix` (Phoenix accounts, instructions and API) and `src/store` (Postgres). It started as a copy of
  `delta-neutral`'s and no longer tracks it.
