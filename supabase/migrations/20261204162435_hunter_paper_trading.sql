-- Stage 4: Hunter, Risk Guardian and paper trading

alter table public.settings add column paper_capital_usd numeric not null default 1000 check (paper_capital_usd >= 100 and paper_capital_usd <= 1000000);

alter table public.positions
  add column cost_basis_usd numeric(38,12),
  add column entry_score numeric,
  add column entry_liquidity_usd double precision,
  add column stop_distance real,
  add column last_value_usd double precision,
  add column peak_value_usd double precision,
  add column trough_value_usd double precision,
  add column peak_volume_m5 double precision,
  add column sells_dominant_count integer not null default 0,
  add column partials integer not null default 0,
  add column last_check_at timestamptz,
  add column entry_risk_level text,
  add column exit_detail jsonb;

alter table public.opportunities
  add column analysis_ms integer,
  add column ai jsonb,
  add column size_usd numeric,
  add column round_trip_cost real;

alter table public.orders add column reason text;

create index positions_mode_status_idx on public.positions (mode, status);

-- Owner turns the bot on; the worker decides if the current mode is allowed.
create or replace function public.request_start_bot()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); cmd uuid;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  insert into public.commands (user_id, type) values (uid, 'START_BOT') returning id into cmd;
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'bot.start_requested', jsonb_build_object('command_id', cmd));
  return jsonb_build_object('command_id', cmd);
end $$;
revoke execute on function public.request_start_bot() from public, anon;
grant execute on function public.request_start_bot() to authenticated;

-- Risk limits: validated, audited, owner with 2FA only. Never touched by the engine or the AI.
create or replace function public.update_risk_limits(p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); before jsonb;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  select to_jsonb(s) - 'ui_prefs' into before from public.settings s where user_id = uid;
  update public.settings set
    max_exposure_pct = coalesce((p->>'max_exposure_pct')::numeric, max_exposure_pct),
    position_size_pct = coalesce((p->>'position_size_pct')::numeric, position_size_pct),
    max_per_trade_usd = coalesce((p->>'max_per_trade_usd')::numeric, max_per_trade_usd),
    max_loss_per_trade_usd = coalesce((p->>'max_loss_per_trade_usd')::numeric, max_loss_per_trade_usd),
    max_daily_loss_usd = coalesce((p->>'max_daily_loss_usd')::numeric, max_daily_loss_usd),
    max_drawdown_pct = coalesce((p->>'max_drawdown_pct')::numeric, max_drawdown_pct),
    max_open_positions = coalesce((p->>'max_open_positions')::int, max_open_positions),
    max_slippage_bps = coalesce((p->>'max_slippage_bps')::int, max_slippage_bps),
    min_operational_capital_usd = coalesce((p->>'min_operational_capital_usd')::numeric, min_operational_capital_usd),
    paper_capital_usd = coalesce((p->>'paper_capital_usd')::numeric, paper_capital_usd),
    updated_at = now()
  where user_id = uid;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'risk.limits_updated', jsonb_build_object('before', before, 'requested', p));
end $$;
revoke execute on function public.update_risk_limits(jsonb) from public, anon;
grant execute on function public.update_risk_limits(jsonb) to authenticated;
