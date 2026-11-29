import { useEffect, useMemo, useState } from "react";
import { Chart } from "./components/Chart";
import { type GridForm, GridPanel, type ModalName } from "./components/GridPanel";
import { Header } from "./components/Header";
import { MarketPanel } from "./components/MarketPanel";
import { MarketPicker } from "./components/MarketPicker";
import { AlertBar } from "./components/AlertBar";
import { BottomPanel } from "./components/BottomPanel";
import { Splitter, usePaneSize } from "./components/Splitter";
import { FillsModal } from "./components/modals/FillsModal";
import { LevelsModal } from "./components/modals/LevelsModal";
import { PositionModal } from "./components/modals/PositionModal";
import { RpcModal } from "./components/modals/RpcModal";
import { SetupModal } from "./components/modals/SetupModal";
import { StopModal } from "./components/modals/StopModal";
import { useBotState, useMarkets } from "./hooks/useBotState";
import { useMarketStats } from "./hooks/useMarketStats";
import { useTraderView } from "./hooks/useTraderView";
import { useVaultFills } from "./hooks/useVaultFills";
import { mergeFills } from "./lib/fills";
import { price } from "./lib/format";
import { priceDecimals, shownState, tickUsd } from "./lib/api";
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
  const { state: pushed, error, refresh, push } = useBotState();
  // until the page knows grids: the first grid of the push, in the single-grid shape
  const state = useMemo(() => (pushed ? shownState(pushed) : null), [pushed]);
  const markets = useMarkets();
  const stats = useMarketStats();
  const grid = state?.grid ?? null;
  const running = grid?.status === "running" || grid?.status === "starting";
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
  const [form, setForm] = useState<GridForm & { for: string }>({ lower: Number.NaN, upper: Number.NaN, levels: 10, investment: 100, leverage: 5, stopBelow: Number.NaN, stopAbove: Number.NaN, for: "" });

  // the setup handles start at ±2 % of the market's mark, once per market
  useEffect(() => {
    if (!mark || form.for === symbol) return;
    const r = defaultRange(mark);
    setForm((f) => ({ ...f, lower: Number(r.lower.toFixed(decimals)), upper: Number(r.upper.toFixed(decimals)), for: symbol }));
  }, [mark, symbol, decimals, form.for]);

  // the position on this market, from Phoenix (free): re-read when Phoenix pushes a change, P&L follows the live mark
  const traderView = useTraderView(state?.trader, state?.vault, symbol, mark);
  // every fill on this market: Phoenix's indexed history joined with what the bot recorded about each
  const vaultFills = useVaultFills(state?.vault, symbol);
  const fillRows = useMemo(
    () => (market ? mergeFills(vaultFills.fills, grid && grid.config.symbol === symbol ? (grid.fills ?? []) : [], market, (v) => price(v, decimals)) : []),
    [market, vaultFills.fills, grid, symbol, decimals],
  );
  // pushed by the bot once a minute
  const rpcProjected = state?.live?.rpcProjected30dUsd ?? null;

  const est = useMemo(
    () =>
      // no estimate without the market's maintenance margin: the bot refuses such a market ("margin rules unknown")
      market && mark && market.maintenanceFraction !== undefined
        ? estimate({
            lower: form.lower,
            upper: form.upper,
            levels: form.levels,
            investment: form.investment,
            leverage: Math.min(form.leverage, market.maxLeverage),
            mark,
            makerFee: market.makerFee,
            tickSize: market.tickSize,
            baseLotsDecimals: market.baseLotsDecimals,
            maxLeverage: market.maxLeverage,
            maintenanceFraction: market.maintenanceFraction,
          })
        : null,
    [form, market, mark],
  );
  const showGrid = grid && grid.status !== "stopped" && grid.config.symbol === symbol;
  const ourPrices = useMemo(() => (showGrid ? Object.values(grid.resting).map((r) => r.priceTicks * tickUsd(grid.market)) : []), [showGrid, grid]);
  // the bot's own book mid (from its last book check), shown next to Phoenix's mark while a grid runs here
  const botMid = showGrid && state?.view.midTicks != null ? state.view.midTicks * tickUsd(grid.market) : null;
  const lines = useMemo(() => (showGrid ? linesForGrid(grid) : form.for === symbol && Number.isFinite(form.lower) && Number.isFinite(form.upper) && form.upper > form.lower ? previewLines(form.lower, form.upper, form.levels || 1, mark) : []), [showGrid, grid, form, mark, symbol]);
  const markers = useMemo(() => (grid && grid.config.symbol === symbol ? markersForFills(grid) : []), [grid, symbol]);
  const pick = (s: string) => {
    setPicked(s);
    try {
      localStorage.setItem("pg:symbol", s);
    } catch {}
  };
  const [bottomPx, setBottomPx] = usePaneSize("bottom");
  const [sidePx, setSidePx] = usePaneSize("side");
  const setRange = (lower: number, upper: number) => setForm((f) => ({ ...f, lower: Number(lower.toFixed(decimals)), upper: Number(upper.toFixed(decimals)) }));

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh lg:overflow-hidden">
      <Header symbol={symbol} market={market} stats={stats.get(symbol)} decimals={decimals} grid={grid} rpcProjected={rpcProjected} botMid={botMid} stream={state?.live?.stream ?? "off"} push={push} onPickMarket={() => setModal("market")} onHalt={() => setModal("halt")} onRpc={() => setModal("rpc")} />
      <AlertBar alerts={state?.alerts ?? []} onHaltDetails={() => setModal("halt")} />
      {state?.simulated && (
        <div className="border-b border-warning/40 bg-warning/10 px-4 py-1.5 text-[12px] text-warning">
          <span className="font-semibold">Simulation.</span> This is the dev server on a fake exchange: fills are made up and nothing is sent to Phoenix. The real bot runs on its own port (config.json, default 8787).
        </div>
      )}
      {error && <div className="border-b border-danger/40 bg-danger-soft px-4 py-1.5 text-[12px] text-danger">Cannot reach the bot: {error}</div>}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="contents lg:flex lg:min-w-0 lg:flex-1 lg:flex-col">
          <div className="flex min-h-0 flex-col lg:flex-1 lg:flex-row">
            <main className="h-[50vh] min-h-0 lg:h-auto lg:min-w-0 lg:flex-1">
              <Chart symbol={symbol} precision={decimals} lines={lines} markers={markers} handles={running || grid?.status === "halted" ? undefined : { lower: form.lower, upper: form.upper, onChange: setRange }} />
            </main>
            <div className="h-[460px] shrink-0 border-t border-border lg:h-auto lg:w-[280px] lg:border-t-0 lg:border-l">
              <MarketPanel symbol={symbol} market={market} decimals={decimals} ourPrices={ourPrices} live={state?.live} />
            </div>
          </div>
          <Splitter pane="bottom" onResize={setBottomPx} />
          <div className="order-last h-[260px] border-t border-border lg:border-t-0 lg:order-none lg:h-[var(--bottom-px)] lg:shrink-0" style={{ "--bottom-px": `${bottomPx}px` } as React.CSSProperties}>
            <BottomPanel state={state} symbol={symbol} view={traderView} mark={mark} decimals={decimals} fills={fillRows} fillsError={vaultFills.error} onPosition={() => setModal("position")} onFills={() => setModal("fills")} />
          </div>
        </div>
        <Splitter pane="side" onResize={setSidePx} />
        <aside className="shrink-0 bg-surface lg:w-[var(--side-px)]" style={{ "--side-px": `${sidePx}px` } as React.CSSProperties}>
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
            available={traderView?.collateral ?? state?.view.collateralUsd ?? null}
          />
        </aside>
      </div>

      <MarketPicker open={modal === "market"} onClose={() => setModal(null)} markets={markets} stats={stats} onPick={pick} />
      <SetupModal open={modal === "setup"} onClose={() => setModal(null)} e={est && !("error" in est) ? est : null} form={form} makerFee={market?.makerFee ?? 0} maxLeverage={market?.maxLeverage ?? 1} mark={mark} decimals={decimals} symbol={symbol} />
      {state && grid && (modal === "stop" || modal === "halt") && <StopModal open onClose={() => setModal(null)} state={state} mark={mark} onDone={refresh} traderView={traderView} halted={modal === "halt"} />}
      {grid && <LevelsModal open={modal === "levels"} onClose={() => setModal(null)} grid={grid} decimals={decimals} mark={mark} />}
      <FillsModal open={modal === "fills"} onClose={() => setModal(null)} state={state} symbol={symbol} fills={fillRows} decimals={decimals} />
      <PositionModal open={modal === "position"} onClose={() => setModal(null)} symbol={symbol} view={traderView} gridRunning={running} decimals={decimals} baseLotsDecimals={market?.baseLotsDecimals ?? 0} mark={mark} onDone={refresh} />
      <RpcModal open={modal === "rpc"} onClose={() => setModal(null)} />
    </div>
  );
}
