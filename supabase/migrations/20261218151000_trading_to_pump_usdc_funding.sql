-- On-demand internal funding trading -> Pump (USDC), so Pump entries are
-- financed by the concentrated operating balance instead of being blocked
-- by the Pump wallet's separate free balance. Mirrors the SOL top-up RPC:
-- AAL2 for authenticated callers, privileged owner resolution otherwise,
-- ledger reserve available -> withdrawing, auditable internal-transfer row,
-- audit_log entry, idempotent by caller ref. The engine moves the funds
-- on-chain and Pump deposit detection credits the Pump ledger.

create or replace function public.request_trading_to_pump_usdc_funding(p_amount numeric, p_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  owner uuid;
  dest text;
  usdc_avail numeric;
  ref text := coalesce(nullif(trim(p_ref), ''), 'trading-to-pump-fund-' || gen_random_uuid()::text);
begin
  if ref !~ '^[A-Za-z0-9._-]{8,80}$' then
    raise exception 'invalid transfer ref';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'funding amount must be positive';
  end if;
  perform pg_advisory_xact_lock(hashtext('trading-to-pump-fund:' || ref));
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
  select coalesce(sum(amount), 0) into usdc_avail
    from public.ledger_entries
   where user_id = owner and account = 'available' and asset = 'USDC';
  if p_amount > usdc_avail then
    raise exception 'insufficient trading USDC available';
  end if;
  perform public.post_ledger(owner, jsonb_build_array(
    jsonb_build_object('account', 'available', 'asset', 'USDC', 'amount', -p_amount),
    jsonb_build_object('account', 'withdrawing', 'asset', 'USDC', 'amount', p_amount)
  ), 'internal_transfer', ref, 'Trading -> Pump entry funding');
  insert into public.withdrawals (user_id, asset, amount, destination, status, internal_transfer, transfer_ref)
  values (owner, 'USDC', p_amount, dest, 'reserved', true, ref);
  insert into public.audit_log (user_id, actor, action, details)
  values (owner, case when uid is not null then 'user' else 'service' end, 'wallet.trading_to_pump_usdc_funding',
          jsonb_build_object('ref', ref, 'usdc', p_amount));
  return jsonb_build_object('status', 'reserved', 'ref', ref, 'usdc', p_amount);
end;
$$;

revoke all on function public.request_trading_to_pump_usdc_funding(numeric, text) from public, anon;
grant execute on function public.request_trading_to_pump_usdc_funding(numeric, text) to authenticated, service_role;
