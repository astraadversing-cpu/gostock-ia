-- Owner request (dez/2026): one "Sacar rendimento" for BOTH wallets (tela inicial + Sala Pump), counting the
-- SUM of the two results: a loss in one room is discounted from the profit of the other before anything is
-- withdrawn. The separate Sala Pump withdrawal is removed from the app. Deposited capital is never touched.

alter table public.pump_withdrawals add column if not exists kind text not null default 'principal'
  check (kind in ('principal', 'yield'));

-- Sala Pump realized result, net of every cost: closed positions (buy/sell fees, account rent returned,
-- write-offs included) − network fees of failed orders − USDC lost in failed buys. SOL→USDC conversions excluded.
create or replace function public.pump_yield_calc(p_user uuid)
returns table (earned numeric, withdrawn numeric, free_usdc numeric)
language sql stable security definer set search_path = '' as $$
  with closed as (
    select coalesce(sum(realized_pnl_usd), 0) as v from public.pump_positions where user_id = p_user and status = 'closed'
  ),
  failed as (
    select coalesce(sum(fee_usd), 0) as v from public.pump_orders where user_id = p_user and status = 'failed' and side <> 'convert'
  ),
  lost as (
    select coalesce(sum(amount), 0) as v from public.pump_ledger_entries where user_id = p_user and account = 'fees' and asset = 'USDC'
  ),
  w as (
    select coalesce(sum(amount), 0) as v from public.pump_withdrawals where user_id = p_user and kind = 'yield' and status not in ('failed', 'cancelled')
  ),
  a as (
    select coalesce(sum(amount), 0) as v from public.pump_ledger_entries where user_id = p_user and account = 'available' and asset = 'USDC'
  )
  select round(closed.v - failed.v - lost.v, 6), round(w.v, 6), round(a.v, 6) from closed, failed, lost, w, a;
$$;
revoke execute on function public.pump_yield_calc(uuid) from public, anon, authenticated;

-- Both rooms together. Withdrawable = the SUM of what is left of each room's result, limited by the free USDC
-- of the room(s) that actually hold that profit (a room in loss gives nothing; its loss reduces the total).
create or replace function public.yield_both_calc(p_user uuid)
returns table (main_earned numeric, main_withdrawn numeric, pump_earned numeric, pump_withdrawn numeric,
               total_left numeric, take_pump numeric, take_main numeric, withdrawable numeric)
language plpgsql stable security definer set search_path = '' as $$
declare m record; p record; main_free numeric; pump_left numeric; main_left numeric; cap_pump numeric; cap_main numeric; total numeric; w numeric;
begin
  select * into m from public.yield_calc(p_user);
  select * into p from public.pump_yield_calc(p_user);
  -- main free USDC: wallet + interest vault − withdrawals still waiting for the vault
  select u.free + u.earning - coalesce((select sum(amount) from public.withdrawals where user_id = p_user and status = 'requested' and asset = 'USDC'), 0)
    into main_free from public.usdc_free_and_earning(p_user) u;
  main_left := m.earned - m.withdrawn;
  pump_left := p.earned - p.withdrawn;
  total := main_left + pump_left;
  cap_pump := greatest(0, least(pump_left, p.free_usdc));
  cap_main := greatest(0, least(main_left, main_free));
  w := greatest(0, least(total, cap_pump + cap_main));
  return query select round(m.earned, 6), round(m.withdrawn, 6), round(p.earned, 6), round(p.withdrawn, 6), round(total, 6),
    round(least(w, cap_pump), 6), round(w - least(w, cap_pump), 6), floor(w * 100) / 100;
end $$;
revoke execute on function public.yield_both_calc(uuid) from public, anon, authenticated;

create or replace function public.get_yield_all()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r record;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  select * into r from public.yield_both_calc(uid);
  return jsonb_build_object('main_earned', r.main_earned, 'main_withdrawn', r.main_withdrawn, 'pump_earned', r.pump_earned,
    'pump_withdrawn', r.pump_withdrawn, 'total_left', r.total_left, 'withdrawable', r.withdrawable);
end $$;

-- One request, two transfers when needed: the Sala Pump part first (from its wallet), the rest from the main wallet.
create or replace function public.request_yield_withdrawal_all(p_amount numeric)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; r record; amt numeric; from_pump numeric; from_main numeric; pid uuid; mid uuid; avail numeric;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  perform pg_advisory_xact_lock(hashtext('yield:' || uid::text));
  perform pg_advisory_xact_lock(hashtext('withdraw:' || uid::text));
  perform pg_advisory_xact_lock(hashtext('pump-withdraw:' || uid::text));
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (carencia de 24 h apos cadastrar)'; end if;
  amt := floor(p_amount * 100) / 100;
  select * into r from public.yield_both_calc(uid);
  if amt <= 0 or amt > r.withdrawable then
    raise exception 'rendimento disponivel insuficiente (disponivel: %)', r.withdrawable;
  end if;
  from_pump := least(amt, r.take_pump);
  from_main := round(amt - from_pump, 6);

  if from_pump > 0 then
    insert into public.pump_withdrawals (user_id, asset, amount, destination, status, kind)
    values (uid, 'USDC', from_pump, dest, 'reserved', 'yield') returning id into pid;
    perform public.post_pump_ledger(uid,
      jsonb_build_array(
        jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -from_pump),
        jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', from_pump)),
      'withdrawal', pid::text, 'saque de rendimento (2 salas)');
  end if;

  if from_main > 0 then
    select u.free - coalesce((select sum(amount) from public.withdrawals where user_id = uid and status = 'requested' and asset = 'USDC'), 0)
      into avail from public.usdc_free_and_earning(uid) u;
    if from_main <= avail then
      insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
      values (uid, 'USDC', from_main, dest, 'reserved', 'yield') returning id into mid;
      perform public.post_ledger(uid,
        jsonb_build_array(
          jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -from_main),
          jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', from_main)),
        'withdrawal', mid::text, 'saque de rendimento (2 salas)');
    else
      -- the engine frees the missing part from the interest vault first, then sends it
      insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
      values (uid, 'USDC', from_main, dest, 'requested', 'yield') returning id into mid;
    end if;
  end if;

  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.yield_withdrawal_all_requested', jsonb_build_object('amount', amt, 'from_pump', from_pump, 'from_main', from_main,
    'pump_withdrawal', pid, 'main_withdrawal', mid, 'destination', dest, 'total_left_before', r.total_left));
  return jsonb_build_object('amount', amt, 'from_pump', from_pump, 'from_main', from_main);
end $$;

revoke execute on function public.get_yield_all() from public, anon;
revoke execute on function public.request_yield_withdrawal_all(numeric) from public, anon;
grant execute on function public.get_yield_all() to authenticated;
grant execute on function public.request_yield_withdrawal_all(numeric) to authenticated;

-- Only the combined withdrawal is offered now (owner request): the per-room yield withdrawal and the separate
-- Sala Pump withdrawal stop being callable from the app. (The main wallet's principal withdrawal stays.)
revoke execute on function public.request_yield_withdrawal(numeric) from authenticated;
revoke execute on function public.request_pump_withdrawal(text, numeric) from authenticated;
