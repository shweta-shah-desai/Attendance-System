-- attendance_payout - the cloud half of local migration v7.
--
-- One line per Saathi per month: the days they were present, the wage agreed
-- at the time, what the wage rules worked out, and what was actually handed
-- over. See src/db/schema.ts for why wage_amt is a snapshot rather than a
-- lookup, and why calc_payout and actual_payout are both kept.
--
-- This file creates the table, its updated_at trigger, its RLS policies and
-- its grants. It deliberately shipped BEFORE the sync spec: a spec pointing at
-- a table the project had not been given would make every push throw, which
-- aborts the whole cycle and would have stopped attendance syncing too. That
-- separate change has since landed - src/services/sync.ts now carries a fourth
-- spec and src/db/queries/sync.ts lists the table - so this migration must be
-- applied to the project before a client running that code syncs.
--
-- Safe to re-run.

begin;

-- numeric(12,2) rather than the local REAL: money should not drift, and a
-- half-day or a per-day rate that divides badly makes these fractional.
-- 12 digits is far more than a household wage needs and costs nothing.
create table if not exists public.attendance_payout (
  id             uuid primary key,
  owner_id       uuid not null references public.profiles(id) on delete cascade,
  emp_id         uuid not null references public.employees(id) on delete cascade,
  month          smallint not null check (month between 1 and 12),
  year           smallint not null check (year between 2000 and 2100),
  present_days   numeric(6,2) not null default 0 check (present_days >= 0),
  wage_amt       numeric(12,2) not null check (wage_amt >= 0),
  calc_payout    numeric(12,2) not null default 0 check (calc_payout >= 0),
  actual_payout  numeric(12,2) check (actual_payout is null or actual_payout >= 0),
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (emp_id, year, month)              -- matches schema.ts
);

-- The pull cursor is (owner_id, updated_at), the same shape the other tables
-- are indexed for.
create index if not exists attendance_payout_owner_updated_idx
  on public.attendance_payout (owner_id, updated_at);

-- ------------------------------------------------- updated_at maintenance
-- The sync cursor depends on updated_at being truthful, so a client must not
-- be able to set it. touch_updated_at() is the function 0001 defines.
drop trigger if exists trg_attendance_payout_touch on public.attendance_payout;
create trigger trg_attendance_payout_touch before update on public.attendance_payout
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------ Row Level Security
-- The anon key ships inside the APK and anyone can extract it. RLS is the only
-- thing standing between one household's payouts and another's. Not optional.
alter table public.attendance_payout enable row level security;

drop policy if exists attendance_payout_all on public.attendance_payout;

-- Scoped by owner_id. The with-check on insert/update is what stops a client
-- writing rows stamped with somebody else's owner_id.
create policy attendance_payout_all on public.attendance_payout
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- ------------------------------------------------------------- privileges
-- RLS filters rows, but it only runs *after* Postgres has checked table-level
-- privileges, so without this GRANT every query fails with "permission denied
-- for table" (42501) however correct the policy is. `authenticated` only:
-- an anonymous caller has no auth.uid(), so the policy would match zero rows
-- anyway, and no GRANT is a tighter answer than an empty result.
grant select, insert, update, delete
  on public.attendance_payout
  to authenticated;

commit;

-- Verification: expect the columns below, rls enabled, and one policy.
select column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'attendance_payout'
order by ordinal_position;

select relrowsecurity as rls_enabled
from pg_class where oid = 'public.attendance_payout'::regclass;

select policyname, cmd from pg_policies
where schemaname = 'public' and tablename = 'attendance_payout';
