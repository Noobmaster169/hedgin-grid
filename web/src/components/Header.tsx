import { useEffect, useState } from "react";
import { change24h, type MarketStats } from "../hooks/useMarketStats";
import { useRecentVolume } from "../hooks/useRecentVolume";
import type { BotState, Market } from "../lib/api";
import { pct, price, usd } from "../lib/format";
import { fundingCountdown, fundingOver, openInterestUsd } from "../lib/perps";
import { accountFresh, outsideUnpriced } from "../lib/gridsView";
import { FREE_HINT, OUTSIDE_UNPRICED, SET_ASIDE_HINT } from "../lib/wording";
import { TokenLogo } from "./TokenLogo";

/** Market bar as on hedgin's perps screen: logo and symbol, mark with 24h change, then the market's details. */
const STREAM = {
  live: { label: "Fill stream live", dot: "bg-up" },
  connecting: { label: "Fill stream connecting", dot: "bg-warning" },
  offline: { label: "Fill stream down, retrying", dot: "bg-danger" },
} as const;

export function Header({ symbol, market, stats, decimals, account, bookCheckSeconds, totalPnlUsd, rpcProjected, botMid, stream, push, onPickMarket, onAccount, onRpc }: {
  symbol: string;
  market: Market | undefined;
  stats: MarketStats | undefined;
  decimals: number;
  /** The bot's account totals (null before the first state) and its grids' total P&L. */
  account: BotState["account"] | null;
  /** How often the bot reads the account: figures older than two of these are shown dimmed, with their age. */
  bookCheckSeconds: number;
  totalPnlUsd: number | null;
  rpcProjected: number | null;
  /** The bot's book mid from its last check; null unless a grid runs on this market. */
  botMid: number | null;
  stream: "off" | "connecting" | "live" | "offline";
  /** How the page gets the bot's state: pushed, or polled while the push is down. */
  push: "live" | "polling";
  onPickMarket(): void;
  onAccount(): void;
  onRpc(): void;
}) {
  const ch = change24h(stats);
  const tone = ch === null ? "" : ch >= 0 ? "text-up" : "text-down";
  const fTone = stats ? (stats.fundingRate >= 0 ? "text-up" : "text-down") : "";
  const diff = stats && ch !== null ? stats.mark - stats.prevDayMark : null;
  const recent = useRecentVolume(symbol);
  // the setup form's rule: a read older than two book checks (or none yet) is not current
  const read = accountFresh(account, bookCheckSeconds, Date.now());
  const stale = account !== null && !read.fresh;
  const asOf = stale ? `as of ${read.age ?? "no read yet"}` : null;
  const titled = (hint: string) => (asOf ? `${asOf}. ${hint}` : hint);
  const dim = stale ? "opacity-50" : "";
  const unpriced = outsideUnpriced(account);
  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-border bg-surface px-4 py-2">
      <button
        type="button"
        onClick={onPickMarket}
        title="Change market"
        className="flex shrink-0 items-center gap-2.5 rounded-lg py-1 pr-2 text-left hover:bg-secondary"
      >
        <TokenLogo symbol={symbol} uri={market?.logoUri} size={30} />
        <span className="flex flex-col leading-tight">
          <span className="flex items-center gap-1.5 text-[16px] font-semibold">
            {symbol}-PERP
            {market && <span className="rounded bg-secondary px-1.5 py-px text-[10px] font-medium text-muted">{market.maxLeverage}x</span>}
            <span className="text-[11px] text-muted">▾</span>
          </span>
          <span className="text-[11px] text-muted">{market?.name ?? "Perpetual"}</span>
        </span>
      </button>
      <div className="flex shrink-0 flex-col leading-tight">
        <span className={`num text-[18px] font-semibold ${tone}`}>{price(stats?.mark, decimals)}</span>
        <span className="text-[11px] text-muted">Mark</span>
      </div>
      <div className="order-last flex w-full min-w-0 items-center gap-x-6 overflow-x-auto [scrollbar-width:none] lg:order-none lg:w-auto lg:flex-1">
        <Metric label="Oracle">{price(stats?.oracle, decimals)}</Metric>
        {botMid !== null && (
          <Metric label="Book mid (bot)" title="The middle of best bid and ask from the bot's last book check (on-chain read)">
            {price(botMid, decimals)}
          </Metric>
        )}
        <Metric label="24h change">
          <span className={tone}>{diff === null ? "--" : `${diff >= 0 ? "+" : "−"}${price(Math.abs(diff), decimals)} (${pct(ch)})`}</span>
        </Metric>
        <Metric label="1h volume" title="USD traded in the last 60 minutes (rolling, from 5-minute candles)">{usd(recent.v1h, { compact: true })}</Metric>
        <Metric label="4h volume" title="USD traded in the last 4 hours (rolling, from 5-minute candles)">{usd(recent.v4h, { compact: true })}</Metric>
        <Metric label="24h volume">{usd(stats?.dayVolumeUsd, { compact: true })}</Metric>
        <Metric label="Open interest">{usd(openInterestUsd(stats), { compact: true })}</Metric>
        <Metric label="Funding 1h" title="Positive: longs pay shorts. Paid every hour.">
          <span className={fTone}>{stats ? fundingOver(stats.fundingRate, "1h") : "--"}</span> <Countdown />
        </Metric>
        <Metric label="Funding 1d" title="The current hourly rate held for 24 hours.">
          <span className={fTone}>{stats ? fundingOver(stats.fundingRate, "1d") : "--"}</span>
        </Metric>
        <Metric label="Funding 1y" title="The current hourly rate held for a year, not compounded.">
          <span className={fTone}>{stats ? fundingOver(stats.fundingRate, "1y") : "--"}</span>
        </Metric>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-4">
        {stream !== "off" && (
          <span className="flex items-center gap-2 text-[12px] text-muted" title="The bot's Yellowstone stream of the market's transactions: fills reach the grid as they land">
            <span className={`size-2 rounded-full ${STREAM[stream].dot}`} aria-hidden />
            {STREAM[stream].label}
          </span>
        )}
        {push === "polling" && (
          <span className="text-[12px] text-warning" title="The page lost the bot's push channel and reads its state every 5 s until it reconnects">
            Updates: polling
          </span>
        )}
        <button
          type="button"
          onClick={onAccount}
          title="The account: the bot's figures beside Phoenix's"
          className="flex items-center gap-4 rounded px-2 py-0.5 text-left hover:bg-secondary"
        >
          <AccountItem label="Collateral" title={asOf ?? undefined} className={`hidden xl:flex ${dim}`}>{usd(account?.collateralUsd)}</AccountItem>
          <AccountItem label="Set aside" title={titled(SET_ASIDE_HINT)} className={`hidden xl:flex ${dim}`}>{usd(account?.allocatedUsd)}</AccountItem>
          <AccountItem label="Free" title={unpriced ? `${OUTSIDE_UNPRICED} ${FREE_HINT}` : titled(FREE_HINT)} className={`flex ${dim}`}>{unpriced ? "--" : usd(account?.freeUsd)}</AccountItem>
          <AccountItem label="P&L">
            <span className={totalPnlUsd === null ? "" : totalPnlUsd > 0 ? "text-up" : totalPnlUsd < 0 ? "text-down" : ""}>{totalPnlUsd === null ? "--" : `${totalPnlUsd > 0 ? "+" : ""}${usd(totalPnlUsd)}`}</span>
          </AccountItem>
        </button>
        <button type="button" onClick={onRpc} className="flex flex-col items-end rounded px-2 py-0.5 leading-tight hover:bg-secondary" title="RPC usage">
          <span className="text-[11px] text-muted">RPC cost</span>
          <span className="num text-[12px]">{rpcProjected === null ? "--" : usd(rpcProjected)}/mo</span>
        </button>
      </div>
    </header>
  );
}

function AccountItem({ label, title, className = "flex", children }: { label: string; title?: string; className?: string; children: React.ReactNode }) {
  return (
    <span className={`${className} flex-col items-end leading-tight`} title={title}>
      <span className="text-[11px] text-muted">{label}</span>
      <span className="num whitespace-nowrap text-[12px]">{children}</span>
    </span>
  );
}

function Metric({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <div className="flex shrink-0 flex-col leading-tight" title={title}>
      <span className="text-[11px] text-muted">{label}</span>
      <span className="num mt-0.5 whitespace-nowrap text-[12px]">{children}</span>
    </div>
  );
}

function Countdown() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-muted">{fundingCountdown(now)}</span>;
}
