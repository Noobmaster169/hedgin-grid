import { type FillRecord, type GridState, type MarketParams, usdPerTick, withPnlFields } from "../grid.js";
import { type GridMargin, budgetProblem, gridMargin, smallestBudgetUsd } from "../margin.js";
import type { PerpMarket } from "../phoenix/types.js";
import { type Store, type SyncMarks, type UsageRow, fillKey, frozenMarket } from "./store.js";

/**
 * The one-off move from the previous version's files (`data/grid.json`, `data/rpc-usage.jsonl`) to the
 * store. Pure apart from the store: the caller reads the files, the market and the mark (`importCli.ts`).
 */

/** The import will not run: nothing was written. */
export class ImportRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRefused";
  }
}

export interface ImportOptions {
  accountId: number;
  /** The grid as `readGridFile` returns it, or null when there is none. */
  grid: GridState | null;
  /** The lines of `rpc-usage.jsonl`. */
  usageLines: string[];
  /** The grid's market as Phoenix lists it now (margin rules, fees the file lacks). Unused without a grid. */
  market: PerpMarket | null;
  /** The mark at import, in ticks: the budget is checked at it. */
  markTicks: number;
  /**
   * The grid's margin budget (USD), the owner's `--budget`: required for a running or halted grid, checked by Start's
   * own rules (`budgetProblem`). It replaces any budget the file had. Unused for a stopped grid (none needed).
   */
  budgetUsd?: number;
  now: number;
}

export interface ImportResult {
  gridId: number | null;
  fills: number;
  usageRows: number;
  usageMinutes: number;
  /** Usage lines that could not be read (blank lines are not counted). */
  skippedLines: number;
  /** Why the usage was not (all) written; the grid stays imported. */
  usageError: string | null;
  /** A live grid's budget as given, the mark it was checked at and the grid's margin with it; null for a stopped grid. */
  budget: { budgetUsd: number; markTicks: number; margin: GridMargin } | null;
}

const USAGE_BATCH = 500;
const NO_MARKS = { checkedSlot: 0, txSlot: 0, fillSlot: 0 };

export async function importJson(store: Store, o: ImportOptions): Promise<ImportResult> {
  // everything is checked before anything is written
  const prepared = o.grid ? prepareGrid(o.grid, o.market, o.markTicks, o.budgetUsd) : null;
  const usage = usageRowsFrom(o.usageLines);
  const grids = await store.listGrids(o.accountId, { limit: 1 });
  if (grids.length) throw new ImportRefused(`the account already has ${grids.length} grid in the database (id ${grids[0]!.id}): the import has run before, or the new bot has started a grid. Nothing was imported.`);
  if (usage.rows.length && (await store.usageSince(0)).length) throw new ImportRefused("the database already holds RPC usage: the import has run before, or the new bot has run. Nothing was imported.");
  let gridId: number | null = null;
  if (prepared) {
    const sync: SyncMarks = { ...NO_MARKS, lastLookAt: o.now };
    // the grid row refers to its market's row
    await store.upsertMarkets([o.market!], o.now);
    // one transaction: the grid, its resting orders and its fills
    gridId = await store.createGrid(o.accountId, prepared.state, sync);
  }
  let written = 0;
  let usageError: string | null = null;
  try {
    for (let i = 0; i < usage.rows.length; i += USAGE_BATCH) {
      const batch = usage.rows.slice(i, i + USAGE_BATCH);
      await store.addUsage(batch);
      written += batch.length;
    }
  } catch (e) {
    usageError = e instanceof Error ? e.message : String(e);
  }
  return { gridId, fills: prepared?.state.fills.length ?? 0, usageRows: written, usageMinutes: usage.minutes, skippedLines: usage.skipped, usageError, budget: prepared?.budget ?? null };
}

const LIVE = ["running", "halted"];
const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * The file's grid as the store keeps it, before its budget: P&L fields rebuilt (`withPnlFields`), a `seq` on every
 * fill record (its stream seq where the file's `appliedSeqs` give it, else the store's fallback, `fillKey`, set once
 * so the engine and the store agree on it), and the market frozen with the margin rules and fees the file lacks
 * taken from the current market. Throws `ImportRefused`.
 */
export function importedState(file: GridState, market: PerpMarket | null): GridState {
  const sym = file.config?.symbol;
  if (file.status === "starting" || (file.status === "running" && file.traderId === null)) {
    throw new ImportRefused(`the ${sym} grid in grid.json was caught while it was starting (running, no trader id): start the old bot again and let it finish, or stop the grid there, then import.`);
  }
  if (!["running", "halted", "stopped"].includes(file.status)) throw new ImportRefused(`the grid in grid.json has an unknown status ${JSON.stringify(file.status)}`);
  if (!market) throw new ImportRefused(`no current market was given for the ${sym} grid`);
  if (market.symbol !== sym) throw new ImportRefused(`the market given is ${market.symbol}, the grid is on ${sym}`);
  const own = file.market as Partial<MarketParams>;
  if (own.tickSize !== market.tickSize || own.baseLotsDecimals !== market.baseLotsDecimals) {
    throw new ImportRefused(`${sym}'s tick size or lot size changed since the grid started (grid ${own.tickSize}/${own.baseLotsDecimals}, now ${market.tickSize}/${market.baseLotsDecimals}): its levels would not mean the same prices`);
  }
  const pick = <K extends keyof MarketParams>(k: K): MarketParams[K] => (own[k] ?? market[k as keyof PerpMarket]) as MarketParams[K];
  const merged: MarketParams = { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals, makerFee: pick("makerFee"), takerFee: pick("takerFee"), maxLeverage: pick("maxLeverage"), maintenanceFraction: pick("maintenanceFraction") };
  const m = frozenMarket(merged);
  if (!(m.maxLeverage! > 0) || !(m.maintenanceFraction! >= 0)) throw new ImportRefused(`${sym}: margin rules unknown (no max leverage or maintenance margin for this market), so the grid's margin budget can't be checked`);
  return withPnlFields({
    ...file,
    market: m,
    fills: withSeqs(file.fills ?? [], file.appliedSeqs ?? []),
    appliedSeqs: file.appliedSeqs ?? [],
    haltKind: file.haltKind ?? null,
    basePositionLots: file.basePositionLots ?? 0,
  });
}

/**
 * What `npm run import-json` prints of a live grid's budget, and why it refuses one (null: it imports). Without
 * `budgetUsd`: the grid, the margin it needs and the smallest budget Start's rules accept (`smallestBudgetUsd`), and
 * a refusal. With it: the budget beside the grid's margin needed, the margin Phoenix reserves, its budget left and
 * both `Est. liq. price (this grid's budget)` figures beside its range, all `gridMargin`'s at the mark; refused when
 * `budgetProblem` (Start's rules) refuses it. `state`: the grid with that budget. A stopped grid needs none (no
 * lines). Throws `ImportRefused` as `importedState` does.
 */
export function budgetReport(file: GridState, market: PerpMarket | null, markTicks: number, budgetUsd: number | undefined): { lines: string[]; refusal: string | null; state: GridState | null } {
  if (file.status === "stopped") return { lines: [], refusal: null, state: null };
  const s0 = importedState(file, market);
  const { symbol: sym, lower, upper, levels } = s0.config;
  if (!(markTicks > 0) || !Number.isFinite(markTicks)) throw new ImportRefused(`no usable mark for ${sym} (${markTicks} ticks)`);
  const head = `  ${sym} ${s0.status}, range ${lower}–${upper} in ${levels} levels, mark ${usd(markTicks * usdPerTick(s0.market))}`;
  if (budgetUsd === undefined) {
    const need = gridMargin(s0, markTicks, 1).requiredMarginUsd;
    const least = smallestBudgetUsd(s0, markTicks);
    return {
      lines: [
        head,
        `  margin needed ${usd(need)}; the smallest budget the margin check accepts: ${least === null ? "none" : usd(least)}`,
        "  --budget <usd> is how much of the vault's Phoenix collateral this grid may use: Start's checks apply to it, it is set aside for the grid, and only the rest is free for other grids. It cannot be changed later.",
      ],
      refusal: `--budget is required for a ${s0.status} grid: run npm run import-json -- --budget <usd> (see docs/cutover.md, step 4). Nothing was written.`,
      state: null,
    };
  }
  if (!(budgetUsd > 0) || !Number.isFinite(budgetUsd)) return { lines: [head], refusal: `--budget must be a positive amount of USD (got ${budgetUsd}). Nothing was written.`, state: null };
  const state = { ...s0, config: { ...s0.config, marginBudgetUsd: budgetUsd } };
  const m = gridMargin(state, markTicks, budgetUsd);
  const liq = (n: number | null) => (n === null ? "none" : usd(n));
  const problem = budgetProblem(state, m, budgetUsd);
  return {
    lines: [
      head,
      `  budget ${usd(budgetUsd)}: margin needed ${usd(m.requiredMarginUsd)}, margin Phoenix reserves (est.) ${usd(m.initialMarginUsd)}, budget left ${usd(m.budgetLeftUsd)}`,
      `  Est. liq. price (this grid's budget): ${liq(m.liqDown)} / ${liq(m.liqUp)}, beside the range ${lower}–${upper}`,
    ],
    refusal: problem === null ? null : `--budget ${usd(budgetUsd)} is refused: ${problem} Nothing was written.`,
    state,
  };
}

/**
 * The file's grid as the store keeps it (`importedState`), with its budget: a running or halted grid takes
 * `budgetUsd`, which Start's rules must accept at `markTicks` (`budgetReport`); a stopped one keeps what it had.
 * Throws `ImportRefused`.
 */
export function prepareGrid(file: GridState, market: PerpMarket | null, markTicks: number, budgetUsd?: number): { state: GridState; budget: ImportResult["budget"] } {
  if (!LIVE.includes(file.status)) return { state: importedState(file, market), budget: null };
  if (budgetUsd === undefined) throw new ImportRefused(`the ${file.config?.symbol} grid in grid.json is ${file.status}: give it a margin budget with --budget <usd> (how much of the vault's collateral it may use). Nothing was written.`);
  const r = budgetReport(file, market, markTicks, budgetUsd);
  if (r.refusal !== null || !r.state) throw new ImportRefused(r.refusal ?? "no budget");
  return { state: r.state, budget: { budgetUsd, markTicks, margin: gridMargin(r.state, markTicks, budgetUsd) } };
}

/**
 * Every record gets a `seq` unless it has one: a stream record whose `sig` matches exactly one of the file's
 * `appliedSeqs` and no other record (`sig:eventIndex`) gets that, its real identity (so a replay of it is refused); any other
 * the store's fallback key. A key two records share gets `#2`, `#3`…
 */
function withSeqs(fills: FillRecord[], applied: string[]): FillRecord[] {
  const bySig = new Map<string, string[]>();
  for (const a of applied) {
    const sig = a.slice(0, a.lastIndexOf(":"));
    if (a.lastIndexOf(":") > 0) bySig.set(sig, [...(bySig.get(sig) ?? []), a]);
  }
  // two records of one transaction cannot tell which of its seqs is theirs
  const records = new Map<string, number>();
  for (const f of fills) if (f.sig && f.via === undefined) records.set(f.sig, (records.get(f.sig) ?? 0) + 1);
  const taken = new Set<string>();
  return fills.map((f, i) => {
    const real = f.seq === undefined && f.via === undefined && f.sig && records.get(f.sig) === 1 ? bySig.get(f.sig) : undefined;
    const base = real?.length === 1 ? real[0]! : fillKey(f, i);
    let seq = base;
    for (let n = 2; taken.has(seq); n++) seq = `${base}#${n}`;
    taken.add(seq);
    return { ...f, seq };
  });
}

const count = (v: unknown): v is { calls: number; bytes: number; billable?: number } =>
  !!v && typeof v === "object" && Number.isFinite((v as { calls: unknown }).calls) && Number.isFinite((v as { bytes: unknown }).bytes) &&
  ((v as { billable?: unknown }).billable === undefined || Number.isFinite((v as { billable: unknown }).billable));
const counts = (v: unknown): v is Record<string, { calls: number; bytes: number; billable?: number }> =>
  v === undefined || (!!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(count));

/**
 * The previous version's `rpc-usage.jsonl`: one line per finished minute,
 * `{"minute":<ms>,"byKind":{<kind>:{"calls","bytes"}},"byPurpose":{<purpose>:{"calls","bytes","billable"}}}`.
 * Rows of no market (`symbol: ""`), the same minute's lines added together; a kind is billed per call
 * unless it is gRPC (as the meter counts it). Lines that are not such an object are skipped and counted.
 */
export function usageRowsFrom(lines: string[]): { rows: UsageRow[]; minutes: number; skipped: number } {
  const rows = new Map<string, UsageRow>();
  const minutes = new Set<number>();
  let skipped = 0;
  const add = (minute: number, dimension: UsageRow["dimension"], key: string, calls: number, bytes: number, billableCalls: number) => {
    const id = `${minute}|${dimension}|${key}`;
    const r = rows.get(id);
    if (r) Object.assign(r, { calls: r.calls + calls, bytes: r.bytes + bytes, billableCalls: r.billableCalls + billableCalls });
    else rows.set(id, { minute, symbol: "", dimension, key, calls, bytes, billableCalls });
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    let b: unknown;
    try {
      b = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    const x = b as { minute?: unknown; byKind?: unknown; byPurpose?: unknown } | null;
    if (!x || typeof x !== "object" || !Number.isFinite(x.minute) || !counts(x.byKind) || !counts(x.byPurpose)) {
      skipped++;
      continue;
    }
    const minute = x.minute as number;
    minutes.add(minute);
    for (const [k, v] of Object.entries(x.byKind ?? {})) add(minute, "kind", k, v.calls, v.bytes, k.startsWith("grpc:") ? 0 : v.calls);
    for (const [k, v] of Object.entries(x.byPurpose ?? {})) add(minute, "purpose", k, v.calls, v.bytes, v.billable ?? 0);
  }
  return { rows: [...rows.values()], minutes: minutes.size, skipped };
}
