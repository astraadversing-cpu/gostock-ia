-- Stage 3: market data collected by the engine from public sources.

create table public.tokens (
  mint text primary key,
  symbol text,
  name text,
  pair_address text,
  dex_id text,
  pair_created_at timestamptz,
  sources text[] not null default '{}',
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  tracked boolean not null default false,
  tracked_since timestamptz,
  untracked_reason text,
  low_liq_since timestamptz,
  -- latest snapshot (denormalized for the radar)
  price_usd double precision,
  liquidity_usd double precision,
  volume_m5 double precision,
  volume_h1 double precision,
  volume_h24 double precision,
  buys_m5 integer,
  sells_m5 integer,
  buys_h1 integer,
  sells_h1 integer,
  change_m5 real,
  change_h1 real,
  change_h6 real,
  change_h24 real,
  fdv_usd double precision,
  market_cap_usd double precision,
  snapshot_at timestamptz,
  snapshot_source text,
  -- RugCheck summary
  risk_score integer,
  risk_score_norm integer,
  risk_level text check (risk_level in ('ok','warn','danger','unknown')),
  risk_flags jsonb,
  lp_locked_pct real,
  risk_checked_at timestamptz
);
create index tokens_tracked_idx on public.tokens (tracked) where tracked;
create index tokens_last_seen_idx on public.tokens (last_seen desc);

create table public.market_snapshots (
  id bigint generated always as identity primary key,
  mint text not null references public.tokens(mint) on delete cascade,
  ts timestamptz not null,
  price_usd double precision,
  liquidity_usd double precision,
  volume_m5 double precision,
  volume_h1 double precision,
  buys_m5 integer,
  sells_m5 integer,
  change_m5 real,
  change_h1 real,
  market_cap_usd double precision,
  source text not null
);
create index market_snapshots_mint_ts_idx on public.market_snapshots (mint, ts desc);
create index market_snapshots_ts_idx on public.market_snapshots (ts);

create table public.data_sources (
  id text primary key,
  ok boolean not null default false,
  last_ok_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  calls_ok bigint not null default 0,
  calls_err bigint not null default 0,
  last_latency_ms integer,
  updated_at timestamptz not null default now()
);

alter table public.tokens enable row level security;
alter table public.market_snapshots enable row level security;
alter table public.data_sources enable row level security;

create policy tokens_select on public.tokens for select to authenticated using ((select public.is_aal2()));
create policy snapshots_select on public.market_snapshots for select to authenticated using ((select public.is_aal2()));
create policy data_sources_select on public.data_sources for select to authenticated using ((select public.is_aal2()));

revoke all on public.tokens, public.market_snapshots, public.data_sources from anon;

-- Batched source-health update from the engine (service role only)
create or replace function public.record_source_calls(p_id text, p_ok integer, p_err integer, p_latency integer, p_error text)
returns void language sql security definer set search_path = '' as $$
  insert into public.data_sources as d (id, ok, last_ok_at, last_error, last_error_at, calls_ok, calls_err, last_latency_ms, updated_at)
  values (p_id, p_ok > 0 and p_err = 0, case when p_ok > 0 then now() end, p_error, case when p_err > 0 then now() end, p_ok, p_err, p_latency, now())
  on conflict (id) do update set
    ok = (p_ok > 0 and p_err = 0) or (p_ok > 0 and d.ok),
    last_ok_at = case when p_ok > 0 then now() else d.last_ok_at end,
    last_error = case when p_err > 0 then p_error else d.last_error end,
    last_error_at = case when p_err > 0 then now() else d.last_error_at end,
    calls_ok = d.calls_ok + p_ok,
    calls_err = d.calls_err + p_err,
    last_latency_ms = coalesce(p_latency, d.last_latency_ms),
    updated_at = now()
$$;
revoke execute on function public.record_source_calls(text, integer, integer, integer, text) from public, anon, authenticated;

-- Retention: snapshots older than 3 days, untracked tokens unseen for 7 days
create or replace function public.prune_market_data()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s bigint; t bigint;
begin
  delete from public.market_snapshots where ts < now() - interval '3 days';
  get diagnostics s = row_count;
  delete from public.tokens where not tracked and last_seen < now() - interval '7 days';
  get diagnostics t = row_count;
  return jsonb_build_object('snapshots', s, 'tokens', t);
end $$;
revoke execute on function public.prune_market_data() from public, anon, authenticated;
