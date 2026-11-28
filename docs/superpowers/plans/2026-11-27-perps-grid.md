# perps-grid Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A long-running Node service that runs one neutral futures grid on a Phoenix perp from a
Hedgin vault. It detects its own fills from a Triton Dragon's Mouth transaction stream and places each
counter order within about a slot. It has a localhost web page to start and stop the grid and a second
page that tracks every RPC call and byte.

**Architecture:** The pure grid logic (`grid.ts`) decides every action. A single serialized engine
(`engine.ts`) feeds it fills from the gRPC stream (`stream.ts`) and a 60 s book-plus-position check
(`book.ts`). The engine executes the actions through vault-program instructions copied from
`../delta-neutral`. Every Triton call goes through one meter (`meter.ts`), which feeds
`data/rpc-usage.jsonl` and the RPC page.

**Tech Stack:** Node ≥ 22, TypeScript (ESM, nodenext), vitest. Dependencies: `@solana/web3.js` 1.99.0,
`@coral-xyz/anchor`, `@ellipsis-labs/rise` 0.5.28, `@triton-one/yellowstone-grpc` 10.0.0, `bn.js`,
`bs58`, `zod`.

**Spec:** `docs/superpowers/specs/2026-11-27-perps-grid-design.md`. Read it before any task.

## Global Constraints

- All trading goes through the Hedgin vault program `r2ahBQ6gbPCJ9FxBymYcXuwXi8NmenRry7SE7QR7FAt`
  as the vault's delegate. Never place Phoenix instructions directly from a wallet.
- The live loop never calls Phoenix's HTTP or WS API. One-off startup lookups are allowed: the market list, and the trader id if Task 2 picks that route.
- The stream runs at `CONFIRMED` commitment, never `processed`.
- Every limit order is post-only with `slide: true`, `reduceOnly: false`, `selfTradeBehavior: cancelProvide`.
- Every HTTP RPC call goes through the meter's `fetch`. No code may create a `Connection` or call
  Triton any other way. There are no web3.js websocket subscriptions: confirmations poll `getSignatureStatuses`.
- The server binds 127.0.0.1 only, with delta-neutral's Host/Origin guard.
- `levels` must be 2..60. Order size is the same for every order, `floor(usdPerOrder / mark)` in base lots, and must be ≥ 1 lot.
- Book check every `bookCheckSeconds` (default 60), plus at startup and after every stream reconnect.
- Pricing defaults: `{ perMillionCalls: 10, perGb: 0.08 }`. `grpc:*` kinds pay bytes only.
- Never read, print or commit `.env`. `data/` is gitignored.
- Copied delta-neutral files keep their behaviour. Trim what's unused, and never change a copied function's meaning except where a task says so.

## Review Focus

1. **Restart after downtime during which fills happened.** On startup, the grid must recover `e` from the position and place only the missing orders, never the full set again. Covered in Task 7: `restart with fills during downtime places only missing orders`.
2. **The same transaction delivered twice**, for example the stream replaying after a reconnect. It must produce exactly one counter order. Covered in Task 4 (`duplicate seq is ignored`) and Task 7 (`stream and book check report the same fill once`).
3. **Start with the mark outside [lower, upper].** Expect a clear rejection, not a one-sided grid. Covered in Task 4: `buildGrid rejects a mark outside the range`.
4. **A slid order fills at a price that isn't a level price.** It must still count against its level. Covered in Task 4: `fill at a slid price counts for the nearest resting level`.
5. **An RPC call that errors.** This covers an HTTP error, a non-JSON body and a fetch that throws. It must still be counted and must never crash the meter or the caller. Covered in Task 3: `failed and non-JSON responses are still counted`.

---

## File Structure

```
package.json, tsconfig.json, tsconfig.build.json, vitest.config.ts, .gitignore, .env.example
src/main.ts               entry: load ctx, engine, stream, timers, server
src/ctx.ts                env + config + metered Connection + signer + IxCtx + PhoenixExchange + send
src/config.ts             config.json schema (zod) and defaults
src/meter.ts              Meter: metered fetch, purpose tags, grouping, jsonl persistence, usage report
src/grid.ts               PURE grid model: buildGrid, initialActions, applyFill, reconcile
src/engine.ts             Engine: serialized queue, executes actions, persists data/grid.json
src/stream.ts             extractOurFills (pure) + startFillStream (yellowstone client, metered)
src/book.ts               ourOrders (pure), readBook, readPositionLots, resolveTraderId
src/orders.ts             placeLimit, cancelAll → TxRequest via vault program
src/server.ts             HTTP API + static files
src/copied/…              copied delta-neutral modules (see Task 1)
web/index.html, web/app.js, web/style.css     grid page
web/rpc.html, web/rpc.js                      RPC usage page
scripts/spike.ts          throwaway proof (Task 2)
test/…                    one test file per src module; fixtures in test/fixtures/
```

---

### Task 1: Project scaffold and copied delta-neutral modules

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `.gitignore`, `.env.example`
- Copy from `../delta-neutral/src` into `src/copied/`, keeping relative layout:
  - `chain/send.ts`, `ix/common.ts`, `ix/phoenix.ts`
  - `vault/program.ts`, `vault/read.ts`, `idl/hedge_vault.ts`, `idl/hedge_vault.json`
  - `venues/phoenix/{accounts,exchange,trader,api}.ts`, `venues/http.ts`
  - `env.ts`, `errors.ts`, `constants.ts`, `types.ts`
- Modify: `src/copied/ix/phoenix.ts`. `toOrderParams` limit branch: `slide: true`.
- Test: `test/copied.test.ts`

**Interfaces:**
- Produces, used by later tasks unchanged:
  - `sendTx(ctx: SendCtx, req: TxRequest): Promise<TxOutcome>` and `connectionIo(conn, level)`
  - `toOrderParams(o: PerpOrder, market, markTicks: bigint)` and `phoenixOrderIx(c, ex, orderbook, order)`
  - `phoenixCancelIx(c, ex, orderbook)`, `loadPhoenixExchange(conn)`
  - `readSettledTrader(conn, trader, ex, payer)` and `buildTraderView(...)`
  - `phoenixTraderAddress(vault)`, `PHOENIX_PROGRAM_ID`, `PHOENIX_LOG_AUTHORITY`
  - `fetchPhoenixMarkets()` (whatever `api.ts` exports for `/v1/view/exchange/markets`), returning `PerpMarket[]`
  - `parsePrivateKey`, `readEnvFile` (with `ENV_KEYS` extended by `GRPC_URL`, `GRPC_TOKEN`), `IxCtx`, `getProgram`, `delegatePda`

- [ ] **Step 1:** `git init`. Write the configs, copying delta-neutral's `tsconfig*.json`, `vitest.config.ts` and `.gitignore` verbatim. Write `package.json`: name `perps-grid`, `"type": "module"`, scripts `build`/`typecheck`/`test`/`start` = `node dist/main.js` as in delta-neutral, plus `spike` = `tsx scripts/spike.ts`. Dependencies are the Tech Stack list at exact versions. Write `.env.example` with `VAULT_ADDRESS=`, `RPC_URL=`, `DELEGATE_PRIVATE_KEY=`, `GRPC_URL=`, `GRPC_TOKEN=`. Then `npm install`.
- [ ] **Step 2:** Copy the files. Fix import paths. Delete code that references modules not copied (Jupiter, tokens, lock, log) until `npm run typecheck` passes.
- [ ] **Step 3: Write the failing test** `toOrderParams limit orders are post-only with slide`. Use a market `{ tickSize: 1, baseLotsDecimals: 3 }` and the order `{ kind: "limit", side: "long", sizeBase: 1, price: 100, reduceOnly: false }`. Assert `params.postOnly === true`, `params.slide === true`, `"cancelProvide" in params.selfTradeBehavior`.
- [ ] **Step 4:** Run `npx vitest run test/copied.test.ts`. Expect it to FAIL on `slide` (still false).
- [ ] **Step 5:** Set `slide: true` in `src/copied/ix/phoenix.ts`. Run the test and `npm run typecheck`. Expect both to PASS.
- [ ] **Step 6: Commit** the spec, the plan and the scaffold: `git add -A && git commit -m "chore: scaffold perps-grid with delta-neutral vault/phoenix modules"`.

---

### Task 2: Spike: prove fill-event packaging, trader id and the mark-read cost (throwaway)

This decides how Tasks 5 and 6 parse. It has no unit tests. Its deliverables are fixtures and a findings note.

**Files:**
- Create: `scripts/spike.ts`, `test/fixtures/sol-trade-tx.json`, `test/fixtures/sol-orderbook.b64`
- Modify: the spec, appending a `## Spike findings (2026-11-xx)` section

**Interfaces:**
- Produces:
  - **Fixtures.** One real confirmed SOL-market transaction containing at least one fill, saved in the shape the yellowstone client delivers (`SubscribeUpdateTransaction`). Get it from a 30 s live subscription with `accountInclude: [SOL orderbook]`. Also one base64 SOL orderbook account.
  - **Findings answering exactly:**
    - (a) How to find `TradeEvent`s in a transaction: which inner instructions (program id + log authority), what prefix/tag bytes precede the `getTradeEventDecoder` payload, and whether one instruction can carry several events.
    - (b) How to get a trader's u32 `traderId` from its address. Options: the global trader index arenas, Phoenix's `/v1/view/trader` response, or matching a known resting order in the book.
    - (c) The size of the `perpAssetMap` account, which sets the cost of reading the mark.

- [ ] **Step 1:** Write `scripts/spike.ts`. It connects with `.env` `GRPC_URL`/`GRPC_TOKEN`, subscribes for 30 s, saves the first transaction whose inner instructions include the Phoenix program, and tries the event decode. It also reads the SOL orderbook with `getAccountInfo` and saves it, runs `decodeOrderbook` and prints the distinct `traderId`s, and prints the `perpAssetMap` byte size. Run it with `npm run spike`.
- [ ] **Step 2:** Confirm (a): decoding the saved transaction yields ≥ 1 `TradeEvent` with a plausible `maker`, price and quantity. Compare against the same signature on Solscan.
- [ ] **Step 3:** Confirm (b) on the vault's trader or any known trader address. Write down the method.
- [ ] **Step 4:** Append the findings to the spec. **If (a) or (b) can't be proven, stop and report to the user.** The spec's fallback, polling the book every 5 s, needs their go-ahead.
- [ ] **Step 5: Commit:** `git add scripts test/fixtures docs && git commit -m "spike: prove Phoenix fill events and trader id lookup"`.

---

### Task 3: RPC meter

**Files:**
- Create: `src/meter.ts`
- Test: `test/meter.test.ts`

**Interfaces:**
- Produces:
```ts
export type Purpose = "book-check" | "position" | "place-order" | "cancel" | "confirm" | "startup" | "page" | "stream" | "other";
export interface Pricing { perMillionCalls: number; perGb: number }
export interface UsageRow { key: string; calls: number; bytes: number; costUsd: number }
export interface UsageReport {
  since: number; range: "1h" | "24h" | "7d" | "30d";
  totals: { calls: number; bytes: number; costUsd: number };
  byKind: UsageRow[]; byPurpose: UsageRow[];          // sorted by bytes desc
  series: { t: number; bytes: Partial<Record<Purpose, number>> }[];
  projected30dUsd: number;
}
export function parseRpcMethods(body: unknown): string[];   // JSON-RPC body (object or batch array) → method names; [] on garbage
export class Meter {
  constructor(opts: { file: string; pricing: Pricing; now?: () => number; fetchImpl?: typeof fetch });
  withPurpose<T>(p: Purpose, fn: () => Promise<T>): Promise<T>;   // AsyncLocalStorage; untagged calls → "other"
  record(kind: string, calls: number, bytes: number, purpose?: Purpose): void;
  readonly fetch: typeof fetch;   // counts kind = each method, calls = 1 per method, bytes = request + response body bytes
  flush(): void;                  // appends one line per finished minute bucket to file
  load(): void;                   // reads the file back into history
  report(range: UsageReport["range"]): UsageReport;
}
```

- [ ] **Step 1: Write the failing tests:**
  - `parseRpcMethods reads single and batch bodies`: `{method:"getAccountInfo"}` → `["getAccountInfo"]`; a two-entry batch → both; `"x"` → `[]`.
  - `fetch counts method, purpose and bytes`: give the fake `fetchImpl` a 1,000-byte response. `withPurpose("book-check", …)` a `getAccountInfo` POST. Then `report("1h").byKind[0]` equals `{ key: "getAccountInfo", calls: 1, bytes: 1000 + requestBytes }` and `byPurpose[0].key === "book-check"`.
  - `failed and non-JSON responses are still counted`:
    - a 500 with a text body is counted, and the caller gets the same `Response`
    - a `fetchImpl` that throws is counted with bytes = request bytes, and the error is rethrown
  - `grpc kinds pay bytes only`: `record("grpc:transactions", 1_000_000, 1e9)` costs `0.08`. A `getAccountInfo` with 1,000,000 calls and 0 bytes costs `10`.
  - `flush and load keep history across restarts`: record, advance the clock 61 s, `flush()`, then a new `Meter` on the same file `load()`s and reports the same totals.
  - `report series buckets by range`: series step is 1 min for `1h`, 1 h for `24h` and `7d`, 1 day for `30d`.
  - `projected30dUsd`: the cost of the last 24 h × 30, or the cost so far × (30 d / elapsed) when under 24 h.
- [ ] **Step 2:** Run `npx vitest run test/meter.test.ts`. Expect FAIL (module missing).
- [ ] **Step 3:** Implement `src/meter.ts`. Read the response body with `res.clone().arrayBuffer()`, so the caller's response stays unread. A JSONL line is `{ minute, byKind: { [kind]: {calls, bytes} }, byPurpose: { [p]: {calls, bytes} } }`.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5: Commit:** `feat: meter every RPC call and byte`.

---

### Task 4: Pure grid model

**Files:**
- Create: `src/grid.ts`
- Test: `test/grid.test.ts`

**Interfaces:**
- Produces:
```ts
export interface GridConfig { symbol: string; lower: number; upper: number; levels: number; usdPerOrder: number }
export interface MarketParams { tickSize: number; baseLotsDecimals: number }
export type Side = "buy" | "sell";
export interface Resting { side: Side; priceTicks: number; remainingLots: number; counter: boolean }
export interface GridState {
  config: GridConfig; levelTicks: number[];        // N+1 ascending
  sizeLots: number; e0: number; e: number;
  resting: Record<number, Resting>;                // level index → order the grid believes rests there
  appliedSeqs: string[];                           // last 1,000 tradeSequenceNumbers, as strings
  roundTrips: number; spreadUsd: number;
  status: "running" | "stopped" | "halted"; haltReason: string | null;
  traderId: number | null; startedAt: number;
}
export interface Fill { seq: string; priceTicks: number; lots: number; side: Side }   // side = OUR side (maker's)
export interface OurOrder { side: Side; priceTicks: number; remainingLots: number }
export type Action = { kind: "place"; level: number; side: Side; priceTicks: number; lots: number } | { kind: "halt"; reason: string };
export function buildGrid(cfg: GridConfig, m: MarketParams, mark: number, now: number): GridState | { error: string };
export function initialActions(s: GridState): Action[];
export function applyFill(s: GridState, f: Fill): { state: GridState; actions: Action[] };
export function reconcile(s: GridState, book: OurOrder[], positionLots: number): { state: GridState; actions: Action[] };
export function usdPerTick(m: MarketParams): number;   // = tickUsd from copied ix/phoenix.ts
```
- Rules, all from the spec:
  - Levels are `lower + k(upper−lower)/N` rounded to ticks.
  - `e0` is the level nearest the mark. Buys go below `e`, sells above.
  - A buy fill matches the highest resting buy, a sell fill the lowest resting sell. Fill price is for logging only.
  - A full fill moves `e` to that level and places the counter order at the old `e`, with `counter: true`.
  - A full fill of a `counter` order adds one to `roundTrips` and `levelSpacingUsd × sizeLots` to `spreadUsd`.
  - Every `place` action is also written into `state.resting` immediately, so the engine needs no extra method.

- [ ] **Step 1: Write the failing tests.** Grid used throughout: lower 90, upper 110, N = 20, ticks 1 USD/tick, mark 100.3.
  - `buildGrid places levels, size and e0`: levelTicks run 90..110, `e0 === 10`, and `sizeLots` = floor(usdPerOrder / 100.3) in lots.
  - `buildGrid rejects a mark outside the range`: mark 120 → `{ error: /outside/ }`.
  - `buildGrid rejects bad inputs`: levels 1 and 61, size below one lot, and two levels rounding to the same tick each return `{ error }`.
  - `initialActions: buys below e, sells above`: 20 actions, levels 0–9 buy, levels 11–20 sell, none at 10.
  - `full buy fill moves e down and places a sell`: a buy fill at level 9 → `e === 9`, actions `[place sell at level 10]`.
  - `full sell fill moves e up and places a buy`: mirror of the above.
  - `partial fill places nothing`: half the lots → `resting[9].remainingLots` halves, no actions, `e` unchanged.
  - `duplicate seq is ignored`: the same `seq` twice → the second call returns no actions.
  - `fill at a slid price counts for the nearest resting level`: a buy fill with priceTicks 3 below level 9 still matches level 9.
  - `counter fill counts a round trip`: buy at 9 fills, then the counter sell at 10 fills → `roundTrips === 1`, `spreadUsd === 1 × size`.
  - `reconcile recovers missed fills from position`: position = +2 × size, book missing the buys at 9 and 8 → `e === 8`, places sells at 9 and 10.
  - `reconcile handles both sides filled in an outage`: position 0, book missing buy 9 and sell 11 → `e` stays 10, places buy 9 and sell 11.
  - `reconcile re-places a risk-engine cancel`: position 0, buy at 5 missing → places buy at 5 only.
  - `reconcile halts when position is off the grid`: two cases, each → `[halt]`.
    - position = +11 × size, so e* = −1, outside 0..20
    - position = +2.5 × size with no partial resting, so the position isn't within one order of `size × (e0 − e*)`
  - `reconcile halts on an unexpected order`: a buy on the book at level 15 → `[halt]`.
  - `reconcile halts when all our orders vanish with position unchanged` → `[halt]`.
  - `reconcile assigns slid book orders to the nearest level of their side`: a book buy 3 ticks below level 7 counts as level 7, so nothing is placed.
- [ ] **Step 2:** Run `npx vitest run test/grid.test.ts`. Expect FAIL.
- [ ] **Step 3:** Implement `src/grid.ts`. Every function returns a new state and never mutates its input. Reconcile follows spec steps 1–5 in order. Halt actions set `status: "halted"` and `haltReason`.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5: Commit:** `feat: pure neutral grid model with position-based reconcile`.

---

### Task 5: Fill stream

**Files:**
- Create: `src/stream.ts`
- Test: `test/stream.test.ts`, using `test/fixtures/sol-trade-tx.json`

**Interfaces:**
- Consumes: `Fill` (Task 4), `Meter` (Task 3), and the Task 2 findings (a).
- Produces:
```ts
export function extractOurFills(tx: unknown, ourTrader: string): (Fill & { slot: number })[];   // pure
export interface FillStream { close(): void }
export function startFillStream(opts: {
  url: string; token: string; orderbook: string; ourTrader: string; meter: Meter;
  onFill: (f: Fill & { slot: number }) => void; onReconnect: () => void; log: (msg: string) => void;
}): FillStream;
```
  - The `Fill.side` is the maker's side, derived from the event's signed `quantity`. **Check the sign
    convention against the fixture before relying on it**: the Phoenix maker fill quantity is signed from
    the maker's or the taker's point of view.

- [ ] **Step 1: Write the failing tests:**
  - `extractOurFills finds the fixture's fills for its maker`: with `ourTrader` = the fixture's maker, the result is ≥ 1 fill whose `priceTicks` and `lots` match the Task 2 findings.
  - `extractOurFills ignores other makers`: a random `ourTrader` → `[]`.
  - `extractOurFills survives non-Phoenix and malformed txs`: `{}` and a transaction with no inner instructions → `[]`, no throw.
- [ ] **Step 2:** Run the tests. Expect FAIL.
- [ ] **Step 3:** Implement. The subscription is `transactions: { grid: { accountInclude: [orderbook], vote: false, failed: false } }` at `CommitmentLevel.CONFIRMED`, with a ping every 30 s.
  - Meter each update as `meter.record("grpc:transactions" | "grpc:ping" | "grpc:other", 1, encodedBytes, "stream")`. `encodedBytes` comes from the client's protobuf encoder; if it has none, use the decoded message's byte fields.
  - Record `grpc:reconnects` (calls only) on every reconnect.
  - Reconnect with backoff from 1 s up to 30 s, and call `onReconnect` after each successful resubscribe.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5: Commit:** `feat: Dragon's Mouth fill stream`.

---

### Task 6: Book, position and orders

**Files:**
- Create: `src/book.ts`, `src/orders.ts`
- Test: `test/book.test.ts`, using `test/fixtures/sol-orderbook.b64`

**Interfaces:**
- Consumes: the Task 1 copied modules, `OurOrder`/`Action` (Task 4), `Meter`, and the Task 2 finding (b).
- Produces:
```ts
// book.ts
export function ourOrders(orderbookData: Buffer, traderId: number): OurOrder[];     // pure; bids → buy, asks → sell
export function readBook(conn: Connection, orderbook: PublicKey, traderId: number): Promise<OurOrder[]>;   // getAccountInfo, base64
export function readPositionLots(conn: Connection, trader: PublicKey, ex: PhoenixExchange, payer: PublicKey, assetId: number): Promise<number>;  // readSettledTrader → baseLotPosition, signed
export function readMark(conn: Connection, ex: PhoenixExchange, market: PerpMarket): Promise<number>;    // perpAssetMap mark, as buildTraderView computes it
export function resolveTraderId(conn: Connection, trader: PublicKey): Promise<number>;   // method from Task 2 (b)
// orders.ts
export function placeLimitTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket, a: Extract<Action, {kind:"place"}>): Promise<TxRequest>;
export function cancelAllTx(ix: IxCtx, ex: PhoenixExchange, market: PerpMarket): Promise<TxRequest>;
```
  - The callers tag purposes with `meter.withPurpose`: `book-check`, `position`, `place-order`, `cancel`. `book.ts` and `orders.ts` don't know about the meter.

- [ ] **Step 1: Write the failing tests:**
  - `ourOrders returns only that trader's orders`: from the fixture, pick a `traderId` printed by the spike and assert the count, sides and prices match what the spike printed.
  - `ourOrders returns [] for an absent trader id`.
  - `placeLimitTx builds one vault limit instruction`: run it with an `IxCtx` from a dummy `Connection` (no network: Anchor builds instructions offline). Assert one instruction, program id = the vault program, and label `"place"`.
- [ ] **Step 2:** Run the tests. Expect FAIL.
- [ ] **Step 3:** Implement. `placeLimitTx` converts ticks and lots to the `PerpOrder` that `toOrderParams` takes, using `priceInTicks`/`numBaseLots` directly if that's cleaner.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5: Commit:** `feat: on-chain book, position and vault order builders`.

---

### Task 7: Engine

**Files:**
- Create: `src/engine.ts`
- Test: `test/engine.test.ts`

**Interfaces:**
- Consumes: the Task 4 grid functions.
- Produces:
```ts
export interface EngineDeps {
  now(): number;
  market(symbol: string): Promise<PerpMarket & { orderbook: string }>;
  mark(symbol: string): Promise<number>;
  traderId(): Promise<number>;
  place(a: Extract<Action, { kind: "place" }>): Promise<boolean>;   // true = confirmed
  cancelAll(symbol: string): Promise<void>;
  readBook(symbol: string, traderId: number): Promise<OurOrder[]>;
  readPositionLots(symbol: string): Promise<number>;
  save(s: GridState | null): void; load(): GridState | null;        // data/grid.json, atomic
  log(line: { t: number; msg: string }): void;
}
export class Engine {
  constructor(deps: EngineDeps);
  state(): { grid: GridState | null; fills: { t: number; msg: string }[] };   // last 200 log lines
  start(cfg: GridConfig): Promise<{ ok: true } | { error: string }>;
  stop(): Promise<void>;
  onFill(f: Fill): void;          // enqueued
  check(): Promise<void>;         // enqueued book + position reconcile
  resume(): Promise<void>;        // on process start: load, then check
}
```
  - Every public method runs on one promise-chain queue.
  - A `place` that returns false is only logged; the next `check` repairs it.
  - A `halt` action triggers `cancelAll`, then saves.

- [ ] **Step 1: Write the failing tests**, with all deps faked in memory:
  - `start places initial orders and saves`.
  - `start is rejected while a grid runs`.
  - `stream and book check report the same fill once`: `onFill(buy at 9)` and, concurrently, `check()` with the book missing buy 9 and position +1 size → exactly one `place sell at 10`.
  - `restart with fills during downtime places only missing orders`: `load()` returns a running grid at e = 10, position = +2 size, book missing buys 9 and 8 → places exactly sells at 9 and 10.
  - `halt cancels all and keeps the position`: an unexpected order → `cancelAll` called once, `status === "halted"`, and no further places on later fills.
  - `failed place is retried by the next check`.
  - `stop cancels all and marks stopped`.
- [ ] **Step 2:** Run the tests. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5: Commit:** `feat: serialized grid engine`.

---

### Task 8: Config, context, server and entry point

**Files:**
- Create: `src/config.ts`, `src/ctx.ts`, `src/server.ts`, `src/main.ts`
- Test: `test/server.test.ts`, `test/config.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `loadConfig(path, env)`: `{ vault, rpcUrl, grpcUrl, grpcToken, priorityFee: "high", bookCheckSeconds: 60, port: 8787, pricing: { perMillionCalls: 10, perGb: 0.08 }, dataDir: "data" }`. It throws `ConfigError` when `VAULT_ADDRESS`, `RPC_URL`, `GRPC_URL` or `GRPC_TOKEN` is missing.
  - `createCtx` is as in delta-neutral, but the Connection is `new Connection(rpcUrl, { commitment: "confirmed", fetch: meter.fetch, disableRetryOnRateLimit: false })` and `send` runs inside `meter.withPurpose("place-order")`. The confirm polls inside `sendTx` are tagged `confirm` by wrapping `io.status` in `withPurpose("confirm")`.
  - The server routes:
    - `GET /api/state` returns `{ grid, fills, view: { collateralUsd, positionBase, mark } }`. The view is cached 10 s and tagged `page`.
    - `POST /api/start` takes `GridConfig`.
    - `POST /api/stop`.
    - `GET /api/rpc-usage?range=` returns `meter.report(range)`, with `24h` when the range is invalid.
    - Static `web/` files, including `/rpc.html`.
  - `main.ts` builds `EngineDeps` by adapting the Task 6 functions to the symbol-based signatures. The market is resolved from the startup market list, and the position read uses the vault's trader and the market's `assetId`.
  - `main.ts` then:
    - build the ctx, `meter.load()`, then `resolveTraderId` and the market list (`startup`)
    - `engine.resume()`
    - when a grid is running, `startFillStream` with `onReconnect → engine.check()`
    - `setInterval(engine.check, bookCheckSeconds)` and `setInterval(meter.flush, 60 s)`
    - start the server, and flush on SIGINT/SIGTERM
    - start and stop the stream when the grid starts or stops

- [ ] **Step 1: Write the failing tests:**
  - `config requires the grpc settings`.
  - `server refuses non-local hosts and cross-site origins`: copy delta-neutral's cases.
  - `POST /api/start validates and forwards the GridConfig`: missing `levels` → 400.
  - `GET /api/rpc-usage defaults the range to 24h`.
- [ ] **Step 2:** Run the tests. Expect FAIL.
- [ ] **Step 3:** Implement. Copy delta-neutral's `refuse`/`send`/`readBody`/`SECURITY` from its `server.ts`.
- [ ] **Step 4:** Run the tests, `npm run typecheck` and `npm run build`. Expect PASS.
- [ ] **Step 5: Commit:** `feat: config, metered context, HTTP API and entry point`.

---

### Task 9: Grid page

**Files:**
- Create: `web/index.html`, `web/app.js`, `web/style.css`

**Interfaces:**
- Consumes: `GET /api/state`, `POST /api/start`, `POST /api/stop`.
- Layout follows the spec's page sketch:
  - a header with the vault, collateral, position and a link to "RPC usage" (`/rpc.html`)
  - the New grid form, which is only enabled when no grid runs
  - a status line with round trips and spread, and a Stop button
  - a levels table from 20 at the top to 0 at the bottom, with the empty level marked
  - the fill log
  - a halt reason, shown in red
- It polls every 2 s. All numbers are formatted per the `number-formatting` skill.

- [ ] **Step 1:** Build the page.
- [ ] **Step 2:** Verify it against a dev server: `npm run build && node dist/main.js` with a `.env` pointing at mainnet. Load the page with no grid. The form shows and `/api/state` has `grid: null`. Then submit an invalid form (levels 1) and check that the server's error is shown.
- [ ] **Step 3: Commit:** `feat: grid page`.

---

### Task 10: RPC usage page

**Files:**
- Create: `web/rpc.html`, `web/rpc.js`; style additions go in `web/style.css`

**Interfaces:**
- Consumes: `GET /api/rpc-usage?range=`, the `UsageReport` from Task 3.
- Layout follows the spec's RPC page sketch:
  - the header shows "since …", the estimated cost and the projected 30-day cost
  - range buttons for 1h/24h/7d/30d
  - a stacked SVG bar chart of `series` bytes by purpose; follow the `dataviz` skill for colors and axes
  - the by-kind table (calls, bytes, est. $) and a by-purpose line
  - a note that this is an estimate and Triton's dashboard is the bill
- It refreshes every 10 s.

- [ ] **Step 1:** Build the page.
- [ ] **Step 2:** Verify it on the running dev server. After the server has been up for 2 minutes, `/rpc.html` shows non-zero `getAccountInfo` and `simulateTransaction` rows from startup and page reads. Restart the server; the totals are not lower than before.
- [ ] **Step 3: Commit:** `feat: RPC usage page`.

---

### Task 11: Mainnet end-to-end run

**Files:**
- Modify: `README.md` (create it): setup, `.env`, run, the two pages, and the warning that the vault/market must not be shared with delta-neutral

- [ ] **Step 1:** On a vault with a small Phoenix collateral, start a grid on SOL: 3 levels, range ±0.3 % around the mark, minimum size. Expect 2 orders on the book. Check them with `readBook`, which is logged.
- [ ] **Step 2:** Wait for a fill, or move the range so one fills. The log should show the fill and the counter order placed within ~1 s of the confirmed slot.
- [ ] **Step 3:** Kill the process and restart it. Confirm the grid resumes, places no duplicates, and the RPC totals carry on.
- [ ] **Step 4:** Press Stop. The book shows none of our orders and the position is unchanged.
- [ ] **Step 5:** After 1 h running, check that the RPC page's projected 30-day cost is within the spec's estimate, around $8 on SOL. Report the real number to the user.
- [ ] **Step 6: Commit:** `docs: README and e2e notes`.
