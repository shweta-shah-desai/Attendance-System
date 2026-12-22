/**
 * v11 - attendance is recorded per service, not per Saathi per day.
 *
 * The last column of the set that moved in v8 and v10: the wage, then the Kaam
 * period, and now the day itself. A Saathi who cooks on a monthly wage and
 * cleans by the day can be there for one job and not the other, and one row
 * per (Saathi, date) could not say so - every service was credited with every
 * day, which is exactly what `src/utils/wage.ts` used to note it could not
 * avoid. So `service_name` joins the row and the UNIQUE grows to span it.
 *
 * Three steps:
 *
 *  1. build the new table and copy every existing mark into it, stamped with
 *     the Saathi's *first* service - the spec's default for an existing row;
 *  2. swap it in;
 *  3. put the indexes and the touch trigger back.
 *
 * "First" is the earliest service that Saathi has: live before tombstoned, then
 * oldest by `created_at`, then alphabetical. For almost every register that is
 * the one "All" row v8 created, so nothing changes in practice - and where a
 * household has already split the work up, the oldest service is the one their
 * existing marks were being paid against anyway. A Saathi with no service at
 * all falls back to the name "All", which is what the next Generate would
 * create for them.
 *
 * A table rebuild rather than ALTER TABLE: the column could be added in place,
 * but the UNIQUE is a table constraint and no ALTER widens one. The rebuild is
 * safe here for the same reason v6's was - `attendance` is a leaf. Nothing
 * REFERENCES it, so the implicit DELETE FROM that DROP TABLE performs has no
 * ON DELETE CASCADE to fire, and the runner's `disableForeignKeys` escape
 * hatch stays unused. Its own foreign key *to* employees is unaffected by
 * being dropped.
 *
 * Every step is guarded, so a retry after a partial run is a no-op rather than
 * a second copy.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 *
 * Never edit this file.
 */
import type { SQLiteDatabase } from 'expo-sqlite';

const CREATE_ATTENDANCE_NEW_V11 = `
CREATE TABLE IF NOT EXISTS attendance_new (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL DEFAULT 'All',
  date          TEXT    NOT NULL,
  time_in       TEXT,
  time_out      TEXT,
  status        TEXT    NOT NULL CHECK (
                  status IN ('Present','Absent','Half-day','WFH','Leave','Holiday','Weekend')
                ),
  remarks       TEXT,
  entry_type    TEXT    NOT NULL DEFAULT 'manual' CHECK (entry_type IN ('manual','admin-entered','auto')),
  entered_by    TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, date, service_name)
);`;

/**
 * The Saathi's first service, as a correlated subquery.
 *
 * A tombstoned service still counts if it is all they have: the mark was made
 * against work that was on record at the time, and dropping the name would
 * lose which job the day belonged to. Live ones are preferred so an active
 * service wins over one that was removed.
 */
const FIRST_SERVICE_SQL = `
  COALESCE((
    SELECT s.service_name
      FROM employee_services s
     WHERE s.emp_id = attendance.emp_id
     ORDER BY (s.deleted_at IS NOT NULL), s.created_at, s.service_name
     LIMIT 1
  ), 'All')`;

/**
 * The copy.
 *
 * `id` is carried over, not re-minted: the cloud row has the same primary key,
 * so a re-pushed mark updates what is already there instead of arriving as a
 * duplicate of itself. `pending_sync` is carried over too - a mark that was
 * still queued stays queued, and one already pushed is not re-uploaded just
 * because the table was rebuilt. The cloud learns the same column from 0008,
 * which fills it the same way.
 */
const COPY_ATTENDANCE_V11 = `
INSERT INTO attendance_new
  (id, owner_id, emp_id, service_name, date, time_in, time_out, status, remarks,
   entry_type, entered_by, pending_sync, deleted_at, created_at, updated_at)
SELECT id, owner_id, emp_id, ${FIRST_SERVICE_SQL}, date, time_in, time_out, status, remarks,
       entry_type, entered_by, pending_sync, deleted_at, created_at, updated_at
  FROM attendance;`;

const CREATE_ATTENDANCE_INDEXES_V11 = `
CREATE INDEX IF NOT EXISTS idx_attendance_date     ON attendance (date);
CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance (emp_id, date);
CREATE INDEX IF NOT EXISTS idx_attendance_pending  ON attendance (pending_sync);
`;

/** The same trigger every syncable table carries - see ../schema.ts. */
const TOUCH_TRIGGER_V11 = `
CREATE TRIGGER IF NOT EXISTS trg_attendance_touch
AFTER UPDATE ON attendance
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE attendance
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export async function upV11(db: SQLiteDatabase): Promise<void> {
  // A retry that already swapped the table in has nothing to do.
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(attendance)');
  if (cols.some((c) => c.name === 'service_name')) return;

  // ------------------------------------------------- 1. build and copy
  // Dropped first, not just guarded with IF NOT EXISTS: a previous attempt
  // that failed between the copy and the swap would leave a *populated*
  // scratch table, and copying into it again would double every mark.
  await db.execAsync('DROP TABLE IF EXISTS attendance_new');
  await db.execAsync(CREATE_ATTENDANCE_NEW_V11);
  await db.execAsync(COPY_ATTENDANCE_V11);

  // ------------------------------------------------------- 2. the swap
  await db.execAsync('DROP TABLE attendance');
  await db.execAsync('ALTER TABLE attendance_new RENAME TO attendance');

  // --------------------------------------- 3. indexes and the trigger
  // Both went with the old table: an index belongs to the table it is on, and
  // the trigger was defined on a name that no longer exists.
  await db.execAsync(CREATE_ATTENDANCE_INDEXES_V11);
  await db.execAsync(TOUCH_TRIGGER_V11);
}
