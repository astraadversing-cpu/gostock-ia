-- Owner UI preferences (sound, motion, notifications, dashboard layout)
create or replace function public.update_ui_prefs(p_prefs jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  merged jsonb;
begin
  if uid is null or not public.is_aal2() then
    raise exception 'autenticacao com 2FA obrigatoria';
  end if;
  if jsonb_typeof(p_prefs) <> 'object' or length(p_prefs::text) > 4096 then
    raise exception 'preferencias invalidas';
  end if;
  if exists (select 1 from jsonb_object_keys(p_prefs) k where k not in ('sound','motion','notifications','dashboard')) then
    raise exception 'chave de preferencia desconhecida';
  end if;
  update public.settings set ui_prefs = ui_prefs || p_prefs, updated_at = now()
  where user_id = uid returning ui_prefs into merged;
  return merged;
end $$;
revoke execute on function public.update_ui_prefs(jsonb) from public, anon;
grant execute on function public.update_ui_prefs(jsonb) to authenticated;

-- Profile edits are audited
create or replace function public.audit_profile_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.display_name is distinct from old.display_name or new.avatar_path is distinct from old.avatar_path then
    insert into public.audit_log (user_id, actor, action, details)
    values (new.id, 'owner', 'profile.updated', jsonb_build_object(
      'display_name_changed', new.display_name is distinct from old.display_name,
      'avatar_changed', new.avatar_path is distinct from old.avatar_path));
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.audit_profile_change() from public, anon, authenticated;
create trigger profiles_audit before update on public.profiles
for each row execute function public.audit_profile_change();

alter table public.profiles add constraint display_name_len check (display_name is null or char_length(display_name) between 1 and 60);
