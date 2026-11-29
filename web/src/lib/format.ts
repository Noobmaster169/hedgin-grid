// Number display rules (number-formatting spec): never NaN / -0.00 / exponent; "--" for missing; mono tabular digits in CSS.
const DASH = "--";
const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const noNegZero = (s: string) => (/^-[$]?0(\.0+)?$/.test(s) ? s.slice(1) : s);
const SUB = "₀₁₂₃₄₅₆₇₈₉";
type N = number | null | undefined;

/** USD value: $1,234.56 detailed; compact abbreviates from $1K. */
export function usd(v: N, { compact = false } = {}): string {
  if (!ok(v)) return DASH;
  if (v === 0) return "$0.00";
  const a = Math.abs(v);
  if (a < 0.01) return v < 0 ? "-<$0.01" : "<$0.01";
  if (compact && a >= 1e3) {
    const [d, s] = a >= 1e12 ? [1e12, "T"] : a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : [1e3, "K"];
    return `${v < 0 ? "-" : ""}$${(a / d).toFixed(1).replace(/\.0$/, "")}${s}`;
  }
  return noNegZero(`${v < 0 ? "-" : ""}$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
}

/** A token price: never abbreviated; zero-subscript from 3 leading zeros; `decimals` pins the precision when known. */
export function price(v: N, decimals?: number): string {
  if (!ok(v)) return DASH;
  if (v === 0) return "$0.00";
  const a = Math.abs(v);
  if (a < 0.001) {
    const zeros = Math.floor(-Math.log10(a));
    const digits = (a * 10 ** (zeros + 1)).toFixed(3).replace(".", "").slice(0, 4).replace(/0+$/, "");
    return `$0.0${[...String(zeros)].map((d) => SUB[Number(d)]).join("")}${digits}`;
  }
  const d = decimals ?? (a >= 1000 ? 2 : Math.min(8, Math.max(2, 5 - Math.floor(Math.log10(a)))));
  return `$${a.toLocaleString("en-US", { minimumFractionDigits: decimals ?? 2, maximumFractionDigits: d })}`;
}

/** A token amount with a sign when asked; decimals from the token price so one unit of the last digit is ~$0.0001. */
export function amount(v: N, priceUsd?: N, { signed = false } = {}): string {
  if (!ok(v)) return DASH;
  if (v === 0) return "0";
  const d = ok(priceUsd) && priceUsd > 0 ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(0.0001 / priceUsd)))) : 4;
  const s = Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: d });
  if (s === "0") return v < 0 ? "-<0.0001" : "<0.0001";
  return `${v < 0 ? "-" : signed ? "+" : ""}${s}`;
}

/** A fraction as a signed percent: 0.0123 → +1.23%. */
export const pct = (v: N, { signed = true } = {}): string => (ok(v) ? noNegZero(`${signed && v > 0 ? "+" : ""}${(v * 100).toFixed(2)}%`) : DASH);
export const int = (v: N): string => (ok(v) ? Math.round(v).toLocaleString("en-US") : DASH);

/** Bytes in decimal units, as Triton bills (GB = 1e9). */
export function bytes(v: N): string {
  if (!ok(v)) return DASH;
  if (v < 1e3) return `${Math.round(v)} B`;
  const [d, s] = v >= 1e12 ? [1e12, "TB"] : v >= 1e9 ? [1e9, "GB"] : v >= 1e6 ? [1e6, "MB"] : [1e3, "KB"];
  return `${(v / d).toFixed(2)} ${s}`;
}

export const time = (t: N): string => (ok(t) ? new Date(t).toLocaleTimeString("en-GB", { hour12: false }) : DASH);
/** How long ago, in the largest whole unit: 12s, 4m, 3h, 2d. */
export function age(t: N, now = Date.now()): string {
  if (!ok(t)) return DASH;
  const s = Math.max(0, Math.floor((now - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`;
}
export const ago = (t: N, now = Date.now()): string => (ok(t) ? `${Math.max(0, Math.round((now - t) / 1000))} s ago` : DASH);
export const short = (s: string | null | undefined): string => (typeof s === "string" && s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : (s ?? DASH));
/** A date and time to the minute: "30 Nov 14:05". */
export const when = (t: N): string => (ok(t) ? new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).replace(",", "") : DASH);
