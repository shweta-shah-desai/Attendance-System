/**
 * v12 - advance payments, and the two adjustment columns on a payout line.
 *
 * Until now the payout sheet could only say what the wage rules arrived at. A
 * household that handed over 2,000 in the middle of the month, or paid 300 on
 * top for a festival, had nowhere to write either down, so the sheet
 * overstated or understated what was actually owed and the difference lived in
 * somebody's head.
 *
 * Two steps:
 *
 *  1. create `advance_payment` - money given before payday, per Saathi, month
 *     and service;
 *  2. add `adv_amt` and `extra_amt` to `attendance_payout`, so a line carries
 *     the adjustments it was priced against rather than looking them up.
 *
 * Nothing is back-filled and nothing is re-priced. Both new columns default to
 * 0, which is exactly what every existing line means - no advance was recorded
 * and no extra was paid, because there was no way to record either - so no
 * payslip changes value on upgrade. `calc_payout` and `actual_payout` are not
 * touched at all.
 *
 * `ALTER TABLE ... ADD COLUMN` rather than a table rebuild, unlike v9: the
 * UNIQUE on `attendance_payout` is unchanged, and an added column is the one
 * schema change SQLite does in place. A rebuild would mean DROP TABLE, and
 * while that is safe on this leaf table it is still the heavier instrument for
 * a change that needs none of it.
 *
 * Every step is guarded, so a retry after a partial run is a no-op rather than
 * a duplicate-column failure.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 *
 * Never edit this file.
 */
import type { SQLiteDatabase } from 'expo-sqlite';

const CREATE_ADVANCE_PAYMENT_V12 = `
CREATE TABLE IF NOT EXISTS advance_payment (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL DEFAULT 'All',
  month         INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  year          INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  adv_amt       REAL    NOT NULL DEFAULT 0 CHECK (adv_amt >= 0),
  wage_amt      REAL    NOT NULL DEFAULT 0 CHECK (wage_amt >= 0),
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, year, month, service_name)
);`;

const CREATE_ADVANCE_INDEXES_V12 = `
CREATE INDEX IF NOT EXISTS idx_advance_emp_period  ON advance_payment (emp_id, year, month);
CREATE INDEX IF NOT EXISTS idx_advance_owner_period ON advance_payment (owner_id, year, month);
CREATE INDEX IF NOT EXISTS idx_advance_pending     ON advance_payment (pending_sync);
`;

/** The same trigger every syncable table carries - see ../schema.ts. */
const TOUCH_TRIGGER_V12 = `
CREATE TRIGGER IF NOT EXISTS trg_advance_payment_touch
AFTER UPDATE ON advance_payment
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE advance_payment
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export async function upV12(db: SQLiteDatabase): Promise<void> {
  // ------------------------------------------------ 1. advance_payment
  await db.execAsync(CREATE_ADVANCE_PAYMENT_V12);
  await db.execAsync(CREATE_ADVANCE_INDEXES_V12);
  await db.execAsync(TOUCH_TRIGGER_V12);

  // --------------------------------- 2. the two columns on a payout line
  // Guarded individually, so a retry does not fail on "duplicate column name".
  // A DEFAULT of 0 is what makes this a one-statement upgrade: it is what
  // every existing line already meant.
  const cols = await db.getAllAsync<{ name: string }>(
    'PRAGMA table_info(attendance_payout)',
  );
  if (!cols.some((c) => c.name === 'adv_amt')) {
    await db.execAsync(
      'ALTER TABLE attendance_payout ADD COLUMN adv_amt REAL NOT NULL DEFAULT 0 CHECK (adv_amt >= 0)',
    );
  }
  if (!cols.some((c) => c.name === 'extra_amt')) {
    await db.execAsync(
      'ALTER TABLE attendance_payout ADD COLUMN extra_amt REAL NOT NULL DEFAULT 0 CHECK (extra_amt >= 0)',
    );
  }
}
