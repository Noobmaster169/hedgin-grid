import { useEffect, useMemo, useRef, useState } from "react";
import { Chart } from "./components/Chart";
import { type GridForm, GridPanel, type ModalName } from "./components/GridPanel";
import { Header } from "./components/Header";
import { Chevron, MarketPanel } from "./components/MarketPanel";
import { MarketPicker } from "./components/MarketPicker";
import { AlertBar } from "./components/AlertBar";
import { BottomPanel } from "./components/BottomPanel";
import { Splitter, usePaneSize } from "./components/Splitter";
import { GridsStrip } from "./components/GridsStrip";
import { AccountModal } from "./components/modals/AccountModal";
import { FillsModal } from "./components/modals/FillsModal";
import { HistoryModal } from "./components/modals/HistoryModal";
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
import { priceDecimals, tickUsd } from "./lib/api";
import { estimate } from "./lib/estimates";
import { accountTotals, gridFor, gridPhase, stripChips } from "./lib/gridsView";
import { defaultRange, linesForGrid, markersForFills, previewLines } from "./lib/gridLines";

/** Whether the order book panel is shown beside the chart: shown unless the user hid it, remembered in the browser. */
function readBookOpen() {
  try {
    return localStorage.getItem("pg:book") !== "hidden";
  } catch {
    return true;
  }
}

function readSymbol() {
  try {
    return localStorage.getItem("pg:symbol") ?? "SOL";
  } catch {
    return "SOL";
  }
}

export default function App() {
  const { state, error, refresh, push } = useBotState();
  const markets = useMarkets();
  const stats = useMarketStats();
  // the selected market: chosen in the picker, the grids strip or an alert; the panel shows its grid, if any
  const [symbol, setSymbol] = useState(readSymbol);
  const live = gridFor(state, symbol);
  const phase = live ? gridPhase(live) : null;
  const grid = live?.grid ?? null;
  // a grid that just stopped leaves the push: the stop dialog keeps it to show what the stop did
  const lastLive = useRef(live);
  const lastPhase = useRef(phase);
  if (live) {
    lastLive.current = live;
    lastPhase.current = phase;
  }
  const stopping = live ?? (lastLive.current?.grid.config.symbol === symbol ? lastLive.current : null);
  // the grid owns the market: no setup handles, no whole-position close from the position view
  const running = phase === "running" || phase === "starting" || phase === "resuming";
  const chips = useMemo(() => (state ? stripChips(state) : []), [state]);
  const totals = useMemo(() => (state ? accountTotals(state) : null), [state]);
  const market = markets.find((m) => m.symbol === symbol);
  const mark = stats.get(symbol)?.mark;
  const decimals = market ? priceDecimals(market) : 2;
  // a #name in the URL opens that modal on load (handy for links and screenshots)
  const [modal, setModal] = useState<ModalName | "market" | null>(() => {
    const h = window.location.hash.slice(1);
    return (["setup", "stop", "halt", "levels", "fills", "position", "rpc", "history", "account", "market"] as const).find((m) => m === h) ?? null;
  });
  const [form, setForm] = useState<GridForm & { for: string }>({ lower: Number.NaN, upper: Number.NaN, levels: 10, investment: 100, leverage: 5, stopBelow: Number.NaN, stopAbove: Number.NaN, for: "" });

  // the setup handles start at ±2 % of the market's mark, once per market
  useEffect(() => {
    if (!mark || form.for === symbol) return;
    const r = defaultRange(mark);
    setForm((f) => ({ ...f, lower: Number(r.lower.toFixed(decimals)), upper: Number(r.upper.toFixed(decimals)), for: symbol }));
  }, [mark, symbol, decimals, form.for]);

  // the position on this market, from Phoenix (free): re-read when Phoenix pushes a change, P&L follows the live mark
  const traderView = useTraderView(state?.account.trader, state?.account.vault, symbol, mark);
  // every fill on this market: Phoenix's indexed history joined with what the bot recorded about each (the push carries the grid's newest 100)
  const vaultFills = useVaultFills(state?.account.vault, symbol);
  const fillRows = useMemo(() => (market ? mergeFills(vaultFills.fills, grid?.fills ?? [], market, (v) => price(v, decimals)) : []), [market, vaultFills.fills, grid, decimals]);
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
            mode: form.mode,
            takerFee: market.takerFee,
          })
        : null,
    [form, market, mark],
  );
  const ourPrices = useMemo(() => (grid ? Object.values(grid.resting).map((r) => r.priceTicks * tickUsd(grid.market)) : []), [grid]);
  // the bot's own book mid (from its last book check), shown next to Phoenix's mark while a grid runs here
  const botMid = grid && live?.view.midTicks != null ? live.view.midTicks * tickUsd(grid.market) : null;
  const lines = useMemo(() => (grid ? linesForGrid(grid) : form.for === symbol && Number.isFinite(form.lower) && Number.isFinite(form.upper) && form.upper > form.lower ? previewLines(form.lower, form.upper, form.levels || 1, mark) : []), [grid, form, mark, symbol]);
  const markers = useMemo(() => (grid ? markersForFills(grid) : []), [grid]);
  const withGrid = useMemo(() => new Map(chips.map((c) => [c.symbol, c.status])), [chips]);
  const symbolOf = (id: number) => state?.grids.find((g) => g.id === id)?.grid.config.symbol ?? null;
  const pick = (s: string) => {
    setSymbol(s);
    try {
      localStorage.setItem("pg:symbol", s);
    } catch {}
  };
  const [bottomPx, setBottomPx] = usePaneSize("bottom");
  const [sidePx, setSidePx] = usePaneSize("side");
  const [bookOpen, setBookOpenState] = useState(readBookOpen);
  const setBookOpen = (open: boolean) => {
    setBookOpenState(open);
    try {
      localStorage.setItem("pg:book", open ? "shown" : "hidden");
    } catch {}
  };
  const setRange = (lower: number, upper: number) => setForm((f) => ({ ...f, lower: Number(lower.toFixed(decimals)), upper: Number(upper.toFixed(decimals)) }));

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh lg:overflow-hidden">
      <Header symbol={symbol} market={market} stats={stats.get(symbol)} decimals={decimals} account={state?.account ?? null} bookCheckSeconds={state?.bookCheckSeconds ?? 0} totalPnlUsd={totals?.totalPnlUsd ?? null} rpcProjected={rpcProjected} botMid={botMid} stream={state?.live?.stream ?? "off"} push={push} onPickMarket={() => setModal("market")} onAccount={() => setModal("account")} onRpc={() => setModal("rpc")} />
      <AlertBar
        alerts={state?.alerts ?? []}
        symbolOf={symbolOf}
        onSelect={pick}
        onHaltDetails={(s) => {
          pick(s);
          setModal("halt");
        }}
      />
      {state?.simulated && (
        <div className="border-b border-warning/40 bg-warning/10 px-4 py-1.5 text-[12px] text-warning">
          <span className="font-semibold">Simulation.</span> This is the dev server on a fake exchange: fills are made up and nothing is sent to Phoenix. The real bot runs on its own port (config.json, default 8787).
        </div>
      )}
      {error && <div className="border-b border-danger/40 bg-danger-soft px-4 py-1.5 text-[12px] text-danger">Cannot reach the bot: {error}</div>}
      {state && <GridsStrip chips={chips} selected={symbol} onSelect={pick} onHistory={() => setModal("history")} />}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="contents lg:flex lg:min-w-0 lg:flex-1 lg:flex-col">
          <div className="flex min-h-0 flex-col lg:flex-1 lg:flex-row">
            <main className="h-[50vh] min-h-0 lg:h-auto lg:min-w-0 lg:flex-1">
              <Chart symbol={symbol} precision={decimals} lines={lines} markers={markers} handles={grid ? undefined : { lower: form.lower, upper: form.upper, onChange: setRange }} />
            </main>
            {bookOpen ? (
              <div className="h-[460px] shrink-0 border-t border-border lg:h-auto lg:w-[280px] lg:border-t-0 lg:border-l">
                <MarketPanel symbol={symbol} market={market} decimals={decimals} ourPrices={ourPrices} live={state?.live} onCollapse={() => setBookOpen(false)} />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setBookOpen(true)}
                className="flex shrink-0 items-center justify-center gap-1.5 border-t border-border bg-surface py-2 text-[12px] font-medium text-muted hover:bg-raised hover:text-foreground lg:w-7 lg:flex-col lg:border-t-0 lg:border-l lg:py-0"
                aria-label="Show the order book panel"
                title="Show the order book and trades"
              >
                <Chevron dir="left" />
                <span className="lg:[writing-mode:vertical-rl]">Order book</span>
              </button>
            )}
          </div>
          <Splitter pane="bottom" onResize={setBottomPx} />
          <div className="order-last h-[260px] border-t border-border lg:border-t-0 lg:order-none lg:h-[var(--bottom-px)] lg:shrink-0" style={{ "--bottom-px": `${bottomPx}px` } as React.CSSProperties}>
            <BottomPanel grid={live} symbol={symbol} view={traderView} mark={mark} decimals={decimals} fills={fillRows} fillsError={vaultFills.error} onPosition={() => setModal("position")} onFills={() => setModal("fills")} />
          </div>
        </div>
        <Splitter pane="side" onResize={setSidePx} />
        <aside className="shrink-0 bg-surface lg:w-[var(--side-px)]" style={{ "--side-px": `${sidePx}px` } as React.CSSProperties}>
          <GridPanel
            state={state}
            g={live}
            phase={phase}
            symbol={symbol}
            market={market}
            mark={mark}
            form={form}
            setForm={(f) => setForm({ ...f, for: form.for })}
            est={est}
            open={setModal}
            refresh={refresh}
          />
        </aside>
      </div>

      <MarketPicker open={modal === "market"} onClose={() => setModal(null)} markets={markets} stats={stats} onPick={pick} withGrid={withGrid} />
      <SetupModal open={modal === "setup"} onClose={() => setModal(null)} e={est && !("error" in est) ? est : null} form={form} makerFee={market?.makerFee ?? 0} maxLeverage={market?.maxLeverage ?? 1} mark={mark} decimals={decimals} symbol={symbol} />
      {stopping && (modal === "stop" || modal === "halt") && <StopModal key={stopping.id} open onClose={() => setModal(null)} grid={stopping} mark={mark} onDone={refresh} traderView={traderView} halted={modal === "halt" && (live ? phase : lastPhase.current) === "halted"} failed={(live ? phase : lastPhase.current) === "failed"} />}
      {grid && <LevelsModal open={modal === "levels"} onClose={() => setModal(null)} grid={grid} decimals={decimals} mark={mark} />}
      <FillsModal open={modal === "fills"} onClose={() => setModal(null)} grid={live} phoenix={vaultFills.fills} market={market} symbol={symbol} decimals={decimals} />
      <PositionModal open={modal === "position"} onClose={() => setModal(null)} symbol={symbol} view={traderView} gridRunning={running} decimals={decimals} baseLotsDecimals={market?.baseLotsDecimals ?? 0} mark={mark} onDone={refresh} />
      <RpcModal open={modal === "rpc"} onClose={() => setModal(null)} />
      <HistoryModal open={modal === "history"} onClose={() => setModal(null)} />
      <AccountModal open={modal === "account"} onClose={() => setModal(null)} account={state?.account ?? null} budgetLeftUsd={state && state.grids.length ? (totals?.budgetLeftUsd ?? null) : null} view={traderView} />
    </div>
  );
}
