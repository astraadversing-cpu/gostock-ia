-- profiles_update read profiles inside its own WITH CHECK, which Postgres rejects as
-- "infinite recursion detected in policy for relation profiles" (name and photo could not be saved).
-- The current must_change_password now comes from a SECURITY DEFINER helper that bypasses RLS.
create or replace function public.my_must_change_password()
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select p.must_change_password from public.profiles p where p.id = (select auth.uid())
$$;
revoke all on function public.my_must_change_password() from public, anon;
grant execute on function public.my_must_change_password() to authenticated;

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid()) and (select public.is_aal2()))
  with check (
    id = (select auth.uid())
    and (select public.is_aal2())
    and must_change_password is not distinct from (select public.my_must_change_password())
  );
