-- attendance gains service_name - the cloud half of local migration v11.
--
-- The last of the three columns that moved out of a one-row-per-person shape:
-- the wage in 0006, the Kaam period in 0007, and the day itself here. A Saathi
-- who cooks on a monthly wage and cleans by the day can be there for one job
-- and not the other, and a single row per (emp_id, date) could only ever
-- credit every service with every day.
--
-- Three steps:
--
--   1. add attendance.service_name, defaulting to 'All';
--   2. fill it on every existing mark with that Saathi's *first* service - the
--      spec's default for an existing row;
--   3. widen the day UNIQUE to span the name, so a day can hold one mark per
--      job.
--
-- APPLY THIS AFTER 0007 and BEFORE a client running the v11 code syncs. A push
-- naming attendance.service_name against a project without the column errors
-- with something other than a duplicate-key, which src/services/sync.ts
-- rethrows - and that aborts the whole cycle.
--
-- Safe to re-run: every step is guarded.

begin;

-- =====================================================================
-- 1. the new column
-- =====================================================================
-- DEFAULT 'All' is what keeps this a one-statement upgrade for the column
-- itself: it is the name every pre-v11 mark effectively carried, and the name
-- 0006 gives a Saathi whose work has not been split up. The default stays on
-- the column afterwards rather than being dropped, so a client that has not
-- yet shipped the v11 code still writes a legal row.
alter table public.attendance
  add column if not exists service_name text not null default 'All';

alter table public.attendance
  drop constraint if exists attendance_service_name_check;
alter table public.attendance
  add constraint attendance_service_name_check
  check (length(btrim(service_name)) > 0);

-- =====================================================================
-- 2. the first service of each Saathi
-- =====================================================================
-- "First" is the earliest service that Saathi has: live before tombstoned,
-- then oldest by created_at, then alphabetical - the same order
-- src/db/migrations/v11.ts uses, so both halves of a household's data end up
-- with the same name on the same mark.
--
-- A tombstoned service still counts if it is all they have: the mark was made
-- against work that was on record at the time, and dropping the name would
-- lose which job the day belonged to. A Saathi with no service at all keeps
-- the column default.
--
-- Only rows still on the default are touched, so a re-run cannot overwrite a
-- name a client has since pushed.
update public.attendance a
   set service_name = s.service_name
  from (
    select distinct on (emp_id) emp_id, service_name
      from public.employee_services
     order by emp_id, (deleted_at is not null), created_at, service_name
  ) s
 where s.emp_id = a.emp_id
   and a.service_name = 'All'
   and s.service_name <> 'All';

-- =====================================================================
-- 3. one mark per day per service
-- =====================================================================
-- The old UNIQUE allowed one mark per (emp_id, date), which is now one too
-- few. Dropped by what it constrains rather than by the name Postgres happened
-- to generate - the same approach 0006 takes for the payout key, and for the
-- same reason: leaving the narrow UNIQUE in place would not announce itself
-- until a household marking a second service found the row rejected.
do $$
declare
  con text;
begin
  for con in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.attendance'::regclass
       and c.contype = 'u'
       and (
         select array_agg(att.attname::text order by att.attname)
           from unnest(c.conkey) k
           join pg_attribute att on att.attrelid = c.conrelid and att.attnum = k
       ) = array['date', 'emp_id']
  loop
    execute format('alter table public.attendance drop constraint %I', con);
  end loop;
end $$;

-- A unique *index* rather than a constraint, because
-- `create unique index if not exists` is re-runnable while `add constraint` is
-- not. Nothing depends on it being a constraint - src/services/sync.ts upserts
-- on the primary key and only reads the duplicate-key SQLSTATE, which an index
-- raises identically.
create unique index if not exists attendance_emp_date_service_key
  on public.attendance (emp_id, date, service_name);

commit;

-- Verification: expect service_name present, NOT NULL and defaulting to 'All';
-- no mark left without a name; the old day UNIQUE gone and the per-service one
-- in its place.
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'attendance'
  and column_name = 'service_name';

select count(*) as marks_without_a_service_name
from public.attendance
where service_name is null or length(btrim(service_name)) = 0;

-- How the backfill landed: how many marks sit under each name. A register that
-- has never split the work up shows one row, 'All'.
select service_name, count(*) as marks
from public.attendance
group by service_name
order by marks desc;

select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'attendance'
order by indexname;
