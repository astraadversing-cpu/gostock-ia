alter table public.commands drop constraint commands_type_check;
alter table public.commands add constraint commands_type_check
  check (type in ('STOP_BOT','START_BOT','SET_MODE','CLOSE_POSITION','CLOSE_ALL','APPROVE_ORDER','REJECT_ORDER','CONVERT_SOL'));

-- Manual exit of one position (or all). Always allowed, also with the bot stopped.
create or replace function public.request_close_position(p_position uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_position is not null and not exists (select 1 from public.positions where id = p_position and user_id = uid and status = 'open') then
    raise exception 'posicao nao esta aberta';
  end if;
  insert into public.commands (user_id, type, payload)
  values (uid, case when p_position is null then 'CLOSE_ALL' else 'CLOSE_POSITION' end,
          case when p_position is null then '{}'::jsonb else jsonb_build_object('position_id', p_position) end);
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'position.close_requested', jsonb_build_object('position_id', p_position));
end $$;

-- Convert deposited SOL into USDC (trading capital), keeping a SOL reserve for network fees.
create or replace function public.request_convert_sol(p_amount numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); avail numeric;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'valor invalido'; end if;
  select coalesce(sum(amount), 0) into avail from public.ledger_entries where user_id = uid and account = 'available' and asset = 'SOL';
  if p_amount > avail - 0.03 then raise exception 'mantenha ao menos 0,03 SOL para taxas (disponivel para converter: %)', greatest(avail - 0.03, 0); end if;
  insert into public.commands (user_id, type, payload) values (uid, 'CONVERT_SOL', jsonb_build_object('amount', p_amount));
  insert into public.audit_log (user_id, actor, action, details) values (uid, 'owner', 'wallet.convert_requested', jsonb_build_object('amount_sol', p_amount));
end $$;

revoke execute on function public.request_close_position(uuid) from public, anon;
revoke execute on function public.request_convert_sol(numeric) from public, anon;
grant execute on function public.request_close_position(uuid) to authenticated;
grant execute on function public.request_convert_sol(numeric) to authenticated;
