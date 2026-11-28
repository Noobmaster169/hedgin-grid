import { type ReactNode, useState } from "react";
import { type BotState, type Market, api, lotsToBase, priceDecimals } from "../lib/api";
import type { Estimate } from "../lib/estimates";
import { amount, pct, price, usd } from "../lib/format";

export interface GridForm { lower: number; upper: number; levels: number; usdPerOrder: number }
export type ModalName = "setup" | "stop" | "halt" | "levels" | "fills" | "position" | "rpc";

/** The one side panel: setup form when idle, live summary while running, a red banner when halted. */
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
  if (g?.status === "running") return <Running state={state!} mark={mark} open={open} />;
  return (
    <div className="flex h-full flex-col gap-4 p-4">
      {g?.status === "halted" && (
        <div className="rounded-xl border border-danger/40 bg-danger-soft p-3 text-[12px]">
          <div className="font-semibold text-danger">Grid halted</div>
          <p className="mt-1 text-danger/90">{g.haltReason?.split(/[.;(]/)[0]}</p>
          <button type="button" onClick={() => open("halt")} className="mt-2 font-medium text-foreground underline decoration-white/30 underline-offset-2 hover:decoration-white">
            Details and clear ›
          </button>
        </div>
      )}
      {g?.status !== "halted" && <Setup symbol={symbol} market={market} mark={mark} form={form} setForm={setForm} est={est} open={open} refresh={refresh} disabled={false} />}
      {positionRow}
    </div>
  );
}

function Setup({ symbol, market, mark, form, setForm, est, open, refresh, disabled }: { symbol: string; market: Market | undefined; mark: number | undefined; form: GridForm; setForm(f: GridForm): void; est: Estimate | { error: string } | null; open(m: ModalName): void; refresh(): void; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = market ? priceDecimals(market) : 2;
  const set = (k: keyof GridForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) });
  const invalid = !est || "error" in est;
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.start({ symbol, ...form });
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">New grid · {symbol}</h2>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Lower" suffix="$" value={form.lower} step={10 ** -d} onChange={set("lower")} decimals={d} />
        <Field label="Upper" suffix="$" value={form.upper} step={10 ** -d} onChange={set("upper")} decimals={d} />
        <Field label="Levels" value={form.levels} step={1} onChange={set("levels")} />
        <Field label="Per order" suffix="$" value={form.usdPerOrder} step={1} onChange={set("usdPerOrder")} />
      </div>
      <div className="flex items-center justify-between rounded-lg bg-background px-3 py-2 text-[12px]">
        {est && !("error" in est) ? (
          <span className="num whitespace-nowrap text-muted">
            <span className="text-up">≈{usd(est.profitPerTrip)}</span>/trip · {pct(est.pctPerTrip, { signed: false })} · margin {usd(est.marginNeeded)}
          </span>
        ) : (
          <span className="text-danger">{est && "error" in est ? est.error : "waiting for the price…"}</span>
        )}
        <button type="button" onClick={() => open("setup")} className="ml-2 text-muted hover:text-foreground" aria-label="How these are worked out">
          <span className="inline-flex size-4 items-center justify-center rounded-full border border-current text-[10px] font-semibold">i</span>
        </button>
      </div>
      <button type="button" onClick={start} disabled={invalid || busy || disabled || !mark} className="rounded-lg bg-accent py-2.5 font-semibold text-accent-foreground hover:brightness-110 disabled:opacity-40">
        {busy ? "Placing orders…" : disabled ? "Clear the halted grid first" : "Start grid"}
      </button>
      {err && <p className="text-[12px] text-danger">{err}</p>}
    </div>
  );
}

function Field({ label, suffix, value, step, onChange, decimals }: { label: string; suffix?: string; value: number; step: number; onChange(e: React.ChangeEvent<HTMLInputElement>): void; decimals?: number }) {
  const shown = Number.isFinite(value) ? (decimals === undefined ? String(value) : value.toFixed(decimals)) : "";
  return (
    <label className="flex flex-col gap-1 text-[11px] text-muted">
      {label}
      <span className="flex items-center rounded-lg border border-border bg-background focus-within:border-accent">
        {suffix && <span className="pl-2.5 text-faint">{suffix}</span>}
        <input type="number" inputMode="decimal" step={step} value={shown} onChange={onChange} className="num w-full min-w-0 bg-transparent px-2 py-2 text-[13px] text-foreground outline-none" />
      </span>
    </label>
  );
}

function Running({ state, mark, open }: { state: BotState; mark: number | undefined; open(m: ModalName): void }) {
  const g = state.grid!;
  const d = priceDecimals(g.market);
  const pos = state.view.positionLots;
  const sym = g.config.symbol;
  return (
    <div className="flex h-full flex-col gap-4 p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">Grid · {sym}</h2>
        <span className="text-[11px] text-faint">since {new Date(g.startedAt).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      <div>
        <div className="num text-[18px] font-medium">
          {price(g.config.lower, d)} – {price(g.config.upper, d)}
        </div>
        <div className="mt-0.5 text-[12px] text-muted">
          {g.config.levels} levels · {usd(g.config.usdPerOrder)} per order · {amount(lotsToBase(g.sizeLots, g.market), mark)} {sym}
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border text-[12px]">
        <Cell label="Round trips" value={String(g.roundTrips)} />
        <Cell label="Spread earned" value={g.roundTrips ? `+${usd(g.spreadUsd)}` : usd(0)} tone={g.roundTrips ? "text-up" : ""} />
        <button type="button" onClick={() => open("position")} className="col-span-2 flex items-center justify-between bg-surface px-3 py-2.5 text-left hover:bg-raised">
          <span className="text-muted">Position</span>
          <span className="num">
            {pos === null ? "--" : `${amount(lotsToBase(pos, g.market), mark, { signed: true })} ${sym}`} <span className="text-muted">›</span>
          </span>
        </button>
      </dl>
      <div className="mt-auto flex flex-col gap-2">
        <button type="button" onClick={() => open("levels")} className="rounded-lg bg-secondary py-2 hover:bg-secondary-hover">
          Grid levels
        </button>
        <button type="button" onClick={() => open("stop")} className="rounded-lg border border-danger/60 py-2 font-semibold text-danger hover:bg-danger-soft">
          Stop grid
        </button>
      </div>
    </div>
  );
}

function Cell({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="bg-surface px-3 py-2.5">
      <dt className="text-muted">{label}</dt>
      <dd className={`num mt-0.5 text-[14px] ${tone}`}>{value}</dd>
    </div>
  );
}
