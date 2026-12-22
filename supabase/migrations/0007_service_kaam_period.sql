-- employee_services gains the Kaam period - the cloud half of local migration
-- v10.
--
-- Kaam From and Kaam Till move off `employees` and onto each service, the same
-- move the wage made in 0006: a Saathi can start the cooking in January and
-- take on the laundry in June, and one pair of dates on the person could only
-- ever describe one of those. So the period becomes a property of the job, and
-- "when did this Saathi work?" becomes the union of their service windows -
-- they were there that day if any one job covered it.
--
-- Three steps, in the order src/db/migrations/v10.ts uses:
--
--   1. add start_date and end_date to employee_services;
--   2. give every existing service the dates from its Saathi, so no window
--      changes on upgrade;
--   3. only then drop employees.start_date and employees.end_date, because
--      step 2 reads them.
--
-- APPLY THIS AFTER 0006 and BEFORE a client running the v10 code syncs. A push
-- naming employee_services.start_date against a project without the column
-- errors with something other than a duplicate-key, which src/services/sync.ts
-- rethrows - and that aborts the whole cycle, taking attendance with it.
--
-- Safe to re-run: every step is guarded.

begin;

-- =====================================================================
-- 1. the new columns
-- =====================================================================
-- `date`, not text: the cloud half has always used real date columns where the
-- local SQLite side stores 'YYYY-MM-DD' text, and PostgREST serialises a date
-- back as exactly that string - so the two agree without a conversion.
-- Nullable at both ends on purpose: no start recorded, or still going.
alter table public.employee_services
  add column if not exists start_date date;
alter table public.employee_services
  add column if not exists end_date date;

-- =====================================================================
-- 2. copy the dates across
-- =====================================================================
-- Guarded on the employees column still existing, so a re-run after step 3 is
-- a no-op rather than an error.
--
-- Tombstoned services included, and only where the service has no window of
-- its own yet: that is all of them on a first run, and exactly the ones a
-- half-finished run missed on a retry. A service that has since been given its
-- own period is not overwritten by the Saathi's.
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'employees' and column_name = 'start_date'
  ) then
    execute $mig$
      update public.employee_services s
         set start_date = e.start_date,
             end_date   = e.end_date
        from public.employees e
       where e.id = s.emp_id
         and s.start_date is null
         and s.end_date is null
    $mig$;
  end if;
end $$;

-- =====================================================================
-- 3. drop the old columns
-- =====================================================================
-- Last, because step 2 reads them.
alter table public.employees drop column if exists start_date;
alter table public.employees drop column if exists end_date;

commit;

-- Verification: expect the two date columns on employee_services, none left on
-- employees, and no service left without a window where its Saathi had one.
select column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'employee_services'
  and column_name in ('start_date', 'end_date')
order by column_name;

select count(*) as date_columns_left_on_employees
from information_schema.columns
where table_schema = 'public' and table_name = 'employees'
  and column_name in ('start_date', 'end_date');

-- A spot check for the move itself: how many services carry a period now, and
-- the earliest / latest either end reaches. Nothing to compare against once
-- step 3 has run, so this is a sanity read rather than an assertion.
select count(*)              as services,
       count(start_date)     as with_a_start,
       count(end_date)       as with_an_end,
       min(start_date)       as earliest_start,
       max(end_date)         as latest_end
from public.employee_services;
