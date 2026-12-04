-- RPCs used by the web app so Vercel never needs the service role key.

create or replace function public.owner_exists()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.users)
$$;

create or replace function public.login_guard(p_ip text)
returns boolean language sql stable security definer set search_path = '' as $$
  select count(*) < 5 from public.audit_log
  where action = 'auth.login_failed'
    and ip = left(coalesce(p_ip, 'unknown'), 64)
    and created_at > now() - interval '15 minutes'
$$;

create or replace function public.record_auth_event(p_action text, p_ip text, p_ua text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
begin
  if p_action not in ('auth.login_failed','auth.login','auth.signup_requested','auth.mfa_verified','auth.mfa_enrolled','auth.password_changed','auth.logout') then
    raise exception 'acao de auditoria invalida';
  end if;
  if p_action in ('auth.login','auth.mfa_verified','auth.mfa_enrolled','auth.password_changed','auth.logout') and uid is null then
    raise exception 'sessao obrigatoria';
  end if;
  -- cap anonymous noise: at most 200 failed/signup events per hour overall
  if uid is null and (select count(*) from public.audit_log where user_id is null and created_at > now() - interval '1 hour') >= 200 then
    return;
  end if;
  insert into public.audit_log (user_id, actor, action, details, ip, user_agent)
  values (uid, case when uid is null then 'anon' else 'owner' end, p_action,
          coalesce(p_details, '{}'::jsonb) - 'password', left(p_ip, 64), left(p_ua, 256));
end $$;

create or replace function public.request_stop_bot()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  cmd uuid;
begin
  if uid is null or not public.is_aal2() then
    raise exception 'autenticacao com 2FA obrigatoria';
  end if;
  update public.settings set trading_enabled = false, updated_at = now() where user_id = uid;
  insert into public.commands (user_id, type) values (uid, 'STOP_BOT') returning id into cmd;
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'bot.stop_requested', jsonb_build_object('command_id', cmd));
  return jsonb_build_object('command_id', cmd, 'trading_enabled', false);
end $$;

create or replace function public.complete_password_change()
returns void language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then
    raise exception 'autenticacao com 2FA obrigatoria';
  end if;
  update public.profiles set must_change_password = false, updated_at = now() where id = uid;
  insert into public.audit_log (user_id, actor, action) values (uid, 'owner', 'auth.password_changed');
end $$;

revoke execute on function public.owner_exists() from public;
revoke execute on function public.login_guard(text) from public;
revoke execute on function public.record_auth_event(text, text, text, jsonb) from public;
revoke execute on function public.request_stop_bot() from public, anon;
revoke execute on function public.complete_password_change() from public, anon;

grant execute on function public.owner_exists() to anon, authenticated;
grant execute on function public.login_guard(text) to anon, authenticated;
grant execute on function public.record_auth_event(text, text, text, jsonb) to anon, authenticated;
grant execute on function public.request_stop_bot() to authenticated;
grant execute on function public.complete_password_change() to authenticated;

-- the owner may not flip the password flag directly; only via complete_password_change()
drop policy profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid()) and (select public.is_aal2()))
  with check (id = (select auth.uid()) and (select public.is_aal2()) and must_change_password = (select p.must_change_password from public.profiles p where p.id = (select auth.uid())));
