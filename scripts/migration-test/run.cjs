/**
 * Verifies the v1 -> v2 migration against a real SQLite database.
 *
 *   node scripts/migration-test/run.cjs      (or: npm run test:migration)
 *
 * The one irreversible step in the cloud migration is the UUID rebuild: it
 * drops and recreates users / employees / attendance on a device that already
 * holds somebody's real register. A bug there destroys data that has no backup
 * yet, and "it typechecked" proves nothing about it.
 *
 * So this seeds a v1 database with the awkward cases (two households, a Saathi
 * with no creator, attendance with a null entered_by) and drives the *real*
 * compiled upV1/upV2 through an adapter over node:sqlite - the same code that
 * runs on the phone, not a reimplementation. src/db/migrations/v2.ts is
 * compiled on the fly; expo-crypto is swapped for node:crypto, which provides
 * the same randomUUID.
 *
 * See also fk-control.cjs, which shows what happens without the runner's
 * `disableForeignKeys` toggle.
 */
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const { join } = require('node:path');

const ROOT = join(__dirname, '..', '..');
const OUT = join(__dirname, 'build');
const OUT_REL = 'scripts/migration-test/build';

/** expo-crypto is native; point it at the node:crypto stub instead. */
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'expo-crypto') return require.resolve('./stub-expo-crypto.cjs');
  return resolveFilename.call(this, request, ...rest);
};

function compileMigrations() {
  // shell:true because npx is a .cmd shim on Windows, which execFile cannot
  // spawn directly - which in turn means no argument may contain a space, so
  // the output directory is passed relative to ROOT rather than absolute.
  // (This project's own path has a space in it.)
  execFileSync(
    'npx',
    [
      'tsc',
      '--ignoreConfig',
      'src/db/migrations/v1.ts',
      'src/db/migrations/v2.ts',
      'src/db/migrations/v3.ts',
      'src/db/migrations/v4.ts',
      'src/db/migrations/v5.ts',
      'src/db/migrations/v6.ts',
      'src/db/migrations/v7.ts',
      'src/db/migrations/v8.ts',
      'src/db/migrations/v9.ts',
      'src/db/migrations/v10.ts',
      'src/db/migrations/v11.ts',
      'src/db/migrations/v12.ts',
      '--outDir',
      OUT_REL,
      '--module',
      'commonjs',
      '--target',
      'es2020',
      '--esModuleInterop',
      '--skipLibCheck',
      '--rootDir',
      '.',
    ],
    { cwd: ROOT, stdio: 'inherit', shell: true },
  );
}

const { DatabaseSync } = require('node:sqlite');
const { rmSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');

compileMigrations();
const { upV1 } = require(join(OUT, 'src/db/migrations/v1.js'));
const { upV2 } = require(join(OUT, 'src/db/migrations/v2.js'));
const { upV3 } = require(join(OUT, 'src/db/migrations/v3.js'));
const { upV4 } = require(join(OUT, 'src/db/migrations/v4.js'));
const { upV5 } = require(join(OUT, 'src/db/migrations/v5.js'));
const { upV6 } = require(join(OUT, 'src/db/migrations/v6.js'));
const { upV7 } = require(join(OUT, 'src/db/migrations/v7.js'));
const { upV8, MIGRATED_SERVICE_NAME } = require(join(OUT, 'src/db/migrations/v8.js'));
const { upV9, COMBINED_SERVICE_NAME } = require(join(OUT, 'src/db/migrations/v9.js'));
const { upV10 } = require(join(OUT, 'src/db/migrations/v10.js'));
const { upV11 } = require(join(OUT, 'src/db/migrations/v11.js'));
const { upV12 } = require(join(OUT, 'src/db/migrations/v12.js'));

const dir = mkdtempSync(join(tmpdir(), 'gharsaathi-mig-'));
const file = join(dir, 'gharsaathi.db');
const raw = new DatabaseSync(file);

const db = {
  execAsync: async (sql) => raw.exec(sql),
  runAsync: async (sql, ...args) => {
    const r = raw.prepare(sql).run(...args);
    return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
  },
  getAllAsync: async (sql, ...args) => raw.prepare(sql).all(...args),
  getFirstAsync: async (sql, ...args) => raw.prepare(sql).get(...args) ?? null,
  withTransactionAsync: async (fn) => {
    raw.exec('BEGIN');
    try {
      await fn();
      raw.exec('COMMIT');
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
  },
};

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures++;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

(async () => {
  // ---------------------------------------------------------------- seed v1
  raw.exec('PRAGMA foreign_keys = ON');
  await upV1(db);

  await db.runAsync(
    "INSERT INTO users (name, phone, status) VALUES ('Shweta', '9876543210', 'active')",
  );
  await db.runAsync(
    "INSERT INTO users (name, phone, status) VALUES ('Second Household', '9000000001', 'active')",
  );

  // Three Saathi for user 1, one for user 2, and one orphan with no creator -
  // the nullable created_by case that owner_id NOT NULL has to survive.
  const emps = [
    ['Asha', 1, 'Monthly', 8000],
    ['Bhavna', 1, 'Rokadi', 300],
    ['Chetan', 1, 'Bi-weekly', 2500],
    ['Other-household Saathi', 2, 'Monthly', 6000],
    ['Orphan Saathi', null, 'Monthly', 5000],
  ];
  for (const [name, by, wageType, wageAmt] of emps) {
    await db.runAsync(
      'INSERT INTO employees (name, phone, status, wage_type, wage_amt, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      name,
      '',
      'active',
      wageType,
      wageAmt,
      by,
    );
  }

  // Attendance across several Saathi and dates, including one row with a null
  // entered_by and one for the other household.
  const marks = [
    [1, '2026-10-01', 'Present', 1],
    [1, '2026-10-02', 'Absent', 1],
    [1, '2026-10-03', 'Half-day', null],
    [2, '2026-10-01', 'Present', 1],
    [2, '2026-10-02', 'Present', 1],
    [3, '2026-10-01', 'Leave', 1],
    [4, '2026-10-01', 'Present', 2],
    [5, '2026-10-01', 'Present', null],
  ];
  for (const [empId, date, status, by] of marks) {
    await db.runAsync(
      'INSERT INTO attendance (emp_id, date, status, entry_type, entered_by) VALUES (?, ?, ?, ?, ?)',
      empId,
      date,
      status,
      'manual',
      by,
    );
  }

  const before = {
    users: raw.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    employees: raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n,
    attendance: raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n,
  };
  const beforeLinks = raw
    .prepare(
      'SELECT e.name AS emp, a.date, a.status FROM attendance a JOIN employees e ON e.id = a.emp_id ORDER BY e.name, a.date',
    )
    .all();

  console.log(
    `seeded v1: ${before.users} users, ${before.employees} employees, ${before.attendance} attendance\n`,
  );

  // ------------------------------------------------------------- run v2
  // Exactly what src/db/migrations/index.ts does around a rebuild migration.
  raw.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.withTransactionAsync(async () => {
      await upV2(db);
    });
    raw.exec('PRAGMA user_version = 2');
  } finally {
    raw.exec('PRAGMA foreign_keys = ON');
  }

  // ------------------------------------------------------------- assert
  const after = {
    users: raw.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    employees: raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n,
    attendance: raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n,
  };

  check(
    'no rows lost',
    after.users === before.users &&
      after.employees === before.employees &&
      after.attendance === before.attendance,
    `before ${JSON.stringify(before)} after ${JSON.stringify(after)}`,
  );

  check(
    'attendance survived the DROP TABLE cascade',
    after.attendance === 8,
    `${after.attendance} rows`,
  );

  const afterLinks = raw
    .prepare(
      'SELECT e.name AS emp, a.date, a.status FROM attendance a JOIN employees e ON e.id = a.emp_id ORDER BY e.name, a.date',
    )
    .all();
  check(
    'every (Saathi, date, status) link is intact',
    JSON.stringify(afterLinks) === JSON.stringify(beforeLinks),
    `${afterLinks.length} of ${beforeLinks.length} links matched`,
  );

  const ids = raw.prepare('SELECT id FROM employees').all().map((r) => r.id);
  check(
    'employee ids are UUIDs',
    ids.length === 5 && ids.every((i) => UUID_RE.test(i)),
    ids[0],
  );
  const aIds = raw.prepare('SELECT id FROM attendance').all().map((r) => r.id);
  check('attendance ids are UUIDs', aIds.every((i) => UUID_RE.test(i)));
  check(
    'attendance ids are unique',
    new Set(aIds).size === aIds.length,
    `${new Set(aIds).size} distinct of ${aIds.length}`,
  );

  const nullOwners = raw
    .prepare('SELECT COUNT(*) AS n FROM employees WHERE owner_id IS NULL').get().n;
  check('no employee lost its owner', nullOwners === 0);

  // The two households must still be separable, and the orphan must have been
  // adopted by the first user rather than dropped.
  const owners = raw
    .prepare('SELECT owner_id, COUNT(*) AS n FROM employees GROUP BY owner_id ORDER BY n DESC')
    .all();
  check(
    'households stayed separate (4 + 1, orphan adopted by the first user)',
    owners.length === 2 && owners[0].n === 4 && owners[1].n === 1,
    JSON.stringify(owners.map((o) => o.n)),
  );

  const user1 = raw.prepare("SELECT id FROM users WHERE phone = '9876543210'").get().id;
  const orphanOwner = raw
    .prepare("SELECT owner_id FROM employees WHERE name = 'Orphan Saathi'").get().owner_id;
  check('orphan Saathi adopted by the first local user', orphanOwner === user1);

  const mismatched = raw
    .prepare(
      'SELECT COUNT(*) AS n FROM attendance a JOIN employees e ON e.id = a.emp_id WHERE a.owner_id <> e.owner_id',
    )
    .get().n;
  check('attendance owner matches its Saathi owner', mismatched === 0);

  const enteredBy = raw
    .prepare("SELECT entered_by FROM attendance WHERE entered_by IS NOT NULL").all();
  check(
    'entered_by remapped to user UUIDs',
    enteredBy.length === 6 && enteredBy.every((r) => UUID_RE.test(r.entered_by)),
    `${enteredBy.length} non-null`,
  );

  const pending = raw
    .prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 1').get().n;
  check('every migrated row is queued for push', pending === after.attendance);

  const settings = raw.prepare('SELECT COUNT(*) AS n FROM settings').get().n;
  check('settings survived', settings === 6, `${settings} rows`);

  // The touch trigger must raise pending_sync on an ordinary update.
  raw.exec("UPDATE attendance SET pending_sync = 0");
  const target = raw.prepare('SELECT id FROM attendance LIMIT 1').get().id;
  raw.prepare("UPDATE attendance SET remarks = 'edited' WHERE id = ?").run(target);
  const dirty = raw.prepare('SELECT pending_sync FROM attendance WHERE id = ?').get(target);
  check('touch trigger re-dirties an edited row', dirty.pending_sync === 1);

  // Foreign keys must be live again, and still cascade.
  const fk = raw.prepare('PRAGMA foreign_keys').get();
  check('foreign keys restored after the migration', Object.values(fk)[0] === 1);

  const empUuid = raw.prepare("SELECT id FROM employees WHERE name = 'Asha'").get().id;
  let rejected = false;
  try {
    raw
      .prepare("INSERT INTO attendance (id, owner_id, emp_id, date, status) VALUES ('x','y','no-such-emp','2026-10-09','Present')")
      .run();
  } catch {
    rejected = true;
  }
  check('attendance still refuses an unknown Saathi', rejected);

  const dupe = (() => {
    try {
      raw
        .prepare('INSERT INTO attendance (id, owner_id, emp_id, date, status) VALUES (?, ?, ?, ?, ?)')
        .run('dupe-id', user1, empUuid, '2026-10-01', 'Present');
      return false;
    } catch {
      return true;
    }
  })();
  check('UNIQUE(emp_id, date) still holds', dupe);

  // ------------------------------------------------------------- run v3
  // v3 is a trigger swap, and the sync engine does not work without it. The
  // first check pins down the bug it fixes, so nobody "simplifies" the guard
  // back to the v2 shape: under v2 the engine's own "these rows are now
  // pushed" write was indistinguishable from a user edit.
  const rowCount = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  raw.exec('UPDATE attendance SET pending_sync = 1');
  raw.exec('UPDATE attendance SET pending_sync = 0');
  const dirtyUnderV2 = raw
    .prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 1').get().n;
  check(
    'v2 trigger re-dirtied every row the push had just cleared (the v3 bug)',
    dirtyUnderV2 === rowCount,
    dirtyUnderV2 + ' of ' + rowCount + ' still queued',
  );

  await db.withTransactionAsync(async () => {
    await upV3(db);
  });
  raw.exec('PRAGMA user_version = 3');

  raw.exec('UPDATE attendance SET pending_sync = 0');
  const dirtyUnderV3 = raw
    .prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 1').get().n;
  check('v3: clearing pending_sync now sticks', dirtyUnderV3 === 0, dirtyUnderV3 + ' still queued');

  raw.prepare("UPDATE attendance SET remarks = 'edited after v3' WHERE id = ?").run(target);
  const reDirtied = raw
    .prepare('SELECT pending_sync FROM attendance WHERE id = ?').get(target).pending_sync;
  check('v3: an ordinary edit still queues the row', reDirtied === 1);

  const others = raw
    .prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 1 AND id <> ?')
    .get(target).n;
  check('v3: the edit queued only its own row', others === 0, others + ' other rows queued');

  for (const t of ['users', 'employees']) {
    raw.exec('UPDATE ' + t + ' SET pending_sync = 0');
    const n = raw.prepare('SELECT COUNT(*) AS n FROM ' + t + ' WHERE pending_sync = 1').get().n;
    check('v3: ' + t + ' trigger rebuilt too', n === 0, n + ' still queued');
  }

  const version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 3', version === 3, String(version));

  // ------------------------------------------------------------- run v4
  // v4 adds users.join_date (write-once, never shown) and backfills it from
  // created_at, which is the best value a device upgraded from an older build
  // can offer. ALTER TABLE ADD COLUMN rewrites nothing, so unlike v2 there is
  // no rebuild to survive - but the backfill still has to be right.
  const usersBefore = raw.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const createdAts = raw.prepare('SELECT id, created_at FROM users ORDER BY id').all();

  await db.withTransactionAsync(async () => {
    await upV4(db);
  });
  raw.exec('PRAGMA user_version = 4');

  const cols = raw.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  check('v4: users.join_date exists', cols.includes('join_date'));
  check(
    'v4: no user row was lost',
    raw.prepare('SELECT COUNT(*) AS n FROM users').get().n === usersBefore,
  );

  const joins = raw.prepare('SELECT id, join_date FROM users ORDER BY id').all();
  check(
    'v4: every existing user got a join_date',
    joins.length > 0 && joins.every((r) => !!r.join_date),
  );
  check(
    'v4: the backfill used that row own created_at',
    joins.every((r, i) => r.join_date === createdAts[i].created_at),
  );

  // Write-once: re-running the migration must not move a stored value.
  raw.exec("UPDATE users SET join_date = '2020-01-01 08:00:00'");
  await db.withTransactionAsync(async () => {
    await upV4(db);
  });
  const kept = raw.prepare('SELECT join_date FROM users LIMIT 1').get().join_date;
  check('v4: a stored join_date is never overwritten', kept === '2020-01-01 08:00:00', kept);

  const idx = raw
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get('idx_holidays_date').n;
  check('v4: the holidays date index exists', idx === 1);

  const v4Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 4', v4Version === 4, String(v4Version));

  // ------------------------------------------------------------- run v5
  // v5 rebuilds `users` so phone is nullable and no longer UNIQUE. Email is
  // the credential from Phase 7 on; the number is ordinary information.
  const beforeV5 = raw.prepare('SELECT * FROM users ORDER BY id').all();
  // An empty-string phone, as the old cloud trigger used to write, must come
  // out the other side as NULL.
  raw.exec("UPDATE users SET phone = '' WHERE id = (SELECT id FROM users LIMIT 1)");

  await db.withTransactionAsync(async () => {
    await upV5(db);
  });
  raw.exec('PRAGMA user_version = 5');

  const afterV5 = raw.prepare('SELECT * FROM users ORDER BY id').all();
  check('v5: no user row was lost', afterV5.length === beforeV5.length,
    `${afterV5.length} of ${beforeV5.length}`);
  check('v5: names survived the rebuild',
    afterV5.every((r, i) => r.name === beforeV5[i].name));
  check('v5: join_date survived the rebuild',
    afterV5.every((r, i) => r.join_date === beforeV5[i].join_date));
  check("v5: '' phone normalised to NULL",
    afterV5.some((r) => r.phone === null) && !afterV5.some((r) => r.phone === ''));

  const v5Cols = raw.prepare('PRAGMA table_info(users)').all();
  const phoneCol = v5Cols.find((c) => c.name === 'phone');
  check('v5: users.phone is nullable', phoneCol.notnull === 0, `notnull=${phoneCol.notnull}`);

  const uniqueOnPhone = raw
    .prepare('PRAGMA index_list(users)')
    .all()
    .filter((i) => i.unique)
    .some((i) => raw.prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`).all()
      .some((c) => c.name === 'phone'));
  check('v5: UNIQUE on phone is gone', uniqueOnPhone === false);

  // The point of the migration: two registers may now share a number, and an
  // account may have none at all.
  let nullPhoneOk = true;
  try {
    raw.exec("INSERT INTO users (id, name, phone) VALUES ('v5-null', 'Email Only', NULL)");
    raw.exec("INSERT INTO users (id, name, phone) VALUES ('v5-dup-a', 'Dup A', '9876543210')");
    raw.exec("INSERT INTO users (id, name, phone) VALUES ('v5-dup-b', 'Dup B', '9876543210')");
  } catch (e) {
    nullPhoneOk = e.message;
  }
  check('v5: a NULL phone and a duplicate phone are both accepted',
    nullPhoneOk === true, String(nullPhoneOk));

  // The trigger must come back, or every later edit stops queueing for sync.
  raw.exec("UPDATE users SET name = 'Renamed', pending_sync = 0 WHERE id = 'v5-null'");
  raw.exec("UPDATE users SET pending_sync = 0 WHERE id = 'v5-null'");
  raw.exec("UPDATE users SET name = 'Renamed Again' WHERE id = 'v5-null'");
  const queued = raw.prepare("SELECT pending_sync FROM users WHERE id = 'v5-null'").get();
  check('v5: touch trigger rebuilt with the table', queued.pending_sync === 1,
    `pending_sync=${queued.pending_sync}`);

  // Re-running must be a no-op now that the UNIQUE index is gone.
  await db.withTransactionAsync(async () => {
    await upV5(db);
  });
  const afterRerun = raw.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  check('v5: re-running is a no-op', afterRerun === afterV5.length + 3,
    `${afterRerun} rows`);

  const v5Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 5', v5Version === 5, String(v5Version));

  // ------------------------------------------------------------- run v6
  // v6 rebuilds `attendance` so entry_type accepts 'auto', which is what Auto
  // Hajari's Generate Entry stamps. This is the rebuild with the most to lose:
  // the table *is* the register, and a botched copy loses marks that have no
  // backup until the next sync.
  const beforeV6 = raw
    .prepare('SELECT id, emp_id, date, status, entry_type, entered_by, pending_sync FROM attendance ORDER BY emp_id, date')
    .all();

  // One unpushed row, to prove the rebuild does not strand it offline.
  raw.exec("UPDATE attendance SET pending_sync = 1 WHERE date = '2026-10-03'");
  raw.exec("UPDATE attendance SET pending_sync = 0 WHERE date = '2026-10-01'");
  const pushedBefore = raw
    .prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 0')
    .get().n;

  await db.withTransactionAsync(async () => {
    await upV6(db);
  });
  raw.exec('PRAGMA user_version = 6');

  const afterV6 = raw
    .prepare('SELECT id, emp_id, date, status, entry_type, entered_by, pending_sync FROM attendance ORDER BY emp_id, date')
    .all();

  check('v6: no attendance row was lost', afterV6.length === beforeV6.length,
    `${afterV6.length} of ${beforeV6.length}`);
  check('v6: every mark survived the rebuild unchanged',
    JSON.stringify(afterV6.map((r) => [r.emp_id, r.date, r.status, r.entered_by])) ===
      JSON.stringify(beforeV6.map((r) => [r.emp_id, r.date, r.status, r.entered_by])));
  check('v6: pending_sync survived, so unpushed rows stay queued',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance WHERE pending_sync = 0').get().n ===
      pushedBefore);
  check('v6: existing rows keep entry_type manual - nothing is back-filled',
    afterV6.every((r) => r.entry_type === 'manual'));

  // The point of the migration.
  const empForV6 = raw.prepare('SELECT id FROM employees LIMIT 1').get().id;
  let autoOk = true;
  try {
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
         VALUES ('v6-auto', 'owner', ?, '2026-11-01', 'Present', 'auto')`,
      )
      .run(empForV6);
  } catch (e) {
    autoOk = e.message;
  }
  check("v6: entry_type 'auto' is accepted", autoOk === true, String(autoOk));

  // ...and the old values must still be, or every manual entry starts failing.
  let legacyOk = true;
  try {
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
         VALUES ('v6-manual', 'owner', ?, '2026-11-02', 'Present', 'manual')`,
      )
      .run(empForV6);
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
         VALUES ('v6-admin', 'owner', ?, '2026-11-03', 'Present', 'admin-entered')`,
      )
      .run(empForV6);
  } catch (e) {
    legacyOk = e.message;
  }
  check('v6: manual and admin-entered are still accepted', legacyOk === true, String(legacyOk));

  let bogusRejected = false;
  try {
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
         VALUES ('v6-bogus', 'owner', ?, '2026-11-04', 'Present', 'guessed')`,
      )
      .run(empForV6);
  } catch {
    bogusRejected = true;
  }
  check('v6: the CHECK still rejects an unknown entry_type', bogusRejected);

  // The UNIQUE slot has to come back with the table, or Auto Hajari's conflict
  // clause - the thing that stops duplicate days - silently stops working.
  let dupRejected = false;
  try {
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
         VALUES ('v6-dup', 'owner', ?, '2026-11-01', 'Present', 'auto')`,
      )
      .run(empForV6);
  } catch {
    dupRejected = true;
  }
  check('v6: UNIQUE (emp_id, date) rebuilt with the table', dupRejected);

  const v6Indexes = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attendance'")
    .all()
    .map((r) => r.name);
  check('v6: the attendance indexes were restored',
    ['idx_attendance_date', 'idx_attendance_emp_date', 'idx_attendance_pending'].every((i) =>
      v6Indexes.includes(i)),
    v6Indexes.join(', '));

  // The trigger must come back, or every later edit stops queueing for sync.
  raw.exec("UPDATE attendance SET pending_sync = 0 WHERE id = 'v6-auto'");
  raw.exec("UPDATE attendance SET status = 'Absent' WHERE id = 'v6-auto'");
  const queuedV6 = raw.prepare("SELECT pending_sync FROM attendance WHERE id = 'v6-auto'").get();
  check('v6: touch trigger rebuilt with the table', queuedV6.pending_sync === 1,
    `pending_sync=${queuedV6.pending_sync}`);

  // Re-running must be a no-op now that the CHECK already allows 'auto'.
  const countBeforeRerun = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  await db.withTransactionAsync(async () => {
    await upV6(db);
  });
  check('v6: re-running is a no-op',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === countBeforeRerun,
    `${countBeforeRerun} rows`);

  const v6Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 6', v6Version === 6, String(v6Version));

  // ------------------------------------------------------------- run v7
  // v7 adds attendance_payout: one line per Saathi per month. A plain CREATE
  // TABLE, so the risk is not data loss but a table that is subtly unusable -
  // a missing UNIQUE would let two payouts exist for one month, and a missing
  // trigger would stop every payout edit from ever queueing for sync.
  await db.withTransactionAsync(async () => {
    await upV7(db);
  });
  raw.exec('PRAGMA user_version = 7');

  const payoutCols = raw
    .prepare('PRAGMA table_info(attendance_payout)')
    .all()
    .map((c) => c.name);
  check('v7: attendance_payout has every column the spec lists',
    ['emp_id', 'month', 'year', 'present_days', 'wage_amt', 'calc_payout',
     'actual_payout', 'created_at', 'updated_at', 'deleted_at'].every((c) =>
      payoutCols.includes(c)),
    payoutCols.join(', '));
  check('v7: it carries the sync columns every syncable table needs',
    ['id', 'owner_id', 'pending_sync'].every((c) => payoutCols.includes(c)));

  const payoutEmp = raw.prepare('SELECT id FROM employees LIMIT 1').get().id;
  const insertPayout = (id, over = {}) => {
    const row = {
      emp_id: payoutEmp, month: 10, year: 2026, present_days: 26.5,
      wage_amt: 8000, calc_payout: 7225.81, actual_payout: null, ...over,
    };
    raw
      .prepare(
        `INSERT INTO attendance_payout
           (id, owner_id, emp_id, month, year, present_days, wage_amt, calc_payout, actual_payout)
         VALUES (?, 'owner', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, row.emp_id, row.month, row.year, row.present_days, row.wage_amt,
           row.calc_payout, row.actual_payout);
  };

  insertPayout('payout-1');
  const stored = raw.prepare("SELECT * FROM attendance_payout WHERE id = 'payout-1'").get();
  check('v7: a payout row round-trips with its fractions intact',
    stored.present_days === 26.5 && stored.calc_payout === 7225.81,
    `${stored.present_days} days, ${stored.calc_payout}`);
  check('v7: actual_payout starts null - nothing has been paid yet',
    stored.actual_payout === null);
  check('v7: a new row is queued for sync', stored.pending_sync === 1);
  check('v7: created_at and updated_at are stamped by the database',
    !!stored.created_at && !!stored.updated_at);

  // One payout per Saathi per month, or a wage gets paid twice.
  let dupPayout = false;
  try {
    insertPayout('payout-dup');
  } catch {
    dupPayout = true;
  }
  check('v7: UNIQUE (emp_id, year, month) stops a second payout for one month',
    dupPayout);

  // ...but the next month is a different line.
  let nextMonthOk = true;
  try {
    insertPayout('payout-nov', { month: 11 });
  } catch (e) {
    nextMonthOk = e.message;
  }
  check('v7: the following month is a separate line', nextMonthOk === true,
    String(nextMonthOk));

  const rejects = (label, over) => {
    let threw = false;
    try {
      insertPayout('payout-bad-' + label, over);
    } catch {
      threw = true;
    }
    check(`v7: the CHECK rejects ${label}`, threw);
  };
  rejects('month 0', { month: 0 });
  rejects('month 13', { month: 13 });
  rejects('a year outside 2000-2100', { year: 1999 });
  rejects('negative present_days', { present_days: -1 });
  rejects('a negative calc_payout', { calc_payout: -5 });
  rejects('a negative actual_payout', { actual_payout: -5 });

  // The trigger must be there, or a payout edit never queues for upload.
  raw.exec("UPDATE attendance_payout SET pending_sync = 0 WHERE id = 'payout-1'");
  raw.exec("UPDATE attendance_payout SET actual_payout = 7300 WHERE id = 'payout-1'");
  const paid = raw.prepare("SELECT pending_sync, actual_payout FROM attendance_payout WHERE id = 'payout-1'").get();
  check('v7: recording the actual payout re-queues the row', paid.pending_sync === 1,
    `pending_sync=${paid.pending_sync}`);
  check('v7: the actual payout is kept beside the calculated one',
    paid.actual_payout === 7300 && stored.calc_payout === 7225.81);

  const payoutIndexes = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attendance_payout'")
    .all()
    .map((r) => r.name);
  check('v7: the payout indexes exist',
    ['idx_payout_emp_period', 'idx_payout_owner_period', 'idx_payout_pending'].every((i) =>
      payoutIndexes.includes(i)),
    payoutIndexes.join(', '));

  // Deleting the Saathi takes their payout lines with them, as it does their
  // attendance - a payout for somebody no longer in the register is orphaned.
  const cascadeEmp = raw.prepare('SELECT id FROM employees WHERE id <> ? LIMIT 1').get(payoutEmp).id;
  insertPayout('payout-cascade', { emp_id: cascadeEmp });
  raw.prepare('DELETE FROM employees WHERE id = ?').run(cascadeEmp);
  check('v7: a payout is cascade-deleted with its Saathi',
    raw.prepare("SELECT COUNT(*) AS n FROM attendance_payout WHERE id = 'payout-cascade'").get().n === 0);

  // Re-running must be a no-op, and must not drop the rows just written.
  const payoutsBeforeRerun = raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n;
  await db.withTransactionAsync(async () => {
    await upV7(db);
  });
  check('v7: re-running is a no-op',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === payoutsBeforeRerun,
    `${payoutsBeforeRerun} rows`);

  const v7Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 7', v7Version === 7, String(v7Version));

  // ------------------------------------------------------------- run v8
  // v8 moves the wage off employees into employee_services, then DROPs the two
  // columns. Three things can go wrong and none of them throws:
  //
  //   - the drop could take the register with it. Three tables carry
  //     ON DELETE CASCADE to employees, so a table-rebuild would have fired
  //     them; DROP COLUMN must not, and that is asserted by counting rows
  //     before and after;
  //   - a Saathi could be left with no service, which is a person who cannot
  //     be paid and no error anywhere.

  // A known fixture to measure the move against: three Saathi on different
  // wage types, one of them tombstoned, plus two payout lines already
  // generated - those are v9's fixture, and they have to survive v8 untouched.
  // The owner is read off the database rather than hardcoded: by this point in
  // the chain v2 has already restamped every row with a locally-minted id, and
  // a literal here would be a second household the later assertions miss.
  const OWNER = raw.prepare('SELECT owner_id FROM employees LIMIT 1').get().owner_id;
  raw.exec('DELETE FROM attendance_payout; DELETE FROM attendance; DELETE FROM employees;');
  const V8 = {
    monthly: 'e8111111-1111-4111-8111-111111111111',
    rokadi: 'e8222222-2222-4222-8222-222222222222',
    gone: 'e8333333-3333-4333-8333-333333333333',
  };
  const insEmp = raw.prepare(
    `INSERT INTO employees
       (id, owner_id, name, phone, status, wage_type, wage_amt, deleted_at, created_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
  );
  insEmp.run(V8.monthly, OWNER, 'Monthly Saathi', '9000000011', 'Monthly', 9000, null, '2026-01-01 08:00:00');
  insEmp.run(V8.rokadi, OWNER, 'Rokadi Saathi', '9000000012', 'Rokadi', 250, null, '2026-02-01 08:00:00');
  insEmp.run(V8.gone, OWNER, 'Deleted Saathi', '9000000013', 'Monthly', 4000, '2026-06-01 08:00:00', '2026-03-01 08:00:00');

  // Two attendance rows, so the cascade assertion has something to lose.
  raw
    .prepare(
      `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
       VALUES (?, ?, ?, ?, 'Present', 'manual')`,
    )
    .run('a8111111-1111-4111-8111-111111111111', OWNER, V8.monthly, '2026-10-01');
  raw
    .prepare(
      `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type)
       VALUES (?, ?, ?, ?, 'Present', 'manual')`,
    )
    .run('a8222222-2222-4222-8222-222222222222', OWNER, V8.rokadi, '2026-10-02');

  // A payout priced at 9000/30 = 300/day over 20 days, with part of it paid.
  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, month, year, present_days, wage_amt, calc_payout, actual_payout)
       VALUES (?, ?, ?, 10, 2026, 20, 9000, 6000, 5500)`,
    )
    .run('p8111111-1111-4111-8111-111111111111', OWNER, V8.monthly);
  // A month with no worked day: calc_payout is 0 too, so nothing about how it
  // was priced can be read back out of it.
  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, month, year, present_days, wage_amt, calc_payout)
       VALUES (?, ?, ?, 9, 2026, 0, 250, 0)`,
    )
    .run('p8222222-2222-4222-8222-222222222222', OWNER, V8.rokadi);

  const empsBefore = raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n;
  const attBefore = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  const payBefore = raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n;

  await db.withTransactionAsync(async () => {
    await upV8(db);
  });
  raw.exec('PRAGMA user_version = 8');

  // ---- the register survived the DROP COLUMN -----------------------------
  check('v8: no Saathi was lost to the column drop',
    raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n === empsBefore,
    `${empsBefore} before`);
  check('v8: the cascade to attendance did not fire',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === attBefore,
    `${attBefore} before`);
  check('v8: the cascade to attendance_payout did not fire',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === payBefore,
    `${payBefore} before`);

  // ---- the columns are actually gone ------------------------------------
  const empCols8 = raw.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  check('v8: wage_amt and wage_type are gone from employees',
    !empCols8.includes('wage_amt') && !empCols8.includes('wage_type'),
    empCols8.join(', '));
  check('v8: every other employees column survived',
    ['id', 'owner_id', 'name', 'phone', 'resi_address', 'status', 'remarks',
     'start_date', 'end_date', 'pending_sync', 'deleted_at', 'created_at',
     'updated_at'].every((c) => empCols8.includes(c)),
    empCols8.join(', '));

  // ---- the new table ----------------------------------------------------
  const svcCols = raw.prepare('PRAGMA table_info(employee_services)').all().map((c) => c.name);
  check('v8: employee_services has every field the spec lists',
    ['emp_id', 'service_name', 'wage_amt', 'wage_type', 'created_at', 'updated_at',
     'deleted_at'].every((c) => svcCols.includes(c)),
    svcCols.join(', '));
  check('v8: it carries the sync columns every syncable table needs',
    ['id', 'owner_id', 'pending_sync'].every((c) => svcCols.includes(c)));

  // ---- the data moved ---------------------------------------------------
  const svcOf = (empId) =>
    raw.prepare('SELECT * FROM employee_services WHERE emp_id = ?').all(empId);

  check('v8: every Saathi got exactly one service',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === empsBefore,
    `${raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n} services for ${empsBefore} Saathi`);

  const monthlySvc = svcOf(V8.monthly)[0];
  check('v8: the migrated service is named "All"',
    monthlySvc.service_name === MIGRATED_SERVICE_NAME, monthlySvc.service_name);
  check('v8: it carries the wage the Saathi had',
    monthlySvc.wage_amt === 9000 && monthlySvc.wage_type === 'Monthly',
    `${monthlySvc.wage_amt} ${monthlySvc.wage_type}`);
  check('v8: the service inherits the Saathi owner',
    monthlySvc.owner_id === OWNER, monthlySvc.owner_id);
  check('v8: it is queued for sync', monthlySvc.pending_sync === 1);
  check('v8: the wage is as old as the Saathi, not as old as the upgrade',
    monthlySvc.created_at === '2026-01-01 08:00:00', monthlySvc.created_at);

  const rokadiSvc = svcOf(V8.rokadi)[0];
  check('v8: a Rokadi wage moves across unchanged',
    rokadiSvc.wage_amt === 250 && rokadiSvc.wage_type === 'Rokadi',
    `${rokadiSvc.wage_amt} ${rokadiSvc.wage_type}`);

  const goneSvc = svcOf(V8.gone)[0];
  check('v8: a deleted Saathi gets a service, tombstoned with them',
    goneSvc.deleted_at === '2026-06-01 08:00:00', String(goneSvc.deleted_at));

  // ---- the payout lines were left alone --------------------------------
  // v8 has no business in this table: it moves the wage off `employees`, and a
  // payslip that moved with it would be an old month quietly restated.
  const pay1 = raw
    .prepare("SELECT * FROM attendance_payout WHERE id = 'p8111111-1111-4111-8111-111111111111'")
    .get();
  check('v8: a generated payout line is untouched by the wage move',
    pay1.present_days === 20 && pay1.wage_amt === 9000 && pay1.calc_payout === 6000,
    `${pay1.present_days}d ${pay1.wage_amt} -> ${pay1.calc_payout}`);
  check('v8: the amount already paid was not touched',
    pay1.actual_payout === 5500, String(pay1.actual_payout));

  // ---- the trigger and the constraint ----------------------------------
  raw
    .prepare('UPDATE employee_services SET pending_sync = 0 WHERE id = ?')
    .run(monthlySvc.id);
  raw.prepare('UPDATE employee_services SET wage_amt = 9500 WHERE id = ?').run(monthlySvc.id);
  check('v8: the touch trigger re-queues an edited service',
    raw.prepare('SELECT pending_sync FROM employee_services WHERE id = ?').get(monthlySvc.id)
      .pending_sync === 1);

  let dupeError = null;
  try {
    raw
      .prepare(
        `INSERT INTO employee_services (id, owner_id, emp_id, service_name, wage_amt, wage_type)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('s8999999-9999-4999-8999-999999999999', OWNER, V8.monthly, MIGRATED_SERVICE_NAME, 1, 'Monthly');
  } catch (e) {
    dupeError = e.message;
  }
  check('v8: UNIQUE (emp_id, service_name) stops the same service twice',
    !!dupeError, dupeError || 'the insert succeeded');

  // A different name for the same Saathi is a second service, not a clash -
  // that is the whole point of the table.
  raw
    .prepare(
      `INSERT INTO employee_services (id, owner_id, emp_id, service_name, wage_amt, wage_type)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('s8888888-8888-4888-8888-888888888888', OWNER, V8.monthly, 'Cooking', 2000, 'Monthly');
  check('v8: a second, differently named service is allowed',
    svcOf(V8.monthly).length === 2, `${svcOf(V8.monthly).length} services`);

  let badType = null;
  try {
    raw
      .prepare(
        `INSERT INTO employee_services (id, owner_id, emp_id, service_name, wage_amt, wage_type)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('s8777777-7777-4777-8777-777777777777', OWNER, V8.monthly, 'Bad', 10, 'Hourly');
  } catch (e) {
    badType = e.message;
  }
  check('v8: the CHECK rejects a wage type outside the three', !!badType);

  check('v8: the service indexes exist',
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'employee_services'")
      .all()
      .map((r) => r.name)
      .filter((n) => n.startsWith('idx_')).length === 3);

  // A real DELETE of the Saathi still cascades - the soft-delete path is the
  // app's choice, not the schema's, and the FK has to hold if it ever happens.
  raw.prepare('DELETE FROM employees WHERE id = ?').run(V8.rokadi);
  check('v8: services are cascade-deleted with their Saathi',
    svcOf(V8.rokadi).length === 0);

  // Re-running must be a no-op - and must not double anybody's wage, which is
  // the failure a retried migration makes easy.
  const svcBeforeRerun = raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n;
  await db.withTransactionAsync(async () => {
    await upV8(db);
  });
  check('v8: re-running adds no service rows',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === svcBeforeRerun,
    `${svcBeforeRerun} rows`);

  const v8Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 8', v8Version === 8, String(v8Version));

  // ------------------------------------------------------------- run v9
  // v9 rebuilds attendance_payout so a month is one line per service. It is a
  // table rebuild, which here means a DROP TABLE - and that is the whole risk:
  //
  //   - attendance_payout is the child of employees, so dropping it must not
  //     cascade anywhere. If the rebuild were done the other way round - or if
  //     a later migration copied this pattern onto a parent table - the
  //     implicit DELETE FROM would take the register with it, so the row counts
  //     either side are asserted;
  //   - every stored amount must come across untouched. A payslip that changes
  //     value on upgrade is money nobody can account for;
  //   - the recovered `wage_type` must be the one each line was really priced
  //     at. Get it wrong and the line still *looks* right until somebody
  //     re-generates the month, at which point a Rokadi wage is re-priced as a
  //     thirtieth of itself - a 30x error in whoever's favour;
  //   - the ids and the sync flags must come across too, or every line is
  //     re-uploaded as a duplicate of itself;
  //   - the indexes and the touch trigger go with the old table and have to be
  //     put back, or the next edit to a payout never reaches the cloud.

  // The fixture is whatever v8 left behind - a Monthly line priced at a
  // thirtieth - plus two lines that exercise the other branches of the
  // wage_type recovery: one priced per day, and one with no day worked at all,
  // which cannot be inverted and has to fall back to the Saathi's services.
  // One of them is marked already-pushed, so both sync flags are represented.
  const v9Rokadi = 'e9111111-1111-4111-8111-111111111111';
  raw
    .prepare(
      `INSERT INTO employees (id, owner_id, name, phone, status, created_at)
       VALUES (?, ?, 'Rokadi Again', '9000000021', 'active', '2026-04-01 08:00:00')`,
    )
    .run(v9Rokadi, OWNER);
  raw
    .prepare(
      `INSERT INTO employee_services
         (id, owner_id, emp_id, service_name, wage_amt, wage_type)
       VALUES (?, ?, ?, 'All', 250, 'Rokadi')`,
    )
    .run('s9111111-1111-4111-8111-111111111111', OWNER, v9Rokadi);
  // 250 a day over 18 days. calc_payout / present_days comes back as 250,
  // which equals wage_amt - so this line says "Rokadi" without being asked.
  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, month, year, present_days, wage_amt, calc_payout, actual_payout)
       VALUES (?, ?, ?, 8, 2026, 18, 250, 4500, 4500)`,
    )
    .run('p9000001-0001-4001-8001-000000000001', OWNER, v9Rokadi);
  // No worked day: 0 / 0 says nothing, so this one falls back to the Saathi's
  // only service - which is Rokadi.
  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, month, year, present_days, wage_amt, calc_payout)
       VALUES (?, ?, ?, 7, 2026, 0, 250, 0)`,
    )
    .run('p9000002-0002-4002-8002-000000000002', OWNER, v9Rokadi);

  raw.exec("UPDATE attendance_payout SET pending_sync = 0 WHERE month = 8");
  const beforeV9 = raw
    .prepare('SELECT * FROM attendance_payout ORDER BY month')
    .all()
    .map((r) => ({ ...r }));
  const empsBeforeV9 = raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n;
  const attBeforeV9 = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  const svcBeforeV9 = raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n;

  await db.withTransactionAsync(async () => {
    await upV9(db);
  });
  raw.exec('PRAGMA user_version = 9');

  const afterV9 = raw.prepare('SELECT * FROM attendance_payout ORDER BY month').all();

  const v9Cols = raw.prepare('PRAGMA table_info(attendance_payout)').all();
  check('v9: attendance_payout gained service_name and wage_type',
    ['service_name', 'wage_type'].every((n) => v9Cols.some((c) => c.name === n)),
    v9Cols.map((c) => c.name).join(', '));

  check('v9: no payout line was lost to the rebuild',
    afterV9.length === beforeV9.length, `${afterV9.length} of ${beforeV9.length}`);

  // The drop must not have cascaded into the tables that feed it.
  check('v9: the rebuild did not touch employees',
    raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n === empsBeforeV9);
  check('v9: nor attendance',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === attBeforeV9);
  check('v9: nor employee_services',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === svcBeforeV9);

  check('v9: every upgraded line is named "All"',
    afterV9.every((r) => r.service_name === COMBINED_SERVICE_NAME),
    afterV9.map((r) => r.service_name).join(', '));
  check('v9: that is the same name v8 gave the migrated wage',
    COMBINED_SERVICE_NAME === MIGRATED_SERVICE_NAME,
    `${COMBINED_SERVICE_NAME} / ${MIGRATED_SERVICE_NAME}`);

  for (const was of beforeV9) {
    const now = afterV9.find((r) => r.id === was.id);
    check(`v9: line ${was.month}/${was.year} kept its id`, !!now, was.id);
    if (!now) continue;
    check(`v9: line ${was.month}/${was.year} kept every amount`,
      now.present_days === was.present_days &&
        now.wage_amt === was.wage_amt &&
        now.calc_payout === was.calc_payout &&
        now.actual_payout === was.actual_payout,
      `${now.present_days}d ${now.wage_amt} -> ${now.calc_payout}, paid ${now.actual_payout}`);
    // The point of the recovered type: the line must still price to what it
    // already stores, or a re-generate moves the money.
    const rate = now.wage_type === 'Rokadi' ? now.wage_amt : now.wage_amt / 30;
    check(`v9: line ${was.month}/${was.year} still re-prices to its own calc_payout`,
      Math.abs(rate * now.present_days - now.calc_payout) < 0.01,
      `${now.wage_type}: ${rate} x ${now.present_days} = ${rate * now.present_days} vs ${now.calc_payout}`);
    check(`v9: line ${was.month}/${was.year} kept its sync flag and birthday`,
      now.pending_sync === was.pending_sync &&
        now.created_at === was.created_at &&
        now.updated_at === was.updated_at &&
        now.owner_id === was.owner_id &&
        now.emp_id === was.emp_id,
      `pending ${now.pending_sync}, born ${now.created_at}`);
  }

  // ---- the wage type each line was really priced at ---------------------
  const typeOf = (id) =>
    raw.prepare('SELECT wage_type FROM attendance_payout WHERE id = ?').get(id).wage_type;

  check('v9: a line priced at a thirtieth is recovered as Monthly',
    typeOf('p8111111-1111-4111-8111-111111111111') === 'Monthly',
    typeOf('p8111111-1111-4111-8111-111111111111'));
  check('v9: a line priced per day is recovered as Rokadi',
    typeOf('p9000001-0001-4001-8001-000000000001') === 'Rokadi',
    typeOf('p9000001-0001-4001-8001-000000000001'));
  check('v9: a month with no worked day falls back to the Saathi\'s own service',
    typeOf('p9000002-0002-4002-8002-000000000002') === 'Rokadi',
    typeOf('p9000002-0002-4002-8002-000000000002'));
  check('v9: and the CHECK keeps a type outside the three out',
    (() => {
      try {
        raw
          .prepare(
            `INSERT INTO attendance_payout
               (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
                wage_type, calc_payout)
             VALUES ('p9999999-9999-4999-8999-999999999999', ?, ?, 'Odd', 6, 2026, 1, 1,
                     'Fortnightly', 1)`,
          )
          .run(OWNER, afterV9[0].emp_id);
        return false;
      } catch (e) {
        return true;
      }
    })());

  // ---- the new UNIQUE: a second service in the same month is now legal ----
  const v9Emp = afterV9[0].emp_id;
  const insLine = (id, name) =>
    raw
      .prepare(
        `INSERT INTO attendance_payout
           (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
            wage_type, calc_payout)
         VALUES (?, ?, ?, ?, 10, 2026, 20, 3000, 'Rokadi', 60000)`,
      )
      .run(id, OWNER, v9Emp, name);

  let secondService = null;
  try {
    insLine('p9111111-1111-4111-8111-111111111111', 'Cleaning');
  } catch (e) {
    secondService = e.message;
  }
  check('v9: a second service in the same month is allowed',
    secondService === null, secondService || 'inserted');

  let sameService = null;
  try {
    insLine('p9222222-2222-4222-8222-222222222222', 'Cleaning');
  } catch (e) {
    sameService = e.message;
  }
  check('v9: but the same service twice in one month is not',
    !!sameService && sameService.includes('UNIQUE'), sameService || 'it was allowed');

  // ---- the indexes and the trigger came back ----------------------------
  const payIdx = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attendance_payout'")
    .all()
    .map((r) => r.name);
  check('v9: the payout indexes were rebuilt',
    ['idx_payout_emp_period', 'idx_payout_owner_period', 'idx_payout_pending'].every((n) =>
      payIdx.includes(n)),
    payIdx.join(', '));

  raw.exec("UPDATE attendance_payout SET pending_sync = 0");
  raw.exec("UPDATE attendance_payout SET actual_payout = 1234 WHERE service_name = 'Cleaning'");
  const requeued = raw
    .prepare("SELECT pending_sync FROM attendance_payout WHERE service_name = 'Cleaning'")
    .get().pending_sync;
  check('v9: the touch trigger re-queues an edited line', requeued === 1, String(requeued));

  // ---- re-running is a no-op -------------------------------------------
  const countBeforeV9Rerun = raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n;
  await db.withTransactionAsync(async () => {
    await upV9(db);
  });
  check('v9: re-running is a no-op',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === countBeforeV9Rerun,
    `${countBeforeV9Rerun} rows`);
  check('v9: and leaves no scratch table behind',
    raw
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'attendance_payout_new'")
      .get().n === 0);

  const v9Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 9', v9Version === 9, String(v9Version));

  // ------------------------------------------------------------ run v10
  // v10 moves Kaam From / Kaam Till off employees and onto each service, then
  // DROPs the pair. The same three failures v8 had, in the same order of
  // seriousness:
  //
  //   - the drop could take the register with it. Three tables carry
  //     ON DELETE CASCADE to employees, so a table rebuild would have fired
  //     them; DROP COLUMN must not, which is why the row counts are compared
  //     either side;
  //   - a service could be left with no window where its Saathi had one, which
  //     silently widens or narrows every month that service is paid for;
  //   - a service that already had its own dates could be overwritten by the
  //     Saathi's, which would be a retry quietly undoing a real edit.

  // Three Saathi, three shapes of window: one dated at both ends, one open at
  // both, one that already has a service carrying its own dates.
  const V10 = {
    dated: 'e10a1111-1111-4111-8111-111111111111',
    open: 'e10b2222-2222-4222-8222-222222222222',
    already: 'e10c3333-3333-4333-8333-333333333333',
  };
  const insEmp10 = raw.prepare(
    `INSERT INTO employees
       (id, owner_id, name, phone, status, start_date, end_date, created_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?, '2026-01-01 08:00:00')`,
  );
  insEmp10.run(V10.dated, OWNER, 'Dated Saathi', '9000000031', '2026-03-01', '2026-09-30');
  insEmp10.run(V10.open, OWNER, 'Open Saathi', '9000000032', null, null);
  insEmp10.run(V10.already, OWNER, 'Already Saathi', '9000000033', '2026-02-01', null);

  const insSvc10 = raw.prepare(
    `INSERT INTO employee_services
       (id, owner_id, emp_id, service_name, wage_amt, wage_type)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insSvc10.run('s10a1111-1111-4111-8111-111111111111', OWNER, V10.dated, 'Cooking', 9000, 'Monthly');
  insSvc10.run('s10a2222-2222-4222-8222-222222222222', OWNER, V10.dated, 'Laundry', 2000, 'Monthly');
  insSvc10.run('s10b1111-1111-4111-8111-111111111111', OWNER, V10.open, 'All', 8000, 'Monthly');
  insSvc10.run('s10c1111-1111-4111-8111-111111111111', OWNER, V10.already, 'All', 7000, 'Monthly');

  // A Saathi whose service already carries its own period: the copy must not
  // touch it. The columns do not exist yet at this point in the chain, so they
  // are added here the way v10 itself would - which also proves the migration's
  // own ADD COLUMN guard is a no-op rather than an error.
  raw.exec('ALTER TABLE employee_services ADD COLUMN start_date TEXT');
  raw.exec('ALTER TABLE employee_services ADD COLUMN end_date TEXT');
  raw
    .prepare("UPDATE employee_services SET start_date = '2026-06-01', end_date = '2026-06-30' WHERE id = ?")
    .run('s10c1111-1111-4111-8111-111111111111');

  const empsBeforeV10 = raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n;
  const attBeforeV10 = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  const payBeforeV10 = raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n;
  const svcBeforeV10 = raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n;

  await db.withTransactionAsync(async () => {
    await upV10(db);
  });
  raw.exec('PRAGMA user_version = 10');

  const svcCols10 = raw.prepare('PRAGMA table_info(employee_services)').all().map((c) => c.name);
  check('v10: employee_services carries the Kaam period',
    ['start_date', 'end_date'].every((n) => svcCols10.includes(n)),
    svcCols10.join(', '));

  const empCols10 = raw.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  check('v10: and employees no longer does',
    !empCols10.includes('start_date') && !empCols10.includes('end_date'),
    empCols10.join(', '));
  check('v10: every other employees column survived',
    ['id', 'owner_id', 'name', 'phone', 'resi_address', 'status', 'remarks',
     'pending_sync', 'deleted_at', 'created_at', 'updated_at']
      .every((c) => empCols10.includes(c)),
    empCols10.join(', '));

  // ---- nothing was lost to the column drop -----------------------------
  check('v10: no Saathi was lost',
    raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n === empsBeforeV10);
  check('v10: the cascade to attendance did not fire',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === attBeforeV10,
    `${attBeforeV10} rows`);
  check('v10: the cascade to attendance_payout did not fire',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === payBeforeV10,
    `${payBeforeV10} rows`);
  check('v10: the cascade to employee_services did not fire',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === svcBeforeV10,
    `${svcBeforeV10} rows`);

  // ---- the dates landed on every service -------------------------------
  const svc10 = (id) =>
    raw.prepare('SELECT * FROM employee_services WHERE id = ?').get(id);

  const cooking = svc10('s10a1111-1111-4111-8111-111111111111');
  const laundry = svc10('s10a2222-2222-4222-8222-222222222222');
  check('v10: the employee dates apply to all of their services',
    cooking.start_date === '2026-03-01' && cooking.end_date === '2026-09-30' &&
      laundry.start_date === '2026-03-01' && laundry.end_date === '2026-09-30',
    `${cooking.start_date}..${cooking.end_date} / ${laundry.start_date}..${laundry.end_date}`);

  const openSvc = svc10('s10b1111-1111-4111-8111-111111111111');
  check('v10: a Saathi with no dates leaves the service open at both ends',
    openSvc.start_date === null && openSvc.end_date === null,
    `${openSvc.start_date} .. ${openSvc.end_date}`);

  const alreadySvc = svc10('s10c1111-1111-4111-8111-111111111111');
  check("v10: a service that already had its own window keeps it",
    alreadySvc.start_date === '2026-06-01' && alreadySvc.end_date === '2026-06-30',
    `${alreadySvc.start_date} .. ${alreadySvc.end_date}`);

  // ---- every earlier service got a window too --------------------------
  // The v8 and v9 fixtures are still in the table, and their Saathi had no
  // dates, so they must read as open rather than as an empty string - the
  // queries test `IS NULL OR = ''` but a NULL is the honest value.
  check('v10: no service was left with an empty-string window',
    raw
      .prepare("SELECT COUNT(*) AS n FROM employee_services WHERE start_date = '' OR end_date = ''")
      .get().n === 0);

  // ---- re-running is a no-op -------------------------------------------
  await db.withTransactionAsync(async () => {
    await upV10(db);
  });
  check('v10: re-running changes nothing',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === svcBeforeV10 &&
      svc10('s10c1111-1111-4111-8111-111111111111').start_date === '2026-06-01',
    `${svcBeforeV10} rows`);

  const v10Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 10', v10Version === 10, String(v10Version));

  // ------------------------------------------------------------ run v11
  // v11 rebuilds attendance so a day is one mark per service. A table rebuild
  // again, with the same three things to get wrong:
  //
  //   - the DROP TABLE must not cascade. attendance is a leaf, so it cannot -
  //     but the row counts either side are what proves the rebuild was done on
  //     the leaf and not on a parent;
  //   - every mark must come across with its own status, times and remarks
  //     intact. A day whose status changed on upgrade is a wage nobody can
  //     account for;
  //   - the service name must be the Saathi's *first* service, and the same one
  //     0008 picks on the cloud side, or the same mark ends up under two names
  //     on two devices.

  // One Saathi with two services (the oldest is the one marks should land
  // under), one with a single "All", and one with none at all.
  const V11 = {
    two: 'e11a1111-1111-4111-8111-111111111111',
    one: 'e11b2222-2222-4222-8222-222222222222',
    none: 'e11c3333-3333-4333-8333-333333333333',
  };
  const insEmp11 = raw.prepare(
    `INSERT INTO employees (id, owner_id, name, phone, status, created_at)
     VALUES (?, ?, ?, ?, 'active', '2026-01-01 08:00:00')`,
  );
  insEmp11.run(V11.two, OWNER, 'Two services', '9000000041');
  insEmp11.run(V11.one, OWNER, 'One service', '9000000042');
  insEmp11.run(V11.none, OWNER, 'No service', '9000000043');

  const insSvc11 = raw.prepare(
    `INSERT INTO employee_services
       (id, owner_id, emp_id, service_name, wage_amt, wage_type, created_at)
     VALUES (?, ?, ?, ?, ?, 'Monthly', ?)`,
  );
  // Laundry is alphabetically first but was agreed later; Cooking is the
  // Saathi's first service and is what the marks must land under.
  insSvc11.run('s11a1111-1111-4111-8111-111111111111', OWNER, V11.two, 'Laundry', 2000,
    '2026-06-01 08:00:00');
  insSvc11.run('s11a2222-2222-4222-8222-222222222222', OWNER, V11.two, 'Cooking', 9000,
    '2026-01-01 08:00:00');
  insSvc11.run('s11b1111-1111-4111-8111-111111111111', OWNER, V11.one, 'All', 8000,
    '2026-01-01 08:00:00');

  const insMark11 = raw.prepare(
    `INSERT INTO attendance
       (id, owner_id, emp_id, date, time_in, time_out, status, remarks, entry_type, entered_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insMark11.run('a11a1111-1111-4111-8111-111111111111', OWNER, V11.two, '2026-10-01',
    '09:00', '13:00', 'Present', 'on time', 'manual', OWNER);
  insMark11.run('a11a2222-2222-4222-8222-222222222222', OWNER, V11.two, '2026-10-02',
    null, null, 'Half-day', null, 'auto', null);
  insMark11.run('a11b1111-1111-4111-8111-111111111111', OWNER, V11.one, '2026-10-01',
    null, null, 'Absent', 'village', 'manual', OWNER);
  insMark11.run('a11c1111-1111-4111-8111-111111111111', OWNER, V11.none, '2026-10-01',
    null, null, 'Present', null, 'manual', OWNER);

  raw.exec("UPDATE attendance SET pending_sync = 0 WHERE id = 'a11a2222-2222-4222-8222-222222222222'");

  const beforeV11 = raw
    .prepare('SELECT * FROM attendance ORDER BY emp_id, date')
    .all()
    .map((r) => ({ ...r }));
  const empsBeforeV11 = raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n;
  const svcBeforeV11 = raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n;
  const payBeforeV11 = raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n;

  await db.withTransactionAsync(async () => {
    await upV11(db);
  });
  raw.exec('PRAGMA user_version = 11');

  const attCols11 = raw.prepare('PRAGMA table_info(attendance)').all().map((c) => c.name);
  check('v11: attendance gained service_name', attCols11.includes('service_name'),
    attCols11.join(', '));

  const afterV11 = raw.prepare('SELECT * FROM attendance ORDER BY emp_id, date').all();
  check('v11: no mark was lost to the rebuild',
    afterV11.length === beforeV11.length, `${afterV11.length} of ${beforeV11.length}`);

  check('v11: the rebuild did not touch employees',
    raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n === empsBeforeV11);
  check('v11: nor employee_services',
    raw.prepare('SELECT COUNT(*) AS n FROM employee_services').get().n === svcBeforeV11);
  check('v11: nor attendance_payout',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === payBeforeV11);

  for (const was of beforeV11) {
    const now = afterV11.find((r) => r.id === was.id);
    check(`v11: mark ${was.id.slice(0, 7)} survived with its own values`,
      !!now &&
        now.status === was.status &&
        now.time_in === was.time_in &&
        now.time_out === was.time_out &&
        now.remarks === was.remarks &&
        now.entry_type === was.entry_type &&
        now.entered_by === was.entered_by &&
        now.date === was.date &&
        now.pending_sync === was.pending_sync &&
        now.created_at === was.created_at &&
        now.updated_at === was.updated_at,
      now ? `${now.status} ${now.date} pending ${now.pending_sync}` : 'the row is gone');
  }

  // ---- the first service is what the marks land under --------------------
  const markOf = (id) => raw.prepare('SELECT * FROM attendance WHERE id = ?').get(id);
  check("v11: a Saathi's marks land on their first service, not the first alphabetically",
    markOf('a11a1111-1111-4111-8111-111111111111').service_name === 'Cooking' &&
      markOf('a11a2222-2222-4222-8222-222222222222').service_name === 'Cooking',
    markOf('a11a1111-1111-4111-8111-111111111111').service_name);
  check('v11: a single-service Saathi keeps the name they already had',
    markOf('a11b1111-1111-4111-8111-111111111111').service_name === 'All',
    markOf('a11b1111-1111-4111-8111-111111111111').service_name);
  check('v11: a Saathi with no service at all falls back to "All"',
    markOf('a11c1111-1111-4111-8111-111111111111').service_name === 'All',
    markOf('a11c1111-1111-4111-8111-111111111111').service_name);
  check('v11: and no mark was left without a name',
    raw.prepare("SELECT COUNT(*) AS n FROM attendance WHERE service_name IS NULL OR service_name = ''")
      .get().n === 0);

  // ---- the new UNIQUE: a second service on the same day is now legal -----
  const insDay = (id, name) =>
    raw
      .prepare(
        `INSERT INTO attendance
           (id, owner_id, emp_id, service_name, date, status, entry_type)
         VALUES (?, ?, ?, ?, '2026-10-01', 'Present', 'manual')`,
      )
      .run(id, OWNER, V11.two, name);

  let secondJob = null;
  try {
    insDay('a11d1111-1111-4111-8111-111111111111', 'Laundry');
  } catch (e) {
    secondJob = e.message;
  }
  check('v11: a second service on the same day is allowed',
    secondJob === null, secondJob || 'inserted');

  let sameJob = null;
  try {
    insDay('a11e1111-1111-4111-8111-111111111111', 'Laundry');
  } catch (e) {
    sameJob = e.message;
  }
  check('v11: but the same service twice on one day is not',
    !!sameJob && sameJob.includes('UNIQUE'), sameJob || 'it was allowed');

  // ---- the indexes and the trigger came back ----------------------------
  const attIdx = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attendance'")
    .all()
    .map((r) => r.name);
  check('v11: the attendance indexes were rebuilt',
    ['idx_attendance_date', 'idx_attendance_emp_date', 'idx_attendance_pending']
      .every((n) => attIdx.includes(n)),
    attIdx.join(', '));

  raw.exec('UPDATE attendance SET pending_sync = 0');
  raw.exec("UPDATE attendance SET remarks = 'edited' WHERE id = 'a11b1111-1111-4111-8111-111111111111'");
  check('v11: the touch trigger re-queues an edited mark',
    markOf('a11b1111-1111-4111-8111-111111111111').pending_sync === 1);

  // ---- re-running is a no-op -------------------------------------------
  const countBeforeV11Rerun = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  await db.withTransactionAsync(async () => {
    await upV11(db);
  });
  check('v11: re-running is a no-op',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === countBeforeV11Rerun,
    `${countBeforeV11Rerun} rows`);
  check('v11: and leaves no scratch table behind',
    raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'attendance_new'")
      .get().n === 0);

  const v11Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 11', v11Version === 11, String(v11Version));

  // =====================================================================
  // v12 - advance_payment, and the two adjustment columns on a payout line
  // =====================================================================
  // The promise this migration makes is that nothing existing changes value:
  // every payout line keeps its money and gains two zeros, which is what those
  // lines already meant. So the state is captured before the run and compared
  // against afterwards, column by column, rather than only counted.

  const payBeforeV12 = raw
    .prepare('SELECT * FROM attendance_payout ORDER BY id')
    .all()
    .map((r) => ({ ...r }));
  const attBeforeV12 = raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  const empsBeforeV12 = raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n;

  await db.withTransactionAsync(async () => {
    await upV12(db);
  });
  raw.exec('PRAGMA user_version = 12');

  // ------------------------------------------------- the two new columns
  const payCols12 = raw
    .prepare('PRAGMA table_info(attendance_payout)')
    .all()
    .map((c) => c.name);
  check(
    'v12: attendance_payout gained adv_amt and extra_amt',
    payCols12.includes('adv_amt') && payCols12.includes('extra_amt'),
    payCols12.join(', '),
  );

  const payAfterV12 = raw.prepare('SELECT * FROM attendance_payout ORDER BY id').all();
  check(
    'v12: no payout line was lost - ADD COLUMN rewrites in place',
    payAfterV12.length === payBeforeV12.length,
    `${payAfterV12.length} of ${payBeforeV12.length}`,
  );

  for (const before of payBeforeV12) {
    const after = payAfterV12.find((r) => r.id === before.id);
    const sameMoney =
      !!after &&
      after.present_days === before.present_days &&
      after.wage_amt === before.wage_amt &&
      after.wage_type === before.wage_type &&
      after.calc_payout === before.calc_payout &&
      after.actual_payout === before.actual_payout &&
      after.service_name === before.service_name &&
      after.pending_sync === before.pending_sync;
    check(
      `v12: line ${before.id.slice(0, 7)} kept every figure it had`,
      sameMoney,
      after ? `${after.calc_payout} / ${after.actual_payout}` : 'missing',
    );
    check(
      `v12: line ${before.id.slice(0, 7)} defaults both adjustments to zero`,
      !!after && after.adv_amt === 0 && after.extra_amt === 0,
      after ? `adv ${after.adv_amt}, extra ${after.extra_amt}` : 'missing',
    );
  }

  check(
    'v12: nothing cascaded to attendance',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === attBeforeV12,
  );
  check(
    'v12: nor to employees',
    raw.prepare('SELECT COUNT(*) AS n FROM employees').get().n === empsBeforeV12,
  );

  // The CHECK has to travel with the column, or a negative advance could be
  // written on an upgraded device but not on a fresh one.
  let negativeAdv = 'accepted';
  try {
    raw.exec('UPDATE attendance_payout SET adv_amt = -1');
  } catch (e) {
    negativeAdv = e.message;
  }
  check(
    'v12: the adv_amt >= 0 CHECK came with the column',
    negativeAdv !== 'accepted',
    negativeAdv,
  );

  // ------------------------------------------------- advance_payment
  const advCols = raw.prepare('PRAGMA table_info(advance_payment)').all();
  check(
    'v12: advance_payment was created with its columns',
    advCols.map((c) => c.name).join(',') ===
      'id,owner_id,emp_id,service_name,month,year,adv_amt,wage_amt,pending_sync,deleted_at,created_at,updated_at',
    advCols.map((c) => c.name).join(', '),
  );

  const anyEmp = raw.prepare('SELECT id FROM employees LIMIT 1').get().id;
  const insAdv = raw.prepare(
    `INSERT INTO advance_payment
       (id, owner_id, emp_id, service_name, month, year, adv_amt, wage_amt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insAdv.run('d1200001-0001-4001-8001-000000000001', OWNER, anyEmp, 'Cooking', 10, 2026, 2000, 9000);
  check(
    'v12: an advance can be written',
    raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n === 1,
  );

  // A second advance for the *same* job and month would deduct twice, which is
  // the whole reason the UNIQUE spans the service name.
  let advClash = 'accepted';
  try {
    insAdv.run('d1200002-0002-4002-8002-000000000002', OWNER, anyEmp, 'Cooking', 10, 2026, 500, 9000);
  } catch (e) {
    advClash = e.message;
  }
  check(
    'v12: a second advance for the same job and month is refused',
    advClash !== 'accepted',
    advClash,
  );

  // A different job in the same month is not a clash at all.
  insAdv.run('d1200003-0003-4003-8003-000000000003', OWNER, anyEmp, 'Cleaning', 10, 2026, 300, 3000);
  check(
    'v12: but a different job in the same month is allowed',
    raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n === 2,
  );

  check(
    'v12: the advance indexes were created',
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'advance_payment'")
      .all()
      .map((r) => r.name)
      .filter((n) => n.startsWith('idx_')).length === 3,
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'advance_payment'")
      .all()
      .map((r) => r.name)
      .join(', '),
  );

  // The touch trigger is what queues an edited row for the cloud; without it an
  // advance changed on this phone would never be pushed.
  raw.exec("UPDATE advance_payment SET pending_sync = 0 WHERE id = 'd1200001-0001-4001-8001-000000000001'");
  raw.exec("UPDATE advance_payment SET adv_amt = 2500 WHERE id = 'd1200001-0001-4001-8001-000000000001'");
  check(
    'v12: the touch trigger re-queues an edited advance',
    raw
      .prepare("SELECT pending_sync FROM advance_payment WHERE id = 'd1200001-0001-4001-8001-000000000001'")
      .get().pending_sync === 1,
  );

  // ------------------------------------------------------------ a retry
  await db.withTransactionAsync(async () => {
    await upV12(db);
  });
  check(
    'v12: re-running changes nothing',
    raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n === 2 &&
      raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n ===
        payBeforeV12.length,
    `${raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n} advances`,
  );

  const v12Version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('user_version reached 12', v12Version === 12, String(v12Version));

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  raw.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('harness crashed:', e);
  process.exit(1);
});
