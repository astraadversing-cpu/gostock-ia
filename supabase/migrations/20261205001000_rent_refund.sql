-- Rent paid to open a token account on a buy comes back when the account is closed after the exit.
-- The engine credits it back to the position, so fees show only what was really spent.
alter table public.positions
  add column if not exists rent_refund_usd numeric not null default 0,
  add column if not exists rent_reclaimed_at timestamptz;

-- Rendimento (sacar rendimento) also counts the rent recovered.
create or replace function public.yield_calc(p_user uuid)
 returns table(earned numeric, withdrawn numeric, free_usdc numeric, withdrawable numeric)
 language sql
 stable security definer
 set search_path to ''
as $function$
  with o as (
    select coalesce(sum(
      case when side = 'sell' and status = 'finalized' then coalesce(realized_pnl_usd, 0)::numeric
           else -coalesce(fee_usd, 0)::numeric end), 0) as v
    from public.orders
    where user_id = p_user
      and mode <> 'paper'
      and status in ('finalized', 'failed')
      and mint not in ('So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
  ),
  rent as (
    select coalesce(sum(rent_refund_usd), 0) as v from public.positions
    where user_id = p_user and mode <> 'paper'
  ),
  lost as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'fees' and asset = 'USDC'
  ),
  w as (
    select coalesce(sum(amount), 0) as v from public.withdrawals
    where user_id = p_user and kind = 'yield' and status not in ('failed', 'cancelled')
  ),
  a as (
    select coalesce(sum(amount), 0) as v from public.ledger_entries
    where user_id = p_user and account = 'available' and asset = 'USDC'
  )
  select round(o.v + rent.v - lost.v, 6),
         round(w.v, 6),
         round(a.v, 6),
         round(greatest(0, least(o.v + rent.v - lost.v - w.v, a.v)), 2)
  from o, rent, lost, w, a;
$function$;

-- Positions whose rent was already recovered before this change (closed accounts on 2026-12-04):
-- credit it back once, at the SOL price of the time (≈ US$ 57).
update public.positions p
   set rent_refund_usd = round((l.amount * 56.84)::numeric, 6),
       realized_pnl_usd = p.realized_pnl_usd + round((l.amount * 56.84)::numeric, 6),
       fees_usd = greatest(0, p.fees_usd - round((l.amount * 56.84)::numeric, 6)),
       rent_reclaimed_at = l.created_at
  from public.ledger_entries l
 where l.ref_type = 'rent' and l.account = 'available' and l.asset = 'SOL' and l.amount > 0
   and p.mode <> 'paper' and p.status = 'closed' and p.rent_reclaimed_at is null
   and p.closed_at between l.created_at - interval '2 minutes' and l.created_at;
