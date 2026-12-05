-- Opções binárias (dez/2026): sala separada do Hunter, operando na Deriv (nova API, token pessoal + App ID).
-- O dinheiro fica na conta da Deriv; nada aqui mexe na carteira Solana nem no razão (ledger) dela.
-- O robô nasce DESLIGADO: só opera depois que o dono liga na sala.

create table public.binary_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  account_type text not null default 'real' check (account_type in ('real', 'demo')),
  symbol text not null default 'R_100' check (symbol ~ '^\w{2,30}$'),
  stake numeric not null default 1 check (stake >= 0.35 and stake <= 50),
  duration integer not null default 5 check (duration between 1 and 60),
  duration_unit text not null default 'm' check (duration_unit in ('t', 'm')),
  max_trades_day integer not null default 10 check (max_trades_day between 1 and 100),
  daily_loss_limit numeric not null default 5 check (daily_loss_limit > 0 and daily_loss_limit <= 500),
  max_consecutive_losses integer not null default 3 check (max_consecutive_losses between 1 and 20),
  min_confidence integer not null default 65 check (min_confidence between 50 and 95),
  min_payout_pct integer not null default 80 check (min_payout_pct between 50 and 100),
  -- Never the token itself: only whether credentials exist and their last 4 characters.
  token_hint text,
  app_id_hint text,
  credentials_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.binary_settings enable row level security;
create policy binary_settings_select on public.binary_settings for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));
-- Updates go through set_binary_settings (validated); no direct writes from the browser.

create table public.binary_trades (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id text not null,
  account_type text not null check (account_type in ('real', 'demo')),
  contract_id bigint,
  symbol text not null,
  direction text not null check (direction in ('CALL', 'PUT')),
  stake numeric not null,
  payout numeric,
  duration integer not null,
  duration_unit text not null,
  status text not null default 'open' check (status in ('open', 'won', 'lost', 'sold', 'cancelled', 'failed')),
  profit numeric,
  entry_spot numeric,
  exit_spot numeric,
  confidence integer,
  reason text,
  error text,
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create index binary_trades_user_opened_idx on public.binary_trades (user_id, opened_at desc);
create index binary_trades_open_idx on public.binary_trades (status) where status = 'open';
alter table public.binary_trades enable row level security;
create policy binary_trades_select on public.binary_trades for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_aal2()));

-- Owner saves the Deriv credentials. They go to app_secrets (service role only); the browser never reads them back.
create or replace function public.set_deriv_credentials(p_app_id text, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  p_app_id := btrim(coalesce(p_app_id, ''));
  p_token := btrim(coalesce(p_token, ''));
  if p_app_id !~ '^[A-Za-z0-9_-]{1,64}$' then raise exception 'App ID invalido'; end if;
  if length(p_token) < 8 or length(p_token) > 512 or p_token ~ '\s' then raise exception 'token invalido'; end if;
  insert into public.app_secrets (key, value) values ('deriv_app_id', p_app_id)
    on conflict (key) do update set value = excluded.value, created_at = now();
  insert into public.app_secrets (key, value) values ('deriv_pat', p_token)
    on conflict (key) do update set value = excluded.value, created_at = now();
  insert into public.binary_settings (user_id, token_hint, app_id_hint, credentials_at)
  values (uid, right(p_token, 4), p_app_id, now())
  on conflict (user_id) do update set token_hint = excluded.token_hint, app_id_hint = excluded.app_id_hint,
    credentials_at = excluded.credentials_at, updated_at = now();
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'binary.credentials_saved', jsonb_build_object('app_id', p_app_id, 'token_hint', right(p_token, 4)));
end $$;

create or replace function public.clear_deriv_credentials()
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  delete from public.app_secrets where key in ('deriv_pat', 'deriv_app_id');
  update public.binary_settings set enabled = false, token_hint = null, app_id_hint = null, credentials_at = null, updated_at = now()
   where user_id = uid;
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'binary.credentials_removed', '{}'::jsonb);
end $$;

-- Settings + on/off. Only known keys are applied; the table's checks validate the values.
create or replace function public.set_binary_settings(p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); has_creds boolean;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  insert into public.binary_settings (user_id) values (uid) on conflict (user_id) do nothing;
  if coalesce((p ->> 'enabled')::boolean, false) then
    select credentials_at is not null into has_creds from public.binary_settings where user_id = uid;
    if not coalesce(has_creds, false) then raise exception 'conecte a Deriv antes de ligar o robo'; end if;
  end if;
  update public.binary_settings set
    enabled = coalesce((p ->> 'enabled')::boolean, enabled),
    account_type = coalesce(p ->> 'account_type', account_type),
    symbol = coalesce(p ->> 'symbol', symbol),
    stake = coalesce((p ->> 'stake')::numeric, stake),
    duration = coalesce((p ->> 'duration')::integer, duration),
    duration_unit = coalesce(p ->> 'duration_unit', duration_unit),
    max_trades_day = coalesce((p ->> 'max_trades_day')::integer, max_trades_day),
    daily_loss_limit = coalesce((p ->> 'daily_loss_limit')::numeric, daily_loss_limit),
    max_consecutive_losses = coalesce((p ->> 'max_consecutive_losses')::integer, max_consecutive_losses),
    min_confidence = coalesce((p ->> 'min_confidence')::integer, min_confidence),
    min_payout_pct = coalesce((p ->> 'min_payout_pct')::integer, min_payout_pct),
    updated_at = now()
  where user_id = uid;
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'binary.settings_updated', p);
end $$;

revoke execute on function public.set_deriv_credentials(text, text) from public, anon;
revoke execute on function public.clear_deriv_credentials() from public, anon;
revoke execute on function public.set_binary_settings(jsonb) from public, anon;
grant execute on function public.set_deriv_credentials(text, text) to authenticated;
grant execute on function public.clear_deriv_credentials() to authenticated;
grant execute on function public.set_binary_settings(jsonb) to authenticated;

-- Row for the owner, robot off.
insert into public.binary_settings (user_id)
select id from public.profiles on conflict (user_id) do nothing;
