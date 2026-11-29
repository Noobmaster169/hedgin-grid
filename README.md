# perps-grid

A minimal futures grid bot on Phoenix perps, traded from a **Hedgin vault** as its delegate. You set a
range, a number of levels and a dollar size per order in the page. The bot places post-only limit
orders across the range: buys below the price, sells above. Every time one fills, it places the
opposite order one level away (a buy at $99 fills → sell at $100).

Design: [docs/superpowers/specs/2026-11-27-perps-grid-design.md](docs/superpowers/specs/2026-11-27-perps-grid-design.md).

What comes next:
- [Multi-grid on Postgres](docs/superpowers/specs/2026-11-30-multi-grid-design.md): several grids at once, one per market, with its [data model](docs/multi-grid-data-model.md).
- [A standalone grid product](docs/superpowers/specs/2026-11-30-grid-product-design.md): user-owned grids in a program, run by a relayer that can only place the grid's own orders.

## How it works

- **Fills come from Triton's Dragon's Mouth gRPC stream.** It carries every confirmed transaction on the
  market's orderbook. The bot decodes Phoenix's fill events (tag 3 and tag 5 maker fills, tag 6 for our
  own market orders) and places the counter order within about a slot. Every fill event carries the
  position after it, so the position shown stays current without an RPC read; a position the grid can't
  explain triggers a book check about 2 s later. Bandwidth is about $0.25–2.50/month depending on the market.
- **Start places four orders per transaction, the transactions side by side.** An order costs about 300k
  compute units, so four is what fits under Solana's 1.4M limit (`scripts/spike-batch.ts` measured it). A
  20-level grid is up in a few seconds instead of most of a minute. The fill stream starts with the grid,
  before its orders are placed, so a fill during Start is handled like any other.
- **A counter order is sent with no RPC call first, and never waits for the one before it.** The blockhash
  comes from the stream's block updates, the priority fee is remembered for a minute, and the compute budget
  comes from the last simulation of the same kind of transaction, so nothing is asked before the send. The
  send confirms in the background while the next fill is handled; a book check, a stop and a close wait for
  sends still on their way, so an order is never placed twice.
- **A full check runs every 5 min**, at startup, each time the stream connects (the first time too, which covers fills between placing the orders and the stream coming up) and about 2 s after a failed order.
  It reads the orderbook (1.6 MB) and the vault's settled position. The **position is the
  truth**: the grid works out where it should be from the position, records any fills the stream missed
  ("found by book check") and re-places any missing order. This covers orders Phoenix's risk engine
  cancelled too. It costs about $1.20/month (it was $5.90 at the old 60 s).
- **The page is pushed, not polled.** The bot sends its full state on every change over server-sent events
  (`GET /api/events`); the page only polls `/api/state` while that connection is down. Market data comes
  straight from Phoenix's public websocket in the browser: mark and stats, candles, order book, trades and
  the vault's `traderState` (which triggers re-reading the position view). None of it costs RPC.
- **Before Start, the bot checks the vault's Phoenix collateral can carry the grid.** Worst case the price
  runs through every buy or every sell. Start is refused when the collateral can't open that side at the
  market's maximum leverage, when that side would be liquidated inside the grid's own range, or when a stop
  price sits beyond the liquidation price it is meant to prevent. A refusal touches nothing on the market.
- **Stop prices (optional)** are set with the grid: one below the range, one above. A trade at or beyond one
  (or, with the stream down, the book's mid at a check) stops the grid, cancels its orders and closes the
  grid's position at market, trying the close up to four times if the market moves away from it. A red
  alert says what happened and whether the close went through. A halted grid has no stop: it is already
  stopped, with its position left open for you to decide.
- **P&L is the whole picture, not the spread alone.** Total = grid profit (completed round trips, at the real
  tick prices; a fill completes one only when it reduces the grid's inventory) − Phoenix's fees + funding + floating P&L (what the open inventory has gained or lost at the
  last traded price). Fees and the fills' quote are booked per fill; funding is read from Phoenix's funding
  history at each book check and covers the whole position on that market.
- **The grid halts** when something doesn't add up, and cancels all its orders. The position is left as it is.
  - the position changed outside the grid (liquidation, ADL or a manual trade)
  - an order on the book that the grid didn't place
  - all of our orders gone while the position didn't move
- **Stop** cancels the grid's orders and leaves the position open.

## Setup

```
npm install && npm run build
```

`.env` (never commit or share it):

```
VAULT_ADDRESS=<vault>
DELEGATE_PRIVATE_KEY=<base58 key or JSON byte array>   # or DELEGATE_KEYPAIR_PATH=<file>
RPC_URL=https://<name>.mainnet.rpcpool.com/<token>    # your Triton link, exactly as the dashboard gives it
DATABASE_URL=postgres://<user>:<password>@127.0.0.1:5432/<db>   # where the grid, alerts and RPC usage are kept
```

The database is migrated at startup. Only one process may trade a vault: a second one exits (code 2) with
`another perps-grid process is trading vault <vault>`, and a process that loses its lock on the vault and
cannot take it back within 30 s exits (code 1), leaving its orders on the book.

The gRPC stream (Dragon's Mouth) is worked out from that link: the same host on port 443, with the
link's token sent as the `x-token` header. Set `GRPC_URL` / `GRPC_TOKEN` only to override it, for
example to use Riptide (`https://riptide.rpcpool.com:443`). Your Triton account needs Dragon's Mouth
(shared gRPC) enabled; if it isn't, the log shows `fill stream error` with a 403 / permission message.

`config.json` is optional:

| Setting | Default | What it does |
|---|---|---|
| `bookCheckSeconds` | `300` | how often the full book and position check runs (a safety net: the fill stream drives the grid, and a check also runs each time the stream connects, ~2 s after a failed order, and when a fill shows a position the grid cannot explain) |
| `port` | `8787` | the page's port |
| `ordersPerTx` | `4` | orders placed per transaction at Start and after a book check (1–4; an order is about 300k compute units) |
| `priorityFee` | `"high"` | priority fee level for transactions |
| `pricing` | `{ "perMillionCalls": 10, "perGb": 0.08 }` | the rates the RPC page uses to estimate cost |
| `dataDir` | `"./data"` | where the old `grid.json` and RPC usage files were written (read only by the one-off import to Postgres, `npm run import-json`: see [docs/cutover.md](docs/cutover.md)) |

The vault must already have Phoenix collateral, and its delegate needs the Phoenix permission. The bot
checks both the delegation (it exists, has the Phoenix permission, has not expired) and the vault's Phoenix
trader at startup and exits with the reason if one is missing. Add collateral with `delta-neutral`'s
`margin add`.

> **Don't run a grid on a vault and market that `delta-neutral` also trades.** Both cancel *every* order
> the vault has on the market.

## Run

```
npm run build && npm start     # http://127.0.0.1:<port> (config.json "port", default 8787)
                               # from your computer: ssh -L <port>:localhost:<port> <host>
```

**The terminal.** The main view has a slim header (market, live price, 24h change, funding, grid status,
RPC cost), the chart, one grid panel and a one-line fills strip. Everything else opens in a modal.

- **Chart:** mark-price candles from Phoenix (5m–1D). While you set up, drag the two blue lines to set the
  range; the levels preview between them. While a grid runs, its resting orders show as green and red
  dashed lines, and each fill shows as ▲ or ▼.
- **Grid panel:** the setup form with live estimates (profit per round trip, return, margin; **i** explains
  them) and the optional stop prices. While a grid runs: total P&L with its four parts, range, round trips,
  stop prices, position, **Grid levels** and **Stop grid**.
- **Stop grid** works the CEX way: cancel every order, then either **close the grid's position at market**
  (reduce-only, at most 0.5 % through the book) or **keep it open**. A position you held before the grid is
  not touched.
- **Halted:** a red banner and **Details and clear**, which gives the same choice. After a halt caused by the
  position changing outside the grid, closing closes the whole position.
- **A kept position** shows as "Open position ›". Its modal shows size, entry, P&L and liquidation price from
  Phoenix, and **Close position** flattens it, which is disabled while a grid runs on that market.
- **RPC cost** in the header opens the RPC usage view: every Triton call and byte by purpose and by method,
  for 1h/24h/7d/30d, with an estimated cost and a 30-day projection.
- **Deep links:** `#rpc`, `#fills`, `#levels`, `#position`, `#setup` and `#market` open those modals.

Charts, prices and the position view come from Phoenix's public API in your browser, so they cost no Triton.
The grid's state is committed to Postgres before every order that depends on it is sent, and a restarted
process picks the grid up. Alerts stay until dismissed, across restarts; the grid's log lines and the RPC
usage are kept there too.

**UI work:** `npm run dev:web` runs Vite with hot reload and proxies `/api` to the bot (`BOT_URL`, default
`http://127.0.0.1:8788`). `npx tsx scripts/dev-server.ts` serves the built terminal on port 8799 over a fake
exchange seeded from the real SOL market, with no chain and no keys. `POST /api/dev/halt` forces a halt there.

## First live run (checklist)

1. Start a tiny grid on SOL: 3 levels, a range of about ±0.3 % around the price, and the smallest size. Two orders should appear (`orders placed; trader id N` in the log).
2. Wait for a fill: the log shows `fill: … → …`, and the counter order should be placed within about a second.
3. Kill the process and start it again. The grid resumes with no duplicate orders, and the RPC totals keep growing.
4. Press Stop. Our orders are gone from the book and the position is unchanged.
5. After about an hour, the RPC page's 30-day projection should be near the design's estimate (about $8 on SOL).

## Development

`npm test`, `npm run typecheck`, `npm run build`.
- `scripts/spike-*.ts` are the throwaway scripts that proved the Phoenix event format (see the spec's "Spike findings").
- The code is this project's own: `src/chain` (send pipeline), `src/vault` (the Hedgin vault program) and
  `src/phoenix` (Phoenix accounts, instructions and API). It started as a copy of `delta-neutral`'s and no
  longer tracks it.
