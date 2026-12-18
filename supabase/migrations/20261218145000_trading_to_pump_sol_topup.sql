-- Internal trading -> Pump SOL fee top-up, mirroring the Pump -> trading
-- transfer. Also raises the Pump -> trading SOL fee reserve from 0.01 to
-- 0.03 SOL so it matches PUMP_RULES.reserveSol (0.03) and stays above
-- minSolForFees (0.012): a future sweep can no longer leave the Pump
-- room below its own fee gate.

alter table public.withdrawals
  add column if not exists internal_transfer boolean not null default false,
  add column if not exists transfer_ref text;

create unique index if not exists withdrawals_transfer_ref_asset_key
  on public.withdrawals (transfer_ref, asset)
  where transfer_ref is not null;

create or replace function public.request_trading_to_pump_sol_topup(p_amount numeric default 0.01, p_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  owner uuid;
  dest text;
  sol_avail numeric;
  ref text := coalesce(nullif(trim(p_ref), ''), 'trading-to-pump-' || gen_random_uuid()::text);
begin
  if ref !~ '^[A-Za-z0-9._-]{8,80}$' then
    raise exception 'invalid transfer ref';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 0.05 then
    raise exception 'top-up amount must be between 0 and 0.05 SOL';
  end if;
  perform pg_advisory_xact_lock(hashtext('trading-to-pump:' || ref));
  if exists (select 1 from public.withdrawals where transfer_ref = ref) then
    return jsonb_build_object('status', 'already_requested', 'ref', ref);
  end if;
  if uid is not null then
    if not public.is_aal2() then
      raise exception '2FA (aal2) required';
    end if;
    owner := uid;
  else
    if current_user not in ('postgres', 'service_role') then
      raise exception 'authentication required';
    end if;
    select user_id into owner from public.settings limit 1;
  end if;
  if owner is null then
    raise exception 'owner not found';
  end if;
  select address into dest from public.wallets
   where user_id = owner and kind = 'pump' and revoked_at is null;
  if dest is null then
    raise exception 'pump wallet not found';
  end if;
  if exists (select 1 from public.withdrawals
             where user_id = owner and status in ('reserved', 'processing', 'submitted')) then
    raise exception 'trading withdrawal/transfer already in flight';
  end if;
  select coalesce(sum(amount), 0) into sol_avail
    from public.ledger_entries
   where user_id = owner and account = 'available' and asset = 'SOL';
  if sol_avail - p_amount < 0.03 then
    raise exception 'insufficient trading SOL above 0.03 reserve';
  end if;
  perform public.post_ledger(owner, jsonb_build_array(
    jsonb_build_object('account', 'available', 'asset', 'SOL', 'amount', -p_amount),
    jsonb_build_object('account', 'withdrawing', 'asset', 'SOL', 'amount', p_amount)
  ), 'internal_transfer', ref, 'Trading -> Pump SOL fee top-up');
  insert into public.withdrawals (user_id, asset, amount, destination, status, internal_transfer, transfer_ref)
  values (owner, 'SOL', p_amount, dest, 'reserved', true, ref);
  insert into public.audit_log (user_id, actor, action, details)
  values (owner, case when uid is not null then 'user' else 'service' end, 'wallet.trading_to_pump_sol_topup',
          jsonb_build_object('ref', ref, 'sol', p_amount));
  return jsonb_build_object('status', 'reserved', 'ref', ref, 'sol', p_amount);
end;
$$;

revoke all on function public.request_trading_to_pump_sol_topup(numeric, text) from public, anon;
grant execute on function public.request_trading_to_pump_sol_topup(numeric, text) to authenticated, service_role;

-- Pump -> trading sweep: keep the full 0.03 SOL fee reserve
-- (PUMP_RULES.reserveSol), above minSolForFees (0.012).
create or replace function public.request_pump_to_trading_transfer(p_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  owner uuid;
  dest text;
  usdc_amt numeric;
  sol_avail numeric;
  sol_amt numeric;
  ref text := coalesce(nullif(trim(p_ref), ''), 'pump-to-trading-' || gen_random_uuid()::text);
begin
  if ref !~ '^[A-Za-z0-9._-]{8,80}$' then
    raise exception 'invalid transfer ref';
  end if;
  perform pg_advisory_xact_lock(hashtext('pump-to-trading:' || ref));
  if exists (select 1 from public.pump_withdrawals where transfer_ref = ref) then
    return jsonb_build_object('status', 'already_requested', 'ref', ref);
  end if;
  if uid is not null then
    if not public.is_aal2() then
      raise exception '2FA (aal2) required';
    end if;
    owner := uid;
  else
    if current_user not in ('postgres', 'service_role') then
      raise exception 'authentication required';
    end if;
    select user_id into owner from public.settings limit 1;
  end if;
  if owner is null then
    raise exception 'owner not found';
  end if;
  select address into dest from public.wallets
   where user_id = owner and kind = 'trading' and revoked_at is null;
  if dest is null then
    raise exception 'trading wallet not found';
  end if;
  if exists (select 1 from public.pump_positions
             where user_id = owner and status in ('open', 'executing', 'pending', 'active')) then
    raise exception 'open pump position';
  end if;
  if exists (select 1 from public.pump_withdrawals
             where user_id = owner and status in ('reserved', 'processing', 'submitted')) then
    raise exception 'pump withdrawal/transfer already in flight';
  end if;
  select coalesce(sum(amount) filter (where asset = 'USDC'), 0),
         coalesce(sum(amount) filter (where asset = 'SOL'), 0)
    into usdc_amt, sol_avail
    from public.pump_ledger_entries
   where user_id = owner and account = 'available';
  sol_amt := greatest(sol_avail - 0.03, 0);
  if usdc_amt <= 0 and sol_amt <= 0 then
    raise exception 'nothing to transfer';
  end if;
  if usdc_amt > 0 then
    perform public.post_pump_ledger(owner, jsonb_build_array(
      jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -usdc_amt),
      jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', usdc_amt)
    ), 'internal_transfer', ref, 'Pump -> trading internal transfer');
    insert into public.pump_withdrawals (user_id, asset, amount, destination, status, internal_transfer, transfer_ref)
    values (owner, 'USDC', usdc_amt, dest, 'reserved', true, ref);
  end if;
  if sol_amt > 0 then
    perform public.post_pump_ledger(owner, jsonb_build_array(
      jsonb_build_object('account', 'available', 'asset', 'SOL', 'amount', -sol_amt),
      jsonb_build_object('account', 'withdrawing', 'asset', 'SOL', 'amount', sol_amt)
    ), 'internal_transfer', ref, 'Pump -> trading internal transfer');
    insert into public.pump_withdrawals (user_id, asset, amount, destination, status, internal_transfer, transfer_ref)
    values (owner, 'SOL', sol_amt, dest, 'reserved', true, ref);
  end if;
  insert into public.audit_log (user_id, actor, action, details)
  values (owner, case when uid is not null then 'user' else 'service' end, 'wallet.pump_to_trading_transfer',
          jsonb_build_object('ref', ref, 'usdc', usdc_amt, 'sol', sol_amt));
  return jsonb_build_object('status', 'reserved', 'ref', ref, 'usdc', usdc_amt, 'sol', sol_amt);
end;
$$;

revoke all on function public.request_pump_to_trading_transfer(text) from public, anon;
grant execute on function public.request_pump_to_trading_transfer(text) to authenticated, service_role;
