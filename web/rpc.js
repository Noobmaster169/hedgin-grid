import { bytes, int, usd } from "./fmt.js";

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, text = "") => Object.assign(document.createElement(tag), attrs, text ? { textContent: text } : {});
/** Five stacked groups in a fixed order (dataviz: fixed categorical slots, never cycled). */
const GROUPS = [
  { key: "stream", label: "gRPC stream", of: ["stream"] },
  { key: "book", label: "book check", of: ["book-check"] },
  { key: "position", label: "position", of: ["position"] },
  { key: "orders", label: "orders", of: ["place-order", "cancel", "confirm"] },
  { key: "other", label: "startup / page / other", of: ["startup", "page", "other"] },
];
let range = "24h";
try {
  range = localStorage.getItem("rpcRange") ?? range;
} catch {}

const stamp = (t) =>
  range === "1h" ? new Date(t).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit" }) : range === "30d" ? new Date(t).toLocaleDateString("en-GB") : new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function chart(series) {
  const totals = series.map((p) => GROUPS.map((g) => g.of.reduce((s, k) => s + (p.bytes[k] ?? 0), 0)));
  const max = Math.max(1, ...totals.map((t) => t.reduce((a, b) => a + b, 0)));
  $("ymax").textContent = bytes(max);
  $("x0").textContent = series.length ? stamp(series[0].t) : "";
  $("x1").textContent = series.length ? stamp(series.at(-1).t) : "";
  const bars = series.map((p, i) => {
    const col = el("div");
    GROUPS.forEach((g, j) => {
      const v = totals[i][j];
      if (v > 0) col.append(el("span", { className: `seg s${j + 1}`, style: `height:${(v / max) * 100}%` }));
    });
    col.addEventListener("mouseenter", () => {
      const tip = $("tip");
      tip.replaceChildren(el("strong", {}, stamp(p.t)), ...GROUPS.map((g, j) => el("div", {}, `${g.label}: ${bytes(totals[i][j])}`)));
      tip.hidden = false;
      tip.style.left = `${Math.min(70, (i / series.length) * 100)}%`;
    });
    col.addEventListener("mouseleave", () => ($("tip").hidden = true));
    return col;
  });
  $("bars").replaceChildren(...bars);
  $("legend").replaceChildren(...GROUPS.map((g, j) => {
    const s = el("span");
    s.append(el("i", { className: `s${j + 1}` }), document.createTextNode(g.label));
    return s;
  }));
}

const row = (r) => {
  const tr = el("tr");
  tr.append(el("td", { className: "mono" }, r.key), el("td", { className: "n" }, int(r.calls)), el("td", { className: "n" }, bytes(r.bytes)), el("td", { className: "n" }, usd(r.costUsd)));
  return tr;
};
const rows = (list) => (list.length ? list.map(row) : [Object.assign(el("tr"), { innerHTML: '<td colspan="4" class="muted">no calls in this range</td>' })]);

async function load() {
  try {
    const r = await (await fetch(`/api/rpc-usage?range=${range}`)).json();
    $("since").textContent = new Date(r.since).toLocaleString("en-GB", { hour12: false });
    $("cost").textContent = usd(r.totals.costUsd);
    $("projected").textContent = usd(r.projected30dUsd);
    $("calls").textContent = int(r.totals.calls);
    $("bytes").textContent = bytes(r.totals.bytes);
    chart(r.series);
    $("byPurpose").replaceChildren(...rows(r.byPurpose));
    $("byKind").replaceChildren(...rows(r.byKind));
  } catch (e) {
    $("cost").textContent = "--";
  }
  for (const b of $("ranges").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.range === range));
}

$("ranges").addEventListener("click", (e) => {
  const r = e.target.closest("button")?.dataset.range;
  if (!r) return;
  range = r;
  try {
    localStorage.setItem("rpcRange", r);
  } catch {}
  load();
});

load();
setInterval(load, 10_000);
