-- Copy trading (dez/2026): top traders from the Solana Tracker leaderboard are copied in real time.
alter table public.smart_wallets drop constraint if exists smart_wallets_status_check;
alter table public.smart_wallets add constraint smart_wallets_status_check check (status = any (array['candidate', 'watch', 'rejected', 'copy']));
alter table public.smart_wallets
  add column if not exists source text,
  add column if not exists display_name text,
  add column if not exists realized_usd_90d numeric,
  add column if not exists realized_usd_30d numeric,
  add column if not exists trades_90d integer;

-- Which copied trader an entry came from (null = the Hunter's own entry).
alter table public.positions add column if not exists copied_from text;
create index if not exists positions_copied_open_idx on public.positions (mint, copied_from) where status = 'open';
