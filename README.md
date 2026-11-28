# perps-grid

A minimal futures grid bot on Phoenix perps, traded from a **Hedgin vault** as its delegate. You set a
range, a number of levels and a dollar size per order in the page. The bot places post-only limit
orders across the range: buys below the price, sells above. Every time one fills, it places the
opposite order one level away (a buy at $99 fills → sell at $100).

Design: [docs/superpowers/specs/2026-11-27-perps-grid-design.md](docs/superpowers/specs/2026-11-27-perps-grid-design.md).

## How it works

- **Fills come from Triton's Dragon's Mouth gRPC stream.** It carries every confirmed transaction on the
  market's orderbook. The bot decodes Phoenix's fill events and keeps the ones where our vault's trader
  was the maker, then places the counter order within about a slot. Bandwidth is about $2.50/month on SOL.
- **A full check runs every 60 s**, at startup and after a stream reconnect. It reads the orderbook (1.2 MB) and the vault's settled position. The **position is the
  truth**: the grid works out where it should be from the position and re-places any missing order.
  This covers fills the stream missed and orders Phoenix's risk engine cancelled. It costs about $5.50/month.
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
| `bookCheckSeconds` | `60` | how often the full book and position check runs |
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
npm start                      # http://127.0.0.1:8787  (from your computer: ssh -L 8787:localhost:8787 <host>)
```

- `/`: start and stop the grid. It shows the levels, round trips and spread earned, the activity log, and the halt reason when there is one.
- `/rpc.html`: every Triton call and byte, broken down by method and by purpose (stream, book check, position,
  orders, startup). It has 1h/24h/7d/30d ranges, an estimated cost and a 30-day projection. The history is kept in
  `data/rpc-usage.jsonl`, so it survives restarts.

The grid's state is saved to `data/grid.json` after every change. A restarted process picks the grid up,
checks it against the chain and carries on.

## First live run (checklist)

1. Start a tiny grid on SOL: 3 levels, a range of about ±0.3 % around the price, and the smallest size. Two orders should appear (`orders placed; trader id N` in the log).
2. Wait for a fill: the log shows `fill: … → …`, and the counter order should be placed within about a second.
3. Kill the process and start it again. The grid resumes with no duplicate orders, and the RPC totals keep growing.
4. Press Stop. Our orders are gone from the book and the position is unchanged.
5. After about an hour, the RPC page's 30-day projection should be near the design's estimate (about $8 on SOL).

## Development

`npm test`, `npm run typecheck`, `npm run build`.
- `scripts/dev-server.ts` (`npx tsx scripts/dev-server.ts`) serves both pages over a fake in-memory exchange, with no chain and no credentials.
- `scripts/spike-*.ts` are the throwaway scripts that proved the Phoenix event format (see the spec's "Spike findings").
