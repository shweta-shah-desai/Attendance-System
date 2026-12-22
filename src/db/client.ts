import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import type { SQLiteDatabase } from 'expo-sqlite';
import { DB_NAME } from './schema';
import { runMigrations } from './migrations';

let dbPromise: Promise<SQLiteDatabase> | null = null;

/**
 * The browser's wording for "somebody else already has this file open".
 *
 * On web, expo-sqlite keeps the database in OPFS and reaches it through a
 * `FileSystemSyncAccessHandle`, which is exclusive per file: a second opener
 * is refused outright rather than queued. Two things trigger it in practice -
 * a second tab on the app (clicking the confirmation link in a mail opens
 * one), and a Fast Refresh that reloaded this module while the previous
 * connection still held the handle. Native SQLite has no equivalent, so none
 * of this fires on a device.
 *
 * `InvalidStateError` is matched too: the same collision surfaces under that
 * name once a handle has been closed underneath an open connection.
 */
const LOCKED_RE = /NoModificationAllowedError|Access Handles cannot be created|InvalidStateError/i;

/** Shown on the splash screen, so it has to read as instructions, not a fault. */
export const DB_LOCKED_MESSAGE =
  'Hajari is already open in another tab or window. Close the others, then reload this page.';

const isLocked = (e: unknown): boolean =>
  LOCKED_RE.test(e instanceof Error ? `${e.name} ${e.message}` : String(e));

/** A Fast Refresh collision clears in milliseconds; a second tab never does. */
const OPEN_ATTEMPTS = 4;
const OPEN_RETRY_MS = 300;

async function openOnce(): Promise<SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  // WAL keeps reads fast while a write is in flight; foreign keys are off by
  // default in SQLite and we rely on ON DELETE CASCADE for attendance rows.
  await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  await runMigrations(db);
  return db;
}

/**
 * Web: give the access handle back when the page goes away, so a reload is
 * not left fighting its own previous connection for the file.
 *
 * `pagehide` rather than `beforeunload`: it also fires on the back/forward
 * cache path, and `beforeunload` is unreliable on mobile browsers.
 */
function releaseOnUnload(db: SQLiteDatabase): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  window.addEventListener(
    'pagehide',
    () => {
      dbPromise = null;
      void db.closeAsync().catch(() => {
        // The page is going away; a failed close has nowhere to be reported.
      });
    },
    { once: true },
  );
}

async function open(): Promise<SQLiteDatabase> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const db = await openOnce();
      releaseOnUnload(db);
      return db;
    } catch (e) {
      if (!isLocked(e)) throw e;
      // Out of attempts: say which of the two causes it is. The raw
      // DOMException names the API that failed, not the thing the user can do.
      if (attempt >= OPEN_ATTEMPTS) throw new Error(DB_LOCKED_MESSAGE);
      await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS * attempt));
    }
  }
}

/** Single shared connection for the whole app. */
export function getDb(): Promise<SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = open().catch((e) => {
      // A rejected promise must not stay cached. It used to, which made the
      // splash screen's "the login screen will retry the database" untrue:
      // every later caller was handed the same old failure forever, so a
      // transient lock turned into a permanently dead app until a reload.
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

/** Called once from the splash screen before anything reads data. */
export async function initDatabase(): Promise<void> {
  await getDb();
}

/** Test/maintenance helper - drops every row but keeps the schema. */
export async function wipeAllData(): Promise<void> {
  const db = await getDb();
  await db.execAsync(
    'DELETE FROM attendance; DELETE FROM employees; DELETE FROM holidays; DELETE FROM users;',
  );
}
