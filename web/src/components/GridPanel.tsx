import { type ReactNode, useState } from "react";
import { type BotState, type CloseResult, type GridMode, type LiveGrid, type Market, api, lotsToBase, priceDecimals } from "../lib/api.js";
import type { Estimate } from "../lib/estimates.js";
import { amount, pct, price, short, usd } from "../lib/format.js";
import { type GridPhase, available as availableNow } from "../lib/gridsView.js";
import { FREE_HINT, LIQ_HINT, LIQ_LABEL, NEEDED_HINT, NEEDED_LABEL, RESERVED_HINT, RESERVED_LABEL, liqPair } from "../lib/wording.js";
import { Dialog } from "./Dialog.js";
import { closeOutcome } from "./modals/CloseChoice.js";

/** What the user sets up, CEX-style; the bot is sent investment × leverage ÷ grids as its $ per order. */
/** `stopBelow` / `stopAbove` are optional: NaN (an empty box) = no stop on that side. `mode`: absent = neutral. */
export interface GridForm { lower: number; upper: number; levels: number; investment: number; leverage: number; stopBelow: number; stopAbove: number; mode?: GridMode }

const MODE_NAME: Record<GridMode, string> = { neutral: "Neutral", long: "Long", short: "Short" };
/** What each mode does, for its badge and the setup switch. */
const MODE_HINT: Record<GridMode, string> = {
  neutral: "Buys below the price, sells above it. Starts flat: long as the price falls, short as it rises.",
  long: "Buys at the current price when it starts, one order for every sell above. The sells close that long as the price rises; flat at the top of the range, never short. Buys below add to it as the price falls.",
  short: "Sells at the current price when it starts, one order for every buy below. The buys close that short as the price falls; flat at the bottom of the range, never long. Sells above add to it as the price rises.",
};
export type ModalName = "setup" | "stop" | "halt" | "levels" | "fills" | "position" | "rpc" | "history" | "account";

/**
 * The one side panel, laid out like a CEX futures-grid form: the selected market's grid if it has a live or
 * halted one (`g`, shown as `phase`), else the setup form.
 */
export function GridPanel({ state, g, phase, symbol, market, mark, form, setForm, est, open, refresh }: {
  state: BotState | null;
  g: LiveGrid | null;
  phase: GridPhase | null;
  symbol: string;
  market: Market | undefined;
  mark: number | undefined;
  form: GridForm;
  setForm(f: GridForm): void;
  est: Estimate | { error: string } | null;
  open(m: ModalName): void;
  refresh(): void;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="text-[16px] font-semibold">Futures Grid</h2>
        <span className="rounded bg-secondary px-2 py-0.5 text-[12px] text-foreground" title={MODE_HINT[(g ? g.grid.config.mode : form.mode) ?? "neutral"]}>
          {MODE_NAME[(g ? g.grid.config.mode : form.mode) ?? "neutral"]}
        </span>
      </div>
      {g && state && phase && phase !== "halted" && phase !== "failed" && phase !== "stopped" ? (
        <Running g={g} phase={phase} mark={mark} open={open} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {g && phase === "halted" && (
            <div className="rounded border border-danger/40 bg-danger-soft p-3 text-[12px]">
              <div className="font-semibold text-danger">Grid halted</div>
              <p className="mt-1 text-danger/90">{g.grid.haltReason?.split(/[.;(]/)[0]}</p>
              <button type="button" onClick={() => open("halt")} className="mt-2 font-medium text-foreground underline decoration-muted underline-offset-2 hover:decoration-foreground">
                Details and clear ›
              </button>
            </div>
          )}
          {g && state && phase === "failed" && <Failed g={g} message={state.alerts.find((a) => a.kind === "resume-failed" && a.gridId === g.id)?.message ?? null} open={open} refresh={refresh} />}
          {!g && <Setup symbol={symbol} market={market} mark={mark} form={form} setForm={setForm} est={est} open={open} refresh={refresh} account={state?.account ?? null} bookCheckSeconds={state?.bookCheckSeconds ?? 0} openMaxTicks={state?.openMaxTicks ?? 3} simulated={!!state?.simulated} />}
        </div>
      )}
    </div>
  );
}

function Setup({ symbol, market, mark, form, setForm, est, open, refresh, account, bookCheckSeconds, openMaxTicks, simulated }: { symbol: string; market: Market | undefined; mark: number | undefined; form: GridForm; setForm(f: GridForm): void; est: Estimate | { error: string } | null; open(m: ModalName): void; refresh(): void; /** The bot's account totals (null before the first state). */ account: BotState["account"] | null; /** How often the bot reads the vault: a figure older than two of these is not trusted to block Create. */ bookCheckSeconds: number; /** The opening order's tick allowance (config.json's openMaxTicks). */ openMaxTicks: number; simulated: boolean }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = market ? priceDecimals(market) : 2;
  const maxLev = market?.maxLeverage ?? 1;
  const set = (k: keyof GridForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) });
  const e = est && !("error" in est) ? est : null;
  // the equity no grid's budget holds is what a new grid may take (cross margin: one account for all)
  // a fresh figure blocks an investment above it; an old one (or none) shows its age and blocks nothing
  const avail = availableNow(form.investment, account, bookCheckSeconds, Date.now());
  const funds = avail.problem;
  const stopBelow = Number.isFinite(form.stopBelow) ? form.stopBelow : undefined;
  const stopAbove = Number.isFinite(form.stopAbove) ? form.stopAbove : undefined;
  // the bot checks these again (and against the liquidation price) before it places anything
  const stopProblem =
    stopBelow !== undefined && !(stopBelow > 0 && stopBelow < form.lower)
      ? "The lower stop price must be below the price range."
      : stopAbove !== undefined && !(stopAbove > form.upper)
        ? "The upper stop price must be above the price range."
        : e && stopBelow !== undefined && e.liqDown !== null && stopBelow <= e.liqDown
          ? `The lower stop price is at or beyond the ${LIQ_LABEL}, ${price(e.liqDown, d)}: the position would be liquidated first.`
          : e && stopAbove !== undefined && e.liqUp !== null && stopAbove >= e.liqUp
            ? `The upper stop price is at or beyond the ${LIQ_LABEL}, ${price(e.liqUp, d)}: the position would be liquidated first.`
            : null;
  // the bot refuses a grid whose budget liquidation price is inside its range (src/margin.ts startCheck)
  const liqProblem = e?.liqInsideRange ? `The ${LIQ_LABEL} falls inside your range: the bot would refuse this grid. Lower the leverage or narrow the range.` : null;
  const problem = est && "error" in est ? est.error : (funds ?? stopProblem ?? liqProblem);
  const stops = stopBelow === undefined && stopAbove === undefined ? "None" : `${stopBelow === undefined ? "none" : price(stopBelow, d)} / ${stopAbove === undefined ? "none" : price(stopAbove, d)}`;
  const start = async () => {
    if (!e) return;
    setBusy(true);
    setErr(null);
    try {
      await api.start({ symbol, lower: form.lower, upper: form.upper, levels: form.levels, usdPerOrder: e.usdPerOrder, investment: form.investment, stopBelow, stopAbove, ...(form.mode && form.mode !== "neutral" ? { mode: form.mode } : {}) });
      setConfirming(false);
      refresh();
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  const liq = e ? liqPair(e.liqDown, e.liqUp, (v) => price(v, d)) : "--";
  const maxPos = e ? `${amount(e.maxLongBase, mark)} / ${amount(e.maxShortBase, mark)} ${symbol}` : "--";
  const maxPosUsd = e ? `≈ ${usd(e.maxLongUsd)} / ${usd(e.maxShortUsd)}` : undefined;
  const profit = e ? `${pct(e.pctPerTripMin, { signed: false })} – ${pct(e.pctPerTripMax, { signed: false })}` : "--";
  const mode = form.mode ?? "neutral";
  const opening = e?.opening
    ? `${e.opening.side === "buy" ? "Buy" : "Sell"} ${amount(e.opening.base, mark)} ${symbol} now at ≤ best ${e.opening.side === "buy" ? "ask +" : "bid −"} ${openMaxTicks} tick${openMaxTicks === 1 ? "" : "s"} (≈ ${usd(e.opening.usd)})`
    : "None";
  return (
    <>
      <section>
        <Label hint={`Neutral: ${MODE_HINT.neutral} Long: ${MODE_HINT.long} Short: ${MODE_HINT.short}`}>Mode</Label>
        <div className="grid grid-cols-3 gap-1 rounded border border-border p-0.5" role="group" aria-label="Mode">
          {(["neutral", "long", "short"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              title={MODE_HINT[m]}
              onClick={() => setForm({ ...form, mode: m })}
              className={`rounded py-1.5 text-[13px] font-medium ${mode === m ? (m === "long" ? "bg-up text-white" : m === "short" ? "bg-danger text-white" : "bg-secondary text-foreground") : "text-muted hover:text-foreground"}`}
            >
              {MODE_NAME[m]}
            </button>
          ))}
        </div>
      </section>
      <section>
        <Label hint="The grid trades only inside this range: buys below the current price, sells above it. Drag the two lines on the chart, or type the prices.">Price Range</Label>
        <div className="flex items-center gap-2">
          <Input aria-label="Lower price" placeholder="Lower" value={form.lower} step={10 ** -d} onChange={set("lower")} decimals={d} />
          <span className="text-faint">–</span>
          <Input aria-label="Upper price" placeholder="Upper" value={form.upper} step={10 ** -d} onChange={set("upper")} decimals={d} />
        </div>
      </section>
      <section>
        <Label hint="How many equal steps the range is cut into. More grids: smaller, more frequent trades with a smaller profit each.">Number of Grids (2–60)</Label>
        <Input aria-label="Number of grids" value={form.levels} step={1} onChange={set("levels")} suffix="Arithmetic" />
      </section>
      <section>
        <Label hint="The margin budget you put behind this grid, in USDC. It is set aside from the vault's Phoenix collateral, which backs every grid (cross margin).">Investment</Label>
        <Input aria-label="Investment" value={form.investment} step={1} onChange={set("investment")} suffix="USDC" />
        <div className="mt-1.5 flex justify-between text-[12px]">
          <span className="relative flex items-center gap-1.5 text-muted">
            Available
            <Hint text={FREE_HINT} />
          </span>
          <span className={`num ${funds ? "text-danger" : avail.fresh ? "" : "text-muted"}`}>{avail.text}</span>
        </div>
        {avail.note && <p className="mt-1 text-[12px] text-muted">{avail.note}</p>}
      </section>
      <section>
        <div className="mb-2 flex items-center justify-between">
          <Label inline hint={`Multiplies your investment into order size: Investment × Leverage is spread over all the grid's orders. Higher leverage means bigger orders, more profit per grid, and a liquidation price closer to your range. Phoenix has no per-position leverage setting; this only sizes the orders. Max for ${symbol}: ${maxLev}x.`}>
            Leverage
          </Label>
          <span className="num rounded bg-secondary px-2 py-0.5 text-[13px] font-medium">{Number.isFinite(form.leverage) ? `${form.leverage}x` : "--"}</span>
        </div>
        <input
          type="range"
          aria-label="Leverage"
          min={1}
          max={maxLev}
          step={1}
          value={Number.isFinite(form.leverage) ? form.leverage : 1}
          onChange={(x) => setForm({ ...form, leverage: Number(x.target.value) })}
          className="w-full accent-[var(--color-accent)]"
        />
        <div className="num flex justify-between text-[11px] text-faint">
          <span>1x</span>
          <span>{maxLev}x</span>
        </div>
      </section>
      <section>
        <Label hint="Optional. If the price trades at or beyond a stop price, the bot cancels the grid's orders and closes the grid's position at market, so a price that leaves the range for good cannot keep costing you. The lower stop must be below the range, the upper stop above it, and each must come before the liquidation price on its side. Stop prices keep applying after a halt, except when the halt was caused by the position changing outside the grid.">
          Stop prices <span className="font-normal text-muted">(optional)</span>
        </Label>
        <div className="flex items-center gap-2">
          <Input aria-label="Lower stop price" placeholder="Below range" value={form.stopBelow} step={10 ** -d} onChange={set("stopBelow")} />
          <span className="text-faint">–</span>
          <Input aria-label="Upper stop price" placeholder="Above range" value={form.stopAbove} step={10 ** -d} onChange={set("stopAbove")} />
        </div>
      </section>
      <dl className="flex flex-col rounded border border-border px-3 py-2.5">
        <Row
          label="Qty/Order"
          hint={`The size of every single grid order, in ${symbol}. Investment × Leverage ÷ Number of Grids = ${e ? usd(e.usdPerOrder) : "$ per order"}, divided by the current price and rounded down to Phoenix's smallest step. Each buy and each sell is this size.`}
          value={e ? `${amount(e.sizeBase, mark)} ${symbol}` : "--"}
        />
        <Row
          label="Max position (long / short)"
          hint={`The most this grid can hold: every buy filled leaves it long the left amount, every sell filled short the right one. Their value is at the current price.`}
          value={maxPos}
          sub={maxPosUsd}
        />
        <Row label="Grid spacing" hint="The price gap between two neighbouring grid lines. A buy that fills is sold one spacing higher, and the other way round." value={e ? price(e.spacing, d) : "--"} />
        <Row
          label="Profit/grid"
          hint="What one round trip earns, after Phoenix's maker fees on both sides, as a % of one order. A round trip is a buy filling and then the sell one level above it filling. It is smaller near the top of the range (the same dollar gap on a higher price)."
          value={profit}
          tone={e && e.pctPerTripMin > 0 ? "text-up" : ""}
        />
        <Row label={NEEDED_LABEL} hint={NEEDED_HINT} value={e ? usd(e.requiredMarginUsd) : "--"} />
        <Row label={RESERVED_LABEL} hint={RESERVED_HINT} value={e ? usd(e.initialMarginUsd) : "--"} />
        <Row label={LIQ_LABEL} hint={LIQ_HINT} value={liq} tone={e?.liqInsideRange ? "text-danger" : ""} />
        <Row label="Margin mode" hint="Cross: all of the vault's Phoenix collateral backs every position, not only this grid." value="Cross" />
      </dl>
      <button type="button" onClick={() => open("setup")} className="self-start text-[12px] text-muted underline decoration-faint underline-offset-2 hover:text-foreground">
        How these are worked out
      </button>
      <div className="mt-auto flex flex-col gap-2 pt-2">
        {problem && <p className="text-[12px] text-danger">{problem}</p>}
        {!est && (market && (market.maintenanceFraction === undefined || !market.maxLeverage) ? <p className="text-[12px] text-danger">Phoenix publishes no margin rules for this market, so the bot will not run a grid on it.</p> : <p className="text-[12px] text-muted">Waiting for the price…</p>)}
        <button type="button" onClick={() => (setErr(null), setConfirming(true))} disabled={!e || !mark || !!problem} className="rounded bg-up py-3 text-[14px] font-semibold text-white hover:bg-up-hover disabled:opacity-40">
          Create
        </button>
      </div>
      {e && (
        <Dialog open={confirming} onClose={() => !busy && setConfirming(false)} title="Confirm grid">
          {simulated && <p className="mb-3 rounded border border-warning/40 bg-warning/10 p-2.5 text-[12px] text-warning">Simulation: this dev server fakes the exchange. Nothing is sent to Phoenix.</p>}
          <dl className="flex flex-col">
            <Row label="Market" value={`${symbol}-PERP · ${MODE_NAME[mode]}`} />
            <Row label="Price Range" value={`${price(form.lower, d)} – ${price(form.upper, d)}`} />
            <Row label="Number of Grids" value={`${form.levels} (Arithmetic, ${price(e.spacing, d)} apart)`} />
            <Row label="Investment" value={`${usd(form.investment)} at ${form.leverage}x`} />
            <Row label="Qty/Order" value={`${amount(e.sizeBase, mark)} ${symbol} (≈ ${usd(e.usdPerOrder)})`} />
            <Row label="Opening order" value={opening} />
            <Row label="Orders placed now" value={`${e.buyOrders} buys + ${e.sellOrders} sells, post-only${e.opening ? ", after the opening order fills" : ""}`} />
            <Row label="Profit/grid" value={profit} tone="text-up" />
            <Row label={NEEDED_LABEL} value={usd(e.requiredMarginUsd)} />
            <Row label={RESERVED_LABEL} value={usd(e.initialMarginUsd)} />
            <Row label={LIQ_LABEL} value={liq} tone={e.liqInsideRange ? "text-danger" : ""} />
            <Row label="Stop prices" value={stops} />
            <Row label="Mark price" value={price(mark, d)} />
            <Row label="Vault" value={short(account?.vault)} />
          </dl>
          <p className="mt-3 text-[12px] text-muted">{LIQ_LABEL}: {LIQ_HINT}</p>
          <p className="mt-2 text-[12px] text-muted">Buys rest below the price and sells above. Each fill places the opposite order one level away. Stopping cancels the orders and lets you close or keep the position.</p>
          {err && <p className="mt-3 text-[12px] text-danger">{err}</p>}
          <div className="mt-4 flex gap-2">
            <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="flex-1 rounded bg-secondary py-2.5 font-medium hover:bg-secondary-hover disabled:opacity-40">
              Cancel
            </button>
            <button type="button" onClick={start} disabled={busy} className="flex-1 rounded bg-up py-2.5 font-semibold text-white hover:bg-up-hover disabled:opacity-60">
              {busy ? "Placing orders…" : "Confirm"}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/**
 * A (?) that explains a field on hover or keyboard focus. The tooltip spans its row (the nearest `relative`
 * ancestor), so it never runs past the panel's edge.
 */
export function Hint({ text }: { text: string }) {
  return (
    <span className="group inline-flex align-middle">
      <span tabIndex={0} role="img" aria-label={text} className="inline-flex size-[14px] cursor-help items-center justify-center rounded-full border border-faint text-[9px] font-semibold leading-none text-muted hover:border-foreground hover:text-foreground focus:border-accent focus:text-accent focus:outline-none">
        ?
      </span>
      <span role="tooltip" className="pointer-events-none invisible absolute right-0 bottom-full left-0 z-30 mb-1.5 rounded-lg border border-border bg-raised px-3 py-2 text-left text-[12px] font-normal leading-relaxed text-foreground opacity-0 shadow-xl transition-opacity group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100">
        {text}
      </span>
    </span>
  );
}

function Label({ children, hint, inline = false }: { children: ReactNode; hint?: string; inline?: boolean }) {
  return (
    <div className={`relative flex items-center gap-1.5 text-[14px] font-medium ${inline ? "" : "mb-2"}`}>
      {children}
      {hint && <Hint text={hint} />}
    </div>
  );
}

function Input({ value, step, onChange, decimals, suffix, placeholder, "aria-label": ariaLabel }: { value: number; step: number; onChange(e: React.ChangeEvent<HTMLInputElement>): void; decimals?: number; suffix?: string; placeholder?: string; "aria-label": string }) {
  const shown = Number.isFinite(value) ? (decimals === undefined ? String(value) : value.toFixed(decimals)) : "";
  return (
    <span className="flex min-w-0 flex-1 items-center rounded border border-border bg-input hover:border-muted focus-within:border-accent">
      <input
        type="number"
        inputMode="decimal"
        aria-label={ariaLabel}
        placeholder={placeholder}
        step={step}
        value={shown}
        onChange={onChange}
        className="num w-full min-w-0 bg-transparent px-3 py-2.5 text-[14px] text-foreground outline-none placeholder:text-faint"
      />
      {suffix && <span className="shrink-0 pr-3 text-[13px] text-muted">{suffix}</span>}
    </span>
  );
}

/** One label and its value; `sub` is a muted second line under the value. */
export function Row({ label, value, tone = "", hint, sub }: { label: string; value: string; tone?: string; hint?: string; sub?: string }) {
  return (
    <div className="relative mt-2 flex items-start justify-between gap-3 text-[12px] first:mt-0">
      <dt className="flex items-center gap-1.5 text-muted">
        {label}
        {hint && <Hint text={hint} />}
      </dt>
      <dd className={`num shrink-0 text-right ${tone}`}>
        {value}
        {sub && <span className="block text-[11px] text-muted">{sub}</span>}
      </dd>
    </div>
  );
}

const PHASE_BADGE: Partial<Record<GridPhase, { text: string; cls: string }>> = {
  starting: { text: "Starting…", cls: "bg-up-soft text-up" },
  running: { text: "Running", cls: "bg-up-soft text-up" },
  resuming: { text: "Resuming…", cls: "bg-warning/10 text-warning" },
};

/**
 * A grid that runs, is still starting (no Stop until its first orders are placed) or is resuming after a restart
 * (no numbers yet). Every grid whose status is running has Stop: the bot answers "still starting up" itself when it must.
 */
function Running({ g: live, phase, mark, open }: { g: LiveGrid; phase: GridPhase; mark: number | undefined; open(m: ModalName): void }) {
  const g = live.grid;
  const d = priceDecimals(g.market);
  const pos = live.view.positionLots;
  const sym = g.config.symbol;
  const pnl = live.pnl;
  const m = live.margin;
  const tone = (v: number) => (v > 0 ? "text-up" : v < 0 ? "text-down" : "");
  const signed = (v: number) => `${v > 0 ? "+" : ""}${usd(v)}`;
  const { stopBelow, stopAbove } = g.config;
  const badge = PHASE_BADGE[phase] ?? PHASE_BADGE.running!;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-[14px] font-medium">
          {sym}USD Perp <span className={`rounded px-1.5 py-0.5 text-[11px] ${badge.cls}`}>{badge.text}</span>
        </span>
        <span className="text-[12px] text-muted">since {new Date(g.startedAt).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      {live.note === "view-error" && <p className="rounded border border-warning/40 bg-warning/10 p-2.5 text-[12px] text-warning">The bot could not work out this grid's numbers just now (see its log). The grid itself keeps running.</p>}
      {phase === "resuming" ? (
        <p className="rounded border border-border p-3 text-[12px] text-muted">Resuming… The bot is reloading this grid after a restart and checking its orders on Phoenix. Its numbers show once that is done.</p>
      ) : pnl ? (
        <div>
          <div className="relative flex items-center gap-1.5 text-[12px] text-muted">
            Total P&L
            <Hint text="Everything this grid has made or lost so far: the spread of its completed round trips, minus Phoenix's fees, plus or minus funding, plus what its open inventory has gained or lost at the latest price. This is the number that matters; grid profit alone ignores an inventory that is under water." />
          </div>
          <div className={`num mt-1 text-[22px] font-semibold ${tone(pnl.totalUsd)}`}>{signed(pnl.totalUsd)}</div>
          <dl className="mt-2 flex flex-col">
            <Row label="Grid profit" hint="The spread earned by completed round trips (a buy and the sell one level above it), before fees." value={signed(pnl.matchedUsd)} tone={tone(pnl.matchedUsd)} />
            <Row label="Fees" hint="Phoenix's maker fee on every grid fill so far." value={signed(-pnl.feesUsd)} tone={tone(-pnl.feesUsd)} />
            <Row label="Funding" hint="Funding paid or received on this market since the grid started, from Phoenix's funding history (updated with each book check, hourly events). It covers the whole position on the market, so it includes a position you held before the grid." value={signed(pnl.fundingUsd)} tone={tone(pnl.fundingUsd)} />
            <Row label="Floating P&L" hint="What the grid's open inventory (the buys or sells not yet matched by the opposite order) has gained or lost at the latest traded price. It turns into grid profit as the price comes back through the levels." value={signed(pnl.floatingUsd)} tone={tone(pnl.floatingUsd)} />
          </dl>
        </div>
      ) : (
        <div>
          <div className="text-[12px] text-muted">Total P&L</div>
          <div className="num mt-1 text-[22px] font-semibold">--</div>
        </div>
      )}
      {phase !== "resuming" && (
        <dl className="flex flex-col">
          <Row label="Margin budget" hint="The investment this grid was started with: the part of the vault's collateral set aside for it." value={usd(g.config.marginBudgetUsd)} />
          <Row
            label="Budget left"
            hint="What this grid would be worth if its budget were its own account: the budget, plus its grid profit and the value of its open inventory at the latest price, minus fees, plus or minus funding. Red when it is used up."
            value={m ? usd(m.budgetLeftUsd) : "--"}
            tone={m && m.budgetLeftUsd <= 0 ? "text-danger" : ""}
          />
          <Row label={RESERVED_LABEL} hint={RESERVED_HINT} value={m ? usd(m.initialMarginUsd) : "--"} />
          <Row label={LIQ_LABEL} hint={LIQ_HINT} value={m ? liqPair(m.liqDown, m.liqUp, (v) => price(v, d)) : "--"} />
        </dl>
      )}
      <dl className="flex flex-col">
        <Row label="Price Range" value={`${price(g.config.lower, d)} – ${price(g.config.upper, d)}`} />
        <Row label="Number of Grids" value={String(g.config.levels)} />
        <Row label="Amount per Order" value={usd(g.config.usdPerOrder)} />
        <Row label="Qty/Order" value={`${amount(lotsToBase(g.sizeLots, g.market), mark)} ${sym}`} />
        <Row label="Round trips" value={String(g.roundTrips)} />
        <Row
          label="Stop prices"
          hint="A trade at or beyond one of these stops the grid and closes its position at market. Set when the grid is created. They keep applying after a halt, except when the halt was caused by the position changing outside the grid."
          value={stopBelow == null && stopAbove == null ? "None" : `${stopBelow == null ? "none" : price(stopBelow, d)} / ${stopAbove == null ? "none" : price(stopAbove, d)}`}
        />
      </dl>
      <button type="button" onClick={() => open("position")} className="flex items-center justify-between rounded border border-border px-3 py-2.5 text-left text-[12px] hover:bg-raised">
        <span className="text-muted">Position</span>
        <span className={`num ${pos ? (pos > 0 ? "text-up" : "text-down") : ""}`}>
          {pos === null ? "--" : `${amount(lotsToBase(pos, g.market), mark, { signed: true })} ${sym}`} <span className="text-muted">›</span>
        </span>
      </button>
      <div className="mt-auto flex flex-col gap-2">
        <button type="button" onClick={() => open("levels")} className="rounded bg-secondary py-2.5 font-medium hover:bg-secondary-hover">
          Grid levels
        </button>
        {g.status === "running" && (
          <button type="button" onClick={() => open("stop")} className="rounded bg-danger py-3 text-[14px] font-semibold text-white hover:brightness-110">
            Stop
          </button>
        )}
        {phase === "starting" && <p className="text-center text-[12px] text-muted">Placing the grid's orders… Stop is available once it runs.</p>}
      </div>
    </div>
  );
}

/** A grid the bot could not load after a restart: its orders are not managed. Stop retries the load; Close position cancels and closes through the bot. */
function Failed({ g, message, open, refresh }: { g: LiveGrid; message: string | null; open(m: ModalName): void; refresh(): void }) {
  const sym = g.grid.config.symbol;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ closed?: CloseResult; error?: string } | null>(null);
  const close = async () => {
    setBusy(true);
    try {
      setResult({ closed: await api.closePosition(sym) });
      refresh();
    } catch (x) {
      setResult({ error: x instanceof Error ? x.message : String(x) });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  const outcome = result?.error ? { text: result.error, bad: true } : closeOutcome(result?.closed, g.grid.market, sym);
  return (
    <div className="rounded border border-danger/40 bg-danger-soft p-3 text-[12px]">
      <div className="font-semibold text-danger">Grid #{g.id} could not be loaded</div>
      <p className="mt-1 text-danger/90">{message ?? `Grid #${g.id} on ${sym} could not be loaded at startup, so its orders are not being managed.`}</p>
      {outcome && <p className={`mt-2 rounded border p-2 ${outcome.bad ? "border-danger/40 text-danger" : "border-border text-foreground"}`}>{outcome.text}</p>}
      {confirming ? (
        <div className="mt-3">
          <p className="mb-2 text-foreground">Cancel every order on {sym} and close the whole {sym} position at market? Reduce-only, at most 0.5 % through the book.</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="flex-1 rounded bg-secondary py-2 hover:bg-secondary-hover disabled:opacity-40">
              Cancel
            </button>
            <button type="button" onClick={close} disabled={busy} className="flex-1 rounded bg-danger py-2 font-semibold text-white disabled:opacity-60">
              {busy ? "Closing…" : "Close position"}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex gap-2">
          <button type="button" onClick={() => open("stop")} className="flex-1 rounded bg-secondary py-2 font-medium hover:bg-secondary-hover" title="Load the grid again, then stop it">
            Stop (try again)
          </button>
          <button type="button" onClick={() => (setResult(null), setConfirming(true))} className="flex-1 rounded border border-danger/60 py-2 font-semibold text-danger hover:bg-danger/10">
            Close position
          </button>
        </div>
      )}
    </div>
  );
}
