-- Applied once by the administrator (not a schema change): the owner e-mail is fictitious,
-- so the account was confirmed directly and the action was recorded in audit_log.
-- update auth.users set email_confirmed_at = now() where email = 'sacuringa@gmail.com' and email_confirmed_at is null;
select 1;
