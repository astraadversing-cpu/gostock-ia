-- Sala Pump: meta de lucro proporcional ao saldo (até R$ 15), gravada em cada posição na compra.
alter table public.pump_positions add column if not exists target_usd numeric;
