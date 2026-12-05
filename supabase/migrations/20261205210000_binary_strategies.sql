-- Opções binárias: which strategy (and whether played a favor or contra the pattern) opened each contract,
-- plus the lines the analyst drew — so results decide which strategies are kept.
alter table public.binary_trades
  add column if not exists strategy text,
  add column if not exists mode text check (mode in ('favor', 'contra')),
  add column if not exists meta jsonb not null default '{}'::jsonb;
create index if not exists binary_trades_strategy_idx on public.binary_trades (user_id, strategy, mode, opened_at desc) where status in ('won', 'lost');
