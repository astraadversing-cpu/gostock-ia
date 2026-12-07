-- Sala Pump only: persistent equity high-water mark, 20% drawdown guard and progressive BRL milestones.
create table if not exists public.pump_equity_guard (
  id smallint primary key default 1 check (id = 1),
  user_id uuid not null references auth.users(id) on delete cascade,
  peak_equity_usd numeric not null check (peak_equity_usd >= 0),
  next_target_brl numeric not null check (next_target_brl > 0),
  liquidation_reason text check (liquidation_reason in ('drawdown', 'milestone')),
  liquidation_target_brl numeric,
  halted boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.pump_equity_guard enable row level security;
revoke all on public.pump_equity_guard from anon, authenticated;
grant all on public.pump_equity_guard to service_role;

create or replace function public.pump_equity_guard_update(
  p_user uuid,
  p_equity_usd numeric,
  p_usd_brl numeric
)
returns table (
  peak_equity_usd numeric,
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
  insert into public.pump_equity_guard as current_guard (id, user_id, peak_equity_usd, next_target_brl)
  values (1, p_user, p_equity_usd, (floor(v_equity_brl / 10) + 1) * 10)
  on conflict (id) do update
    set peak_equity_usd = greatest(current_guard.peak_equity_usd, excluded.peak_equity_usd),
        updated_at = now();

  select * into v from public.pump_equity_guard where id = 1 for update;
  if v.user_id <> p_user then
    raise exception 'Sala Pump equity guard owner mismatch';
  end if;

  if v.liquidation_reason is null and not v.halted then
    if p_equity_usd <= v.peak_equity_usd * 0.8 then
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
    select g.peak_equity_usd, g.next_target_brl, g.liquidation_reason, g.liquidation_target_brl, g.halted
    from public.pump_equity_guard g where g.id = 1;
end;
$$;

create or replace function public.pump_equity_guard_complete(
  p_equity_usd numeric,
  p_usd_brl numeric
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if p_equity_usd is null or p_equity_usd < 0 or p_usd_brl is null or p_usd_brl <= 0 then
    raise exception 'invalid Sala Pump equity inputs';
  end if;

  update public.pump_equity_guard
  set
    next_target_brl = case
      when liquidation_reason = 'milestone' then (floor((p_equity_usd * p_usd_brl) / 10) + 1) * 10
      else next_target_brl
    end,
    halted = case when liquidation_reason = 'drawdown' then true else halted end,
    liquidation_reason = null,
    liquidation_target_brl = null,
    updated_at = now()
  where id = 1 and liquidation_reason is not null;
end;
$$;

revoke all on function public.pump_equity_guard_update(uuid, numeric, numeric) from public, anon, authenticated;
revoke all on function public.pump_equity_guard_complete(numeric, numeric) from public, anon, authenticated;
grant execute on function public.pump_equity_guard_update(uuid, numeric, numeric) to service_role;
grant execute on function public.pump_equity_guard_complete(numeric, numeric) to service_role;
