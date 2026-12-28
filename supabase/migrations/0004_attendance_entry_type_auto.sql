-- attendance.entry_type gains 'auto' - the mirror of local migration v6.
--
-- Why. Auto Hajari's "Generate Entry" stamps a whole month Present in one tap.
-- Those days were assumed rather than observed, and writing them as 'manual'
-- made them indistinguishable from a day somebody actually marked. Telling the
-- two apart is the point: when a wage is questioned, "this day was generated"
-- is a different answer from "this day was marked".
--
-- APPLY THIS BEFORE SHIPPING A BUILD THAT CONTAINS v6. The check below is what
-- the push runs into: a client that has already written entry_type = 'auto'
-- locally will have its sync rejected by this constraint until the constraint
-- allows the value, and the rows stay queued as pending_sync = 1 meanwhile.
-- Applying it early is harmless - no client writes 'auto' until v6 ships.
--
-- Existing rows are deliberately NOT back-filled, exactly as in v6: a row
-- already stamped 'manual' cannot be told apart from one a person made, so
-- guessing which past days came from Auto Hajari would invent history.
--
-- Safe to re-run.

begin;

-- The constraint is named by Postgres from the table and column, because 0001
-- declared it inline. `if exists` keeps a re-run from failing once it is gone.
alter table public.attendance
  drop constraint if exists attendance_entry_type_check;

alter table public.attendance
  add constraint attendance_entry_type_check
  check (entry_type in ('manual','admin-entered','auto'));

commit;

-- Verification: expect one row, whose definition lists all three values.
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.attendance'::regclass
  and conname = 'attendance_entry_type_check';
