import type { SQLiteDatabase } from 'expo-sqlite';
import { SCHEMA_VERSION } from '../schema';
import { upV1 } from './v1';
import { upV2 } from './v2';
import { upV3 } from './v3';
import { upV4 } from './v4';
import { upV5 } from './v5';
import { upV6 } from './v6';
import { upV7 } from './v7';
import { upV8 } from './v8';
import { upV9 } from './v9';
import { upV10 } from './v10';
import { upV11 } from './v11';
import { upV12 } from './v12';

export interface Migration {
  version: number;
  name: string;
  /**
   * Set for table-rebuild migrations. `PRAGMA foreign_keys` is a no-op inside
   * a transaction, so a migration that drops and renames tables cannot turn it
   * off itself - the runner has to do it before opening the transaction. With
   * foreign keys left on, DROP TABLE performs an implicit DELETE FROM and
   * attendance's ON DELETE CASCADE deletes the register.
   */
  disableForeignKeys?: boolean;
  up: (db: SQLiteDatabase) => Promise<void>;
}

const v1: Migration = {
  version: 1,
  name: 'initial-schema',
  up: upV1,
};

const v2: Migration = {
  version: 2,
  name: 'uuid-keys-and-sync-columns',
  disableForeignKeys: true,
  up: upV2,
};

const v3: Migration = {
  version: 3,
  name: 'touch-trigger-respects-pending-sync',
  up: upV3,
};

const v4: Migration = {
  version: 4,
  name: 'users-join-date-and-holidays-index',
  up: upV4,
};

const v5: Migration = {
  version: 5,
  name: 'users-phone-nullable-not-unique',
  // No disableForeignKeys: nothing REFERENCES users, so dropping it cascades
  // nowhere. See the note at the top of ./v5.ts.
  up: upV5,
};

const v6: Migration = {
  version: 6,
  name: 'attendance-entry-type-auto',
  // No disableForeignKeys: only attendance is dropped, and nothing REFERENCES
  // it, so the implicit DELETE FROM cascades nowhere. See ./v6.ts.
  up: upV6,
};

const v7: Migration = {
  version: 7,
  name: 'attendance-payout-table',
  // No disableForeignKeys: nothing is dropped, so nothing can cascade.
  up: upV7,
};

const v8: Migration = {
  version: 8,
  name: 'employee-services-table',
  // No disableForeignKeys: ALTER TABLE DROP COLUMN rewrites rows in place and
  // deletes nothing, so none of the three ON DELETE CASCADEs pointing at
  // employees can fire. See ./v8.ts.
  up: upV8,
};

const v9: Migration = {
  version: 9,
  name: 'payout-line-per-service',
  // No disableForeignKeys: attendance_payout is a leaf - nothing REFERENCES
  // it - so the implicit DELETE FROM that DROP TABLE performs has no cascade
  // to fire. See ./v9.ts.
  up: upV9,
};

const v10: Migration = {
  version: 10,
  name: 'service-kaam-period',
  // No disableForeignKeys: ALTER TABLE ADD/DROP COLUMN rewrites rows in place
  // and deletes nothing, so none of the three ON DELETE CASCADEs pointing at
  // employees can fire. See ./v10.ts.
  up: upV10,
};

const v11: Migration = {
  version: 11,
  name: 'attendance-per-service',
  // No disableForeignKeys: attendance is a leaf - nothing REFERENCES it - so
  // the implicit DELETE FROM that DROP TABLE performs has no cascade to fire.
  // See ./v11.ts, and ./v6.ts which rebuilt the same table for the same reason.
  up: upV11,
};

const v12: Migration = {
  version: 12,
  name: 'advance-payment-and-payout-adjustments',
  // No disableForeignKeys: nothing is dropped - one CREATE TABLE and two
  // ALTER TABLE ADD COLUMNs - so no ON DELETE CASCADE can fire. See ./v12.ts.
  up: upV12,
};

/** Append new migrations here; never edit an already-shipped one. */
export const migrations: Migration[] = [
  v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12,
];

/**
 * Runs every migration newer than the database's current `user_version`.
 * Each migration is wrapped in its own transaction so a failure cannot leave
 * the schema half-applied.
 */
export async function runMigrations(db: SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;

  if (current >= SCHEMA_VERSION) return current;

  for (const migration of migrations) {
    if (migration.version <= current) continue;

    if (migration.disableForeignKeys) {
      await db.execAsync('PRAGMA foreign_keys = OFF');
    }
    try {
      await db.withTransactionAsync(async () => {
        await migration.up(db);
      });
      await db.execAsync(`PRAGMA user_version = ${migration.version}`);
    } finally {
      // Restored even if the migration threw, so the app never carries on
      // with foreign keys silently disabled.
      if (migration.disableForeignKeys) {
        await db.execAsync('PRAGMA foreign_keys = ON');
      }
    }
  }

  return SCHEMA_VERSION;
}
