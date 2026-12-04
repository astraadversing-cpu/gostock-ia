-- One row per wallet action (deposit, conversion, buy, sell, withdrawal), fees folded into their action.
create view public.wallet_activity with (security_invoker = true) as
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
from public.ledger_entries
group by user_id, ref_id;

revoke all on public.wallet_activity from anon;
revoke insert, update, delete, truncate, references, trigger on public.wallet_activity from authenticated;
grant select on public.wallet_activity to authenticated;
