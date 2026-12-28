import type { SQLiteDatabase } from 'expo-sqlite';

/**
 * v5 - `users.phone` stops being an identity.
 *
 * Email is the credential from Phase 7 on (see version_nov26.md); the mobile
 * number is kept, stored and synced, but is now ordinary information. Two
 * constraints have to go for that to be true:
 *
 *   * `NOT NULL` - an email-only account has no number to supply, so a signup
 *     would fail on the very first local write.
 *   * `UNIQUE` - a number that is not an identity has no business being
 *     unique, and the constraint would only surface as a failure when two
 *     registers happened to share one.
 *
 * SQLite cannot ALTER a column's constraints, so this is a table rebuild.
 *
 * Unlike v2, it needs no foreign-key dance: nothing REFERENCES users - not
 * `employees.owner_id`, not `attendance.entered_by` - so DROP TABLE users
 * cascades nowhere. v2 needed `disableForeignKeys` because it dropped
 * `employees` and `attendance`, whose ON DELETE CASCADE would have emptied the
 * register. That is not in play here, which is why this migration is not
 * registered with that flag.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * v2, v3 and v4 copy theirs: a migration must keep running the SQL it shipped
 * with, even after schema.ts moves on.
 */

const CREATE_USERS_NEW_V5 = `
CREATE TABLE users_new (
  id            TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  email_id      TEXT,
  phone         TEXT,
  resi_address  TEXT,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  join_date     TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);`;

const touchTriggerV5 = (table: string) => `
CREATE TRIGGER IF NOT EXISTS trg_${table}_touch
AFTER UPDATE ON ${table}
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE ${table}
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export async function upV5(db: SQLiteDatabase): Promise<void> {
  // Guard so the migration is harmless if it somehow runs twice: a rebuilt
  // table has no UNIQUE index on phone, which is the cheapest thing to detect.
  const indexes = await db.getAllAsync<{ name: string; unique: number; origin: string }>(
    'PRAGMA index_list(users)',
  );
  const phoneIsUnique = await (async () => {
    for (const idx of indexes) {
      if (!idx.unique) continue;
      const cols = await db.getAllAsync<{ name: string }>(
        `PRAGMA index_info(${JSON.stringify(idx.name)})`,
      );
      if (cols.some((c) => c.name === 'phone')) return true;
    }
    return false;
  })();
  if (!phoneIsUnique) return;

  await db.execAsync(CREATE_USERS_NEW_V5);

  // The column list is spelled out rather than `SELECT *` so a future column
  // added to the live table cannot silently change what this copies.
  //
  // NULLIF normalises '' to NULL: the old cloud trigger wrote an empty string
  // when no number was supplied, and "no number" should have exactly one
  // representation now that it is allowed. 0003 does the same server-side.
  await db.execAsync(`
    INSERT INTO users_new
      (id, name, email_id, phone, resi_address, status, join_date,
       pending_sync, deleted_at, created_at, updated_at)
    SELECT
       id, name, email_id, NULLIF(TRIM(phone), ''), resi_address, status, join_date,
       pending_sync, deleted_at, created_at, updated_at
    FROM users;`);

  await db.execAsync('DROP TABLE users;');
  await db.execAsync('ALTER TABLE users_new RENAME TO users;');

  // The trigger went with the dropped table. There are no indexes on users to
  // restore - the UNIQUE on phone was the only one, and removing it is the
  // point of this migration.
  await db.execAsync('DROP TRIGGER IF EXISTS trg_users_touch;');
  await db.execAsync(touchTriggerV5('users'));
}
