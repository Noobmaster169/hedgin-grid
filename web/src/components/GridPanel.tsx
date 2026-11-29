import { type ReactNode, useState } from "react";
import { type ShownState, type Market, api, lotsToBase, priceDecimals } from "../lib/api";
import type { Estimate } from "../lib/estimates";
import { amount, pct, price, short, usd } from "../lib/format";
import { Dialog } from "./Dialog";

/** What the user sets up, CEX-style; the bot is sent investment × leverage ÷ grids as its $ per order. */
/** `stopBelow` / `stopAbove` are optional: NaN (an empty box) = no stop on that side. */
export interface GridForm { lower: number; upper: number; levels: number; investment: number; leverage: number; stopBelow: number; stopAbove: number }
export type ModalName = "setup" | "stop" | "halt" | "levels" | "fills" | "position" | "rpc";

/** The one side panel, laid out like a CEX futures-grid form: setup when idle, the bot card while running. */
export function GridPanel({ state, symbol, market, mark, form, setForm, est, open, refresh, positionRow, available }: {
  state: ShownState | null;
  symbol: string;
  market: Market | undefined;
  mark: number | undefined;
  form: GridForm;
  setForm(f: GridForm): void;
  est: Estimate | { error: string } | null;
  open(m: ModalName): void;
  refresh(): void;
  positionRow?: ReactNode;
  /** The vault's free Phoenix collateral (USD), or null while unknown. */
  available: number | null;
}) {
  const g = state?.grid;
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="text-[16px] font-semibold">Futures Grid</h2>
        <span className="rounded bg-secondary px-2 py-0.5 text-[12px] text-foreground" title="Buys below the price, sells above it">
          Neutral
        </span>
      </div>
      {g?.status === "running" || g?.status === "starting" ? (
        <Running state={state!} mark={mark} open={open} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {g?.status === "halted" && (
            <div className="rounded border border-danger/40 bg-danger-soft p-3 text-[12px]">
              <div className="font-semibold text-danger">Grid halted</div>
              <p className="mt-1 text-danger/90">{g.haltReason?.split(/[.;(]/)[0]}</p>
              <button type="button" onClick={() => open("halt")} className="mt-2 font-medium text-foreground underline decoration-muted underline-offset-2 hover:decoration-foreground">
                Details and clear ›
              </button>
            </div>
          )}
          {g?.status !== "halted" && <Setup symbol={symbol} market={market} mark={mark} form={form} setForm={setForm} est={est} open={open} refresh={refresh} available={available} vault={state?.vault ?? ""} simulated={!!state?.simulated} stopsSupported={state?.pnl !== undefined} />}
          {positionRow}
        </div>
      )}
    </div>
  );
}

function Setup({ symbol, market, mark, form, setForm, est, open, refresh, available, vault, simulated, stopsSupported }: { symbol: string; market: Market | undefined; mark: number | undefined; form: GridForm; setForm(f: GridForm): void; est: Estimate | { error: string } | null; open(m: ModalName): void; refresh(): void; available: number | null; vault: string; simulated: boolean; /** False for a bot older than stop prices: it would ignore them, so they are not offered. */ stopsSupported: boolean }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = market ? priceDecimals(market) : 2;
  const maxLev = market?.maxLeverage ?? 1;
  const set = (k: keyof GridForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) });
  const e = est && !("error" in est) ? est : null;
  // the vault's collateral backs the grid (cross margin): an investment beyond it can't be funded
  const overBudget = available !== null && Number.isFinite(form.investment) && form.investment > available;
  const stopBelow = stopsSupported && Number.isFinite(form.stopBelow) ? form.stopBelow : undefined;
  const stopAbove = stopsSupported && Number.isFinite(form.stopAbove) ? form.stopAbove : undefined;
  // the bot checks these again (and against the liquidation price) before it places anything
  const stopProblem =
    stopBelow !== undefined && !(stopBelow > 0 && stopBelow < form.lower)
      ? "The lower stop price must be below the price range."
      : stopAbove !== undefined && !(stopAbove > form.upper)
        ? "The upper stop price must be above the price range."
        : e && stopBelow !== undefined && e.liqDown !== null && stopBelow <= e.liqDown
          ? `The lower stop price is beyond the estimated liquidation price (${price(e.liqDown, d)}): the position would be liquidated first.`
          : e && stopAbove !== undefined && e.liqUp !== null && stopAbove >= e.liqUp
            ? `The upper stop price is beyond the estimated liquidation price (${price(e.liqUp, d)}): the position would be liquidated first.`
            : null;
  const problem = est && "error" in est ? est.error : overBudget ? `Investment is more than your available ${usd(available)}. Deposit margin to the vault first.` : stopProblem;
  const stops = stopBelow === undefined && stopAbove === undefined ? "None" : `${stopBelow === undefined ? "none" : price(stopBelow, d)} / ${stopAbove === undefined ? "none" : price(stopAbove, d)}`;
  const start = async () => {
    if (!e) return;
    setBusy(true);
    setErr(null);
    try {
      await api.start({ symbol, lower: form.lower, upper: form.upper, levels: form.levels, usdPerOrder: e.usdPerOrder, investment: form.investment, stopBelow, stopAbove });
      setConfirming(false);
      refresh();
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  const liq = e ? `${e.liqDown === null ? "none" : price(e.liqDown, d)} / ${e.liqUp === null ? "none" : price(e.liqUp, d)}` : "--";
  const profit = e ? `${pct(e.pctPerTripMin, { signed: false })} – ${pct(e.pctPerTripMax, { signed: false })}` : "--";
  return (
    <>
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
        <Label hint="The margin you put behind this grid, in USDC. It comes from the vault's Phoenix collateral (cross margin).">Investment</Label>
        <Input aria-label="Investment" value={form.investment} step={1} onChange={set("investment")} suffix="USDC" />
        <div className="mt-1.5 flex justify-between text-[12px]">
          <span className="text-muted">Available</span>
          <span className={`num ${overBudget ? "text-danger" : ""}`}>{usd(available)}</span>
        </div>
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
      {stopsSupported && <section>
        <Label hint="Optional. If the price trades at or beyond a stop price, the bot cancels the grid's orders and closes the grid's position at market, so a price that leaves the range for good cannot keep costing you. The lower stop must be below the range, the upper stop above it, and each must come before the liquidation price on its side.">
          Stop prices <span className="font-normal text-muted">(optional)</span>
        </Label>
        <div className="flex items-center gap-2">
          <Input aria-label="Lower stop price" placeholder="Below range" value={form.stopBelow} step={10 ** -d} onChange={set("stopBelow")} />
          <span className="text-faint">–</span>
          <Input aria-label="Upper stop price" placeholder="Above range" value={form.stopAbove} step={10 ** -d} onChange={set("stopAbove")} />
        </div>
      </section>}
      <dl className="flex flex-col rounded border border-border px-3 py-2.5">
        <Row
          label="Qty/Order"
          hint={`The size of every single grid order, in ${symbol}. Investment × Leverage ÷ Number of Grids = ${e ? usd(e.usdPerOrder) : "$ per order"}, divided by the current price and rounded down to Phoenix's smallest step. Each buy and each sell is this size.`}
          value={e ? `${amount(e.sizeBase, mark)} ${symbol}` : "--"}
        />
        <Row label="Grid spacing" hint="The price gap between two neighbouring grid lines. A buy that fills is sold one spacing higher, and the other way round." value={e ? price(e.spacing, d) : "--"} />
        <Row
          label="Profit/grid"
          hint="What one round trip earns, after Phoenix's maker fees on both sides, as a % of one order. A round trip is a buy filling and then the sell one level above it filling. It is smaller near the top of the range (the same dollar gap on a higher price)."
          value={profit}
          tone={e && e.pctPerTripMin > 0 ? "text-up" : ""}
        />
        <Row
          label="Est. liq. price"
          hint={`Worst case, if the price runs straight through the grid: falling through every buy leaves you long ${e ? `${e.buyOrders} orders` : "all the buys"} (left number); rising through every sell leaves you short ${e ? `${e.sellOrders} orders` : "all the sells"} (right number). Based on your investment and ${symbol}'s maintenance margin; ignores fees, funding and any other position. Red means it falls inside your range.`}
          value={liq}
          tone={e?.liqInsideRange ? "text-danger" : ""}
        />
        <Row label="Margin mode" hint="Cross: all of the vault's Phoenix collateral backs every position, not only this grid." value="Cross" />
      </dl>
      {e?.liqInsideRange && <p className="text-[12px] text-danger">A liquidation price falls inside your range. Lower the leverage, raise the investment or narrow the range.</p>}
      <button type="button" onClick={() => open("setup")} className="self-start text-[12px] text-muted underline decoration-faint underline-offset-2 hover:text-foreground">
        How these are worked out
      </button>
      <div className="mt-auto flex flex-col gap-2 pt-2">
        {problem && <p className="text-[12px] text-danger">{problem}</p>}
        {!est && <p className="text-[12px] text-muted">Waiting for the price…</p>}
        <button type="button" onClick={() => (setErr(null), setConfirming(true))} disabled={!e || !mark || overBudget || !!stopProblem} className="rounded bg-up py-3 text-[14px] font-semibold text-white hover:bg-up-hover disabled:opacity-40">
          Create
        </button>
      </div>
      {e && (
        <Dialog open={confirming} onClose={() => !busy && setConfirming(false)} title="Confirm grid">
          {simulated && <p className="mb-3 rounded border border-warning/40 bg-warning/10 p-2.5 text-[12px] text-warning">Simulation: this dev server fakes the exchange. Nothing is sent to Phoenix.</p>}
          <dl className="flex flex-col">
            <Row label="Market" value={`${symbol}-PERP · Neutral`} />
            <Row label="Price Range" value={`${price(form.lower, d)} – ${price(form.upper, d)}`} />
            <Row label="Number of Grids" value={`${form.levels} (Arithmetic, ${price(e.spacing, d)} apart)`} />
            <Row label="Investment" value={`${usd(form.investment)} at ${form.leverage}x`} />
            <Row label="Qty/Order" value={`${amount(e.sizeBase, mark)} ${symbol} (≈ ${usd(e.usdPerOrder)})`} />
            <Row label="Orders placed now" value={`${e.buyOrders} buys + ${e.sellOrders} sells, post-only`} />
            <Row label="Profit/grid" value={profit} tone="text-up" />
            <Row label="Est. liq. price" value={liq} tone={e.liqInsideRange ? "text-danger" : ""} />
            {stopsSupported && <Row label="Stop prices" value={stops} />}
            <Row label="Mark price" value={price(mark, d)} />
            <Row label="Vault" value={short(vault)} />
          </dl>
          <p className="mt-3 text-[12px] text-muted">Buys rest below the price and sells above. Each fill places the opposite order one level away. Stopping cancels the orders and lets you close or keep the position.</p>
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

function Row({ label, value, tone = "", hint }: { label: string; value: string; tone?: string; hint?: string }) {
  return (
    <div className="relative mt-2 flex items-center justify-between text-[12px] first:mt-0">
      <dt className="flex items-center gap-1.5 text-muted">
        {label}
        {hint && <Hint text={hint} />}
      </dt>
      <dd className={`num ${tone}`}>{value}</dd>
    </div>
  );
}

function Running({ state, mark, open }: { state: ShownState; mark: number | undefined; open(m: ModalName): void }) {
  const g = state.grid!;
  const d = priceDecimals(g.market);
  const pos = state.view.positionLots;
  const sym = g.config.symbol;
  // bots older than P&L tracking send none: the matched spread is all there is to show
  const pnl = state.pnl ?? null;
  const tone = (v: number) => (v > 0 ? "text-up" : v < 0 ? "text-down" : "");
  const signed = (v: number) => `${v > 0 ? "+" : ""}${usd(v)}`;
  const { stopBelow, stopAbove } = g.config;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-[14px] font-medium">
          {sym}USD Perp <span className="rounded bg-up-soft px-1.5 py-0.5 text-[11px] text-up">Running</span>
        </span>
        <span className="text-[12px] text-muted">since {new Date(g.startedAt).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      {pnl ? (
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
          <div className="text-[12px] text-muted">Grid profit</div>
          <div className={`num mt-1 text-[22px] font-semibold ${g.roundTrips ? "text-up" : ""}`}>{g.roundTrips ? `+${usd(g.spreadUsd)}` : usd(0)}</div>
        </div>
      )}
      <dl className="flex flex-col">
        <Row label="Price Range" value={`${price(g.config.lower, d)} – ${price(g.config.upper, d)}`} />
        <Row label="Number of Grids" value={String(g.config.levels)} />
        <Row label="Amount per Order" value={usd(g.config.usdPerOrder)} />
        <Row label="Qty/Order" value={`${amount(lotsToBase(g.sizeLots, g.market), mark)} ${sym}`} />
        <Row label="Round trips" value={String(g.roundTrips)} />
        <Row
          label="Stop prices"
          hint="A trade at or beyond one of these stops the grid and closes its position at market. Set when the grid is created."
          value={stopBelow === undefined && stopAbove === undefined ? "None" : `${stopBelow === undefined ? "none" : price(stopBelow, d)} / ${stopAbove === undefined ? "none" : price(stopAbove, d)}`}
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
        <button type="button" onClick={() => open("stop")} className="rounded bg-danger py-3 text-[14px] font-semibold text-white hover:brightness-110">
          Stop
        </button>
      </div>
    </div>
  );
}
