import type { SQLiteDatabase } from 'expo-sqlite';

/**
 * v6 - `attendance.entry_type` gains 'auto'.
 *
 * Auto Hajari's Generate Entry stamps a whole month Present in one tap. Those
 * days were assumed rather than observed, and until now they were written as
 * 'manual', indistinguishable from a day somebody actually marked. Telling the
 * two apart is the point: when a wage is questioned, "this day was generated"
 * is a different answer from "this day was marked".
 *
 * SQLite cannot ALTER a CHECK constraint, so widening it is a table rebuild.
 *
 * Like v5 and unlike v2, this needs no foreign-key dance. v2 dropped
 * `employees`, the parent, whose ON DELETE CASCADE would have taken the whole
 * register down with it. Here only `attendance` is dropped - the child - and
 * nothing REFERENCES it, so the implicit DELETE FROM that DROP TABLE performs
 * cascades nowhere. That is why this migration is not registered with
 * `disableForeignKeys`.
 *
 * Existing rows are deliberately NOT back-filled. A row already stamped
 * 'manual' cannot be told apart from one a person made, so guessing which
 * past days came from Auto Hajari would invent history. 'auto' starts
 * accumulating from here.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 */

const CREATE_ATTENDANCE_NEW_V6 = `
CREATE TABLE attendance_new (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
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
  UNIQUE (emp_id, date)
);`;

const CREATE_INDEXES_V6 = `
CREATE INDEX IF NOT EXISTS idx_attendance_date     ON attendance (date);
CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance (emp_id, date);
CREATE INDEX IF NOT EXISTS idx_attendance_pending  ON attendance (pending_sync);
`;

const touchTriggerV6 = (table: string) => `
CREATE TRIGGER IF NOT EXISTS trg_${table}_touch
AFTER UPDATE ON ${table}
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE ${table}
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export async function upV6(db: SQLiteDatabase): Promise<void> {
  // Guard so the migration is harmless if it somehow runs twice. The stored
  // DDL is the constraint, so reading it back is the cheapest honest test of
  // whether the widening has already happened.
  const table = await db.getFirstAsync<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attendance'",
  );
  if (table?.sql?.includes("'auto'")) return;

  await db.execAsync(CREATE_ATTENDANCE_NEW_V6);

  // The column list is spelled out rather than `SELECT *` so a future column
  // added to the live table cannot silently change what this copies.
  //
  // pending_sync comes across as it stands: a row that has not been pushed yet
  // has to stay queued, or the rebuild would quietly strand it offline.
  await db.execAsync(`
    INSERT INTO attendance_new
      (id, owner_id, emp_id, date, time_in, time_out, status, remarks,
       entry_type, entered_by, pending_sync, deleted_at, created_at, updated_at)
    SELECT
       id, owner_id, emp_id, date, time_in, time_out, status, remarks,
       entry_type, entered_by, pending_sync, deleted_at, created_at, updated_at
    FROM attendance;`);

  await db.execAsync('DROP TABLE attendance;');
  await db.execAsync('ALTER TABLE attendance_new RENAME TO attendance;');

  // The indexes and the trigger went with the dropped table.
  await db.execAsync(CREATE_INDEXES_V6);
  await db.execAsync('DROP TRIGGER IF EXISTS trg_attendance_touch;');
  await db.execAsync(touchTriggerV6('attendance'));
}
