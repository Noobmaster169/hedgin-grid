import { useCallback, useEffect, useState } from "react";
import { DEFAULT_PANE, type Pane, clampPane } from "../lib/perps";

const KEY = { bottom: "pg:pane:bottom", side: "pg:pane:side" } as const;

function read(pane: Pane): number {
  try {
    const v = Number(localStorage.getItem(KEY[pane]));
    if (v > 0) return v;
  } catch {}
  return DEFAULT_PANE[pane];
}

/** A pane size the user drags, kept within limits and remembered in the browser. */
export function usePaneSize(pane: Pane): [number, (px: number) => void] {
  const viewport = () => (pane === "bottom" ? window.innerHeight : window.innerWidth);
  const [px, setPx] = useState(() => clampPane(pane, read(pane), viewport()));
  const set = useCallback(
    (v: number) => {
      const c = clampPane(pane, v, pane === "bottom" ? window.innerHeight : window.innerWidth);
      setPx(c);
      try {
        localStorage.setItem(KEY[pane], String(c));
      } catch {}
    },
    [pane],
  );
  // a smaller window must not leave the bottom panel taller than 70 % of it
  useEffect(() => {
    const fit = () => setPx((v) => clampPane(pane, v, pane === "bottom" ? window.innerHeight : window.innerWidth));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [pane]);
  return [px, set];
}

/**
 * The divider in a pane's gap, as on hedgin's terminal: drag it to resize, double-click to restore the
 * default. The bottom pane grows upward, the side pane leftward. Desktop only (phones stack the panes).
 */
export function Splitter({ pane, onResize }: { pane: Pane; onResize(px: number): void }) {
  const bottom = pane === "bottom";
  const start = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.style.cursor = bottom ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    const move = (ev: PointerEvent) => onResize(bottom ? window.innerHeight - ev.clientY : window.innerWidth - ev.clientX);
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };
  return (
    <div
      role="separator"
      aria-orientation={bottom ? "horizontal" : "vertical"}
      title="Drag to resize · double-click to reset"
      onPointerDown={start}
      onDoubleClick={() => onResize(DEFAULT_PANE[pane])}
      className={`group relative z-10 hidden shrink-0 lg:block ${bottom ? "h-px w-full cursor-row-resize bg-border" : "h-full w-px cursor-col-resize bg-border"}`}
    >
      <span className={`absolute ${bottom ? "-top-1.5 right-0 left-0 h-3" : "top-0 bottom-0 -left-1.5 w-3"}`} />
      <span className={`absolute bg-accent opacity-0 transition-opacity group-hover:opacity-100 ${bottom ? "-top-px right-0 left-0 h-[3px]" : "top-0 bottom-0 -left-px w-[3px]"}`} />
    </div>
  );
}
