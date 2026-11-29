// How long the hot path's commit takes: 200 `saveGrid` calls, each a fill-sized change (the filled level's
// order gone, the counter order in, one new fill, the grid row), against TEST_DATABASE_URL in a schema of
// its own that is dropped afterwards. Prints p50 / p99 / max in ms.
//   TEST_DATABASE_URL=postgres://... npx tsx scripts/bench-save.ts
import { performance } from "node:perf_hooks";
import { applyFill, buildGrid, type GridState } from "../src/grid.js";
import { migrate, openDb } from "../src/store/pg.js";
import { PgStore } from "../src/store/pgStore.js";

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error("set TEST_DATABASE_URL");
const RUNS = 200;
const WARMUP = 10;
const schema = `bench_${Math.random().toString(36).slice(2, 10)}`;
const admin = openDb(URL);
await admin.pool.query(`create schema ${schema}`);
const db = openDb(`${URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`);
try {
  await migrate(db);
  const store = new PgStore(db);
  const MARKET = { tickSize: 100, baseLotsDecimals: 2, makerFee: 0.0001, takerFee: 0.0005, maxLeverage: 10, maintenanceFraction: 0.05 };
  await store.upsertMarkets([{ symbol: "SOL", assetId: 1, marketPubkey: "SOL-book", splinePubkey: null, active: true, isolatedOnly: false, openInterestCapBase: 1e9, assetClass: "crypto", name: "SOL", logoUri: null, ...MARKET } as never], Date.now());
  const accountId = await store.ensureAccount({ vault: `bench-${schema}`, trader: "t", signer: "s" });
  const built = buildGrid({ symbol: "SOL", lower: 90, upper: 110, levels: 20, usdPerOrder: 50 }, MARKET, 100.3, Date.now());
  if ("error" in built) throw new Error(built.error);
  let g: GridState = { ...built, status: "running", traderId: 7 };
  const sync = { checkedSlot: 0, txSlot: 0, fillSlot: 0, lastLookAt: 0 };
  const id = await store.createGrid(accountId, g, sync);
  const times: number[] = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    // the price goes down a level and back up: each fill takes the order nearest the empty level
    const side = i % 2 === 0 ? "buy" : "sell";
    const level = side === "buy" ? g.e - 1 : g.e + 1;
    const priceTicks = g.levelTicks[level]!;
    const seq = `bench${i}:0`;
    const r = applyFill(g, { seq, side, priceTicks, lots: g.sizeLots });
    const placed = r.actions.find((a) => a.kind === "place");
    g = { ...r.state, fills: [...r.state.fills, { t: Date.now(), side, priceTicks, lots: g.sizeLots, counter: placed && placed.kind === "place" ? { side: placed.side, priceTicks: placed.priceTicks } : null, sig: `bench${i}`, seq }] };
    const s = { ...sync, fillSlot: i + 1 };
    const t0 = performance.now();
    await store.saveGrid(id, g, s);
    if (i >= WARMUP) times.push(performance.now() - t0);
  }
  const { rows } = await db.pool.query("select (select count(*)::int from fill where grid_id = $1) as fills, (select count(*)::int from grid_order where grid_id = $1) as orders", [id]);
  // for comparison: the cost of any transaction on this connection (begin, one statement, commit)
  const bare: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const c = await db.pool.connect();
    await c.query("begin");
    await c.query("update grid set e = e where id = $1", [id]);
    await c.query("commit");
    c.release();
    bare.push(performance.now() - t0);
  }
  const show = (name: string, xs: number[]) => {
    xs.sort((a, b) => a - b);
    const at = (q: number) => xs[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!;
    console.log(`${name} x${xs.length}: p50 ${at(0.5).toFixed(2)} ms, p99 ${at(0.99).toFixed(2)} ms, max ${xs.at(-1)!.toFixed(2)} ms`);
  };
  show("saveGrid (fill-sized)", times);
  show("bare one-row transaction", bare);
  console.log(`stored: ${rows[0].fills} fills, ${rows[0].orders} resting orders`);
} finally {
  await db.close();
  await admin.pool.query(`drop schema if exists ${schema} cascade`);
  await admin.close();
}
