-- Smart money: wallets that bought early in tokens that later pumped, profiled and watched in real time.
-- Information only: feeds the radar, the AI and the filter lab; never a fixed entry rule.

create table public.smart_wallets (
  address text primary key,
  status text not null default 'candidate' check (status in ('candidate','watch','rejected')),
  reason text,
  early_hits int not null default 0,
  winner_tokens text[] not null default '{}',
  closed_trades int,
  wins int,
  win_rate numeric,
  realized_sol numeric,
  median_hold_min numeric,
  tx_per_day numeric,
  ai_verdict text,
  ai_note text,
  profiled_at timestamptz,
  last_buy_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.smart_buys (
  id bigint generated always as identity primary key,
  wallet text not null references public.smart_wallets(address) on delete cascade,
  mint text not null,
  symbol text,
  sol_spent numeric,
  signature text not null unique,
  at timestamptz not null default now()
);
create index smart_buys_mint_at_idx on public.smart_buys (mint, at desc);
create index smart_buys_at_idx on public.smart_buys (at desc);

create table public.smart_scans (
  mint text primary key,
  symbol text,
  scanned_at timestamptz not null default now(),
  early_buyers int,
  detail jsonb
);

alter table public.tokens add column smart_until timestamptz;

alter table public.smart_wallets enable row level security;
alter table public.smart_buys enable row level security;
alter table public.smart_scans enable row level security;
revoke all on public.smart_wallets, public.smart_buys, public.smart_scans from anon;
create policy smart_wallets_select on public.smart_wallets for select to authenticated using (public.is_aal2());
create policy smart_buys_select on public.smart_buys for select to authenticated using (public.is_aal2());
create policy smart_scans_select on public.smart_scans for select to authenticated using (public.is_aal2());
