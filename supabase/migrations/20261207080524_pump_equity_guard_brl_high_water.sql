alter table public.pump_equity_guard
  add column if not exists peak_equity_brl numeric;

drop function if exists public.pump_equity_guard_update(uuid, numeric, numeric);

create function public.pump_equity_guard_update(
  p_user uuid,
  p_equity_usd numeric,
  p_usd_brl numeric
)
returns table (
  peak_equity_usd numeric,
  peak_equity_brl numeric,
  next_target_brl numeric,
  liquidation_reason text,
  liquidation_target_brl numeric,
  halted boolean
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v public.pump_equity_guard%rowtype;
  v_equity_brl numeric;
begin
  if p_user is null or p_equity_usd is null or p_equity_usd < 0 or p_usd_brl is null or p_usd_brl <= 0 then
    raise exception 'invalid Sala Pump equity inputs';
  end if;

  v_equity_brl := p_equity_usd * p_usd_brl;
  insert into public.pump_equity_guard as current_guard
    (id, user_id, peak_equity_usd, peak_equity_brl, next_target_brl)
  values
    (1, p_user, p_equity_usd, v_equity_brl, (floor(v_equity_brl / 10) + 1) * 10)
  on conflict (id) do update
    set peak_equity_usd = greatest(current_guard.peak_equity_usd, excluded.peak_equity_usd),
        peak_equity_brl = greatest(
          coalesce(current_guard.peak_equity_brl, current_guard.peak_equity_usd * p_usd_brl),
          excluded.peak_equity_brl
        ),
        updated_at = now();

  select * into v from public.pump_equity_guard where id = 1 for update;
  if v.user_id <> p_user then
    raise exception 'Sala Pump equity guard owner mismatch';
  end if;

  if v.liquidation_reason is null and not v.halted then
    if v_equity_brl <= coalesce(v.peak_equity_brl, v.peak_equity_usd * p_usd_brl) * 0.8 then
      update public.pump_equity_guard
        set liquidation_reason = 'drawdown', liquidation_target_brl = null, updated_at = now()
        where id = 1;
    elsif v_equity_brl >= v.next_target_brl then
      update public.pump_equity_guard
        set liquidation_reason = 'milestone', liquidation_target_brl = v.next_target_brl, updated_at = now()
        where id = 1;
    end if;
  end if;

  return query
    select g.peak_equity_usd, g.peak_equity_brl, g.next_target_brl,
           g.liquidation_reason, g.liquidation_target_brl, g.halted
    from public.pump_equity_guard g where g.id = 1;
end;
$$;

revoke all on function public.pump_equity_guard_update(uuid, numeric, numeric) from public, anon, authenticated;
grant execute on function public.pump_equity_guard_update(uuid, numeric, numeric) to service_role;
