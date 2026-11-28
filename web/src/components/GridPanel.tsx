import { type ReactNode, useState } from "react";
import { type BotState, type Market, api, lotsToBase, priceDecimals } from "../lib/api";
import type { Estimate } from "../lib/estimates";
import { amount, pct, price, short, usd } from "../lib/format";
import { Dialog } from "./Dialog";

export interface GridForm { lower: number; upper: number; levels: number; usdPerOrder: number }
export type ModalName = "setup" | "stop" | "halt" | "levels" | "fills" | "position" | "rpc";

/** The one side panel, laid out like a CEX futures-grid form: setup when idle, the bot card while running. */
export function GridPanel({ state, symbol, market, mark, form, setForm, est, open, refresh, positionRow }: {
  state: BotState | null;
  symbol: string;
  market: Market | undefined;
  mark: number | undefined;
  form: GridForm;
  setForm(f: GridForm): void;
  est: Estimate | { error: string } | null;
  open(m: ModalName): void;
  refresh(): void;
  positionRow?: ReactNode;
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
      {g?.status === "running" ? (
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
          {g?.status !== "halted" && <Setup symbol={symbol} market={market} mark={mark} form={form} setForm={setForm} est={est} open={open} refresh={refresh} collateral={state?.view.collateralUsd ?? null} vault={state?.vault ?? ""} simulated={!!state?.simulated} />}
          {positionRow}
        </div>
      )}
    </div>
  );
}

function Setup({ symbol, market, mark, form, setForm, est, open, refresh, collateral, vault, simulated }: { symbol: string; market: Market | undefined; mark: number | undefined; form: GridForm; setForm(f: GridForm): void; est: Estimate | { error: string } | null; open(m: ModalName): void; refresh(): void; collateral: number | null; vault: string; simulated: boolean }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = market ? priceDecimals(market) : 2;
  const set = (k: keyof GridForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) });
  const e = est && !("error" in est) ? est : null;
  const total = Number.isFinite(form.levels) && Number.isFinite(form.usdPerOrder) ? form.levels * form.usdPerOrder : null;
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.start({ symbol, ...form });
      setConfirming(false);
      refresh();
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section>
        <Label>Price Range</Label>
        <div className="flex items-center gap-2">
          <Input aria-label="Lower price" placeholder="Lower" value={form.lower} step={10 ** -d} onChange={set("lower")} decimals={d} />
          <span className="text-faint">–</span>
          <Input aria-label="Upper price" placeholder="Upper" value={form.upper} step={10 ** -d} onChange={set("upper")} decimals={d} />
        </div>
      </section>
      <section>
        <Label>Number of Grids (2–60)</Label>
        <Input aria-label="Number of grids" value={form.levels} step={1} onChange={set("levels")} suffix="Arithmetic" />
        <Row label="Profit/grid (fees deducted)" value={e ? pct(e.pctPerTrip, { signed: false }) : "--"} tone={e && e.pctPerTrip > 0 ? "text-up" : ""} />
      </section>
      <section>
        <Label>Amount per Order</Label>
        <Input aria-label="Amount per order" value={form.usdPerOrder} step={1} onChange={set("usdPerOrder")} suffix="USDC" />
      </section>
      <dl className="flex flex-col">
        <Row label="Available" value={usd(collateral)} />
        <Row label="Qty/Order" value={e ? `${amount(e.sizeBase, mark)} ${symbol}` : "--"} />
        <Row label="Grid spacing" value={e ? price(e.spacing, d) : "--"} />
        <Row label="Profit/round trip" value={e ? usd(e.profitPerTrip) : "--"} />
        <Row label="Total order value" value={usd(total)} />
        <Row label="Est. margin" value={e ? usd(e.marginNeeded) : "--"} />
        <Row label="Margin mode" value="Cross" />
      </dl>
      <button type="button" onClick={() => open("setup")} className="self-start text-[12px] text-muted underline decoration-faint underline-offset-2 hover:text-foreground">
        How these are worked out
      </button>
      <div className="mt-auto flex flex-col gap-2 pt-2">
        {est && "error" in est && <p className="text-[12px] text-danger">{est.error}</p>}
        {!est && <p className="text-[12px] text-muted">Waiting for the price…</p>}
        <button type="button" onClick={() => (setErr(null), setConfirming(true))} disabled={!e || !mark} className="rounded bg-up py-3 text-[14px] font-semibold text-white hover:bg-up-hover disabled:opacity-40">
          Create
        </button>
      </div>
      {e && (
        <Dialog open={confirming} onClose={() => !busy && setConfirming(false)} title="Confirm grid">
          {simulated && <p className="mb-3 rounded border border-warning/40 bg-warning/10 p-2.5 text-[12px] text-warning">Simulation: this dev server fakes the exchange. Nothing is sent to Phoenix.</p>}
          <dl className="flex flex-col">
            <Row label="Market" value={`${symbol}USD Perp · Neutral`} />
            <Row label="Price Range" value={`${price(form.lower, d)} – ${price(form.upper, d)}`} />
            <Row label="Number of Grids" value={`${form.levels} (Arithmetic, ${price(e.spacing, d)} apart)`} />
            <Row label="Qty/Order" value={`${amount(e.sizeBase, mark)} ${symbol} (${usd(form.usdPerOrder)})`} />
            <Row label="Orders placed now" value={`${form.levels} post-only limit orders`} />
            <Row label="Total order value" value={usd(total)} />
            <Row label="Est. margin" value={usd(e.marginNeeded)} />
            <Row label="Profit/grid (fees deducted)" value={`${pct(e.pctPerTrip, { signed: false })} · ${usd(e.profitPerTrip)}`} tone="text-up" />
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

function Label({ children }: { children: ReactNode }) {
  return <div className="mb-2 text-[14px] font-medium">{children}</div>;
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

function Row({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="mt-2 flex items-center justify-between text-[12px] first:mt-0">
      <dt className="text-muted">{label}</dt>
      <dd className={`num ${tone}`}>{value}</dd>
    </div>
  );
}

function Running({ state, mark, open }: { state: BotState; mark: number | undefined; open(m: ModalName): void }) {
  const g = state.grid!;
  const d = priceDecimals(g.market);
  const pos = state.view.positionLots;
  const sym = g.config.symbol;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-[14px] font-medium">
          {sym}USD Perp <span className="rounded bg-up-soft px-1.5 py-0.5 text-[11px] text-up">Running</span>
        </span>
        <span className="text-[12px] text-muted">since {new Date(g.startedAt).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      <div>
        <div className="text-[12px] text-muted">Grid profit</div>
        <div className={`num mt-1 text-[22px] font-semibold ${g.roundTrips ? "text-up" : ""}`}>{g.roundTrips ? `+${usd(g.spreadUsd)}` : usd(0)}</div>
      </div>
      <dl className="flex flex-col">
        <Row label="Price Range" value={`${price(g.config.lower, d)} – ${price(g.config.upper, d)}`} />
        <Row label="Number of Grids" value={String(g.config.levels)} />
        <Row label="Amount per Order" value={usd(g.config.usdPerOrder)} />
        <Row label="Qty/Order" value={`${amount(lotsToBase(g.sizeLots, g.market), mark)} ${sym}`} />
        <Row label="Round trips" value={String(g.roundTrips)} />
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
