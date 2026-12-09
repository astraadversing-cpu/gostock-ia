-- Anti-travamento (incidente 2026-12-09): pump_live_setups estourava o tempo em loop e derrubava o
-- banco (Supabase Unhealthy, heartbeat congelado). Esta migration:
--   1) reescreve pump_live_setups em uma única passada sobre os snapshots dos últimos 33 min
--      (antes: 3 subconsultas laterais por moeda monitorada), com statement_timeout próprio de 15s
--      para falhar rápido em vez de pendurar o banco;
--   2) adiciona índices das consultas quentes do motor (posições/ordens/candidatos por mint/status);
--   3) torna a limpeza de dados antigos em lotes pequenos (a retenção não muda: snapshots 3 dias,
--      tokens não monitorados 7 dias; nada financeiro é apagado).

create or replace function public.pump_live_setups()
returns jsonb language sql stable security definer set search_path = '' set statement_timeout = '15s' as $$
  with tracked as (
    select t.*
    from public.tokens t
    where t.tracked and t.snapshot_at > now() - interval '3 min' and t.price_usd > 0
  ),
  hist as (
    select
      s.mint,
      max(s.price_usd) filter (where s.ts >= now() - interval '30 min') as hi30,
      (array_agg(s.price_usd order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))))
        filter (where s.ts between now() - interval '33 min' and now() - interval '27 min'))[1] as p30,
      (array_agg(s.liquidity_usd order by abs(extract(epoch from (s.ts - (now() - interval '30 min')))))
        filter (where s.ts between now() - interval '33 min' and now() - interval '27 min'))[1] as l30
    from public.market_snapshots s
    join tracked t on t.mint = s.mint
    where s.ts >= now() - interval '33 min'
    group by s.mint
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'mint', t.mint, 'symbol', t.symbol, 'name', t.name, 'dex_id', t.dex_id, 'pair_created_at', t.pair_created_at,
    'p', t.price_usd, 'l', t.liquidity_usd, 'bu', t.buys_m5, 'se', t.sells_m5, 'vol_m5', t.volume_m5,
    'change_m5', t.change_m5, 'change_h1', t.change_h1, 'mcap', coalesce(t.market_cap_usd, t.fdv_usd),
    'risk_level', t.risk_level, 'risk_flags', t.risk_flags,
    'p30', h.p30, 'l30', h.l30, 'hi30', h.hi30)), '[]'::jsonb)
  from tracked t
  left join hist h on h.mint = t.mint;
$$;
revoke execute on function public.pump_live_setups() from public, anon, authenticated;

-- Índices das consultas quentes do motor.
create index if not exists tokens_tracked_snapshot_idx
  on public.tokens (snapshot_at desc) where tracked;
create index if not exists market_snapshots_mint_ts_cover_idx
  on public.market_snapshots (mint, ts desc) include (price_usd, liquidity_usd);
create index if not exists pump_positions_mint_status_idx
  on public.pump_positions (mint, status);
create index if not exists pump_orders_side_status_created_idx
  on public.pump_orders (side, status, created_at desc);
create index if not exists pump_candidates_mint_created_idx
  on public.pump_candidates (mint, created_at desc);
create index if not exists opportunities_mint_created_idx
  on public.opportunities (mint, created_at desc);

-- Limpeza em lotes: mesmo critério de retenção, sem um DELETE gigante segurando o banco.
create or replace function public.prune_market_data()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '60s' as $$
declare s bigint := 0; t bigint := 0; n bigint;
begin
  loop
    delete from public.market_snapshots
    where id in (select id from public.market_snapshots where ts < now() - interval '3 days' limit 5000);
    get diagnostics n = row_count;
    s := s + n;
    exit when n < 5000;
  end loop;
  loop
    delete from public.tokens
    where mint in (select mint from public.tokens where not tracked and last_seen < now() - interval '7 days' limit 1000);
    get diagnostics n = row_count;
    t := t + n;
    exit when n < 1000;
  end loop;
  return jsonb_build_object('snapshots', s, 'tokens', t);
end $$;
revoke execute on function public.prune_market_data() from public, anon, authenticated;
