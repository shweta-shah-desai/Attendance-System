-- advance_payment, and two adjustment columns on attendance_payout - the
-- cloud half of local migration v12.
--
-- Until now the payout sheet could only say what the wage rules arrived at. A
-- household that handed over 2,000 mid-month, or paid 300 on top for a
-- festival, had nowhere to write either down. So:
--
--   1. attendance_payout gains adv_amt and extra_amt, both defaulting to 0 -
--      which is exactly what every existing line already meant;
--   2. advance_payment is created, with the table, its updated_at trigger, its
--      RLS policies and its grants.
--
-- Payable is calc_payout + extra_amt - adv_amt. Nothing here computes it: the
-- client owns the arithmetic and this table stores its inputs, the same way
-- calc_payout is a stored client computation rather than a generated column.
--
-- APPLY THIS AFTER 0008 and BEFORE a client running the v12 code syncs. A push
-- naming attendance_payout.adv_amt or the advance_payment table against a
-- project without them errors with something other than a duplicate-key, which
-- src/services/sync.ts rethrows - and that aborts the whole cycle, taking
-- attendance down with it.
--
-- Safe to re-run: every step is guarded.

begin;

-- =====================================================================
-- 1. the two adjustment columns
-- =====================================================================
-- numeric(12,2) to match the other money columns on this table: money should
-- not drift, and an advance against a per-day rate that divides badly is
-- fractional.
--
-- NOT NULL DEFAULT 0 rather than nullable, unlike actual_payout: "no advance"
-- and "an advance of nothing" are the same fact, whereas "not paid yet" and
-- "paid nothing" are not. The default stays on the column afterwards rather
-- than being dropped, so a client that has not yet shipped the v12 code still
-- writes a legal row.
alter table public.attendance_payout
  add column if not exists adv_amt numeric(12,2) not null default 0;

alter table public.attendance_payout
  add column if not exists extra_amt numeric(12,2) not null default 0;

alter table public.attendance_payout
  drop constraint if exists attendance_payout_adv_amt_check;
alter table public.attendance_payout
  add constraint attendance_payout_adv_amt_check check (adv_amt >= 0);

alter table public.attendance_payout
  drop constraint if exists attendance_payout_extra_amt_check;
alter table public.attendance_payout
  add constraint attendance_payout_extra_amt_check check (extra_amt >= 0);

-- =====================================================================
-- 2. advance_payment
-- =====================================================================
-- service_name is here even though an advance is a single sum of cash, because
-- everything downstream of it is per service: attendance_payout is one line per
-- job, and a Payable that is not per job cannot be read back out of the sheet.
-- See src/db/schema.ts for the rest of the reasoning, including why wage_amt is
-- a snapshot that nothing is calculated from.
--
-- The unique matches schema.ts: one advance figure per job per month. A
-- household that hands over cash twice raises that figure rather than adding a
-- second row - there is no date column here to tell two rows apart, so a second
-- row would be indistinguishable from a duplicate and would double the
-- deduction.
create table if not exists public.advance_payment (
  id            uuid primary key,
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  emp_id        uuid not null references public.employees(id) on delete cascade,
  service_name  text not null default 'All',
  month         smallint not null check (month between 1 and 12),
  year          smallint not null check (year between 2000 and 2100),
  adv_amt       numeric(12,2) not null default 0 check (adv_amt >= 0),
  wage_amt      numeric(12,2) not null default 0 check (wage_amt >= 0),
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (emp_id, year, month, service_name)   -- matches schema.ts
);

-- The pull cursor is (owner_id, updated_at), the same shape every other table
-- is indexed for.
create index if not exists advance_payment_owner_updated_idx
  on public.advance_payment (owner_id, updated_at);

-- ------------------------------------------------- updated_at maintenance
-- The sync cursor depends on updated_at being truthful, so a client must not
-- be able to set it. touch_updated_at() is the function 0001 defines.
drop trigger if exists trg_advance_payment_touch on public.advance_payment;
create trigger trg_advance_payment_touch before update on public.advance_payment
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------ Row Level Security
-- The anon key ships inside the APK and anyone can extract it. RLS is the only
-- thing standing between one household's advances and another's. Not optional.
alter table public.advance_payment enable row level security;

drop policy if exists advance_payment_all on public.advance_payment;

-- Scoped by owner_id. The with-check on insert/update is what stops a client
-- writing rows stamped with somebody else's owner_id.
create policy advance_payment_all on public.advance_payment
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- ------------------------------------------------------------- privileges
-- RLS filters rows, but it only runs *after* Postgres has checked table-level
-- privileges, so without this GRANT every query fails with "permission denied
-- for table" (42501) however correct the policy is. `authenticated` only: an
-- anonymous caller has no auth.uid(), so the policy would match zero rows
-- anyway, and no GRANT is a tighter answer than an empty result.
grant select, insert, update, delete
  on public.advance_payment
  to authenticated;

commit;

-- =====================================================================
-- Verification
-- =====================================================================
-- Expect adv_amt and extra_amt on attendance_payout, both numeric and NOT NULL.
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name = 'attendance_payout'
  and column_name in ('adv_amt', 'extra_amt')
order by column_name;

-- Expect the advance_payment columns below, rls enabled, and one policy.
select column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'advance_payment'
order by ordinal_position;

select relrowsecurity as rls_enabled
from pg_class where oid = 'public.advance_payment'::regclass;

select policyname, cmd from pg_policies
where schemaname = 'public' and tablename = 'advance_payment';
