-- Owner request (dez/2026): tirar tudo da Deriv / opções binárias. A sala passa a ser a Sala Pump (memecoins).
-- Desconexão sem apagar nada: o robô de binárias fica desligado, o endereço de envio para a Deriv é revogado
-- e as funções da Deriv deixam de poder ser chamadas pelo app. O motor não tem mais código da Deriv.
-- Saldo que estiver na conta da Deriv continua lá; o GoStock só não conversa mais com ela.

update public.binary_settings set enabled = false, updated_at = now() where enabled;
update public.wallets set revoked_at = now() where kind = 'deriv' and revoked_at is null;

revoke execute on function public.set_deriv_credentials(text, text) from authenticated;
revoke execute on function public.clear_deriv_credentials() from authenticated;
revoke execute on function public.set_binary_settings(jsonb) from authenticated;
revoke execute on function public.request_binary_transfer(numeric, text) from authenticated;
revoke execute on function public.set_deriv_deposit_address(text) from authenticated;
revoke execute on function public.request_deriv_deposit(numeric) from authenticated;
revoke execute on function public.deriv_send_minimum() from authenticated;

alter table public.commands drop constraint commands_type_check;
alter table public.commands add constraint commands_type_check
  check (type in ('STOP_BOT','START_BOT','SET_MODE','CLOSE_POSITION','CLOSE_ALL','APPROVE_ORDER','REJECT_ORDER','CONVERT_SOL','BINARY_TRANSFER','PUMP_CLOSE'));

insert into public.audit_log (user_id, actor, action, details)
select id, 'owner', 'binary.disconnected', '{}'::jsonb from public.profiles;
