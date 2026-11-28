import { useEffect, useState } from "react";
import { type Range, type UsageReport, type UsageRow, api } from "../../lib/api";
import { bytes, int, usd } from "../../lib/format";
import { Dialog } from "../Dialog";

/** Five stacked groups in a fixed order (dataviz reference palette, slots 1–5). */
const GROUPS = [
  { label: "gRPC stream", of: ["stream"], color: "#338ced" },
  { label: "book check", of: ["book-check"], color: "#e76624" },
  { label: "position", of: ["position"], color: "#00a888" },
  { label: "orders", of: ["place-order", "cancel", "confirm", "close"], color: "#d28e05" },
  { label: "startup / page / other", of: ["startup", "page", "other"], color: "#e24d8b" },
];
const RANGES: Range[] = ["1h", "24h", "7d", "30d"];

const stamp = (t: number, r: Range) =>
  r === "1h"
    ? new Date(t).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" })
    : r === "30d"
      ? new Date(t).toLocaleDateString("en-GB")
      : new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** Every Triton call and byte, by purpose and by kind, with an estimated cost (the old rpc.html). */
export function RpcModal({ open, onClose }: { open: boolean; onClose(): void }) {
  const [range, setRange] = useState<Range>("24h");
  const [r, setR] = useState<UsageReport | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    if (!open) return;
    const load = () => api.rpcUsage(range).then(setR, () => undefined);
    void load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [open, range]);
  const totals = r?.series.map((p) => GROUPS.map((g) => g.of.reduce((s, k) => s + (p.bytes[k] ?? 0), 0))) ?? [];
  const max = Math.max(1, ...totals.map((t) => t.reduce((a, b) => a + b, 0)));
  const h = hover !== null && r ? r.series[hover] : null;
  return (
    <Dialog open={open} onClose={onClose} title="RPC usage (Triton)" wide>
      {!r ? (
        <p className="text-muted">Loading…</p>
      ) : (
        <div className="grid gap-5">
          <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
            <Big label="est. cost in range" value={usd(r.totals.costUsd)} />
            <Big label="projected 30 days" value={usd(r.projected30dUsd)} />
            <Big label="calls" value={int(r.totals.calls)} small />
            <Big label="bytes" value={bytes(r.totals.bytes)} small />
            <div className="ml-auto flex gap-1" role="group" aria-label="range">
              {RANGES.map((x) => (
                <button key={x} type="button" aria-pressed={x === range} onClick={() => setRange(x)} className={`rounded-md px-2.5 py-1 text-[12px] ${x === range ? "bg-accent text-accent-foreground" : "bg-secondary hover:bg-secondary-hover"}`}>
                  {x}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 flex justify-between text-[11px] text-faint">
              <span className="num">{bytes(max)}</span>
              <span className="num">{h ? `${stamp(h.t, range)} · ${GROUPS.map((g, j) => `${g.label} ${bytes(totals[hover!]![j])}`).join(" · ")}` : "hover a bar"}</span>
            </div>
            <div className="flex h-40 items-end gap-[2px] border-b border-border" onMouseLeave={() => setHover(null)}>
              {totals.map((t, i) => (
                <div key={i} className="flex h-full flex-1 flex-col-reverse gap-[2px] hover:bg-white/5" onMouseEnter={() => setHover(i)}>
                  {t.map((v, j) => (v > 0 ? <span key={j} className="block w-full first:rounded-b-none last:rounded-t-[3px]" style={{ height: `${(v / max) * 100}%`, background: GROUPS[j]!.color, minHeight: 1 }} /> : null))}
                </div>
              ))}
            </div>
            <div className="num mt-1 flex justify-between text-[11px] text-faint">
              <span>{r.series[0] ? stamp(r.series[0].t, range) : ""}</span>
              <span>{r.series.at(-1) ? stamp(r.series.at(-1)!.t, range) : ""}</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
              {GROUPS.map((g) => (
                <span key={g.label} className="flex items-center gap-1.5">
                  <i className="inline-block size-2.5 rounded-sm" style={{ background: g.color }} />
                  {g.label}
                </span>
              ))}
            </div>
          </div>
          <div className="grid gap-5 md:grid-cols-2">
            <Table title="By purpose" rows={r.byPurpose} />
            <Table title="By method / stream message" rows={r.byKind} />
          </div>
          <p className="text-[11px] text-faint">
            Estimated from Triton's published rates (config.json pricing) on payload bytes; Triton also bills protocol overhead, so its own dashboard is the bill. The 30-day projection scales the last 24 h (or the time so far), so it overshoots right after a restart.
          </p>
        </div>
      )}
    </Dialog>
  );
}

function Big({ label, value, small = false }: { label: string; value: string; small?: boolean }) {
  return (
    <div>
      <div className="text-[11px] text-muted">{label}</div>
      <div className={`num ${small ? "text-[14px]" : "text-[20px] font-medium"}`}>{value}</div>
    </div>
  );
}

function Table({ title, rows }: { title: string; rows: UsageRow[] }) {
  return (
    <div>
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">{title}</h3>
      <table className="num w-full text-[12px]">
        <tbody>
          {rows.map((x) => (
            <tr key={x.key} className="border-t border-border">
              <td className="py-1">{x.key}</td>
              <td className="py-1 text-right text-muted">{int(x.calls)}</td>
              <td className="py-1 text-right">{bytes(x.bytes)}</td>
              <td className="py-1 text-right text-muted">{usd(x.costUsd)}</td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td className="py-1 text-faint">no calls in this range</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
