-- Copy Trader room: sells of copied traders are recorded too (side = 'sell', fraction of their balance sold).
alter table public.smart_buys
  add column if not exists side text not null default 'buy' check (side in ('buy', 'sell')),
  add column if not exists fraction numeric;
create index if not exists smart_buys_wallet_at_idx on public.smart_buys (wallet, at desc);
