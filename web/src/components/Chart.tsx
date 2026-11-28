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
import { COLORS, type Marker, type PriceLine, normalizeRange } from "../lib/gridLines";

const TIMEFRAMES: { tf: Timeframe; label: string }[] = [
  { tf: "5m", label: "5m" },
  { tf: "15m", label: "15m" },
  { tf: "1h", label: "1H" },
  { tf: "4h", label: "4H" },
  { tf: "1d", label: "1D" },
];
const STYLE = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed } as const;
const HIT_PX = 6;

function readTf(): Timeframe {
  try {
    const v = localStorage.getItem("pg:tf");
    if (TIMEFRAMES.some((t) => t.tf === v)) return v as Timeframe;
  } catch {}
  return "15m";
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
  const handlesRef = useRef(handles);
  handlesRef.current = handles;
  // the price scale must always show the whole grid, not only the candles
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const framedFor = useRef("");
  const [tf, setTf] = useState<Timeframe>(readTf);
  const { candles, loading, error } = useCandles(symbol, tf);

  useEffect(() => {
    const c = createChart(el.current!, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "rgba(255,255,255,0.55)", fontSize: 11, attributionLogo: false, fontFamily: "Geist Mono, ui-monospace, monospace" },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: { borderColor: "rgba(255,255,255,0.1)", timeVisible: true, secondsVisible: false, lockVisibleTimeRangeOnResize: true },
      crosshair: { horzLine: { labelBackgroundColor: "#0f151f" }, vertLine: { labelBackgroundColor: "#0f151f" } },
      handleScroll: { vertTouchDrag: false },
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
    c.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    markerApi.current = createSeriesMarkers(series.current, []);
    chart.current = c;
    framedFor.current = "";

    // dragging the setup bounds: grab within a few px of a bound line, move it along the price axis
    let dragging: "lower" | "upper" | null = null;
    const priceAt = (e: PointerEvent) => series.current!.coordinateToPrice(e.clientY - el.current!.getBoundingClientRect().top);
    const down = (e: PointerEvent) => {
      const h = handlesRef.current;
      if (!h || !series.current) return;
      const y = e.clientY - el.current!.getBoundingClientRect().top;
      for (const which of ["lower", "upper"] as const) {
        const at = series.current.priceToCoordinate(h[which]);
        if (at !== null && Math.abs(at - y) <= HIT_PX) {
          dragging = which;
          c.applyOptions({ handleScroll: false, handleScale: false });
          el.current!.setPointerCapture(e.pointerId);
          e.preventDefault();
          return;
        }
      }
    };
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
      const r = normalizeRange(dragging === "lower" ? p : h.lower, dragging === "upper" ? p : h.upper);
      h.onChange(r.lower, r.upper);
    };
    const up = () => {
      if (!dragging) return;
      dragging = null;
      c.applyOptions({ handleScroll: { vertTouchDrag: false }, handleScale: true });
    };
    const node = el.current!;
    node.addEventListener("pointerdown", down, true);
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
    return () => {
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
    series.current.setData(candles.map((c) => ({ time: c.time as Time, open: c.open, high: c.high, low: c.low, close: c.close })));
    volume.current.setData(candles.map((c) => ({ time: c.time as Time, value: c.volume ?? 0, color: c.close >= c.open ? "rgba(52,211,153,0.25)" : "rgba(248,113,113,0.25)" })));
    const frame = `${symbol}:${tf}`;
    if (candles.length && framedFor.current !== frame) {
      framedFor.current = frame;
      chart.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, candles.length - 150), to: candles.length + 8 });
    }
  }, [candles, symbol, tf]);

  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of drawn.current) s.removePriceLine(l);
    s.applyOptions({});
    drawn.current = lines.map((l) =>
      s.createPriceLine({ price: l.price, color: l.color, lineWidth: (l.width ?? 1) as 1 | 2, lineStyle: STYLE[l.style], axisLabelVisible: !!l.title || l.style !== "dotted", title: l.title }),
    );
  }, [lines]);

  useEffect(() => {
    // markers only on bars that exist, and only for this chart's market
    const first = candles[0]?.time ?? 0;
    markerApi.current?.setMarkers(markers.filter((m) => m.time >= first).map((m) => ({ ...m, time: m.time as Time })));
  }, [markers, candles]);

  const pick = (t: Timeframe) => {
    setTf(t);
    try {
      localStorage.setItem("pg:tf", t);
    } catch {}
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
        {TIMEFRAMES.map((t) => (
          <button
            key={t.tf}
            type="button"
            onClick={() => pick(t.tf)}
            aria-pressed={tf === t.tf}
            className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${tf === t.tf ? "bg-secondary text-foreground" : "text-muted hover:text-foreground"}`}
          >
            {t.label}
          </button>
        ))}
        {handles && <span className="ml-auto text-[11px] text-faint">drag the blue lines to set the range</span>}
      </div>
      <div ref={el} className="relative min-h-0 flex-1" />
      {(loading || error) && (
        <div className="pointer-events-none absolute inset-0 top-8 flex items-center justify-center text-[12px] text-muted">{error ? `chart unavailable: ${error}` : "loading chart…"}</div>
      )}
    </div>
  );
}
