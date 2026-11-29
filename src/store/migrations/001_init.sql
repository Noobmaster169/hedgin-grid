-- The multi-grid data model: docs/multi-grid-data-model.md.
-- Prices are ticks and sizes are base lots (bigint); USD amounts are numeric(24,8);
-- timestamps come from the bot's clock in ms, stored with to_timestamp(ms / 1000.0).

create table account (
  id bigint generated always as identity primary key,
  vault text not null unique,
  trader text not null,
  signer text not null,
  label text,
  created_at timestamptz not null default now()
);

create table market (
  symbol text primary key,
  asset_id int not null,
  orderbook text not null,
  tick_size bigint not null,
  base_lots_decimals int not null,
  maker_fee numeric(12,8),
  taker_fee numeric(12,8),
  max_leverage int,
  maintenance_fraction numeric(12,8),
  tier_max_lots bigint,
  active boolean not null,
  refreshed_at timestamptz not null default now()
);

create table grid (
  id bigint generated always as identity primary key,
  account_id bigint not null references account (id),
  symbol text not null references market (symbol),
  status text not null check (status in ('starting', 'running', 'stopped', 'halted')),
  -- what the user set
  lower_usd numeric(24,8) not null,
  upper_usd numeric(24,8) not null,
  levels int not null,
  usd_per_order numeric(24,8) not null,
  stop_below_usd numeric(24,8),
  stop_above_usd numeric(24,8),
  margin_budget_usd numeric(24,8),
  -- the market, frozen at start
  tick_size bigint not null,
  base_lots_decimals int not null,
  maker_fee numeric(12,8),
  taker_fee numeric(12,8),
  max_leverage int,
  maintenance_fraction numeric(12,8),
  -- layout
  level_ticks bigint[] not null,
  size_lots bigint not null,
  e0 int not null,
  -- where it is
  e int not null,
  base_position_lots bigint not null default 0,
  trader_id int,
  -- money
  round_trips int not null default 0,
  spread_usd numeric(24,8) not null default 0,
  cash_usd numeric(24,8) not null default 0,
  fees_usd numeric(24,8) not null default 0,
  funding_usd numeric(24,8) not null default 0,
  closed boolean not null default false,
  -- why it ended
  halt_kind text check (halt_kind in ('position', 'order', 'book', 'startup')),
  halt_reason text,
  stopped_by text check (stopped_by in ('user', 'stop-below', 'stop-above')),
  -- sync marks
  checked_slot bigint,
  tx_slot bigint,
  fill_slot bigint not null default 0,
  last_look_at timestamptz,
  started_at timestamptz not null,
  stopped_at timestamptz
);
create unique index grid_live_one_per_market on grid (account_id, symbol) where status in ('starting', 'running');
create index grid_by_status on grid (account_id, status);

create table grid_order (
  grid_id bigint not null references grid (id) on delete cascade,
  level int not null,
  side text not null check (side in ('buy', 'sell')),
  price_ticks bigint not null,
  remaining_lots bigint not null,
  is_counter boolean not null default false,
  placed_at timestamptz not null default now(),
  primary key (grid_id, level)
);

create table fill (
  id bigint generated always as identity primary key,
  grid_id bigint not null references grid (id) on delete cascade,
  seq text not null,
  signature text,
  slot bigint,
  side text not null check (side in ('buy', 'sell')),
  price_ticks numeric(24,6) not null,
  lots bigint not null,
  via text not null check (via in ('stream', 'book', 'stop', 'close')),
  counter_side text check (counter_side in ('buy', 'sell')),
  counter_price_ticks bigint,
  quote_usd numeric(24,8) not null,
  fee_usd numeric(24,8) not null,
  position_after_lots bigint,
  found_since timestamptz,
  at timestamptz not null
);
create unique index fill_once on fill (grid_id, seq);
create index fill_recent on fill (grid_id, at desc);

create table order_tx (
  id bigint generated always as identity primary key,
  grid_id bigint not null references grid (id) on delete cascade,
  kind text not null check (kind in ('place', 'cancel', 'close')),
  signature text not null unique,
  status text not null check (status in ('sent', 'confirmed', 'failed', 'unknown')),
  levels int[],
  fast boolean not null default false,
  compute_units int,
  micro_lamports bigint,
  slot bigint,
  error text,
  sent_at timestamptz not null,
  settled_at timestamptz
);
create index order_tx_open on order_tx (status) where status in ('sent', 'unknown');

create table grid_event (
  id bigint generated always as identity primary key,
  grid_id bigint not null references grid (id) on delete cascade,
  kind text not null,
  message text not null,
  at timestamptz not null
);
create index grid_event_recent on grid_event (grid_id, at desc);

create table pnl_snapshot (
  grid_id bigint not null references grid (id) on delete cascade,
  at timestamptz not null,
  mark_ticks numeric(24,6) not null,
  position_lots bigint not null,
  matched_usd numeric(24,8) not null,
  fees_usd numeric(24,8) not null,
  funding_usd numeric(24,8) not null,
  floating_usd numeric(24,8) not null,
  total_usd numeric(24,8) not null,
  primary key (grid_id, at)
);

create table alert (
  id bigint generated always as identity primary key,
  account_id bigint not null references account (id),
  grid_id bigint references grid (id),
  kind text not null,
  message text not null,
  at timestamptz not null,
  dismissed_at timestamptz
);
create index alert_open on alert (account_id) where dismissed_at is null;

create table funding_payment (
  account_id bigint not null references account (id),
  symbol text not null references market (symbol),
  at timestamptz not null,
  payment_usd numeric(24,8) not null,
  rate_pct numeric,
  position_size numeric,
  primary key (account_id, symbol, at)
);

create table rpc_usage (
  minute timestamptz not null,
  symbol text not null default '',
  dimension text not null check (dimension in ('kind', 'purpose')),
  key text not null,
  calls bigint not null default 0,
  bytes bigint not null default 0,
  billable_calls bigint not null default 0,
  primary key (minute, symbol, dimension, key)
);
