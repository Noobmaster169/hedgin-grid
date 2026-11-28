import { useState } from "react";
import { Chart } from "./components/Chart";
import { Header } from "./components/Header";
import { MarketPicker } from "./components/MarketPicker";
import { useBotState, useMarkets } from "./hooks/useBotState";
import { useMarketStats } from "./hooks/useMarketStats";
import { defaultRange, previewLines } from "./lib/gridLines";

// interim layout (Task 7): header + chart; the grid panel, strip and modals land in Tasks 8–9
export default function App() {
  const { state } = useBotState();
  const markets = useMarkets();
  const stats = useMarketStats();
  const [symbol, setSymbol] = useState("SOL");
  const [picking, setPicking] = useState(false);
  const mark = stats.get(symbol)?.mark;
  const r = mark ? defaultRange(mark) : null;
  return (
    <div className="flex h-dvh flex-col">
      <Header symbol={symbol} stats={stats.get(symbol)} decimals={2} grid={state?.grid ?? null} rpcProjected={null} onPickMarket={() => setPicking(true)} onHalt={() => {}} onRpc={() => {}} />
      <div className="min-h-0 flex-1">
        <Chart symbol={symbol} precision={2} lines={r ? previewLines(r.lower, r.upper, 10) : []} markers={[]} />
      </div>
      <MarketPicker open={picking} onClose={() => setPicking(false)} markets={markets} stats={stats} onPick={setSymbol} />
    </div>
  );
}
