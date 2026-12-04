alter table public.orders add column realized_pnl_usd numeric(38,12);
create index orders_mode_side_created_idx on public.orders (mode, side, created_at desc);
