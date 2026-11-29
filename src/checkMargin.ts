/**
 * The bot's margin figures beside Phoenix's own, for `scripts/check-margin.ts`. Pure: it takes the bot's
 * `/api/state` and Phoenix's public trader view (`/v1/view/trader/<trader>`) as parsed JSON, of any shape, and
 * never throws. A wrong assumption about Phoenix's rules shows up here as a row out of tolerance.
 */

export interface CheckRow {
  what: string;
  /** The bot's figure; for the two rows that compare Phoenix with itself, the first of Phoenix's two (`columns`). */
  bot: number | null;
  phoenix: number | null;
  /** (bot − phoenix) ÷ |phoenix| in percent; null when either is missing or Phoenix's is 0. */
  diffPct: number | null;
  ok: boolean;
  /** Shown, never failing the check. */
  informational: boolean;
  /** What the two columns hold, when they are not the bot's and Phoenix's. */
  columns?: [string, string];
  note?: string;
}

export interface CheckResult { rows: CheckRow[]; ok: boolean }

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
/** A number of the bot's push; null when absent, null (NaN is sent as null) or not a number. */
const botNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** One of Phoenix's `{ ui: string }` amounts; an empty string is Phoenix's zero. Null when absent or unparsable. */
function ui(v: unknown): number | null {
  const s = obj(v).ui;
  if (typeof s !== "string") return null;
  if (s.trim() === "") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Within `pct` (a fraction) of Phoenix's figure, or within `abs` dollars. */
const within = (bot: number, phoenix: number, pct: number, abs: number) => Math.abs(bot - phoenix) <= Math.max(abs, pct * Math.abs(phoenix)) + 1e-9;
const diffPct = (bot: number | null, phoenix: number | null) => (bot === null || phoenix === null || phoenix === 0 ? null : ((bot - phoenix) / Math.abs(phoenix)) * 100);

const COLLATERAL = { pct: 0.005, abs: 0.05 };
const MARGIN = { pct: 0.03, abs: 0.5 };
const LIVE = new Set(["starting", "running", "halted"]);

export function compareWithPhoenix(state: unknown, phoenixView: unknown): CheckResult {
  const s = obj(state);
  const a = obj(s.account);
  const p = obj(phoenixView);
  const grids = (Array.isArray(s.grids) ? s.grids : []).map(obj).flatMap((g) => {
    const grid = obj(g.grid);
    const symbol = obj(grid.config).symbol;
    return typeof symbol === "string" && LIVE.has(String(grid.status)) ? [{ symbol, initialMarginUsd: botNum(obj(g.margin).initialMarginUsd) }] : [];
  });
  const gridSymbols = new Set(grids.map((g) => g.symbol));
  const positions = (Array.isArray(p.positions) ? p.positions : []).map(obj);
  // a market with no grid where Phoenix holds a position or reserves margin for orders: the bot does not count it
  const outside = positions.filter((x) => typeof x.symbol === "string" && !gridSymbols.has(x.symbol) && [x.positionSize, x.initialMargin, x.limitOrderMargin].some((v) => (ui(v) ?? 0) !== 0)).map((x) => String(x.symbol));

  const rows: CheckRow[] = [];
  const compare = (what: string, bot: number | null, phoenix: number | null, tol: { pct: number; abs: number }, o: { outsideCounts?: boolean; note?: string } = {}) => {
    const informational = o.outsideCounts === true && outside.length > 0;
    const notes = [o.note, informational ? `Phoenix also counts ${outside.join(", ")}, which no grid trades: this row is shown only` : undefined].filter(Boolean);
    const ok = informational || (bot !== null && phoenix !== null && within(bot, phoenix, tol.pct, tol.abs));
    rows.push({ what, bot, phoenix, diffPct: diffPct(bot, phoenix), ok, informational, ...(notes.length ? { note: notes.join("; ") } : {}) });
  };

  compare("Collateral", botNum(a.collateralUsd), ui(p.collateralBalance), COLLATERAL);
  compare("Equity", botNum(a.equityUsd), ui(p.portfolioValue), MARGIN, { outsideCounts: true, note: "the bot counts only your grids' markets" });
  compare("Initial margin", botNum(a.initialMarginUsd), ui(p.initialMargin), MARGIN, { outsideCounts: true });
  compare("Maintenance margin", botNum(a.maintenanceMarginUsd), ui(p.maintenanceMargin), MARGIN, { outsideCounts: true });
  compare("Cancel margin", botNum(a.cancelMarginUsd), ui(p.cancelMargin), MARGIN, { outsideCounts: true });

  for (const g of grids) {
    const pos = positions.find((x) => x.symbol === g.symbol);
    if (!pos) {
      compare(`${g.symbol} initial margin`, g.initialMarginUsd, 0, MARGIN, { note: "Phoenix lists no entry for this market: no position and no orders" });
      continue;
    }
    const im = ui(pos.initialMargin);
    const orders = ui(pos.limitOrderMargin);
    const size = ui(pos.positionSize);
    const both = im !== null && orders !== null ? im + orders : null;
    // if Phoenix lists the orders' margin apart from the position's, their sum is what the bot's figure means
    const sumMatches = g.initialMarginUsd !== null && both !== null && orders !== 0 && !(im !== null && within(g.initialMarginUsd, im, MARGIN.pct, MARGIN.abs)) && within(g.initialMarginUsd, both, MARGIN.pct, MARGIN.abs);
    const note = [`Phoenix: position ${size ?? "?"}, limit-order margin ${orders ?? "?"}`, sumMatches ? "the bot's figure matches Phoenix's initial margin plus its limit-order margin: Phoenix may list the orders' margin apart" : undefined].filter(Boolean).join("; ");
    compare(`${g.symbol} initial margin`, g.initialMarginUsd, im, MARGIN, { note });
  }

  const info = (what: string, left: number | null, right: number | null, columns: [string, string], note: string) => rows.push({ what, bot: left, phoenix: right, diffPct: diffPct(left, right), ok: true, informational: true, columns, note });
  info("Phoenix unrealised P&L vs discounted", ui(p.unrealizedPnl), ui(p.discountedUnrealizedPnl), ["unrealizedPnl", "discountedUnrealizedPnl"], "if these differ, Phoenix margins against a discounted profit and the bot's equity is a little high while in profit");
  info("Phoenix effective collateral", ui(p.collateralBalance), ui(p.effectiveCollateral), ["collateralBalance", "effectiveCollateral"], "Phoenix's collateral beside the collateral it margins against");

  return { rows, ok: rows.every((r) => r.ok) };
}
