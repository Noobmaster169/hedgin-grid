import { useEffect, useMemo, useState } from "react";
import { Chart } from "./components/Chart";
import { type GridForm, GridPanel, type ModalName } from "./components/GridPanel";
import { Header } from "./components/Header";
import { MarketPicker } from "./components/MarketPicker";
import { SetupModal } from "./components/modals/SetupModal";
import { StopModal } from "./components/modals/StopModal";
import { useBotState, useMarkets } from "./hooks/useBotState";
import { useMarketStats } from "./hooks/useMarketStats";
import { priceDecimals } from "./lib/api";
import { estimate } from "./lib/estimates";
import { defaultRange, linesForGrid, markersForFills, previewLines } from "./lib/gridLines";

function readSymbol() {
  try {
    return localStorage.getItem("pg:symbol") ?? "SOL";
  } catch {
    return "SOL";
  }
}

export default function App() {
  const { state, error, refresh } = useBotState();
  const markets = useMarkets();
  const stats = useMarketStats();
  const grid = state?.grid ?? null;
  const running = grid?.status === "running";
  const [picked, setPicked] = useState(readSymbol);
  // a running or halted grid pins the market; otherwise the picker chooses
  const symbol = grid && grid.status !== "stopped" ? grid.config.symbol : picked;
  const market = markets.find((m) => m.symbol === symbol);
  const mark = stats.get(symbol)?.mark;
  const decimals = market ? priceDecimals(market) : 2;
  const [modal, setModal] = useState<ModalName | "market" | null>(null);
  const [form, setForm] = useState<GridForm & { for: string }>({ lower: Number.NaN, upper: Number.NaN, levels: 10, usdPerOrder: 20, for: "" });

  // the setup handles start at ±2 % of the market's mark, once per market
  useEffect(() => {
    if (!mark || form.for === symbol) return;
    const r = defaultRange(mark);
    setForm((f) => ({ ...f, lower: Number(r.lower.toFixed(decimals)), upper: Number(r.upper.toFixed(decimals)), for: symbol }));
  }, [mark, symbol, decimals, form.for]);

  const est = useMemo(
    () =>
      market && mark
        ? estimate({ lower: form.lower, upper: form.upper, levels: form.levels, usdPerOrder: form.usdPerOrder, mark, makerFee: market.makerFee, baseLotsDecimals: market.baseLotsDecimals, maxLeverage: market.maxLeverage })
        : null,
    [form, market, mark],
  );
  const showGrid = grid && grid.status !== "stopped" && grid.config.symbol === symbol;
  const lines = useMemo(() => (showGrid ? linesForGrid(grid) : Number.isFinite(form.lower) && Number.isFinite(form.upper) && form.upper > form.lower ? previewLines(form.lower, form.upper, form.levels || 1) : []), [showGrid, grid, form]);
  const markers = useMemo(() => (grid && grid.config.symbol === symbol ? markersForFills(grid) : []), [grid, symbol]);
  const pick = (s: string) => {
    setPicked(s);
    try {
      localStorage.setItem("pg:symbol", s);
    } catch {}
  };
  const setRange = (lower: number, upper: number) => setForm((f) => ({ ...f, lower: Number(lower.toFixed(decimals)), upper: Number(upper.toFixed(decimals)) }));

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <Header symbol={symbol} stats={stats.get(symbol)} decimals={decimals} grid={grid} rpcProjected={null} onPickMarket={() => setModal("market")} onHalt={() => setModal("halt")} onRpc={() => setModal("rpc")} />
      {error && <div className="border-b border-danger/40 bg-danger-soft px-4 py-1.5 text-[12px] text-danger">Cannot reach the bot: {error}</div>}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <main className="h-[55vh] min-w-0 border-border lg:h-auto lg:flex-1 lg:border-r">
          <Chart symbol={symbol} precision={decimals} lines={lines} markers={markers} handles={running || grid?.status === "halted" ? undefined : { lower: form.lower, upper: form.upper, onChange: setRange }} />
        </main>
        <aside className="shrink-0 bg-surface lg:w-[320px]">
          <GridPanel state={state} symbol={symbol} market={market} mark={mark} form={form} setForm={(f) => setForm({ ...f, for: form.for })} est={est} open={setModal} refresh={refresh} />
        </aside>
      </div>

      <MarketPicker open={modal === "market"} onClose={() => setModal(null)} markets={markets} stats={stats} onPick={pick} />
      <SetupModal open={modal === "setup"} onClose={() => setModal(null)} e={est && !("error" in est) ? est : null} form={form} makerFee={market?.makerFee ?? 0} maxLeverage={market?.maxLeverage ?? 1} mark={mark} decimals={decimals} symbol={symbol} />
      {state && grid && (modal === "stop" || modal === "halt") && <StopModal open onClose={() => setModal(null)} state={state} mark={mark} onDone={refresh} halted={modal === "halt"} />}
    </div>
  );
}
