-- Filter lab: what happened to each candidate's price 15/30/60 min after the decision, entered or not.
create table public.candidate_outcomes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  opportunity_id uuid references public.opportunities(id) on delete set null,
  mint text not null,
  symbol text,
  score numeric,
  decision text,
  bucket text not null,
  lp_unlocked boolean not null default false,
  entry_price numeric not null check (entry_price > 0),
  ret_15 numeric,
  ret_30 numeric,
  ret_60 numeric,
  max_ret numeric,
  min_ret numeric,
  last_price_at timestamptz,
  created_at timestamptz not null default now()
);
create index candidate_outcomes_open_idx on public.candidate_outcomes (created_at) where ret_60 is null;
alter table public.candidate_outcomes enable row level security;
revoke all on public.candidate_outcomes from anon;
create policy candidate_outcomes_select on public.candidate_outcomes for select to authenticated using (user_id = auth.uid() and public.is_aal2());

create view public.filter_lab with (security_invoker = true) as
select
  user_id,
  bucket,
  count(*) as candidates,
  count(ret_60) as completed,
  avg(ret_15) as avg_15,
  avg(ret_30) as avg_30,
  avg(ret_60) as avg_60,
  avg(max_ret) as avg_max,
  avg(min_ret) as avg_min,
  avg(case when ret_60 > 0 then 1.0 when ret_60 is not null then 0.0 end) as win_60
from public.candidate_outcomes
group by user_id, bucket;
revoke all on public.filter_lab from anon;
revoke insert, update, delete, truncate, references, trigger on public.filter_lab from authenticated;
grant select on public.filter_lab to authenticated;
