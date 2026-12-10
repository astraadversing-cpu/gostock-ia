-- Eddy, 2026-12-10: restore the Sala Pump withdrawal from the app.
-- The function itself still requires an authenticated AAL2 (2FA) session,
-- an active registered withdrawal destination, and sufficient available balance.
grant execute on function public.request_pump_withdrawal(text, numeric) to authenticated;
