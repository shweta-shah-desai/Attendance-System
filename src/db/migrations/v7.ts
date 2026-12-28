import type { SQLiteDatabase } from 'expo-sqlite';

/**
 * v7 - the `attendance_payout` table.
 *
 * One line per Saathi per month: the days they were present, the wage that was
 * agreed at the time, what the wage rules worked out, and what was actually
 * handed over. See ../schema.ts for why `wage_amt` is a snapshot and why
 * `calc_payout` and `actual_payout` are both kept.
 *
 * A plain CREATE TABLE, so this is the cheap kind of migration: nothing is
 * dropped, nothing is copied, no existing row is read or rewritten, and no
 * foreign-key dance is needed. `IF NOT EXISTS` throughout makes it a no-op on
 * a second run.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 */

const CREATE_ATTENDANCE_PAYOUT_V7 = `
CREATE TABLE IF NOT EXISTS attendance_payout (
  id             TEXT    PRIMARY KEY,
  owner_id       TEXT    NOT NULL,
  emp_id         TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month          INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  year           INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  present_days   REAL    NOT NULL DEFAULT 0 CHECK (present_days >= 0),
  wage_amt       REAL    NOT NULL CHECK (wage_amt >= 0),
  calc_payout    REAL    NOT NULL DEFAULT 0 CHECK (calc_payout >= 0),
  actual_payout  REAL    CHECK (actual_payout IS NULL OR actual_payout >= 0),
  pending_sync   INTEGER NOT NULL DEFAULT 1,
  deleted_at     TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, year, month)
);`;

const CREATE_PAYOUT_INDEXES_V7 = `
CREATE INDEX IF NOT EXISTS idx_payout_emp_period   ON attendance_payout (emp_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_owner_period ON attendance_payout (owner_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_pending      ON attendance_payout (pending_sync);
`;

/**
 * The same trigger every syncable table carries: the database owns
 * `updated_at` and raises `pending_sync`, so no query file has to remember to
 * mark a row dirty. Without it a payout edit would never be queued for upload.
 */
const touchTriggerV7 = (table: string) => `
CREATE TRIGGER IF NOT EXISTS trg_${table}_touch
AFTER UPDATE ON ${table}
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE ${table}
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export async function upV7(db: SQLiteDatabase): Promise<void> {
  await db.execAsync(CREATE_ATTENDANCE_PAYOUT_V7);
  await db.execAsync(CREATE_PAYOUT_INDEXES_V7);
  await db.execAsync(touchTriggerV7('attendance_payout'));
}
