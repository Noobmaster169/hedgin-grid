import { ago, amount, price, short, time, usd } from "./fmt.js";

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, text = "") => Object.assign(document.createElement(tag), attrs, text ? { textContent: text } : {});
let last = null;

function render(s) {
  last = s;
  const g = s.grid;
  const tickUsd = g ? g.market.tickSize / 10 ** (6 - g.market.baseLotsDecimals) : null;
  const perBase = g ? 10 ** g.market.baseLotsDecimals : null;
  const midUsd = g && s.view.midTicks != null ? s.view.midTicks * tickUsd : null;
  $("vault").textContent = short(s.vault);
  $("vault").title = s.vault ?? "";
  $("collateral").textContent = usd(s.view.collateralUsd);
  $("position").textContent = g && s.view.positionLots != null ? `${g.config.symbol} ${amount(s.view.positionLots / perBase, midUsd, { signed: true })}` : "--";
  $("viewAge").textContent = s.view.at ? `as of the last book check, ${ago(s.view.at)}` : "";

  const running = g?.status === "running";
  for (const i of $("form").elements) i.disabled = running;
  $("haltBox").hidden = g?.status !== "halted";
  $("haltReason").textContent = g?.haltReason ?? "";
  $("runBox").hidden = !running;
  $("levelsBox").hidden = !g;
  if (g) {
    $("since").textContent = new Date(g.startedAt).toLocaleString("en-GB", { hour12: false });
    $("mid").textContent = price(midUsd);
    $("trips").textContent = String(g.roundTrips);
    $("tripsLabel").textContent = g.roundTrips === 1 ? "round trip" : "round trips";
    $("spread").textContent = g.roundTrips ? `+${usd(g.spreadUsd)} spread` : "";
    $("sizeLine").textContent = `${amount(g.sizeLots / perBase, midUsd)} ${g.config.symbol} per order · ${g.config.levels} levels`;
    const rows = [];
    for (let k = g.levelTicks.length - 1; k >= 0; k--) {
      const r = g.resting[k];
      const tr = el("tr", k === g.e ? { className: "empty" } : {});
      tr.append(el("td", { className: "n" }, String(k)), el("td", { className: "n" }, price(g.levelTicks[k] * tickUsd)));
      if (k === g.e) tr.append(el("td", {}, "— empty —"), el("td"));
      else if (r) {
        const slid = r.priceTicks !== g.levelTicks[k] ? ` (rests at ${price(r.priceTicks * tickUsd)})` : "";
        tr.append(el("td", { className: r.side }, `${r.side}${slid}`), el("td", { className: "n" }, amount(r.remainingLots / perBase, midUsd)));
      } else tr.append(el("td", { className: "muted" }, "missing (next book check)"), el("td"));
      rows.push(tr);
    }
    $("levels").replaceChildren(...rows);
  }
  const lines = [...s.fills].reverse().map((l) => {
    const li = el("li");
    li.append(el("time", {}, time(l.t)), document.createTextNode(l.msg));
    if (/^HALT/.test(l.msg)) li.style.color = "var(--bad)";
    return li;
  });
  $("log").replaceChildren(...(lines.length ? lines : [el("li", { className: "muted" }, "nothing yet")]));
}

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

async function poll() {
  try {
    render(await api("/api/state"));
  } catch (e) {
    $("formErr").textContent = `cannot reach the server: ${e.message}`;
  }
}

$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const cfg = { symbol: String(f.get("symbol")).trim(), lower: Number(f.get("lower")), upper: Number(f.get("upper")), levels: Number(f.get("levels")), usdPerOrder: Number(f.get("usdPerOrder")) };
  $("formErr").textContent = "";
  $("startBtn").disabled = true;
  $("startBtn").textContent = "Placing orders…";
  try {
    await api("/api/start", cfg);
  } catch (e) {
    $("formErr").textContent = e.message;
  } finally {
    $("startBtn").textContent = "Start";
    $("startBtn").disabled = false;
    poll();
  }
});

for (const id of ["stopBtn", "clearBtn"]) {
  $(id).addEventListener("click", async () => {
    if (!confirm("Cancel every order on this market and stop the grid? The position stays open.")) return;
    $(id).disabled = true;
    try {
      await api("/api/stop", {});
    } catch (e) {
      $("formErr").textContent = e.message;
    } finally {
      $(id).disabled = false;
      poll();
    }
  });
}

poll();
setInterval(poll, 2000);
