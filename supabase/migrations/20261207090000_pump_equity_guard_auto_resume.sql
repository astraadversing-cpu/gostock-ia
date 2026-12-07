create or replace function public.pump_equity_guard_complete(
  p_equity_usd numeric,
  p_usd_brl numeric
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v public.pump_equity_guard%rowtype;
begin
  if p_equity_usd is null or p_equity_usd < 0 or p_usd_brl is null or p_usd_brl <= 0 then
    raise exception 'invalid Sala Pump equity inputs';
  end if;

  select * into v
  from public.pump_equity_guard
  where id = 1
  for update;

  if not found or v.liquidation_reason is null then
    raise exception 'no Sala Pump global liquidation is pending';
  end if;

  update public.pump_equity_guard
  set
    peak_equity_usd = case
      when v.liquidation_reason = 'drawdown' then p_equity_usd
      else greatest(v.peak_equity_usd, p_equity_usd)
    end,
    peak_equity_brl = case
      when v.liquidation_reason = 'drawdown' then p_equity_usd * p_usd_brl
      else greatest(coalesce(v.peak_equity_brl, v.peak_equity_usd * p_usd_brl), p_equity_usd * p_usd_brl)
    end,
    next_target_brl = case
      when v.liquidation_reason = 'milestone' then (floor((p_equity_usd * p_usd_brl) / 10) + 1) * 10
      else v.next_target_brl
    end,
    halted = false,
    liquidation_reason = null,
    liquidation_target_brl = null,
    updated_at = now()
  where id = 1;
end;
$$;

revoke all on function public.pump_equity_guard_complete(numeric, numeric) from public, anon, authenticated;
grant execute on function public.pump_equity_guard_complete(numeric, numeric) to service_role;