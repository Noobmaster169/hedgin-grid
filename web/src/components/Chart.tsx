import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  LineStyle,
  type Time,
  createChart,
  createSeriesMarkers,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { type Timeframe, useCandles } from "../hooks/useCandles";
import { COLORS, type Marker, type PriceLine, candleChange, dragTo } from "../lib/gridLines.js";

const TIMEFRAMES: { tf: Timeframe; label: string }[] = [
  { tf: "5m", label: "5m" },
  { tf: "15m", label: "15m" },
  { tf: "1h", label: "1H" },
  { tf: "4h", label: "4H" },
  { tf: "1d", label: "1D" },
];
const STYLE = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed } as const;
const HIT_PX = 6;
/** Fetch the next older page once the view's left edge is this many bars from the oldest loaded bar. */
const LOAD_OLDER_WITHIN = 80;
// every pan option on: lightweight-charts keeps any it isn't told about at their last value
const SCROLL_ON = { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false } as const;

function readTf(): Timeframe {
  try {
    const v = localStorage.getItem("pg:tf");
    if (TIMEFRAMES.some((t) => t.tf === v)) return v as Timeframe;
  } catch {}
  return "15m";
}

function readShowFills(): boolean {
  try {
    return localStorage.getItem("pg:showFills") !== "0";
  } catch {}
  return true;
}

export interface Handles { lower: number; upper: number; onChange(lower: number, upper: number): void }

/** Mark-price candles with the grid drawn on top: level lines, fill markers and, while setting up, draggable bounds. */
export function Chart({ symbol, precision, lines, markers, handles }: { symbol: string; precision: number; lines: PriceLine[]; markers: Marker[]; handles?: Handles }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markerApi = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const drawn = useRef<IPriceLine[]>([]);
  const resetRef = useRef<() => void>(() => undefined);
  const handlesRef = useRef(handles);
  handlesRef.current = handles;
  // the price scale must always show the whole grid, not only the candles
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const framedFor = useRef("");
  const [tf, setTf] = useState<Timeframe>(readTf);
  const [showFills, setShowFills] = useState(readShowFills);
  // true once the user has dragged the chart off auto-fit; "Reset view" or a double-click brings it back
  const [free, setFree] = useState(false);
  const shown = useRef<readonly { time: number; open: number; high: number; low: number; close: number; volume?: number }[]>([]);
  const { candles, loading, error, exhausted, loadOlder } = useCandles(symbol, tf);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  useEffect(() => {
    const c = createChart(el.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: COLORS.text, fontSize: 11, attributionLogo: false, fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif" },
      grid: { vertLines: { color: "rgba(43,49,57,0.5)" }, horzLines: { color: "rgba(43,49,57,0.5)" } },
      rightPriceScale: { borderColor: "#2b3139" },
      // minBarSpacing: a zoom-out floor (~500 bars across); below it the view gets wider than the loaded history,
      // spills past the newest bar and can no longer be dragged
      timeScale: { borderColor: "#2b3139", timeVisible: true, secondsVisible: false, lockVisibleTimeRangeOnResize: true, minBarSpacing: 2 },
      crosshair: { horzLine: { labelBackgroundColor: "#2b3139" }, vertLine: { labelBackgroundColor: "#2b3139" } },
      handleScroll: SCROLL_ON,
      handleScale: true,
    });
    series.current = c.addSeries(CandlestickSeries, {
      upColor: COLORS.up,
      downColor: COLORS.down,
      borderVisible: false,
      wickUpColor: COLORS.up,
      wickDownColor: COLORS.down,
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } | null } | null) => {
        const r = base();
        const prices = linesRef.current.map((l) => l.price);
        if (!r?.priceRange || !prices.length) return r;
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, ...prices), maxValue: Math.max(r.priceRange.maxValue, ...prices) } };
      },
    });
    volume.current = c.addSeries(HistogramSeries, { priceScaleId: "", priceFormat: { type: "volume" }, color: "rgba(255,255,255,0.12)", lastValueVisible: false, priceLineVisible: false });
    c.priceScale("").applyOptions({ scaleMargins: { top: 0.9, bottom: 0 } });
    markerApi.current = createSeriesMarkers(series.current, []);
    chart.current = c;
    // scrolling or zooming toward the oldest loaded bar pulls in the next older page
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.from < LOAD_OLDER_WITHIN) loadOlderRef.current();
    });
    framedFor.current = "";

    // dragging the setup bounds: grab within a few px of a bound line, move it along the price axis
    let dragging: "lower" | "upper" | null = null;
    // the price scale is frozen while a bound is dragged: auto-fit would re-fit to the moving line and run away
    let refitAfterDrag = false;
    const priceAt = (e: PointerEvent) => series.current!.coordinateToPrice(e.clientY - el.current!.getBoundingClientRect().top);
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !series.current) return;
      const box = el.current!.getBoundingClientRect();
      const y = e.clientY - box.top;
      const h = handlesRef.current;
      if (h) {
        for (const which of ["lower", "upper"] as const) {
          const at = series.current.priceToCoordinate(h[which]);
          if (at !== null && Math.abs(at - y) <= HIT_PX) {
            dragging = which;
            refitAfterDrag = c.priceScale("right").options().autoScale;
            c.priceScale("right").applyOptions({ autoScale: false });
            c.applyOptions({ handleScroll: false, handleScale: false });
            el.current!.setPointerCapture(e.pointerId);
            e.preventDefault();
            return;
          }
        }
      }
      // a press inside the plot (not on the price axis) starts a free pan: up/down as well as sideways
      const plotRight = box.width - c.priceScale("right").width();
      if (e.clientX - box.left < plotRight && c.priceScale("right").options().autoScale) {
        c.priceScale("right").applyOptions({ autoScale: false });
        setFree(true);
      }
    };
    const reset = () => {
      c.priceScale("right").applyOptions({ autoScale: true });
      c.timeScale().scrollToRealTime();
      setFree(false);
    };
    resetRef.current = reset;
    const move = (e: PointerEvent) => {
      const h = handlesRef.current;
      if (!h || !series.current) return;
      const y = e.clientY - el.current!.getBoundingClientRect().top;
      if (!dragging) {
        const near = (["lower", "upper"] as const).some((w) => {
          const at = series.current!.priceToCoordinate(h[w]);
          return at !== null && Math.abs(at - y) <= HIT_PX;
        });
        el.current!.style.cursor = near ? "ns-resize" : "";
        return;
      }
      const p = priceAt(e);
      if (p === null || !(p > 0)) return;
      const r = dragTo({ lower: h.lower, upper: h.upper, dragging }, p);
      dragging = r.dragging;
      h.onChange(r.lower, r.upper);
    };
    const up = () => {
      if (!dragging) return;
      dragging = null;
      c.applyOptions({ handleScroll: SCROLL_ON, handleScale: true });
      if (refitAfterDrag) c.priceScale("right").applyOptions({ autoScale: true });
    };
    const node = el.current!;
    node.addEventListener("pointerdown", down, true);
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
    node.addEventListener("dblclick", reset);
    return () => {
      node.removeEventListener("dblclick", reset);
      node.removeEventListener("pointerdown", down, true);
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", up);
      c.remove();
      chart.current = null;
      drawn.current = [];
    };
  }, []);

  useEffect(() => {
    const fmt = (p: number) => p.toFixed(precision);
    series.current?.applyOptions({ priceFormat: { type: "custom", formatter: fmt, minMove: 10 ** -precision } });
  }, [precision]);

  useEffect(() => {
    if (!series.current || !volume.current) return;
    const bar = (c: (typeof candles)[number]) => ({ time: c.time as Time, open: c.open, high: c.high, low: c.low, close: c.close });
    const vol = (c: (typeof candles)[number]) => ({ time: c.time as Time, value: c.volume ?? 0, color: c.close >= c.open ? "rgba(46,189,133,0.18)" : "rgba(246,70,93,0.18)" });
    const change = candleChange(shown.current, candles);
    if (change === "update") {
      // a live tick: move only the last bar, so the user's scroll and zoom stay put
      const last = candles[candles.length - 1]!;
      series.current.update(bar(last));
      volume.current.update(vol(last));
    } else if (change === "set") {
      // an older page going in front needs no view shift: lightweight-charts keeps the view anchored to the
      // latest bar, so shifting by the prepended count would push it that many bars past the end
      series.current.setData(candles.map(bar));
      volume.current.setData(candles.map(vol));
    }
    shown.current = candles;
    // once the oldest bar Phoenix has is loaded, stop the chart from scrolling into empty space before it
    chart.current?.timeScale().applyOptions({ fixLeftEdge: exhausted });
    const frame = `${symbol}:${tf}`;
    if (candles.length && framedFor.current !== frame) {
      framedFor.current = frame;
      // a new market or timeframe starts on auto-fit: a manual price scale from the last one (after a drag)
      // would stay on the old prices (e.g. SOL's $70 while BTC trades at $59k)
      chart.current?.priceScale("right").applyOptions({ autoScale: true });
      setFree(false);
      chart.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, candles.length - 150), to: candles.length + 8 });
    }
  }, [candles, symbol, tf, exhausted]);

  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of drawn.current) s.removePriceLine(l);
    s.applyOptions({});
    drawn.current = lines.map((l) =>
      s.createPriceLine({ price: l.price, color: l.color, lineWidth: (l.width ?? 1) as 1 | 2, lineStyle: STYLE[l.style], axisLabelVisible: !!l.title, title: l.title }),
    );
  }, [lines]);

  useEffect(() => {
    // markers only on bars that exist, and only for this chart's market
    // "Show Fills" unticked: no markers at all
    const first = candles[0]?.time ?? 0;
    const shownMarkers = showFills ? markers.filter((m) => m.time >= first) : [];
    markerApi.current?.setMarkers(shownMarkers.map((m) => ({ ...m, time: m.time as Time })));
  }, [markers, candles, showFills]);

  const pick = (t: Timeframe) => {
    setTf(t);
    try {
      localStorage.setItem("pg:tf", t);
    } catch {}
  };

  const toggleFills = (on: boolean) => {
    setShowFills(on);
    try {
      localStorage.setItem("pg:showFills", on ? "1" : "0");
    } catch {}
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-3 py-2">
        {TIMEFRAMES.map((t) => (
          <button
            key={t.tf}
            type="button"
            onClick={() => pick(t.tf)}
            aria-pressed={tf === t.tf}
            className={`rounded px-2 py-0.5 text-[12px] font-medium ${tf === t.tf ? "text-foreground" : "text-muted hover:text-foreground"}`}
          >
            {t.label}
          </button>
        ))}
        {free && (
          <button type="button" onClick={() => resetRef.current()} className="ml-2 rounded-md px-2 py-0.5 text-[11px] text-muted hover:bg-secondary hover:text-foreground" title="Back to auto-fit and the latest bar (or double-click the chart)">
            ⟲ Reset view
          </button>
        )}
        <div className="ml-auto flex items-center gap-3">
          {handles && <span className="hidden text-[12px] text-faint sm:inline">Drag Upper Price / Lower Price to set the range</span>}
          <label className="flex cursor-pointer select-none items-center gap-1.5 text-[12px] text-muted hover:text-foreground" title="Show buy/sell fill arrows on the chart">
            <input type="checkbox" checked={showFills} onChange={(e) => toggleFills(e.target.checked)} className="size-3.5 cursor-pointer accent-[var(--color-accent)]" />
            Show Fills
          </label>
        </div>
      </div>
      <div ref={el} className="relative min-h-0 flex-1" />
      {(loading || error) && (
        <div className="pointer-events-none absolute inset-0 top-8 flex items-center justify-center text-[12px] text-muted">{error ? `chart unavailable: ${error}` : "loading chart…"}</div>
      )}
    </div>
  );
}
