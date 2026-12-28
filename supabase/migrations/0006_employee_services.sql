-- employee_services - the cloud half of local migration v8, and the payout
-- line per service of local migration v9.
--
-- The wage moves off `employees` and into a child table: one row per thing a
-- Saathi is paid to do. A household helper commonly does more than one job -
-- cooking on a monthly wage, extra cleaning paid by the day - and a single
-- wage_type/wage_amt pair could record only one of them. A Saathi's pay is now
-- the sum over their services, each priced over the same days worked.
--
-- Four steps, in an order that matters - the first three are the order of
-- src/db/migrations/v8.ts, and the fourth is src/db/migrations/v9.ts:
--
--   1. create employee_services, with its trigger, RLS and grants;
--   2. give every existing Saathi one service named "All" carrying the wage
--      they already have, so no payout or report changes value;
--   3. only then drop employees.wage_amt and employees.wage_type, because
--      step 2 reads them;
--   4. add attendance_payout.service_name and wage_type, and widen the month
--      UNIQUE to span the name - so a month is one line per service rather
--      than one flattened total, and each line can be re-priced from itself.
--
-- APPLY THIS BEFORE a client running the v8/v9 code syncs. A push naming
-- employee_services against a project without the table errors with something
-- other than a duplicate-key, which src/services/sync.ts rethrows - and that
-- aborts the whole cycle, taking attendance with it.
--
-- Safe to re-run: every step is guarded.

begin;

-- numeric(12,2) rather than the local REAL, and the integer wage_amt that
-- employees used: money should not drift, and a per-service rate is far more
-- likely to be a figure like 166.67 than a whole-rupee monthly salary. The
-- old CHECK (> 0) is relaxed to (>= 0) so a service recorded at no charge is
-- expressible rather than impossible.
create table if not exists public.employee_services (
  id            uuid primary key,
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  emp_id        uuid not null references public.employees(id) on delete cascade,
  service_name  text not null check (length(btrim(service_name)) > 0),
  wage_amt      numeric(12,2) not null check (wage_amt >= 0),
  wage_type     text not null check (wage_type in ('Monthly','Rokadi','Bi-weekly')),
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  -- Matches src/db/schema.ts. It is what stops the same job being entered
  -- twice and quietly doubling the wage it contributes.
  unique (emp_id, service_name)
);

-- The pull cursor is (owner_id, updated_at), the same shape as every other table.
create index if not exists employee_services_owner_updated_idx
  on public.employee_services (owner_id, updated_at);
create index if not exists employee_services_emp_idx
  on public.employee_services (emp_id);

-- ------------------------------------------------- updated_at maintenance
-- The sync cursor depends on updated_at being truthful, so a client must not
-- be able to set it. touch_updated_at() is the function 0001 defines.
drop trigger if exists trg_employee_services_touch on public.employee_services;
create trigger trg_employee_services_touch before update on public.employee_services
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------ Row Level Security
-- The anon key ships inside the APK and anyone can extract it. RLS is the only
-- thing standing between one household's wages and another's.
alter table public.employee_services enable row level security;

drop policy if exists employee_services_all on public.employee_services;

create policy employee_services_all on public.employee_services
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- RLS filters rows, but only after Postgres has checked table-level
-- privileges, so without this GRANT every query fails with 42501 however
-- correct the policy is.
grant select, insert, update, delete
  on public.employee_services
  to authenticated;

-- =====================================================================
-- 2. move the wage across
-- =====================================================================
-- Guarded on the column still existing, so a re-run after step 4 is a no-op
-- rather than an error.
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'employees' and column_name = 'wage_amt'
  ) then
    -- NOT EXISTS rather than ON CONFLICT DO NOTHING: the unique is on
    -- (emp_id, service_name), so the conflict form would silently skip a
    -- Saathi who had been given a differently named service between a failed
    -- run and this one, leaving their wage behind.
    --
    -- Tombstoned Saathi included, and their service tombstoned with them: a
    -- deleted row still syncs, and a live service hanging off a deleted Saathi
    -- would read as a wage still being owed.
    execute $mig$
      insert into public.employee_services
        (id, owner_id, emp_id, service_name, wage_amt, wage_type,
         deleted_at, created_at, updated_at)
      select gen_random_uuid(), e.owner_id, e.id, 'All', e.wage_amt, e.wage_type,
             e.deleted_at, e.created_at, e.created_at
        from public.employees e
       where not exists (
         select 1 from public.employee_services s where s.emp_id = e.id
       )
    $mig$;
  end if;
end $$;

-- =====================================================================
-- 3. drop the old columns
-- =====================================================================
-- Last of the v8 steps, because step 2 reads them.
alter table public.employees drop column if exists wage_amt;
alter table public.employees drop column if exists wage_type;

-- =====================================================================
-- 4. a payout line per service (v9)
-- =====================================================================
-- Step 2 gave the wage a service to live on; this gives the payout one. A
-- month stops being a single flattened total and becomes one line per thing
-- the Saathi is paid to do, each priced on its own wage over the same days
-- worked - which is the only shape a payslip can be read back out of.
--
-- DEFAULT 'All' is what makes the name a one-statement upgrade: every line
-- already in the table is one undivided total, which is exactly what "All"
-- names - the same name step 2 gives the migrated service. So no backfill is
-- needed for it and no stored amount changes. The default stays on the column
-- afterwards rather than being dropped, so a client that has not yet shipped
-- the v9 columns still writes a legal row.
alter table public.attendance_payout
  add column if not exists service_name text not null default 'All';

-- wage_type joins wage_amt on the line, and the pair is what lets a line be
-- re-priced from itself: wage_amt alone cannot say whether 9,000 is a monthly
-- salary (300 a day) or a Rokadi rate (9,000 a day), and step 3 just dropped
-- the employees column that used to answer that.
--
-- Added nullable, backfilled, then made NOT NULL - adding it NOT NULL outright
-- would need a blanket default, and 'Monthly' is the wrong answer for a Rokadi
-- line by a factor of 30.
alter table public.attendance_payout
  add column if not exists wage_type text;

-- calc_payout / present_days is the exact inverse of how calc_payout was
-- worked out, so a line with worked days says which rule priced it: the
-- per-day rate either equals wage_amt (Rokadi) or a thirtieth of it (anything
-- else). That is read off the line itself, which is the right source - it is
-- what the household was actually charged, even if the wage has changed since.
--
-- Monthly and Bi-weekly both price at a thirtieth here, so the inverse cannot
-- tell them apart; 'Monthly' is chosen and nothing is lost, because the two
-- produce identical money in this table and the line still recalculates to
-- exactly what it already holds.
--
-- A month with no worked day cannot be inverted (calc_payout is 0 too), and
-- nor can a wage of 0. Those fall back to the Saathi's own services, and only
-- when every one of them agrees - a mixture is not an answer, and guessing
-- between them would be inventing a number, so it lands on 'Monthly' and is
-- re-priced the next time Auto Calculation runs. Harmless: a month with no
-- days worked comes to 0 under either rule.
update public.attendance_payout p
   set wage_type = case
         when p.present_days > 0 and p.wage_amt > 0
              and abs(p.calc_payout / p.present_days - p.wage_amt) < 0.005 then 'Rokadi'
         when p.present_days > 0 and p.wage_amt > 0
              and abs(p.calc_payout / p.present_days - p.wage_amt / 30.0) < 0.005 then 'Monthly'
         else coalesce((
           select min(s.wage_type)
             from public.employee_services s
            where s.emp_id = p.emp_id
            group by s.emp_id
           having count(distinct s.wage_type) = 1
         ), 'Monthly')
       end
 where p.wage_type is null;

alter table public.attendance_payout
  alter column wage_type set default 'Monthly';
alter table public.attendance_payout
  alter column wage_type set not null;

-- The same three values employee_services allows, for the same reason: a type
-- outside them has no pricing rule, so it would be money nobody can work out.
alter table public.attendance_payout
  drop constraint if exists attendance_payout_wage_type_check;
alter table public.attendance_payout
  add constraint attendance_payout_wage_type_check
  check (wage_type in ('Monthly','Rokadi','Bi-weekly'));

-- Added separately from the column so a re-run cannot fall over on it, and
-- NOT VALID is deliberately not used: the rows are either pre-v9 'All' or
-- written by a client that already enforces the same rule locally.
alter table public.attendance_payout
  drop constraint if exists attendance_payout_service_name_check;
alter table public.attendance_payout
  add constraint attendance_payout_service_name_check
  check (length(btrim(service_name)) > 0);

-- The old UNIQUE allowed one line per (emp_id, year, month), which is now one
-- line too few: a Saathi with two services needs two. The replacement is a
-- unique *index* rather than a table constraint, because
-- `create unique index if not exists` is re-runnable while `add constraint` is
-- not. Nothing depends on it being a constraint - src/services/sync.ts upserts
-- on the primary key and only reads the duplicate-key SQLSTATE, which an index
-- raises identically.
--
-- Dropped by what it constrains rather than by the name 0005 happened to get
-- from Postgres: leaving the narrow UNIQUE in place is the one failure here
-- that would not announce itself until a household with a second service found
-- their payout rejected, so it is worth not depending on a generated name.
do $$
declare
  con text;
begin
  for con in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.attendance_payout'::regclass
       and c.contype = 'u'
       and (
         select array_agg(a.attname::text order by a.attname)
           from unnest(c.conkey) k
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k
       ) = array['emp_id', 'month', 'year']
  loop
    execute format('alter table public.attendance_payout drop constraint %I', con);
  end loop;
end $$;

create unique index if not exists attendance_payout_emp_period_service_key
  on public.attendance_payout (emp_id, year, month, service_name);

commit;

-- Verification: expect the service columns, rls enabled, one policy, every
-- Saathi carrying at least one service, and no wage columns left on employees.
select column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'employee_services'
order by ordinal_position;

select relrowsecurity as rls_enabled
from pg_class where oid = 'public.employee_services'::regclass;

select policyname, cmd from pg_policies
where schemaname = 'public' and tablename = 'employee_services';

select count(*) as saathi_without_a_service
from public.employees e
where not exists (select 1 from public.employee_services s where s.emp_id = e.id);

select count(*) as wage_columns_left_on_employees
from information_schema.columns
where table_schema = 'public' and table_name = 'employees'
  and column_name in ('wage_amt', 'wage_type');

-- And the v9 step: expect service_name and wage_type present and NOT NULL,
-- no line left without a name, every line's stored amounts still reproducible
-- from its own pair, the old month UNIQUE gone and the per-service one in its
-- place.
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'attendance_payout'
  and column_name in ('service_name', 'wage_type')
order by column_name;

select count(*) as payout_lines_without_a_service_name
from public.attendance_payout
where service_name is null or length(btrim(service_name)) = 0;

-- Expect 0. Every line must still price to what it already stores, or the
-- recovered wage_type is wrong and a re-generate would move the money.
select count(*) as payout_lines_that_no_longer_reprice
from public.attendance_payout
where abs(
        case when wage_type = 'Rokadi' then wage_amt else wage_amt / 30.0 end
          * present_days
        - calc_payout
      ) > 0.01;

select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'attendance_payout'
order by indexname;
