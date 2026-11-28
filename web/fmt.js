// Number display rules (number-formatting spec): never NaN / -0.00 / exponent; "--" for missing; mono tabular digits in CSS.
const DASH = "--";
const ok = (v) => typeof v === "number" && Number.isFinite(v);
const noNegZero = (s) => (/^-[$]?0(\.0+)?$/.test(s) ? s.slice(1) : s);
const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** USD value: $1,234.56 detailed; compact abbreviates from $1K. */
export function usd(v, { compact = false } = {}) {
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

/** A token price: never abbreviated; zero-subscript from 3 leading zeros; up to 6 significant digits. */
export function price(v) {
  if (!ok(v)) return DASH;
  if (v === 0) return "$0.00";
  const a = Math.abs(v);
  if (a < 0.001) {
    const zeros = Math.floor(-Math.log10(a));
    const digits = (a * 10 ** (zeros + 1)).toFixed(3).replace(".", "").slice(0, 4).replace(/0+$/, "");
    return `$0.0${[...String(zeros)].map((d) => SUB[d]).join("")}${digits}`;
  }
  const decimals = a >= 1000 ? 2 : Math.min(8, Math.max(2, 5 - Math.floor(Math.log10(a))));
  return `$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: decimals })}`;
}

/** A token amount with a sign when asked; decimals from the token price so one unit of the last digit is ~$0.0001. */
export function amount(v, priceUsd, { signed = false } = {}) {
  if (!ok(v)) return DASH;
  if (v === 0) return "0";
  const d = ok(priceUsd) && priceUsd > 0 ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(0.0001 / priceUsd)))) : 4;
  const s = Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: d });
  if (s === "0") return v < 0 ? "-<0.0001" : "<0.0001";
  return `${v < 0 ? "-" : signed ? "+" : ""}${s}`;
}

export const int = (v) => (ok(v) ? Math.round(v).toLocaleString("en-US") : DASH);

/** Bytes in binary-free decimal units, as Triton bills (GB = 1e9). */
export function bytes(v) {
  if (!ok(v)) return DASH;
  if (v < 1e3) return `${Math.round(v)} B`;
  const [d, s] = v >= 1e12 ? [1e12, "TB"] : v >= 1e9 ? [1e9, "GB"] : v >= 1e6 ? [1e6, "MB"] : [1e3, "KB"];
  return `${(v / d).toFixed(2)} ${s}`;
}

export const time = (t) => (ok(t) ? new Date(t).toLocaleTimeString("en-GB", { hour12: false }) : DASH);
export const ago = (t, now = Date.now()) => (ok(t) ? `${Math.max(0, Math.round((now - t) / 1000))} s ago` : DASH);
export const short = (s) => (typeof s === "string" && s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : (s ?? DASH));
