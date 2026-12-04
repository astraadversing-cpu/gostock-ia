-- GoStock.IA foundation schema (owner-only platform)

create extension if not exists pgcrypto;

-- Only the owner account may ever exist in auth.users
create or replace function public.enforce_single_owner()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if lower(new.email) <> 'sacuringa@gmail.com' then
    raise exception 'GoStock.IA: cadastro restrito ao proprietario';
  end if;
  if exists (select 1 from auth.users where id <> new.id) then
    raise exception 'GoStock.IA: ja existe um proprietario';
  end if;
  return new;
end $$;

create trigger enforce_single_owner
before insert on auth.users
for each row execute function public.enforce_single_owner();

-- Helper: authenticated with second factor
create or replace function public.is_aal2()
returns boolean language sql stable set search_path = '' as $$
  select coalesce((auth.jwt() ->> 'aal') = 'aal2', false)
$$;

-- Profiles
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  avatar_path text,
  must_change_password boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Settings and risk limits (one row per user)
create table public.settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  mode text not null default 'paper' check (mode in ('paper','assisted','autonomous')),
  trading_enabled boolean not null default false,
  real_trading_unlocked boolean not null default false,
  max_exposure_pct numeric not null default 50 check (max_exposure_pct > 0 and max_exposure_pct <= 100),
  position_size_pct numeric not null default 10 check (position_size_pct > 0 and position_size_pct <= 100),
  max_per_trade_usd numeric not null default 10 check (max_per_trade_usd > 0),
  max_loss_per_trade_usd numeric not null default 2 check (max_loss_per_trade_usd > 0),
  max_daily_loss_usd numeric not null default 5 check (max_daily_loss_usd > 0),
  max_drawdown_pct numeric not null default 20 check (max_drawdown_pct > 0 and max_drawdown_pct <= 100),
  max_open_positions int not null default 3 check (max_open_positions between 1 and 20),
  max_slippage_bps int not null default 300 check (max_slippage_bps between 10 and 2000),
  min_operational_capital_usd numeric not null default 20,
  ui_prefs jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create or replace function public.handle_new_owner()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name) values (new.id, split_part(new.email, '@', 1));
  insert into public.settings (user_id) values (new.id);
  return new;
end $$;

create trigger on_owner_created
after insert on auth.users
for each row execute function public.handle_new_owner();

-- Worker heartbeat
create table public.worker_heartbeats (
  worker_id text primary key,
  status text not null,
  version text,
  info jsonb not null default '{}'::jsonb,
  started_at timestamptz,
  last_seen timestamptz not null default now()
);

-- Commands from UI to worker
create table public.commands (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('STOP_BOT','START_BOT','SET_MODE','CLOSE_POSITION','CLOSE_ALL')),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending','acked','done','failed')),
  result jsonb,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index commands_pending_idx on public.commands (status, created_at) where status = 'pending';

-- Immutable audit log
create table public.audit_log (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  actor text not null,
  action text not null,
  details jsonb not null default '{}'::jsonb,
  ip text,
  user_agent text,
  created_at timestamptz not null default now()
);
create index audit_log_created_idx on public.audit_log (created_at desc);

create or replace function public.audit_log_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'audit_log e somente insercao';
end $$;

create trigger audit_log_no_update before update or delete on public.audit_log
for each row execute function public.audit_log_immutable();

-- Alerts
create table public.alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  level text not null check (level in ('info','success','warning','critical')),
  type text not null,
  title text not null,
  body text,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index alerts_user_created_idx on public.alerts (user_id, created_at desc);

-- Wallets (no secrets stored here)
create table public.wallets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  chain text not null default 'solana',
  kind text not null check (kind in ('trading','withdrawal')),
  address text not null,
  label text,
  active_from timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (chain, address)
);

-- Deposits / withdrawals
create table public.deposits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  signature text not null unique,
  asset text not null,
  mint text,
  amount numeric(38,12) not null check (amount > 0),
  usd_value numeric(38,12),
  status text not null default 'detected' check (status in ('detected','confirmed','finalized','credited','rejected')),
  slot bigint,
  detected_at timestamptz not null default now(),
  finalized_at timestamptz
);

create table public.withdrawals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  asset text not null,
  amount numeric(38,12) not null check (amount > 0),
  fee numeric(38,12),
  destination text not null,
  status text not null default 'requested' check (status in ('requested','reserved','submitted','finalized','failed','cancelled')),
  signature text unique,
  error text,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);

-- Double-entry ledger
create table public.ledger_entries (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  tx_group uuid not null,
  account text not null check (account in ('external','available','reserved','positions','withdrawing','fees','realized_pnl','conversion')),
  asset text not null,
  amount numeric(38,12) not null,
  ref_type text,
  ref_id text,
  memo text,
  created_at timestamptz not null default now()
);
create index ledger_user_account_idx on public.ledger_entries (user_id, account, asset);
create index ledger_group_idx on public.ledger_entries (tx_group);

create or replace function public.ledger_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'ledger e somente insercao';
end $$;
create trigger ledger_no_update before update or delete on public.ledger_entries
for each row execute function public.ledger_immutable();

-- Balanced posting (service role / worker only)
create or replace function public.post_ledger(p_user uuid, p_entries jsonb, p_ref_type text, p_ref_id text, p_memo text default null)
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
  insert into public.ledger_entries (user_id, tx_group, account, asset, amount, ref_type, ref_id, memo)
  select p_user, g, e->>'account', e->>'asset', (e->>'amount')::numeric, p_ref_type, p_ref_id, p_memo
  from jsonb_array_elements(p_entries) e;
  return g;
end $$;
revoke execute on function public.post_ledger(uuid, jsonb, text, text, text) from public, anon, authenticated;

create view public.balances with (security_invoker = true) as
  select user_id, account, asset, sum(amount) as amount
  from public.ledger_entries group by user_id, account, asset;

-- Trading core
create table public.opportunities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mint text not null,
  symbol text,
  pair_address text,
  score numeric,
  tier text check (tier in ('strong','moderate','rejected')),
  features jsonb not null default '{}'::jsonb,
  decision text check (decision in ('entered','rejected','vetoed','expired')),
  reasons jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index opportunities_user_created_idx on public.opportunities (user_id, created_at desc);

create table public.positions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mode text not null check (mode in ('paper','assisted','autonomous')),
  mint text not null,
  symbol text,
  status text not null default 'open' check (status in ('open','closing','closed','exit_stuck')),
  qty numeric(38,12) not null default 0,
  avg_entry_usd numeric(38,12),
  cost_usd numeric(38,12) not null default 0,
  realized_pnl_usd numeric(38,12) not null default 0,
  fees_usd numeric(38,12) not null default 0,
  peak_price_usd numeric(38,12),
  trough_price_usd numeric(38,12),
  stop_price_usd numeric(38,12),
  entry_reason text,
  exit_reason text,
  opportunity_id uuid references public.opportunities(id),
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create index positions_user_status_idx on public.positions (user_id, status);

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  position_id uuid references public.positions(id),
  idempotency_key text not null unique,
  mode text not null check (mode in ('paper','assisted','autonomous')),
  side text not null check (side in ('buy','sell')),
  mint text not null,
  amount_in numeric(38,12) not null,
  expected_out numeric(38,12),
  actual_out numeric(38,12),
  price_impact_pct numeric,
  slippage_bps int,
  fee_usd numeric(38,12),
  status text not null default 'pending' check (status in ('pending','awaiting_approval','submitted','finalized','failed','cancelled')),
  signature text unique,
  error text,
  created_at timestamptz not null default now(),
  finalized_at timestamptz
);
create index orders_user_created_idx on public.orders (user_id, created_at desc);

create table public.agent_events (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete cascade,
  agent text not null,
  type text not null,
  subject text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index agent_events_created_idx on public.agent_events (created_at desc);

-- RLS: owner with second factor only; the worker uses the service role
alter table public.profiles enable row level security;
alter table public.settings enable row level security;
alter table public.worker_heartbeats enable row level security;
alter table public.commands enable row level security;
alter table public.audit_log enable row level security;
alter table public.alerts enable row level security;
alter table public.wallets enable row level security;
alter table public.deposits enable row level security;
alter table public.withdrawals enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.opportunities enable row level security;
alter table public.positions enable row level security;
alter table public.orders enable row level security;
alter table public.agent_events enable row level security;

create policy profiles_select on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid()) and (select public.is_aal2()))
  with check (id = (select auth.uid()) and (select public.is_aal2()));

create policy settings_select on public.settings for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));

create policy heartbeats_select on public.worker_heartbeats for select to authenticated using ((select public.is_aal2()));

create policy commands_select on public.commands for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy commands_insert on public.commands for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.is_aal2()) and status = 'pending');

create policy audit_select on public.audit_log for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));

create policy alerts_select on public.alerts for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy alerts_update on public.alerts for update to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()))
  with check (user_id = (select auth.uid()) and (select public.is_aal2()));

create policy wallets_select on public.wallets for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy deposits_select on public.deposits for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy withdrawals_select on public.withdrawals for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy ledger_select on public.ledger_entries for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy opportunities_select on public.opportunities for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy positions_select on public.positions for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy orders_select on public.orders for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
create policy agent_events_select on public.agent_events for select to authenticated
  using ((user_id is null or user_id = (select auth.uid())) and (select public.is_aal2()));

revoke all on all tables in schema public from anon;

-- Realtime for live UI
alter publication supabase_realtime add table public.worker_heartbeats, public.commands, public.alerts, public.settings, public.positions, public.orders, public.agent_events;

-- Private avatar bucket
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

create policy avatars_owner_rw on storage.objects for all to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_aal2()))
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_aal2()));
