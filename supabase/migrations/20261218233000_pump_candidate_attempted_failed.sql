alter table public.pump_candidates drop constraint if exists pump_candidates_decision_check;
alter table public.pump_candidates add constraint pump_candidates_decision_check
  check (decision in ('entered', 'attempted', 'failed', 'rejected', 'vetoed'));
update public.pump_candidates
set decision = 'failed'
where id = '79fd6690-a362-4fd3-8dd2-7d6787f86765'
  and decision = 'entered';
