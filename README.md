# perps-grid

A minimal futures grid bot on Phoenix perps, traded from a **Hedgin vault** as its delegate. You set a
range, a number of levels and a dollar size per order in the page. The bot places post-only limit
orders across the range: buys below the price, sells above. Every time one fills, it places the
opposite order one level away (a buy at $99 fills → sell at $100).

Design: [docs/superpowers/specs/2026-11-27-perps-grid-design.md](docs/superpowers/specs/2026-11-27-perps-grid-design.md).

## How it works

- **Fills come from Triton's Dragon's Mouth gRPC stream.** It carries every confirmed transaction on the
  market's orderbook. The bot decodes Phoenix's fill events (tag 3 and tag 5 maker fills, tag 6 for our
  own market orders) and places the counter order within about a slot. Every fill event carries the
  position after it, so the position shown stays current without an RPC read; a position the grid can't
  explain triggers a book check about 2 s later. Bandwidth is about $0.25–2.50/month depending on the market.
- **A full check runs every 5 min**, at startup, each time the stream connects (the first time too, which covers fills between placing the orders and the stream coming up) and about 2 s after a failed order.
  It reads the orderbook (1.6 MB) and the vault's settled position. The **position is the
  truth**: the grid works out where it should be from the position, records any fills the stream missed
  ("found by book check") and re-places any missing order. This covers orders Phoenix's risk engine
  cancelled too. It costs about $1.20/month (it was $5.90 at the old 60 s).
- **The page is pushed, not polled.** The bot sends its full state on every change over server-sent events
  (`GET /api/events`); the page only polls `/api/state` while that connection is down. Market data comes
  straight from Phoenix's public websocket in the browser: mark and stats, candles, order book, trades and
  the vault's `traderState` (which triggers re-reading the position view). None of it costs RPC.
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
```

The gRPC stream (Dragon's Mouth) is worked out from that link: the same host on port 443, with the
link's token sent as the `x-token` header. Set `GRPC_URL` / `GRPC_TOKEN` only to override it, for
example to use Riptide (`https://riptide.rpcpool.com:443`). Your Triton account needs Dragon's Mouth
(shared gRPC) enabled; if it isn't, the log shows `fill stream error` with a 403 / permission message.

`config.json` is optional:

| Setting | Default | What it does |
|---|---|---|
| `bookCheckSeconds` | `300` | how often the full book and position check runs (a safety net: the fill stream drives the grid, and a check also runs each time the stream connects, ~2 s after a failed order, and when a fill shows a position the grid cannot explain) |
| `port` | `8787` | the page's port |
| `priorityFee` | `"high"` | priority fee level for transactions |
| `pricing` | `{ "perMillionCalls": 10, "perGb": 0.08 }` | the rates the RPC page uses to estimate cost |
| `dataDir` | `"./data"` | where `grid.json` and the RPC usage history are written |

The vault must already have Phoenix collateral, and its delegate needs the Phoenix permission. Use
`delta-neutral`'s `check` and `margin add`.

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
  them). While a grid runs: range, round trips, spread earned, position, **Grid levels** and **Stop grid**.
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
The grid's state is saved to `data/grid.json` after every change, and a restarted process picks the grid up.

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
