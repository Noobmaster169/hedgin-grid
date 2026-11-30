# Cutover: from `grid.json` to Postgres

How to move the live bot from the previous version (one grid, kept in `data/grid.json`) to the multi-grid
version (every grid in Postgres). Do the steps in order. Each one says what to run and what to look for.
Stop at the first thing that does not match and read [What can go wrong](#what-can-go-wrong).

## What you are working with

- The live bot runs from the main checkout, `/root/solana/solhedge/research/perps-grid`, on branch
  `feat/grid-terminal`, as `node dist/main.js`. It was started with
  `setsid nohup node dist/main.js >> data/service.log 2>&1 < /dev/null &`. Its page is on port 8788.
  `.env` and `config.json` are in that directory and are not tracked by git.
- It keeps its one grid in `data/grid.json` and its RPC usage in `data/rpc-usage.jsonl`.
- The new version is on branch `feat/multi-grid`. That branch is also checked out in the worktree
  `.worktrees/multi-grid`, so the main checkout switches to its commit detached (git does not allow
  one branch in two worktrees).
- Postgres 14 runs locally on port 5433. The database `perps_grid` (owner `perps_grid`, password
  `perps_grid`) exists and is empty.
- The new bot never reads or writes `data/grid.json`. The one-off import (`npm run import-json`) only reads
  `data/grid.json` and `data/rpc-usage.jsonl`.

Stopping the old bot with SIGTERM leaves every order on the book: its shutdown only writes the last minute
of RPC usage. While no bot runs, fills are not countered and stop prices are not watched. The new bot's
first book check finds those fills from the position and places the counter orders. Keep the gap short.

All commands run in the main checkout:

```
cd /root/solana/solhedge/research/perps-grid
node --version          # v22 or later, the node the bot runs with
```

## 1. Snapshot

The bot's state, Phoenix's view of the vault, the grid file and the commit the old bot runs from:

```
curl -s http://127.0.0.1:8788/api/state > data/cutover-state-before.json
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(s.trader)' data/cutover-state-before.json
curl -s https://perp-api.phoenix.trade/v1/view/trader/<trader printed above> > data/cutover-phoenix-before.json
cp data/grid.json data/grid.before-cutover.json
git rev-parse HEAD > data/cutover-old-commit
git status --short       # must print nothing (.env, config.json and data/ are ignored)
```

The snapshots go under `data/` (not tracked by git, and they survive a reboot). Print the grid in one line. Run the same command on the state after the cutover (step 6) and compare:

```
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const g=s.grid;console.log(g.config.symbol,g.status,"level",g.e,"trader id",g.traderId,"position",s.view.positionLots,"orders",Object.entries(g.resting).map(([k,r])=>k+":"+r.side+"@"+r.priceTicks+"x"+r.remainingLots).join(" "))' data/cutover-state-before.json
```

Look for: status `running`, a trader id (not `null`), and the orders you expect. If the grid is not
running, decide first whether to move it at all (a halted or stopped grid is imported as it is).

## 2. Stop the old bot

```
pgrep -af "node dist/main.js"
ls -l /proc/<pid>/cwd          # must point to /root/solana/solhedge/research/perps-grid
kill -TERM <pid>
sleep 6; pgrep -af "node dist/main.js"; ss -ltn | grep 8788
```

Look for: the last two commands print nothing. `tail -n 5 data/service.log` shows no error. Do not use
`kill -9`: it would skip writing the last minute of RPC usage (nothing else is lost).

## 3. Switch to the new version and build

```
git switch --detach feat/multi-grid
git log --oneline -1           # the feat/multi-grid commit you mean to run
npm ci
grep -q '^DATABASE_URL=' .env || printf '\nDATABASE_URL=postgres://perps_grid:perps_grid@127.0.0.1:5433/perps_grid\n' >> .env
psql postgres://perps_grid:perps_grid@127.0.0.1:5433/perps_grid -c '\dt'
npm run build
```

Look for: `psql` connects and prints `Did not find any relations.` (a `pg_wrapper` warning before it is harmless) (the database is empty; the import
migrates it). `npm run build` ends without errors. `config.json` keeps `"port": 8788`.

The checkout is now detached at that commit. Later commits on `feat/multi-grid` do not move it. To run a
later version: stop the supervisor (`kill -TERM "$(cat data/supervise.pid)"`, see step 5), `git switch --detach
feat/multi-grid` again, `npm ci && npm run build`, and start it (step 5). No import: the database already holds
the grid.

## 4. Import

The old bot treated the whole vault as this grid's margin; the new one asks how much of it this grid may use.
If this is your only grid and the vault holds no position on another market, the largest sensible budget is
**the account's equity on Phoenix minus the grid's net P&L so far** (as the bot books it: matched profit − fees +
funding + floating). Not the whole collateral: the collateral already holds the grid's realised profit, and the
bot sets aside each grid's budget plus everything the grid has made (its budget left), so a budget of the whole
collateral makes Free show minus the grid's net profit, with an `over-allocated` alert and every Start refused
until the account gains that much. A smaller budget frees the rest for other grids and moves this grid's
estimated liquidation prices closer. The budget cannot be changed later: to change it, stop the grid and start a
new one.

Run the import once without `--budget`. It writes nothing (it exits 2, refusing for want of a budget) and prints the figure, read from Phoenix's public
trader view (its `portfolioValue`, the equity) and funding history at that moment:

```
npm run import-json
```

Look for the line `the largest budget that leaves Free at $0 (this the only grid and no other position): $…`.
Round it down to a dollar and import with it:

```
npm run import-json -- --budget <usd>
```

If Phoenix's API could not be read, the import prints the grid's net P&L and the formula instead: take the
equity from the trader view yourself, at the same time (the trader account is the one step 1 printed), and
subtract the net P&L the import printed:

```
curl -s https://perp-api.phoenix.trade/v1/view/trader/<trader> | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).portfolioValue.ui))'
```

If the vault holds positions on other markets, the import names them and prints no figure: their margin is set
aside too, so the budget must be smaller; check Free on the page after the start. A budget above the printed
figure is not refused: the import adds a `note:` line saying how far below $0 Free will show.

Without `--budget` (for a running or halted grid) it prints the grid, the margin it needs and the smallest
budget the margin check accepts, and refuses (exit 2) having written nothing. It also refuses (exit 2, nothing
written) a budget below the margin the grid needs, or one whose estimated liquidation price falls inside the
grid's range: the same two rules Start applies. It refuses as well when anything answers on the page's port,
when a bot of the new version holds the vault, or when the database already has a grid or RPC usage. It reads
Phoenix's public API for the market and its mark price. A good run prints, for example (a 0.49 SOL an order
grid, one buy filled at $133.50, the mark at $137.42, no fees, a vault of $1000 collateral; the figures are
`src/margin.ts`'s; Free is then $0):

```
read …/data/grid.json: a running SOL grid
read …/data/rpc-usage.jsonl: 2875 lines
  SOL running, range 120–150 in 20 levels, mark $137.42
  budget $1000.00: margin needed $27.93, margin Phoenix reserves (est.) $26.93, budget left $1001.92
  Est. liq. price (this grid's budget): none / $340.67, beside the range 120–150
  the grid's net P&L so far, as the bot books it: $1.92 (matched $0.00 − fees $0.00 + funding $0.00 + floating $1.92 at the mark)
  the largest budget that leaves Free at $0 (this the only grid and no other position): $1000.00 = the account's equity on Phoenix $1001.92 − the grid's net P&L so far
imported grid 1: SOL running, 120–150 in 20 levels, empty level 9 (started at 10), trader id 4242
  20 resting orders, grid position 0.49 SOL, 0 round trips, 1 fill records
  grid profit $0.00, fees $0.00, funding $0.00, floating $1.92 at the mark below
  margin budget $1000.00 (--budget), checked at Phoenix's stats/latest mark price $137.42
RPC usage: 2875 minutes, 38112 rows written, 0 lines skipped (unreadable)
done. grid.json and rpc-usage.jsonl were only read; nothing in data/ changed.
```

Check against the snapshot: the level, the trader id, the number of orders and the round trips are the
ones in `data/cutover-state-before.json`; the grid profit and fees are what the old page showed.

The budget changes nothing on the book. It is set aside for the grid: new grids can only take what is free,
the account's equity that no grid's budget (and no other position's margin) holds (see the README's "Budgets
and what the numbers mean"). The liquidation prices it prints are the page's `Est. liq. price (this grid's
budget)`: where the grid would be liquidated if its budget were all it had. They are the bot's estimate: while
every grid stays inside its own estimated prices, the budgets fit the account and any position outside your
grids stays within the margin set aside for it, Phoenix's real liquidation should be at or beyond them. That
rests on the bot's reading of Phoenix's margin rules, which `npm run check-margin` compares with Phoenix's own
figures (step 6); Phoenix's figures are the ones that count. After the start, `/api/state` shows the budget as
`grid.config.marginBudgetUsd`.

If the last line says `RPC usage import FAILED` (exit 1), the grid is imported and only the usage history
is short. It cannot be completed later: a second import is refused once the grid exists. The RPC page then
misses part of the history from before the cutover. Trading is not affected. Go on with step 5.

## 5. Start the new bot

```
setsid nohup npm run supervise >> data/supervise.log 2>&1 < /dev/null &
sleep 15; tail -n 40 data/service.log
```

`npm run supervise` runs the bot and starts it again whenever it exits on its own (a crash, a database outage
that cost it the vault's lock, the database unreachable at startup), waiting 5 s and up to 60 s between tries; it
stops for good when the bot was asked to stop or refused to start for a reason a restart cannot fix (its
configuration, the vault's access, another process on the vault), and writes one line to `data/service.log` each
time it starts the bot, with why. To stop the bot, stop the supervisor: `kill -TERM "$(cat data/supervise.pid)"`
(it passes the signal to the bot, which leaves its orders on the book, and exits once the bot has).

Look for, after the start time:
- `[supervise] started the bot (pid …): first start`
- `perps-grid on http://127.0.0.1:8788`
- `[start] SOL #<grid id>: resumed SOL grid at level <the level of the snapshot>` (the grid id the import printed)
- no line with `HALT` and none with `[error]`

If fills happened while no bot ran, the log shows them as found by the book check, followed by their
counter orders. That is expected.

## 6. Verify

```
curl -s http://127.0.0.1:8788/api/state > data/cutover-state-after.json
node -e '<the one-line print from step 1>' data/cutover-state-after.json
curl -s https://perp-api.phoenix.trade/v1/view/trader/<trader> > data/cutover-phoenix-after.json
node -e 'for (const f of process.argv.slice(1)) console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(f,"utf8")),null,1))' data/cutover-phoenix-before.json > data/cutover-phoenix-before.txt
node -e 'for (const f of process.argv.slice(1)) console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(f,"utf8")),null,1))' data/cutover-phoenix-after.json > data/cutover-phoenix-after.txt
diff data/cutover-phoenix-before.txt data/cutover-phoenix-after.txt
```

Look for:
- the grid's line is the same as before: status `running`, the same level, trader id, orders and position.
  If fills happened during the gap, the level and position moved by those fills and the orders moved with
  them (each filled order replaced by its counter one level away).
- in Phoenix's view, the market's position size and the vault's open orders are the same as before. Values
  that follow the price (P&L, funding, collateral, portfolio value) differ, and that is fine.
- the page at `http://127.0.0.1:8788` shows the grid running with the same P&L as before, and the RPC page
  shows the old usage history.

Then compare the bot's margin figures with Phoenix's own, right after the bot is up:

```
npm run check-margin
```

It reads the bot's `/api/state` and Phoenix's public trader view and prints the collateral, equity, initial,
maintenance and cancel margin and the grid's initial margin side by side; it sends nothing. Look for: exit 0 and
the last line `ok: every checked figure is within tolerance`. A row marked `FAIL` means one of the bot's
assumptions about Phoenix's margin rules is wrong, or (for the margin rows) a position or resting orders the bot
does not count as Phoenix does (orders on a market with no grid, a position held on the grid's market from before
the grid). The grid keeps trading either way; Phoenix's figures are the ones that count. Note the failing row
and tell the developer before starting a second grid on the bot's Free figure.

Keep `data/grid.json`, `data/grid.before-cutover.json` and `data/rpc-usage.jsonl`. They are the way back.

## 7. Going back

The old version's `data/grid.json` is untouched, so rolling back is starting the old version again:

```
kill -TERM "$(cat data/supervise.pid)"              # stop the supervisor and the new bot; its orders stay on the book
sleep 8; pgrep -af "supervise.sh|node dist/main.js"  # must print nothing
git switch --detach "$(cat data/cutover-old-commit)"  # the commit the old bot ran from (step 1)
npm ci && npm run build
setsid nohup node dist/main.js >> data/service.log 2>&1 < /dev/null &
```

Two things to know before you do it:
- Fills that happened while the new bot ran are not in `grid.json`. The old bot's first book check treats
  them as fills it missed: the orders come out right (it works from the position), the fill history is
  coarser, and its P&L does not include them in detail.
- A grid started on the new bot does not exist for the old one. Its orders would stay on the book with no
  bot managing them. Stop every grid you started on the new bot (on its page) before rolling back, or roll
  back only while the imported grid is the only one.

`DATABASE_URL` in `.env` does no harm to the old version: it does not read it.

**From the moment the old bot runs again, the database's copy of the grid is stale.** The old bot keeps
trading, records fills only in `grid.json`, and may stop or close the grid. The database still holds the
grid as it was at the rollback (its level, orders, round trips and P&L), the RPC usage, and anything the
new bot wrote. Before any later cutover, delete that copy, then import again. Steps 1 and 2 first (the old
bot must be stopped), then step 3. This time step 3's check that `psql` prints `Did not find any relations.`
does not apply: the tables exist from the first cutover, and that is expected.

**Before the reset, every grid you started on the new bot must have been stopped (on its page, while the new
bot ran).** The reset deletes their records, and their orders would stay on the book with no bot managing
them: neither the old bot nor the re-imported grid knows of them. Then:

```
npm run import-json -- --reset                 # prints what it would delete; deletes nothing
npm run import-json -- --reset --yes-delete    # deletes it, in one transaction
npm run import-json                            # step 4 again
```

The reset refuses while anything answers on the page's port or while a bot holds the vault's lock. It
deletes, for the vault's account, every grid with its orders, fills, order transactions, events and P&L
snapshots, the alerts and the funding rows; and every RPC usage row (usage is not kept per account). The
account row stays. Read the counts of the first command before running the second.

## What can go wrong

| What you see | What it means | What to do |
|---|---|---|
| import: `something answers on http://127.0.0.1:8788/api/state` | a bot is still running | step 2: stop it, then import |
| import: `another perps-grid process is trading vault …` | a bot of the new version is running | stop it. If it was started before the import, check `/api/state` before importing (a grid it started blocks the import) |
| import: `the account already has 1 grid in the database` | either the import already ran in this cutover (a second run by mistake), or this is a cutover after a rollback and the database holds the stale grid of the first one | a second run by mistake: do not import again, start the bot (step 5). After a rollback: reset first (`npm run import-json -- --reset`, then `-- --reset --yes-delete`; see step 7), then import |
| import: `the database already holds RPC usage` | the import ran, or the new bot ran, before | as above: after a rollback, reset first |
| import: `… was caught while it was starting (running, no trader id)` | the old bot was stopped in the middle of a Start | roll back (step 7), let the old bot finish the Start or stop the grid there, then start again from step 1 |
| import: `cannot read Phoenix's market data: …; nothing was written` | Phoenix's API is unreachable or answered with an error or an unexpected shape | try again in a minute. If it stays down, the old bot cannot start either (it reads the same API at startup): wait for it, the orders wait on the book |
| import: `--budget is required for a running grid` | no `--budget` was given; nothing was written | step 4: the lines above it show the margin the grid needs and the smallest budget accepted |
| import: `--budget $… is refused: this grid needs $… of initial margin` or `… could be liquidated near $…, inside its own range` | the budget is below what the grid needs, or too small to carry it to the ends of its range; nothing was written | a larger budget (up to the largest budget the import prints: equity − the grid's net P&L). If even that is refused, the vault cannot carry this grid: roll back (step 7) and stop or resize it on the old bot |
| page: `over-allocated` right after the cutover | the budget is above the account's equity − the grid's net P&L (the import's `note:` line said so); Starts of new grids are refused | nothing is at risk: the grid trades as before. It clears once the account's equity grows by the shortfall. To fix it now: stop the supervisor, `npm run import-json -- --reset --yes-delete` (step 7), import again with the printed figure, start again |
| import: `margin rules unknown`, `Phoenix does not list the market` | Phoenix's API did not give what the import needs | try again in a minute. Nothing was written |
| import: `tick size or lot size changed since the grid started` | Phoenix changed the market's ticks or lots | the grid's levels no longer mean the same prices: do not import. Roll back and stop the grid on the old bot |
| import: `Invalid config: databaseUrl: missing` / `cannot reach the database` | `.env` has no `DATABASE_URL`, or Postgres is down | step 3. Check `psql` connects |
| bot exits at startup: `another perps-grid process is trading vault …` (exit 2) | a second process holds the vault's lock | `pgrep -af "node dist/main.js"`: leave one running |
| bot exits at startup: `cannot reach the database (DATABASE_URL): …` (exit 3), and `[supervise] … the database could not be reached (exit 3); starting it again in … s` | Postgres is down or the URL is wrong | the supervisor keeps trying (every 60 s at most). Fix the URL (then stop the supervisor and start it again) or start Postgres. The orders wait on the book |
| `lost the lock on vault …: exiting, so that two processes never trade it` | the database went away while the bot ran (the lock lives in it) | nothing, if it runs under the supervisor: it starts the bot again, which picks every grid up. The orders wait on the book meanwhile |
| `[supervise] the bot exited 2 …` after `another perps-grid process is trading vault …`, with no other bot running (`pgrep -af "node dist/main.js"` shows none) | a Postgres session still holds the vault's lock (an advisory lock, released only when the session that took it ends): a process that has not exited yet (an import, a bot started by hand), or the connection of one that has, which Postgres has not yet seen close (rare on one host: a process that exits closes its connection at once) | see who holds it: `psql postgres://perps_grid:perps_grid@127.0.0.1:5433/perps_grid -c "select a.pid, a.client_port, a.backend_start, a.state_change from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.objsubid = 1"`, then `ss -tnp \| grep <client_port>` for the process on the other end. If one is listed, it still runs: stop it (`kill -TERM <its pid>`). If none is, the session is left from a process that is gone: end it with `psql … -c "select pg_terminate_backend(<pid from the first query>)"`. Start the supervisor again (step 5) once the first query prints no row |
| bot exits at startup: `Cannot trade vault …: …` (exit 2) | the delegation expired, lost the Phoenix permission, or the vault has no Phoenix trader | renew the delegation, start again. Rolling back does not help: the old bot checks the same |
| `HALT: position … is not a whole number of grid orders` or `… is beyond the grid's range` | the position does not match the grid: a trade outside the grid, a liquidation, or a `grid.json` older than the chain | the grid has cancelled its orders and left the position. Fix forward on the page: **Details and clear**, then keep or close the position |
| `HALT: none of our orders are on the book (wrong trader id?)` | the book check found none of the grid's orders | compare the trader id with the snapshot and Phoenix's view. The orders are cancelled; clear the grid on the page |
| `HALT: unexpected … order at $… on the book` | an order on the market the grid did not place | someone else placed it (`delta-neutral` on the same vault?). Clear the grid on the page |

Roll back when the new bot cannot run at all for a reason you cannot fix in a few minutes (a crash at
startup, a bug), and the grid is not halted. Fix forward for configuration and database problems, and
after a halt: a halt has already cancelled the orders on the chain, so the old bot would find the same
mismatch.
