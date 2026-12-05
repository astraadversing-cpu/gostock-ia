-- Opções binárias: send part of the GoStock USDC to the owner's Deriv account (USDC on Solana, credited in ~1 min).
-- Reuses the withdrawal pipeline (reserve in the ledger → engine signs → settle on-chain) with its own destination kind.
-- Same protection as the withdrawal wallet: a newly registered Deriv address only receives after 24 h.

alter table public.wallets drop constraint if exists wallets_kind_check;
alter table public.wallets add constraint wallets_kind_check check (kind in ('trading', 'withdrawal', 'deriv'));

alter table public.withdrawals drop constraint if exists withdrawals_kind_check;
alter table public.withdrawals add constraint withdrawals_kind_check check (kind in ('principal', 'yield', 'deriv'));

create or replace function public.set_deriv_deposit_address(p_address text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); active timestamptz := now() + interval '24 hours';
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  p_address := btrim(coalesce(p_address, ''));
  if p_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then raise exception 'endereco Solana invalido'; end if;
  if exists (select 1 from public.wallets where kind = 'trading' and address = p_address) then
    raise exception 'esse e o endereco do proprio GoStock, nao o da Deriv';
  end if;
  update public.wallets set revoked_at = now() where user_id = uid and kind = 'deriv' and revoked_at is null;
  delete from public.wallets where user_id = uid and kind = 'deriv' and address = p_address;
  insert into public.wallets (user_id, chain, kind, address, label, active_from)
  values (uid, 'solana', 'deriv', p_address, 'Deriv (USDC · Solana)', active);
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'binary.deriv_address_set', jsonb_build_object('address', p_address, 'active_from', active));
  return jsonb_build_object('active_from', active);
end $$;

-- Minimum: R$ 65 at the engine's latest USD-BRL quote (and never below Deriv's 5 USDC minimum).
create or replace function public.deriv_send_minimum()
returns numeric language sql stable security definer set search_path = '' as $$
  select case when r is null or r <= 0 then null else greatest(5, ceil(65 / r * 100) / 100) end
  from (select (info -> 'fx' ->> 'usd_brl')::numeric as r from public.worker_heartbeats order by last_seen desc limit 1) q;
$$;

create or replace function public.request_deriv_deposit(p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; avail numeric; wid uuid; minimum numeric;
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
  select coalesce(sum(amount), 0) into avail from public.ledger_entries where user_id = uid and account = 'available' and asset = 'USDC';
  if p_amount > avail then raise exception 'USDC livre insuficiente (disponivel: %)', round(avail, 2); end if;
  insert into public.withdrawals (user_id, asset, amount, destination, status, kind)
  values (uid, 'USDC', p_amount, dest, 'reserved', 'deriv') returning id into wid;
  perform public.post_ledger(uid,
    jsonb_build_array(
      jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -p_amount),
      jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', p_amount)),
    'withdrawal', wid::text, 'envio para a Deriv solicitado');
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'binary.deriv_deposit_requested', jsonb_build_object('id', wid, 'amount', p_amount, 'destination', dest));
  return wid;
end $$;

revoke execute on function public.set_deriv_deposit_address(text) from public, anon;
revoke execute on function public.request_deriv_deposit(numeric) from public, anon;
revoke execute on function public.deriv_send_minimum() from public, anon;
grant execute on function public.set_deriv_deposit_address(text) to authenticated;
grant execute on function public.request_deriv_deposit(numeric) to authenticated;
grant execute on function public.deriv_send_minimum() to authenticated;
