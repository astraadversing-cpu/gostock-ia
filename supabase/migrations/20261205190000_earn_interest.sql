-- Rendimento do saldo parado (Jupiter Lend): USDC in the vault counts as the owner's free money.
-- Withdrawals and sends to Deriv bigger than the free USDC are accepted as "requested": the engine pulls the
-- needed part out of the vault, then reserves it in the ledger and sends it (status → reserved → submitted…).
-- Interest is part of "rendimento" (it can be withdrawn with "Sacar rendimento").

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
  rent as (
    select coalesce(sum(rent_refund_usd), 0) as v from public.positions
    where user_id = p_user and mode <> 'paper'
  ),
  lost as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'fees' and asset = 'USDC'
  ),
  interest as (
    select coalesce(-sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'interest' and asset = 'USDC'
  ),
  w as (
    select coalesce(sum(amount), 0) as v from public.withdrawals
    where user_id = p_user and kind = 'yield' and status not in ('failed', 'cancelled')
  ),
  a as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account in ('available', 'earn') and asset = 'USDC'
  )
  select round(o.v + rent.v + interest.v - lost.v, 6),
         round(w.v, 6),
         round(a.v, 6),
         round(greatest(0, least(o.v + rent.v + interest.v - lost.v - w.v, a.v)), 2)
  from o, rent, interest, lost, w, a;
$$;
revoke execute on function public.yield_calc(uuid) from public, anon, authenticated;

-- Free USDC now (in the wallet) and in the vault.
create or replace function public.usdc_free_and_earning(p_user uuid)
returns table (free numeric, earning numeric)
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(amount) filter (where account = 'available'), 0), coalesce(sum(amount) filter (where account = 'earn'), 0)
  from public.ledger_entries where user_id = p_user and asset = 'USDC';
$$;
revoke execute on function public.usdc_free_and_earning(uuid) from public, anon, authenticated;

create or replace function public.request_withdrawal(p_asset text, p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; avail numeric; v_earn numeric := 0; wid uuid; reserve numeric := 0;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_asset not in ('USDC','SOL') then raise exception 'ativo invalido'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  perform pg_advisory_xact_lock(hashtext('withdraw:' || uid::text));
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (carencia de 24 h apos cadastrar)'; end if;
  if p_asset = 'SOL' then
    reserve := 0.01; -- keeps SOL for the transfer fee
    select coalesce(sum(amount), 0) into avail from public.ledger_entries where user_id = uid and account = 'available' and asset = 'SOL';
  else
    select u.free, u.earning into avail, v_earn from public.usdc_free_and_earning(uid) u;
    avail := avail - coalesce((select sum(amount) from public.withdrawals where user_id = uid and status = 'requested' and asset = 'USDC'), 0);
  end if;
  if p_amount > avail + v_earn - reserve then raise exception 'saldo disponivel insuficiente (disponivel: %)', greatest(avail + v_earn - reserve, 0); end if;
  if p_amount <= avail - reserve then
    insert into public.withdrawals (user_id, asset, amount, destination, status)
    values (uid, p_asset, p_amount, dest, 'reserved') returning id into wid;
    perform public.post_ledger(uid,
      jsonb_build_array(
        jsonb_build_object('account','available','asset',p_asset,'amount',-p_amount),
        jsonb_build_object('account','withdrawing','asset',p_asset,'amount',p_amount)),
      'withdrawal', wid::text, 'saque solicitado');
  else
    -- Part of it is in the interest vault: the engine pulls it back first, then reserves and sends.
    insert into public.withdrawals (user_id, asset, amount, destination, status)
    values (uid, p_asset, p_amount, dest, 'requested') returning id into wid;
  end if;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.withdrawal_requested', jsonb_build_object('id', wid, 'asset', p_asset, 'amount', p_amount, 'destination', dest));
  return wid;
end $$;

create or replace function public.request_yield_withdrawal(p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; r record; wid uuid; avail numeric; v_earn numeric;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  perform pg_advisory_xact_lock(hashtext('yield:' || uid::text));
  perform pg_advisory_xact_lock(hashtext('withdraw:' || uid::text));
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (carencia de 24 h apos cadastrar)'; end if;
  select * into r from public.yield_calc(uid);
  if p_amount > r.withdrawable then
    raise exception 'rendimento disponivel insuficiente (disponivel: %)', r.withdrawable;
  end if;
  select u.free, u.earning into avail, v_earn from public.usdc_free_and_earning(uid) u;
  avail := avail - coalesce((select sum(amount) from public.withdrawals where user_id = uid and status = 'requested' and asset = 'USDC'), 0);
  if p_amount <= avail then
    insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
    values (uid, 'USDC', p_amount, dest, 'reserved', 'yield') returning id into wid;
    perform public.post_ledger(uid,
      jsonb_build_array(
        jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -p_amount),
        jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', p_amount)),
      'withdrawal', wid::text, 'saque de rendimento solicitado');
  else
    insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
    values (uid, 'USDC', p_amount, dest, 'requested', 'yield') returning id into wid;
  end if;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.yield_withdrawal_requested', jsonb_build_object('id', wid, 'amount', p_amount, 'destination', dest, 'earned', r.earned, 'withdrawn_before', r.withdrawn));
  return wid;
end $$;

create or replace function public.request_deriv_deposit(p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; avail numeric; v_earn numeric; wid uuid; minimum numeric;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  perform pg_advisory_xact_lock(hashtext('withdraw:' || uid::text));
  minimum := public.deriv_send_minimum();
  if minimum is null then raise exception 'cotacao do dolar indisponivel agora; tente em alguns minutos'; end if;
  if p_amount < minimum then raise exception 'minimo de R$ 65 (hoje % USDC)', minimum; end if;
  select address into dest from public.wallets
   where user_id = uid and kind = 'deriv' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'endereco da Deriv ainda nao liberado (24 h apos cadastrar)'; end if;
  select u.free, u.earning into avail, v_earn from public.usdc_free_and_earning(uid) u;
  avail := avail - coalesce((select sum(amount) from public.withdrawals where user_id = uid and status = 'requested' and asset = 'USDC'), 0);
  if p_amount > avail + v_earn then raise exception 'USDC insuficiente (livre + rendendo: %)', round(avail + v_earn, 2); end if;
  if p_amount <= avail then
    insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
    values (uid, 'USDC', p_amount, dest, 'reserved', 'deriv') returning id into wid;
    perform public.post_ledger(uid,
      jsonb_build_array(
        jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -p_amount),
        jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', p_amount)),
      'withdrawal', wid::text, 'envio para a Deriv solicitado');
  else
    -- Owner choice (dez/2026): sends to Deriv pull the missing part out of the interest vault automatically.
    insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
    values (uid, 'USDC', p_amount, dest, 'requested', 'deriv') returning id into wid;
  end if;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'binary.deriv_deposit_requested', jsonb_build_object('id', wid, 'amount', p_amount, 'destination', dest));
  return wid;
end $$;
