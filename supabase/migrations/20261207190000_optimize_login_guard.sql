-- Bound login_guard work to the five attempts needed for its decision.
-- Existing partial index idx_audit_log_login_guard (ip, created_at DESC)
-- WHERE action = 'auth.login_failed' supports this lookup.
create or replace function public.login_guard(p_ip text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (
    select count(*)
    from (
      select 1
      from public.audit_log
      where action = 'auth.login_failed'
        and ip = left(coalesce(p_ip, 'unknown'), 64)
        and created_at > now() - interval '15 minutes'
      order by created_at desc
      limit 5
    ) recent_attempts
  ) < 5
$$;
