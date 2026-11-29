# A standalone grid product: user-owned grids in a program, run by a constrained relayer

Date: 2026-11-30
Status: long-term direction. Not ready to build: the section "To verify first" lists what decides
whether it can be built this way at all.

Builds on: [2026-11-30-multi-grid-design.md](2026-11-30-multi-grid-design.md) (its service becomes
this product's relayer).

## Intent

Today the grid runs from one Hedgin vault, with a delegate key that the operator holds. The long-term
product is its own thing, not part of Hedgin: anyone connects a wallet, funds a grid, and a relayer
keeps the grid's orders in place on Phoenix. The user's money sits in a Phoenix trader account owned
by a program-derived address that belongs to their grid. The relayer can trigger the grid's orders
and nothing else.

The sentence that defines the product: **the relayer can do only what the user's grid would do, and
the user can always leave without it.**

## Why a program, and not more delegates

A Hedgin delegate with the Phoenix permission can place any order on any market at any price. That is
acceptable when the operator and the owner are the same person. It is not acceptable for other
people's money: a leaked relayer key could drain every vault it serves by trading each against an
account the thief controls on a thin market. No amount of care with the key changes what the key is
allowed to do.

So the rule is moved from the relayer's good behaviour to the program's checks. The grid's range,
levels and size are written on chain when the user creates it, and the instruction the relayer calls
accepts only an order that is one of that grid's orders.

## Goals

- A user creates, funds, stops and withdraws a grid with their own wallet. No one else can move
  their funds.
- The relayer's key, if stolen, can place only orders the grid's owner already agreed to, on the
  owner's market, at the owner's prices and size.
- A user can stop and exit at any time without the relayer being alive or willing.
- Each grid is isolated: its own margin, its own position, its own liquidation. Two grids on the same
  market, by the same user or different users, do not interact.
- The relayer's costs grow with markets, not with users: one stream and one book read per market
  serve every grid on it.
- The relayer earns a fee the program computes and caps.

## Non-goals

- Pooled funds, shares, or a vault others deposit into. One grid, one owner.
- Strategies other than the neutral arithmetic grid, at first.
- A token, governance, or points.
- Running without a relayer. The grid needs someone to place counter orders; the design makes that
  someone replaceable and powerless beyond the grid, not unnecessary.

## Anti-goals (a failure even if it "works")

- Any instruction the relayer can call that moves value out of a grid other than the capped fee.
- A grid whose owner cannot exit because the relayer, the web app, or the team is gone.
- A relayer that needs a per-user secret. It holds one key that is worthless outside the program's
  checks.
- A program so permissive "for flexibility" that the relayer can effectively trade at will (for
  example, an order instruction that takes a free price).

## The parties and what each can do

| Party | Holds | Can | Cannot |
|---|---|---|---|
| Owner | their wallet | create, fund, change stop prices, stop, close the position, withdraw, close the grid | — |
| Relayer | one hot key, listed in the program's config | place the grid's own orders, record fills, re-place after a cancel, stop a grid whose stop condition holds on chain, collect the accrued fee to the treasury | withdraw, deposit, change parameters, place any other order, close a position outside a stop condition |
| Anyone | nothing | read everything; later, call the relayer's instructions too (see "Open relaying") | — |
| Admin | a multisig | set the fee cap, list and unlist relayers, pause new grids | touch a grid's funds or parameters, stop an owner from exiting (pause never blocks exit) |

## Design

### Accounts

```mermaid
erDiagram
    CONFIG ||--o{ GRID : "governs"
    OWNER ||--o{ GRID : "owns"
    GRID ||--|| PHOENIX_TRADER : "is the authority of"
    GRID }o--|| PHOENIX_MARKET : "trades"

    CONFIG {
        pubkey admin "a multisig"
        pubkey_list relayers
        pubkey treasury
        u16 fee_bps_cap
        bool new_grids_paused
    }
    GRID {
        pubkey owner
        u16 index "the owner's nth grid"
        pubkey market "the Phoenix orderbook"
        u64 lower_ticks
        u64 step_ticks "level k = lower + k x step"
        u16 levels
        u64 size_lots
        u64 stop_below_ticks "0 = none"
        u64 stop_above_ticks "0 = none"
        u16 fee_bps
        u16 e0 "empty level at creation"
        u16 e "empty level, from the last sync"
        u64_bitmap resting "levels believed to hold an order"
        i64 last_position_lots
        u64 fee_owed
        u8 status "running, stopping, stopped"
        u64 deposited
    }
    PHOENIX_TRADER {
        pubkey authority "the grid PDA"
        i64 position
        u64 collateral
    }
```

- **Grid** is a program-derived account: `["grid", owner, index]`. It stores the strategy, and it is
  the authority of its own Phoenix trader account. That is the same arrangement as a Hedgin vault and
  its trader, with one difference that matters: one trader per **grid**, not per user.
- **One trader per grid** gives isolation for free. The trader's position is the grid's position (no
  "position before the grid" to subtract), its collateral is the grid's margin (a real wall, not a
  budget), a liquidation takes that grid only, and "cancel all" means that grid's orders. Two grids
  on one market are two traders. Every limit the multi-grid service has to work around disappears.
- **Levels are arithmetic on chain**: level `k` is `lower_ticks + k × step_ticks`. The program can
  compute any level's price from an index, so the relayer never supplies a price.

### What the relayer's instruction checks

`place(grid, level_indexes[])` is the heart of the product. For each index, the program:

1. **Settles the trader, then reads its position.** Phoenix keeps an active trader's fills in a live
   state and writes them to the account only when the trader is settled; the settle instruction is
   permissionless. The program calls it and reads the position that results.
2. **Derives the empty level from the position**: `e = e0 − position ÷ size_lots`. This is the same
   invariant the bot's book check uses today (the position is the truth), now checked on chain.
3. **Marks what filled.** Every level the empty level passed since the last sync has filled: its bit
   in `resting` is cleared. The fee on that filled size is added to `fee_owed`.
4. **Accepts the order only if** the level is not the empty level, its `resting` bit is clear, and
   its side is the one the grid dictates: a buy below the empty level, a sell above.
5. **Builds the order itself**: price from the index, size `size_lots`, post-only, **no slide** (an
   order that would cross is rejected rather than moved to another price), this grid's market. Sets
   the bit.

What that leaves a thief with the relayer key able to do: place the grid's own missing orders, at the
grid's own prices. That is the service the owner asked for.

| Attack | Why it fails |
|---|---|
| Place an order at a bad price | the program computes the price; the relayer passes an index |
| Place the wrong side (a sell far below the market) | side comes from the level's place against the empty level, and post-only without slide rejects a crossing order |
| Place the same level many times to build a huge position | the `resting` bit; and the trader's own collateral bounds what Phoenix accepts |
| Trade the grid against the thief's account | only by filling the grid's resting orders at the grid's prices, which any taker may do and which is the grid working |
| Withdraw | no relayer instruction moves collateral out, except the capped fee to the treasury address in the config |
| Refuse to serve | the owner stops and exits alone; with open relaying, anyone else serves |

### The other instructions

| Instruction | Signer | Does |
|---|---|---|
| `create_grid` | owner | writes the parameters, creates the grid's Phoenix trader, deposits. Checks the margin the same way the bot's Start does today: refuses a grid that could be liquidated inside its own range |
| `deposit` | owner | adds collateral |
| `set_stops` | owner | changes the stop prices |
| `place` | relayer | above |
| `resync` | relayer | cancels all of the grid's orders and clears `resting`, so every level can be placed again. For the case the bitmap cannot see: Phoenix's risk engine cancelled an order without filling it. Rate-limited per grid |
| `trigger_stop` | relayer | only if the market's mark price on chain is at or beyond a stop price: cancels all, closes the position with a reduce-only market order whose worst price the program caps against the mark, sets `stopped` |
| `stop` | owner | cancels all; optionally closes the position (the owner sets the slippage) |
| `withdraw` | owner | collateral out. While running, only what the grid's margin check does not need; everything once stopped and flat |
| `close_grid` | owner | closes the accounts of a stopped, empty grid and returns the rent |
| `collect_fee` | relayer | moves `fee_owed` from the grid's collateral to the treasury |

**Exit never depends on anyone.** `stop`, `withdraw` and `close_grid` need only the owner's signature
and Phoenix. They work with the relayer offline, the web app gone and new grids paused.

### Fees

The fee is a share of what the grid trades: `fee_bps` of each filled order's notional, fixed when the
grid is created and never above the config's cap. The program computes it at sync from the levels
that filled and their prices, so the relayer cannot claim more than the grid actually traded. The
relayer pays the Solana fees of its own transactions and is made whole by this fee.

A share of profit instead was considered and dropped: profit needs a price for the open inventory at
the moment of charging, which is a second oracle dependency for no gain in fairness.

### The relayer service

The relayer is the multi-grid service with three changes:

| | Multi-grid service | Relayer |
|---|---|---|
| Grids come from | the operator's Start on the page | the program's accounts: a subscription to accounts owned by the program finds every new grid and every parameter change |
| An "account" is | the one vault | each grid's trader |
| Sends | vault instructions as the delegate | the program's `place`, `resync`, `trigger_stop` as the relayer |

What carries over unchanged: the per-market feed, the fill stream (now matching many traders per
market instead of one), the hot path, the book check as the safety net, the Postgres model (an
`account` row per grid's trader, plus the owner's wallet).

What scale changes:

- **Stream and book reads are per market.** A thousand grids on SOL cost one SOL stream and one SOL
  orderbook read per check; the book is decoded once and filtered by a thousand trader ids.
- **The position comes from the fill event**, which carries the trader's position after the fill. The
  bot already uses it. A per-grid settled read happens only when an event cannot explain a position.
- **Sending is the bottleneck.** Every counter order is its own transaction and each write-locks its
  market's orderbook. Several relayer keys send in parallel; the program lists them all.
- **Several relayer processes** need the stateless-worker design the multi-grid spec defers
  (approach C there).

### The web app

Connect a wallet, pick a market, set a range, levels, investment and stop prices, sign once
(`create_grid` with the deposit). After that the app reads: the grid's account from the chain, its
fills and P&L from the relayer's API. Stop and withdraw are signed in the wallet. The app is a
convenience: everything it does is an instruction anyone can build.

The relayer's API is read-only for users. It never takes an instruction to act; the chain is the only
way to tell it what to do.

### Open relaying (later)

Because `place` can only do what the grid dictates, it does not need to be restricted to listed
relayers for safety. Restricting it at first is about the fee (who earns it) and about keeping the
first version simple. Opening it, with the fee going to whoever placed the order, makes liveness a
market: if the team's relayer stops, anyone can run one and be paid.

## How a grid lives

```mermaid
sequenceDiagram
    actor O as Owner
    participant P as Grid program
    participant X as Phoenix
    participant R as Relayer
    O->>P: create_grid(range, levels, size, stops) + deposit
    P->>X: create the grid's trader, deposit collateral
    R-->>P: sees the new grid account
    R->>P: place([all levels but the empty one]), four per transaction
    P->>X: post-only orders at the grid's prices
    Note over X: a taker fills the buy at level 4
    X-->>R: fill event (stream)
    R->>P: place([5])
    P->>X: settle the trader, read the position
    P->>P: empty level is now 4, level 4 filled, fee accrued
    P->>X: sell at level 5
    Note over X: the mark falls through the stop price
    R->>P: trigger_stop()
    P->>X: check the mark, cancel all, reduce-only close (capped)
    O->>P: withdraw + close_grid
    P->>O: collateral and rent
```

## Risks that remain

| Risk | What limits it |
|---|---|
| A bug in the program | the checks are few and each is small; audit before public funds; a cap on deposits per grid and in total, raised over time |
| The program's upgrade key | a multisig with a delay; the goal is to freeze it once the design has settled |
| Phoenix (its program, its risk engine, its oracle) | not ours to limit. Grids are isolated from each other but all stand on Phoenix |
| A manipulated mark price triggering stops | the stop reads Phoenix's own mark, the same one its liquidations use; the close's price is capped; owners choose their stops |
| A relayer that is slow or absent | orders already resting keep working; counter orders are late; the owner can exit; open relaying later |
| The owner's inventory when the price leaves the range | the product's nature, not a flaw: it is what stop prices are for, and the app must say so before the first deposit |
| Regulation of an interface that lets the public trade perps | a legal question to answer before a public launch, not an engineering one |

## To verify first

These decide whether the design above can be built, and each can be answered by a small spike before
any product code is written. They are ordered by how much depends on them.

1. **Can a new program create and trade Phoenix trader accounts by CPI?** The Hedgin vault does it,
   and Phoenix's data shows a PDA index and a subaccount index on every trader, so the mechanism
   exists. What is not known: whether registering a trader is open to any program or needs Phoenix to
   approve the program or each trader (the code checks "ready" capability flags on a trader, which
   suggests an onboarding step). If each trader needs approval, the product needs an arrangement
   with Phoenix; if only whole programs are approved, one arrangement. Ask Phoenix.
2. **Does settle-then-read work inside the same instruction, and what does it cost?** The whole
   safety argument rests on the program reading a true position. One place order through the Hedgin
   vault already costs about 300k compute units; settle adds to that. If one `place` of one level
   does not fit comfortably in a transaction, the checks have to be restructured.
3. **Can the program read the market's mark price cheaply?** It lives in Phoenix's perp asset map, a
   1.6 MB account. Reading one entry at a known offset is cheap in principle; confirm it, and that
   the offset is stable or discoverable.
4. **Does Phoenix expose post-only without slide through CPI**, and does a rejected crossing order
   fail the instruction cleanly?
5. **What happens to the invariant under a partial liquidation or ADL?** The position then changes
   by an amount that is not a multiple of the order size. The program must detect it (the division in
   step 2 leaves a remainder beyond what partial fills explain) and put the grid in a state where
   only the owner can act.
6. **Rent and minimums.** The cost in SOL to create a grid and its trader, and whether Phoenix has a
   minimum collateral per trader.

## Order of work

1. **Spikes** for the six questions. The answer to the first can end or reshape the project.
2. **Multi-grid service** (its own spec). It is needed anyway and is most of the relayer.
3. **Program, with one relayer and the team's own money**, on mainnet behind a deposit cap of zero for
   everyone else. The relayer service gains the program's instructions and the account subscription.
4. **Web app** for the owner's side.
5. **Audit**, then a small public cap, raised in steps.
6. **Open relaying**, more grid modes.

## Approaches

**A. A purpose-built grid program with one Phoenix trader per grid (chosen).** Described above.
- For: the relayer's power is exactly the grid; isolation per grid; exit without the relayer.
- Against: a new program to write, audit and maintain, and it depends on Phoenix allowing it.

**B. Stay on Hedgin vaults and give each user a vault with the relayer as delegate.**
- For: nothing to build on chain.
- Against: the delegate can place any order, so a stolen relayer key is every user's loss. The
  product would be asking for the trust this design exists to avoid. It also is Hedgin, which the
  product is meant not to be.

**C. Add a "grid-only" delegate permission to the Hedgin vault program.**
- For: reuses a deployed, working program; the same on-chain checks could live there.
- Against: it ties the product to Hedgin's program, upgrade key and roadmap, and a vault holds many
  strategies under one cross-margin trader, so grids would still not be isolated from each other.

**D. No program: users delegate trading on their own Phoenix account to the relayer, if Phoenix
offers such a delegation.**
- For: the least code.
- Against: whatever Phoenix's delegation allows is what a stolen key can do, and nothing suggests it
  can be narrowed to "this grid's orders only".

A is chosen because it is the only one where the answer to "what can the relayer do with my money?"
is short and enforced by code the user can read.

## Calls made here that are yours to overturn

- One Phoenix trader per grid, not per user. It costs rent per grid and buys isolation and a simple
  invariant.
- The relayer never supplies a price. Geometric or custom levels would need the levels stored rather
  than computed.
- Post-only without slide for relayer orders. The bot uses slide today for convenience; on chain it
  would let an order rest away from its level.
- A fee on traded notional, capped in the config, rather than a share of profit or a subscription.
- Listed relayers first, open relaying later.
- The relayer's API is read-only; users act only through the chain.
