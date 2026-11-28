import { useEffect, useMemo, useState } from "react";
import { Chart } from "./components/Chart";
import { type GridForm, GridPanel, type ModalName } from "./components/GridPanel";
import { Header } from "./components/Header";
import { MarketPicker } from "./components/MarketPicker";
import { FillsStrip } from "./components/FillsStrip";
import { FillsModal } from "./components/modals/FillsModal";
import { LevelsModal } from "./components/modals/LevelsModal";
import { PositionModal } from "./components/modals/PositionModal";
import { RpcModal } from "./components/modals/RpcModal";
import { SetupModal } from "./components/modals/SetupModal";
import { StopModal } from "./components/modals/StopModal";
import { useBotState, useMarkets } from "./hooks/useBotState";
import { useMarketStats } from "./hooks/useMarketStats";
import { useTraderView } from "./hooks/useTraderView";
import { api, priceDecimals } from "./lib/api";
import { amount } from "./lib/format";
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
  // a #name in the URL opens that modal on load (handy for links and screenshots)
  const [modal, setModal] = useState<ModalName | "market" | null>(() => {
    const h = window.location.hash.slice(1);
    return (["setup", "stop", "halt", "levels", "fills", "position", "rpc", "market"] as const).find((m) => m === h) ?? null;
  });
  const [form, setForm] = useState<GridForm & { for: string }>({ lower: Number.NaN, upper: Number.NaN, levels: 10, usdPerOrder: 20, for: "" });

  // the setup handles start at ±2 % of the market's mark, once per market
  useEffect(() => {
    if (!mark || form.for === symbol) return;
    const r = defaultRange(mark);
    setForm((f) => ({ ...f, lower: Number(r.lower.toFixed(decimals)), upper: Number(r.upper.toFixed(decimals)), for: symbol }));
  }, [mark, symbol, decimals, form.for]);

  // the position on this market, from Phoenix (free): drives the leftover row and the Position modal
  const traderView = useTraderView(state?.trader, symbol, modal === "position" ? 10_000 : 30_000);
  const [rpcProjected, setRpcProjected] = useState<number | null>(null);
  useEffect(() => {
    const load = () => api.rpcUsage("24h").then((r) => setRpcProjected(r.projected30dUsd), () => undefined);
    void load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);
  const leftover = !running && traderView?.position ? traderView.position : null;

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
      <Header symbol={symbol} stats={stats.get(symbol)} decimals={decimals} grid={grid} rpcProjected={rpcProjected} onPickMarket={() => setModal("market")} onHalt={() => setModal("halt")} onRpc={() => setModal("rpc")} />
      {error && <div className="border-b border-danger/40 bg-danger-soft px-4 py-1.5 text-[12px] text-danger">Cannot reach the bot: {error}</div>}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <main className="h-[55vh] min-w-0 border-border lg:h-auto lg:flex-1 lg:border-r">
          <Chart symbol={symbol} precision={decimals} lines={lines} markers={markers} handles={running || grid?.status === "halted" ? undefined : { lower: form.lower, upper: form.upper, onChange: setRange }} />
        </main>
        <aside className="shrink-0 bg-surface lg:w-[320px]">
          <GridPanel
            state={state}
            symbol={symbol}
            market={market}
            mark={mark}
            form={form}
            setForm={(f) => setForm({ ...f, for: form.for })}
            est={est}
            open={setModal}
            refresh={refresh}
            positionRow={
              leftover && (
                <button type="button" onClick={() => setModal("position")} className="mt-auto flex items-center justify-between rounded-xl border border-border px-3 py-2.5 text-left hover:bg-raised">
                  <span className="text-[12px] text-muted">Open position</span>
                  <span className={`num text-[13px] ${leftover.size > 0 ? "text-up" : "text-down"}`}>
                    {amount(leftover.size, mark, { signed: true })} {symbol} <span className="text-muted">›</span>
                  </span>
                </button>
              )
            }
          />
        </aside>
      </div>
      <FillsStrip grid={grid && grid.config.symbol === symbol ? grid : null} decimals={decimals} onAll={() => setModal("fills")} />

      <MarketPicker open={modal === "market"} onClose={() => setModal(null)} markets={markets} stats={stats} onPick={pick} />
      <SetupModal open={modal === "setup"} onClose={() => setModal(null)} e={est && !("error" in est) ? est : null} form={form} makerFee={market?.makerFee ?? 0} maxLeverage={market?.maxLeverage ?? 1} mark={mark} decimals={decimals} symbol={symbol} />
      {state && grid && (modal === "stop" || modal === "halt") && <StopModal open onClose={() => setModal(null)} state={state} mark={mark} onDone={refresh} traderView={traderView} halted={modal === "halt"} />}
      {grid && <LevelsModal open={modal === "levels"} onClose={() => setModal(null)} grid={grid} decimals={decimals} mark={mark} />}
      <FillsModal open={modal === "fills"} onClose={() => setModal(null)} state={state} decimals={decimals} />
      <PositionModal open={modal === "position"} onClose={() => setModal(null)} symbol={symbol} view={traderView} gridRunning={running} decimals={decimals} baseLotsDecimals={market?.baseLotsDecimals ?? 0} mark={mark} onDone={refresh} />
      <RpcModal open={modal === "rpc"} onClose={() => setModal(null)} />
    </div>
  );
}
