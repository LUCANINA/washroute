-- session_375_statement_applied_payment.sql
-- Loan check (read-only advisor), session 375, 2026-12-04.
--
-- WHICH PAYMENT a statement's "applied to principal / interest" figures describe.
-- Session 289 added applied_to_principal / applied_to_interest but nothing writes
-- them and nothing records which payment they belong to. On equal-payment loans
-- (EIDL $4,791 every month, every Ford, iBusiness) the amount cannot tell one
-- month's payment from the next: the SBA's 11/25 statement reports the 10/22
-- payment, and matching it by amount to the 11/23 payment would grade November
-- against October's figures.
--
--   applied_payment_date  the date the DOCUMENT prints for the payment it applied
--                         ("Last Payment Date", "11/09/2026 Payment Received",
--                         "11/05/26 Principal Payment Split Out"). NULL = it did
--                         not print one. Never computed.
--   applied_period        'YYYY-MM' the applied payment belongs to. Equals
--                         applied_payment_date's month when that is known; for a
--                         document that names only a period (iBusiness "Last
--                         Month") it is that period. NULL = unknown.
--
-- NULLABLE, NO DEFAULT, same discipline as balance_as_of (s284) and the s289
-- columns: a default would assert a fact no document stated.
-- No index: read on rows already fetched by loan_account_id.
-- No grants: existing table, explicit grants already in place.
ALTER TABLE public.loan_statements
  ADD COLUMN applied_payment_date date,
  ADD COLUMN applied_period text
    CONSTRAINT loan_statements_applied_period_fmt CHECK (applied_period ~ '^\d{4}-(0[1-9]|1[0-2])$');

COMMENT ON COLUMN public.loan_statements.applied_payment_date IS
  'Date the DOCUMENT prints for the payment whose split is in applied_to_principal/interest. NULL = not printed. Never computed.';
COMMENT ON COLUMN public.loan_statements.applied_period IS
  'YYYY-MM of the payment the applied split describes. NULL = unknown.';

-- ROLLBACK:
--   ALTER TABLE public.loan_statements
--     DROP COLUMN applied_payment_date,
--     DROP COLUMN applied_period;
