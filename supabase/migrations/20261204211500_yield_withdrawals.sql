-- Yield withdrawals: withdraw only realized trading profit, keeping the deposited capital working.
--
-- Rendimento líquido = realized P&L of real (non-paper) token trades, net of every cost:
--   + realized_pnl_usd of finalized sells (already net of the sell's network fee)
--   - fee_usd of finalized buys and of failed orders (network fees paid in SOL)
--   - USDC lost in failed buys (ledger account 'fees', asset USDC)
-- SOL⇄USDC conversions are not trades and are excluded. Unrealized gains in open positions never count.
-- Sacável = rendimento líquido - yield already withdrawn, capped by free USDC (money inside positions is not available).

alter table public.withdrawals
  add column if not exists kind text not null default 'principal' check (kind in ('principal', 'yield'));

create or replace function public.yield_calc(p_user uuid)
returns table (earned numeric, withdrawn numeric, free_usdc numeric, withdrawable numeric)
language sql stable security definer set search_path = '' as $$
  with o as (
    select coalesce(sum(
      case when side = 'sell' and status = 'finalized' then coalesce(realized_pnl_usd, 0)::numeric
           else -coalesce(fee_usd, 0)::numeric end), 0) as v
    from public.orders
    where user_id = p_user
      and mode <> 'paper'
      and status in ('finalized', 'failed')
      and mint not in ('So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
  ),
  lost as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'fees' and asset = 'USDC'
  ),
  w as (
    select coalesce(sum(amount), 0) as v from public.withdrawals
    where user_id = p_user and kind = 'yield' and status not in ('failed', 'cancelled')
  ),
  a as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'available' and asset = 'USDC'
  )
  select round(o.v - lost.v, 6),
         round(w.v, 6),
         round(a.v, 6),
         round(greatest(0, least(o.v - lost.v - w.v, a.v)), 2)
  from o, lost, w, a;
$$;
revoke execute on function public.yield_calc(uuid) from public, anon, authenticated;

create or replace function public.get_yield()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r record;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  select * into r from public.yield_calc(uid);
  return jsonb_build_object('earned', r.earned, 'withdrawn', r.withdrawn, 'free_usdc', r.free_usdc, 'withdrawable', r.withdrawable);
end $$;

create or replace function public.request_yield_withdrawal(p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; r record; wid uuid;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  -- One yield request at a time per user, so two clicks can't both pass the limit.
  perform pg_advisory_xact_lock(hashtext('yield:' || uid::text));
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (carencia de 24 h apos cadastrar)'; end if;
  select * into r from public.yield_calc(uid);
  if p_amount > r.withdrawable then
    raise exception 'rendimento disponivel insuficiente (disponivel: %)', r.withdrawable;
  end if;
  insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
  values (uid, 'USDC', p_amount, dest, 'reserved', 'yield') returning id into wid;
  perform public.post_ledger(uid,
    jsonb_build_array(
      jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -p_amount),
      jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', p_amount)),
    'withdrawal', wid::text, 'saque de rendimento solicitado');
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.yield_withdrawal_requested', jsonb_build_object('id', wid, 'amount', p_amount, 'destination', dest, 'earned', r.earned, 'withdrawn_before', r.withdrawn));
  return wid;
end $$;

revoke execute on function public.get_yield() from public, anon;
revoke execute on function public.request_yield_withdrawal(numeric) from public, anon;
grant execute on function public.get_yield() to authenticated;
grant execute on function public.request_yield_withdrawal(numeric) to authenticated;
