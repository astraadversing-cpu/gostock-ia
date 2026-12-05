-- Opções binárias: move money inside Deriv (Deriv wallet ⇄ Options account) from the app.
-- Needs a Deriv token with the Payments scope; the engine runs the transfer and reports the result on the command row.

alter table public.commands drop constraint commands_type_check;
alter table public.commands add constraint commands_type_check
  check (type in ('STOP_BOT','START_BOT','SET_MODE','CLOSE_POSITION','CLOSE_ALL','APPROVE_ORDER','REJECT_ORDER','CONVERT_SOL','BINARY_TRANSFER'));

create or replace function public.request_binary_transfer(p_amount numeric, p_direction text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); cid uuid;
begin
  if uid is null or not public.is_aal2() then raise exception 'autenticacao com 2FA obrigatoria'; end if;
  if p_amount is null or p_amount <= 0 or p_amount > 10000 then raise exception 'valor invalido'; end if;
  if p_direction not in ('to_options', 'to_wallet') then raise exception 'direcao invalida'; end if;
  if not exists (select 1 from public.binary_settings where user_id = uid and credentials_at is not null) then
    raise exception 'conecte a Deriv primeiro';
  end if;
  insert into public.commands (user_id, type, payload)
  values (uid, 'BINARY_TRANSFER', jsonb_build_object('amount', round(p_amount, 2), 'direction', p_direction))
  returning id into cid;
  insert into public.audit_log (user_id, actor, action, details)
  values (uid, 'owner', 'binary.transfer_requested', jsonb_build_object('amount', round(p_amount, 2), 'direction', p_direction, 'command_id', cid));
  return cid;
end $$;

revoke execute on function public.request_binary_transfer(numeric, text) from public, anon;
grant execute on function public.request_binary_transfer(numeric, text) to authenticated;
