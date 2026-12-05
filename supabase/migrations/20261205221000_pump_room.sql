-- Sala Pump (dez/2026): robô de IA para memecoins recém-lançadas na pump.fun, com carteira, saldo e
-- livro-razão próprios. Nada aqui toca a carteira principal, o razão dela ou as posições do Hunter.
-- O motor cria a carteira (kind = 'pump') no primeiro início; o robô nasce DESLIGADO.

alter table public.wallets drop constraint if exists wallets_kind_check;
alter table public.wallets add constraint wallets_kind_check check (kind in ('trading', 'withdrawal', 'deriv', 'pump'));

-- ------------------------------------------------------------------ settings
create table public.pump_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.pump_settings (user_id) select id from public.profiles on conflict do nothing;

-- ------------------------------------------------------------------ ledger (double entry, insert only)
create table public.pump_ledger_entries (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  tx_group uuid not null,
  account text not null check (account in ('external','available','positions','withdrawing','fees','realized_pnl','conversion')),
  asset text not null,
  amount numeric(38,12) not null,
  ref_type text,
  ref_id text,
  memo text,
  created_at timestamptz not null default now()
);
create index pump_ledger_user_account_idx on public.pump_ledger_entries (user_id, account, asset);
create index pump_ledger_ref_idx on public.pump_ledger_entries (ref_id);
create trigger pump_ledger_no_update before update or delete on public.pump_ledger_entries
for each row execute function public.ledger_immutable();

create or replace function public.post_pump_ledger(p_user uuid, p_entries jsonb, p_ref_type text, p_ref_id text, p_memo text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  g uuid := gen_random_uuid();
  unbalanced int;
begin
  select count(*) into unbalanced from (
    select e->>'asset' as asset, sum((e->>'amount')::numeric) s
    from jsonb_array_elements(p_entries) e group by 1
  ) t where t.s <> 0;
  if unbalanced > 0 then
    raise exception 'lancamento desbalanceado';
  end if;
  insert into public.pump_ledger_entries (user_id, tx_group, account, asset, amount, ref_type, ref_id, memo)
  select p_user, g, e->>'account', e->>'asset', (e->>'amount')::numeric, p_ref_type, p_ref_id, p_memo
  from jsonb_array_elements(p_entries) e;
  return g;
end $$;
revoke execute on function public.post_pump_ledger(uuid, jsonb, text, text, text) from public, anon, authenticated;

create view public.pump_balances with (security_invoker = true) as
  select user_id, account, asset, sum(amount) as amount
  from public.pump_ledger_entries group by user_id, account, asset;

create view public.pump_wallet_activity with (security_invoker = true) as
select
  user_id,
  ref_id,
  (array_agg(ref_type order by case when ref_type like '%fee' then 1 else 0 end, created_at))[1] as kind,
  (array_agg(memo order by case when ref_type like '%fee' then 1 else 0 end, created_at))[1] as memo,
  max(created_at) as at,
  coalesce(sum(amount) filter (where account = 'available' and asset = 'USDC'), 0) as usdc_delta,
  coalesce(sum(amount) filter (where account = 'available' and asset = 'SOL'), 0) as sol_delta,
  coalesce(sum(amount) filter (where account = 'positions' and asset = 'USDC'), 0) as positions_delta,
  coalesce(-sum(amount) filter (where account = 'realized_pnl' and asset = 'USDC'), 0) as realized_usd
from public.pump_ledger_entries
group by user_id, ref_id;

-- ------------------------------------------------------------------ deposits / withdrawals
create table public.pump_deposits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  signature text not null,
  asset text not null,
  mint text,
  amount numeric(38,12) not null check (amount > 0),
  usd_value numeric(38,12),
  status text not null default 'credited',
  slot bigint,
  detected_at timestamptz not null default now(),
  finalized_at timestamptz,
  unique (signature, asset)
);

create table public.pump_withdrawals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  asset text not null check (asset in ('USDC','SOL')),
  amount numeric(38,12) not null check (amount > 0),
  fee numeric(38,12),
  destination text not null,
  status text not null default 'reserved' check (status in ('requested','reserved','submitted','finalized','failed','cancelled')),
  signature text unique,
  error text,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);

-- ------------------------------------------------------------------ trading
create table public.pump_candidates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mint text not null,
  symbol text,
  name text,
  score numeric,
  decision text not null check (decision in ('entered','rejected','vetoed')),
  reasons jsonb not null default '[]'::jsonb,
  features jsonb not null default '{}'::jsonb,
  ai jsonb,
  size_usd numeric,
  created_at timestamptz not null default now()
);
create index pump_candidates_created_idx on public.pump_candidates (created_at desc);

create table public.pump_positions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mint text not null,
  symbol text,
  name text,
  status text not null default 'open' check (status in ('open','closing','closed','exit_stuck')),
  qty numeric(38,12) not null default 0,
  cost_usd numeric(38,12) not null default 0,
  cost_basis_usd numeric(38,12) not null default 0,
  realized_pnl_usd numeric(38,12) not null default 0,
  fees_usd numeric(38,12) not null default 0,
  last_value_usd numeric(38,12),
  peak_value_usd numeric(38,12),
  partials int not null default 0,
  sells_dominant_count int not null default 0,
  score numeric,
  entry_mcap_usd numeric,
  entry_liquidity_usd numeric,
  graduated boolean not null default false,
  entry_reason text,
  exit_reason text,
  exit_detail jsonb,
  candidate_id uuid references public.pump_candidates(id) on delete set null,
  rent_reclaimed_at timestamptz,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  last_check_at timestamptz
);
create index pump_positions_status_idx on public.pump_positions (status);
create index pump_positions_closed_idx on public.pump_positions (closed_at desc);

create table public.pump_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  position_id uuid references public.pump_positions(id),
  idempotency_key text not null unique,
  side text not null check (side in ('buy','sell','convert')),
  mint text not null,
  amount_in numeric(38,12) not null,
  expected_out numeric(38,12),
  actual_out numeric(38,12),
  fee_sol numeric,
  fee_usd numeric(38,12),
  realized_pnl_usd numeric(38,12),
  status text not null default 'pending' check (status in ('pending','submitted','finalized','failed','cancelled')),
  signature text unique,
  error text,
  reason text,
  quote jsonb,
  created_at timestamptz not null default now(),
  finalized_at timestamptz
);
create index pump_orders_created_idx on public.pump_orders (created_at desc);

-- ------------------------------------------------------------------ RLS: owner with 2FA reads; only the engine writes
alter table public.pump_settings enable row level security;
alter table public.pump_ledger_entries enable row level security;
alter table public.pump_deposits enable row level security;
alter table public.pump_withdrawals enable row level security;
alter table public.pump_candidates enable row level security;
alter table public.pump_positions enable row level security;
alter table public.pump_orders enable row level security;

create policy pump_settings_select on public.pump_settings for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_ledger_select on public.pump_ledger_entries for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_deposits_select on public.pump_deposits for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_withdrawals_select on public.pump_withdrawals for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_candidates_select on public.pump_candidates for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_positions_select on public.pump_positions for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy pump_orders_select on public.pump_orders for select to authenticated using (user_id = (select auth.uid()) and (select public.is_aal2()));

revoke all on public.pump_settings, public.pump_ledger_entries, public.pump_deposits, public.pump_withdrawals,
  public.pump_candidates, public.pump_positions, public.pump_orders, public.pump_balances, public.pump_wallet_activity from anon;
revoke insert, update, delete, truncate, references, trigger on public.pump_settings, public.pump_ledger_entries, public.pump_deposits,
  public.pump_withdrawals, public.pump_candidates, public.pump_positions, public.pump_orders, public.pump_balances, public.pump_wallet_activity from authenticated;
grant select on public.pump_balances, public.pump_wallet_activity to authenticated;

alter publication supabase_realtime add table public.pump_positions, public.pump_candidates, public.pump_settings;

-- ------------------------------------------------------------------ owner actions (2FA)
create or replace function public.set_pump_enabled(p_enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if coalesce(p_enabled, false) and not exists (select 1 from public.settings where user_id = uid and real_trading_unlocked) then
    raise exception 'desbloqueie o dinheiro real na Carteira antes de ligar o robo';
  end if;
  insert into public.pump_settings (user_id, enabled, updated_at) values (uid, coalesce(p_enabled, false), now())
  on conflict (user_id) do update set enabled = excluded.enabled, updated_at = now();
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', case when p_enabled then 'pump.started' else 'pump.stopped' end, '{}'::jsonb);
end $$;

create or replace function public.request_pump_close(p_position uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); cid uuid;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if not exists (select 1 from public.pump_positions where user_id = uid and status in ('open','exit_stuck') and (p_position is null or id = p_position)) then
    raise exception 'nenhuma posicao aberta';
  end if;
  insert into public.commands (user_id, type, payload)
  values (uid, 'PUMP_CLOSE', jsonb_build_object('position_id', p_position)) returning id into cid;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'pump.close_requested', jsonb_build_object('position_id', p_position, 'command_id', cid));
  return cid;
end $$;

-- Withdrawals from the Sala Pump wallet go to the same registered destination (24 h grace) as the main wallet.
create or replace function public.request_pump_withdrawal(p_asset text, p_amount numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); dest text; avail numeric; wid uuid; reserve numeric := 0;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_asset not in ('USDC','SOL') then raise exception 'ativo invalido'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  perform pg_advisory_xact_lock(hashtext('pump-withdraw:' || uid::text));
  select address into dest from public.wallets
   where user_id = uid and kind = 'withdrawal' and revoked_at is null and active_from <= now()
   order by created_at desc limit 1;
  if dest is null then raise exception 'nenhuma carteira de saque ativa (cadastre na Carteira; libera 24 h depois)'; end if;
  if p_asset = 'SOL' then reserve := 0.01; end if;
  select coalesce(sum(amount), 0) into avail from public.pump_ledger_entries where user_id = uid and account = 'available' and asset = p_asset;
  if p_amount > avail - reserve then raise exception 'saldo disponivel insuficiente (disponivel: %)', round(greatest(avail - reserve, 0), 4); end if;
  insert into public.pump_withdrawals (user_id, asset, amount, destination, status)
  values (uid, p_asset, p_amount, dest, 'reserved') returning id into wid;
  perform public.post_pump_ledger(uid,
    jsonb_build_array(
      jsonb_build_object('account','available','asset',p_asset,'amount',-p_amount),
      jsonb_build_object('account','withdrawing','asset',p_asset,'amount',p_amount)),
    'withdrawal', wid::text, 'saque solicitado');
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'pump.withdrawal_requested', jsonb_build_object('id', wid, 'asset', p_asset, 'amount', p_amount, 'destination', dest));
  return wid;
end $$;

revoke execute on function public.set_pump_enabled(boolean) from public, anon;
revoke execute on function public.request_pump_close(uuid) from public, anon;
revoke execute on function public.request_pump_withdrawal(text, numeric) from public, anon;
grant execute on function public.set_pump_enabled(boolean) to authenticated;
grant execute on function public.request_pump_close(uuid) to authenticated;
grant execute on function public.request_pump_withdrawal(text, numeric) to authenticated;

-- The withdrawal destination can never be one of the bot's own wallets.
create or replace function public.set_withdrawal_wallet(p_address text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); active timestamptz := now() + interval '24 hours';
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_address !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' then raise exception 'endereco Solana invalido'; end if;
  if exists (select 1 from public.wallets where kind in ('trading', 'pump') and address = p_address) then
    raise exception 'o destino nao pode ser uma carteira do proprio bot';
  end if;
  update public.wallets set revoked_at = now() where user_id = uid and kind = 'withdrawal' and revoked_at is null;
  delete from public.wallets where user_id = uid and kind = 'withdrawal' and address = p_address;
  insert into public.wallets (user_id, chain, kind, address, label, active_from)
  values (uid, 'solana', 'withdrawal', p_address, 'Carteira de saque', active);
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'wallet.withdrawal_destination_set', jsonb_build_object('address', p_address, 'active_from', active));
  return jsonb_build_object('active_from', active);
end $$;
