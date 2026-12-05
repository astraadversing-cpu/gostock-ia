-- Positions entered with unlocked LP use the "modo relâmpago" exit (+10% net or 20 min).
alter table public.positions add column if not exists entry_lp_unlocked boolean not null default false;
