-- Sala Pump v2 (dez/2026): o dono não quer moedas recém-lançadas. O robô só entra em moedas cujo pool já
-- está crescendo forte e só quando o ESTUDO do histórico (snapshots de 1 min) mostra boa probabilidade de a
-- alta render US$ 3 antes do stop. Estas funções fazem o estudo e entregam os números ao vivo ao motor.
-- Ambas rodam só com a service role (motor); o app lê o resultado em pump_study.

-- Grupos (iguais a classifyPumpSetup no core):
--   A: pool +30% e preço +20% em 30 min · B: pool +15% e preço +10% em 30 min
--   ambos: preço até 8% abaixo da máxima de 30 min, compras >= vendas em 5 min, pool >= US$ 30 mil, preço 30 min <= +300%
--   Z: o resto (linha de base para comparação; o robô nunca opera)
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
      max(a.p) over (partition by a.mint order by a.m range between interval '30 min' preceding and current row) hi30
    from ps_b a join ps_b c on c.mint = a.mint and c.m = a.m - interval '30 min'
  )
  select f.*,
    case
      when not (l >= 30000 and p >= hi30 * 0.92 and coalesce(bu, 0) >= coalesce(se, 0) and p / p30 - 1 <= 3) then 'Z'
      when l / l30 - 1 >= 0.30 and p / p30 - 1 >= 0.20 then 'A'
      when l / l30 - 1 >= 0.15 and p / p30 - 1 >= 0.10 then 'B'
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
revoke execute on function public.pump_live_setups() from public, anon, authenticated;

-- Latest study, for the app (one row).
create table public.pump_study (
  id int primary key default 1 check (id = 1),
  at timestamptz not null default now(),
  result jsonb not null
);
alter table public.pump_study enable row level security;
create policy pump_study_select on public.pump_study for select to authenticated using ((select public.is_aal2()));
revoke all on public.pump_study from anon;
revoke insert, update, delete, truncate, references, trigger on public.pump_study from authenticated;
