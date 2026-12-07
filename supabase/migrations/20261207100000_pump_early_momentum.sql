-- Early momentum study: Group C is measured independently from the 72h, 1-minute history.
-- Live setup RPC also exposes 1m/5m reference prices and liquidity for the engine.
create or replace function public.pump_study_stats(p_hours int default 72, p_stop numeric default 0.20, p_horizon_min int default 90)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '150s' as $$
declare res jsonb;
begin
  drop table if exists pg_temp.ps_b, pg_temp.ps_s;
  create temp table ps_b as
    select distinct on (mint, date_trunc('minute', ts)) mint, date_trunc('minute', ts) m, price_usd p, liquidity_usd l, buys_m5 bu, sells_m5 se
    from public.market_snapshots
    where price_usd > 0 and liquidity_usd > 0 and ts > now() - make_interval(hours => p_hours)
    order by mint, date_trunc('minute', ts), ts;
  create index on ps_b (mint, m);
  analyze ps_b;

  create temp table ps_s as
  with f as (
    select a.mint, a.m, a.p, a.l, a.bu, a.se, c.p p30, c.l l30,
      (select d.p from ps_b d where d.mint=a.mint and d.m=a.m-interval '1 min') p1,
      (select d.p from ps_b d where d.mint=a.mint and d.m=a.m-interval '5 min') p5,
      (select d.l from ps_b d where d.mint=a.mint and d.m=a.m-interval '5 min') l5,
      max(a.p) over (partition by a.mint order by a.m range between interval '30 min' preceding and current row) hi30,
      max(a.p) over (partition by a.mint order by a.m range between interval '5 min' preceding and current row) hi5
    from ps_b a join ps_b c on c.mint = a.mint and c.m = a.m - interval '30 min'
  )
  select f.*,
    case
      when not (l >= 30000 and p >= hi30 * 0.92 and coalesce(bu, 0) >= coalesce(se, 0) and p / p30 - 1 <= 3) then 'Z'
      when l / l30 - 1 >= 0.30 and p / p30 - 1 >= 0.20 then 'A'
      when l / l30 - 1 >= 0.15 and p / p30 - 1 >= 0.10 then 'B'
      when l / l30 - 1 >= 0.03 and p / p30 - 1 >= 0.03
        and l / l5 - 1 >= 0.02 and p / p5 - 1 >= 0.03
        and p >= hi5 * 0.97 and p / p5 - 1 <= 0.25 and p / p1 - 1 >= 0.002 then 'C'
      else 'Z' end grp
  from f
  where f.l >= 30000
    and extract(minute from f.m)::int % 3 = 0
    and f.m < (select max(m) from ps_b) - make_interval(mins => p_horizon_min);

  with outc as (
    select s.grp, s.mint, x.maxret, (st.tstop is not null) stopped
    from ps_s s
    cross join lateral (
      select min(g.m) filter (where g.p <= s.p * (1 - p_stop)) tstop from ps_b g
      where g.mint = s.mint and g.m > s.m and g.m <= s.m + make_interval(mins => p_horizon_min)
    ) st
    cross join lateral (
      select coalesce(max(g.p) / s.p - 1, 0) maxret from ps_b g
      where g.mint = s.mint and g.m > s.m and g.m <= s.m + make_interval(mins => p_horizon_min)
        and (st.tstop is null or g.m < st.tstop)
    ) x
  ),
  grid as (select unnest(array[0.05, 0.075, 0.10, 0.125, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50]::numeric[]) r),
  per as (
    select o.grp, g.r,
      avg((o.maxret >= g.r)::int) hit,
      avg((o.stopped and o.maxret < g.r)::int) stop_first
    from outc o cross join grid g group by o.grp, g.r
  ),
  cnt as (select grp, count(*) n, count(distinct mint) mints from outc group by grp)
  select jsonb_build_object(
    'at', now(), 'hours', p_hours, 'stop', p_stop, 'horizon_min', p_horizon_min,
    'groups', coalesce(jsonb_agg(jsonb_build_object(
      'group', c.grp, 'n', c.n, 'mints', c.mints,
      'r', (select jsonb_agg(round(r, 3) order by r) from per where per.grp = c.grp),
      'hit', (select jsonb_agg(round(hit, 4) order by r) from per where per.grp = c.grp),
      'stop_first', (select jsonb_agg(round(stop_first, 4) order by r) from per where per.grp = c.grp)
    ) order by c.grp), '[]'::jsonb))
  into res from cnt c;
  drop table if exists pg_temp.ps_b, pg_temp.ps_s;
  return res;
end $$;
revoke execute on function public.pump_study_stats(int, numeric, int) from public, anon, authenticated;

-- Live numbers of every monitored token with a fresh snapshot: now vs 30 min ago, and the 30-min high.
create or replace function public.pump_live_setups()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'mint', t.mint, 'symbol', t.symbol, 'name', t.name, 'dex_id', t.dex_id, 'pair_created_at', t.pair_created_at,
    'p', t.price_usd, 'l', t.liquidity_usd, 'bu', t.buys_m5, 'se', t.sells_m5, 'vol_m5', t.volume_m5,
    'change_m5', t.change_m5, 'change_h1', t.change_h1, 'mcap', coalesce(t.market_cap_usd, t.fdv_usd),
    'risk_level', t.risk_level, 'risk_flags', t.risk_flags,
    'p30', h.p30, 'l30', h.l30, 'hi30', h.hi30)), '[]'::jsonb)
  from public.tokens t
  cross join lateral (
    select
      (select s.price_usd from public.market_snapshots s where s.mint = t.mint and s.ts between now() - interval '33 min' and now() - interval '27 min' order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))) limit 1) p30,
      (select s.liquidity_usd from public.market_snapshots s where s.mint = t.mint and s.ts between now() - interval '33 min' and now() - interval '27 min' order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))) limit 1) l30,
      (select max(s.price_usd) from public.market_snapshots s where s.mint = t.mint and s.ts >= now() - interval '30 min') hi30
  ) h
  where t.tracked and t.snapshot_at > now() - interval '3 min' and t.price_usd > 0;
$$;

create or replace function public.pump_live_setups()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'mint', t.mint, 'symbol', t.symbol, 'name', t.name, 'dex_id', t.dex_id, 'pair_created_at', t.pair_created_at,
    'p', t.price_usd, 'l', t.liquidity_usd, 'bu', t.buys_m5, 'se', t.sells_m5, 'vol_m5', t.volume_m5,
    'change_m5', t.change_m5, 'change_h1', t.change_h1, 'mcap', coalesce(t.market_cap_usd, t.fdv_usd),
    'risk_level', t.risk_level, 'risk_flags', t.risk_flags,
    'p30', h.p30, 'l30', h.l30, 'hi30', h.hi30,
    'p1', h.p1, 'p5', h.p5, 'l1', h.l1, 'l5', h.l5, 'hi5', h.hi5)), '[]'::jsonb)
  from public.tokens t
  cross join lateral (
    select
      (select s.price_usd from public.market_snapshots s where s.mint = t.mint and s.ts between now() - interval '33 min' and now() - interval '27 min' order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))) limit 1) p30,
      (select s.liquidity_usd from public.market_snapshots s where s.mint = t.mint and s.ts between now() - interval '33 min' and now() - interval '27 min' order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))) limit 1) l30,
      (select max(s.price_usd) from public.market_snapshots s where s.mint = t.mint and s.ts >= now() - interval '30 min') hi30,
      (select s.price_usd from public.market_snapshots s where s.mint=t.mint and s.ts between now()-interval '90 seconds' and now()-interval '30 seconds' order by abs(extract(epoch from (s.ts-(now()-interval '1 min')))) limit 1) p1,
      (select s.price_usd from public.market_snapshots s where s.mint=t.mint and s.ts between now()-interval '6 min' and now()-interval '4 min' order by abs(extract(epoch from (s.ts-(now()-interval '5 min')))) limit 1) p5,
      (select s.liquidity_usd from public.market_snapshots s where s.mint=t.mint and s.ts between now()-interval '90 seconds' and now()-interval '30 seconds' order by abs(extract(epoch from (s.ts-(now()-interval '1 min')))) limit 1) l1,
      (select s.liquidity_usd from public.market_snapshots s where s.mint=t.mint and s.ts between now()-interval '6 min' and now()-interval '4 min' order by abs(extract(epoch from (s.ts-(now()-interval '5 min')))) limit 1) l5,
      (select max(s.price_usd) from public.market_snapshots s where s.mint=t.mint and s.ts>=now()-interval '5 min') hi5
  ) h
  where t.tracked and t.snapshot_at > now() - interval '3 min' and t.price_usd > 0;
$$;
