-- Rendimento (Jupiter Lend): "earn" = USDC in the vault, "interest" = interest income (negative balance).
alter table public.ledger_entries drop constraint ledger_entries_account_check;
alter table public.ledger_entries add constraint ledger_entries_account_check
  check (account = any (array['external','available','reserved','positions','withdrawing','fees','realized_pnl','conversion','earn','interest']));
