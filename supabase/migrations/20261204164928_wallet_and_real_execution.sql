-- Stages 5 and 6: custody, deposits, withdrawals, real execution with approval.

alter table public.commands drop constraint commands_type_check;
alter table public.commands add constraint commands_type_check
  check (type in ('STOP_BOT','START_BOT','SET_MODE','CLOSE_POSITION','CLOSE_ALL','APPROVE_ORDER','REJECT_ORDER'));

-- Encrypted trading-wallet secret. No policies: only the engine (service role) can read it.
create table public.wallet_secrets (
  wallet_id uuid primary key references public.wallets(id) on delete restrict,
  ciphertext text not null,
  iv text not null,
  tag text not null,
  key_fingerprint text not null,
  created_at timestamptz not null default now()
);
alter table public.wallet_secrets enable row level security;
revoke all on public.wallet_secrets from anon, authenticated;

alter table public.wallets
  add column revoked_at timestamptz,
  add column sol_balance numeric,
  add column usdc_balance numeric,
  add column balance_checked_at timestamptz,
  add column sync_cursor text,
  add column reconciled_ok boolean,
  add column reconcile_detail jsonb;

alter table public.orders
  add column approval_expires_at timestamptz,
  add column quote jsonb,
  add column fee_sol numeric,
  add column attempts integer not null default 0;

alter table public.deposits drop constraint deposits_signature_key;
alter table public.deposits add constraint deposits_signature_asset_key unique (signature, asset);

create or replace function public.set_withdrawal_wallet(p_address text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); active timestamptz := now() + interval '24 hours';
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then raise exception 'endereco Solana invalido'; end if;
  if exists (select 1 from public.wallets where kind = 'trading' and address = p_address) then
    raise exception 'o destino nao pode ser a propria carteira do bot';
  end if;
  update public.wallets set revoked_at = now() where user_id = uid and kind = 'withdrawal' and revoked_at is null;
  delete from public.wallets where user_id = uid and kind = 'withdrawal' and address = p_address;
  insert into public.wallets (user_id, chain, kind, address, label, active_from)
  values (uid, 'solana', 'withdrawal', p_address, 'Carteira de saque', active);
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.withdrawal_destination_set', jsonb_build_object('address', p_address, 'active_from', active));
  return jsonb_build_object('active_from', active);
end $$;

create or replace function public.request_withdrawal(p_asset text, p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; avail numeric; wid uuid; reserve numeric := 0;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_asset not in ('USDC','SOL') then raise exception 'ativo invalido'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (carencia de 24 h apos cadastrar)'; end if;
  if p_asset = 'SOL' then reserve := 0.01; end if;
  select coalesce(sum(amount), 0) into avail from public.ledger_entries where user_id = uid and account = 'available' and asset = p_asset;
  if p_amount > avail - reserve then raise exception 'saldo disponivel insuficiente (disponivel: %)', greatest(avail - reserve, 0); end if;
  insert into public.withdrawals (user_id, asset, amount, destination, status)
  values (uid, p_asset, p_amount, dest, 'reserved') returning id into wid;
  perform public.post_ledger(uid,
    jsonb_build_array(
      jsonb_build_object('account','available','asset',p_asset,'amount',-p_amount),
      jsonb_build_object('account','withdrawing','asset',p_asset,'amount',p_amount)),
    'withdrawal', wid::text, 'saque solicitado');
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.withdrawal_requested', jsonb_build_object('id', wid, 'asset', p_asset, 'amount', p_amount, 'destination', dest));
  return wid;
end $$;

create or replace function public.decide_order(p_order uuid, p_approve boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if not exists (select 1 from public.orders where id = p_order and user_id = uid and status = 'awaiting_approval' and approval_expires_at > now()) then
    raise exception 'ordem nao esta aguardando aprovacao ou ja expirou';
  end if;
  insert into public.commands (user_id, type, payload)
  values (uid, case when p_approve then 'APPROVE_ORDER' else 'REJECT_ORDER' end, jsonb_build_object('order_id', p_order));
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', case when p_approve then 'order.approved' else 'order.rejected' end, jsonb_build_object('order_id', p_order));
end $$;

create or replace function public.unlock_real_trading(p_confirm text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_confirm is distinct from 'OPERAR COM DINHEIRO REAL' then raise exception 'frase de confirmacao incorreta'; end if;
  update public.settings set real_trading_unlocked = true, updated_at = now() where user_id = uid;
  insert into public.audit_log (user_id, actor, action) values (uid, 'owner', 'risk.real_trading_unlocked');
end $$;

create or replace function public.lock_real_trading()
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  update public.settings set real_trading_unlocked = false, trading_enabled = false, mode = 'paper', updated_at = now() where user_id = uid;
  insert into public.commands (user_id, type) values (uid, 'STOP_BOT');
  insert into public.audit_log (user_id, actor, action) values (uid, 'owner', 'risk.real_trading_locked');
end $$;

create or replace function public.request_set_mode(p_mode text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_mode not in ('paper','assisted','autonomous') then raise exception 'modo invalido'; end if;
  insert into public.commands (user_id, type, payload) values (uid, 'SET_MODE', jsonb_build_object('mode', p_mode));
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'bot.mode_change_requested', jsonb_build_object('mode', p_mode));
end $$;

revoke execute on function public.set_withdrawal_wallet(text) from public, anon;
revoke execute on function public.request_withdrawal(text, numeric) from public, anon;
revoke execute on function public.decide_order(uuid, boolean) from public, anon;
revoke execute on function public.unlock_real_trading(text) from public, anon;
revoke execute on function public.lock_real_trading() from public, anon;
revoke execute on function public.request_set_mode(text) from public, anon;
grant execute on function public.set_withdrawal_wallet(text) to authenticated;
grant execute on function public.request_withdrawal(text, numeric) to authenticated;
grant execute on function public.decide_order(uuid, boolean) to authenticated;
grant execute on function public.unlock_real_trading(text) to authenticated;
grant execute on function public.lock_real_trading() to authenticated;
grant execute on function public.request_set_mode(text) to authenticated;
