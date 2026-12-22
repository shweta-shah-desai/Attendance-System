/**
 * Verifies the local half of the sync engine against a real SQLite database.
 *
 *   node scripts/sync-test/run.cjs      (or: npm run test:sync)
 *
 * src/db/queries/sync.ts holds the only SQL in the app that nothing else can
 * check: the outbound queue, and the upsert whose `ON CONFLICT ... WHERE
 * excluded.updated_at > table.updated_at` clause *is* the conflict-resolution
 * policy. Getting that wrong does not throw - it silently drops a Hajari mark
 * or resurrects a deleted Saathi, which is exactly the class of bug a
 * typecheck cannot see.
 *
 * So this drives the real compiled query module through an adapter over
 * node:sqlite, on a database migrated by the real v1 -> v3 migrations.
 * Everything above it (what the cloud columns are called, when a cycle runs)
 * is src/services/sync.ts and is not exercised here - that needs a Supabase
 * project, which is step 5 of the plan's manual verification list.
 */
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const { join } = require('node:path');
const { rmSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');

const ROOT = join(__dirname, '..', '..');
const OUT = join(__dirname, 'build');
const OUT_REL = 'scripts/sync-test/build';

const dir = mkdtempSync(join(tmpdir(), 'gharsaathi-sync-'));
process.env.GHARSAATHI_TEST_DB = join(dir, 'gharsaathi.db');

/** Every native module in the chain is swapped for a node equivalent. */
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'expo-crypto') return require.resolve('../migration-test/stub-expo-crypto.cjs');
  if (request === 'expo-sqlite') return require.resolve('./stub-expo-sqlite.cjs');
  if (request === 'react-native') return require.resolve('../stub-react-native.cjs');
  return resolveFilename.call(this, request, ...rest);
};

// shell:true because npx is a .cmd shim on Windows; that means no argument may
// contain a space, so the output dir is passed relative to ROOT.
execFileSync(
  'npx',
  [
    'tsc',
    '--ignoreConfig',
    'src/db/queries/sync.ts',
    'src/db/queries/users.ts',
    'src/db/client.ts',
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

const { listPending, clearPending, countPending, upsertPulled, adoptLocalData } = require(
  join(OUT, 'src/db/queries/sync.js'),
);
const { upsertUserFromProfile, getUserById } = require(join(OUT, 'src/db/queries/users.js'));
const { getDb } = require(join(OUT, 'src/db/client.js'));
// Read from the source of truth rather than hardcoding: this assertion went
// stale the moment v5 shipped and failed for the one reason that is not a bug.
const { SCHEMA_VERSION } = require(join(OUT, 'src/db/schema.js'));
const { __raw } = require('./stub-expo-sqlite.cjs');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures++;
};

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const EMP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** Columns the service layer hands upsertPulled for each table. */
const EMP_COLS = [
  'id', 'owner_id', 'name', 'phone', 'resi_address', 'status', 'remarks',
  'deleted_at', 'created_at', 'updated_at',
];
/** The wage left `employees` for its own table in v8, the Kaam period in v10. */
const SERVICE_COLS = [
  'id', 'owner_id', 'emp_id', 'service_name', 'wage_amt', 'wage_type',
  'start_date', 'end_date', 'deleted_at', 'created_at', 'updated_at',
];
const ATT_COLS = [
  'id', 'owner_id', 'emp_id', 'service_name', 'date', 'time_in', 'time_out',
  'status', 'remarks', 'entry_type', 'deleted_at', 'created_at', 'updated_at',
];
const PAYOUT_COLS = [
  'id', 'owner_id', 'emp_id', 'service_name', 'month', 'year', 'present_days',
  'wage_amt', 'wage_type', 'calc_payout',
  // v12: the two adjustments between what was calculated and what is owed.
  'adv_amt', 'extra_amt',
  'actual_payout', 'deleted_at',
  'created_at', 'updated_at',
];
/** v12 - advance_payment, the sixth syncable table. */
const ADVANCE_COLS = [
  'id', 'owner_id', 'emp_id', 'service_name', 'month', 'year', 'adv_amt',
  'wage_amt', 'deleted_at', 'created_at', 'updated_at',
];

const employee = (over = {}) => ({
  id: EMP, owner_id: OWNER, name: 'Asha', phone: '9876543210', resi_address: null,
  status: 'active', remarks: null, deleted_at: null,
  created_at: '2026-10-01 09:00:00', updated_at: '2026-10-01 09:00:00', ...over,
});

const service = (over = {}) => ({
  id: '31313131-3131-4131-8131-313131313131', owner_id: OWNER, emp_id: EMP,
  service_name: 'All', wage_amt: 8000, wage_type: 'Monthly',
  start_date: '2026-01-01', end_date: null, deleted_at: null,
  created_at: '2026-10-01 09:00:00', updated_at: '2026-10-01 09:00:00', ...over,
});

const payout = (over = {}) => ({
  id: '12121212-1212-4121-8121-121212121212', owner_id: OWNER, emp_id: EMP,
  service_name: 'All', month: 10, year: 2026, present_days: 20, wage_amt: 8000,
  wage_type: 'Monthly', calc_payout: 5333.33, adv_amt: 0, extra_amt: 0,
  actual_payout: null, deleted_at: null,
  created_at: '2026-10-31 09:00:00', updated_at: '2026-10-31 09:00:00', ...over,
});

const advance = (over = {}) => ({
  id: '14141414-1414-4141-8141-141414141414', owner_id: OWNER, emp_id: EMP,
  service_name: 'All', month: 10, year: 2026, adv_amt: 2000, wage_amt: 8000,
  deleted_at: null,
  created_at: '2026-10-15 09:00:00', updated_at: '2026-10-15 09:00:00', ...over,
});

const mark = (over = {}) => ({
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', owner_id: OWNER, emp_id: EMP,
  service_name: 'All',
  date: '2026-10-05', time_in: null, time_out: null, status: 'Present',
  remarks: null, entry_type: 'manual', deleted_at: null,
  created_at: '2026-10-05 09:00:00', updated_at: '2026-10-05 09:00:00', ...over,
});

(async () => {
  await getDb(); // runs the whole migration chain
  const raw = __raw();

  const version = Object.values(raw.prepare('PRAGMA user_version').get())[0];
  check('migrated to the current schema', version === SCHEMA_VERSION,
    `${version} of ${SCHEMA_VERSION}`);

  // ------------------------------------------------------------ the queue
  raw
    .prepare('INSERT INTO users (id, name, phone, status) VALUES (?, ?, ?, ?)')
    .run(OWNER, 'Shweta', '9000000001', 'active');
  raw
    .prepare('INSERT INTO users (id, name, phone, status) VALUES (?, ?, ?, ?)')
    .run(OTHER, 'Someone else', '9000000002', 'active');
  raw
    .prepare(
      'INSERT INTO employees (id, owner_id, name, phone, status) VALUES (?, ?, ?, ?, ?)',
    )
    .run(EMP, OWNER, 'Asha', '9876543210', 'active');
  raw
    .prepare(
      'INSERT INTO employees (id, owner_id, name, phone, status) VALUES (?, ?, ?, ?, ?)',
    )
    .run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', OTHER, 'Not yours', '9', 'active');

  const pendingEmps = await listPending('employees', OWNER);
  check(
    'the queue is scoped to the signed-in owner',
    pendingEmps.length === 1 && pendingEmps[0].id === EMP,
    `${pendingEmps.length} rows`,
  );

  const pendingUsers = await listPending('users', OWNER);
  check(
    'users is queued by id, not owner_id',
    pendingUsers.length === 1 && pendingUsers[0].id === OWNER,
    `${pendingUsers.length} rows`,
  );

  check('countPending counts only this household', (await countPending(OWNER)) === 2);

  await clearPending('employees', [EMP]);
  const stillDirty = raw
    .prepare('SELECT pending_sync FROM employees WHERE id = ?').get(EMP).pending_sync;
  check('a pushed row comes clean and stays clean', stillDirty === 0);

  const otherDirty = raw
    .prepare("SELECT pending_sync FROM employees WHERE owner_id = ?").get(OTHER).pending_sync;
  check('clearing one id left the other rows queued', otherDirty === 1);

  // ------------------------------------------------- pull: insert and LWW
  const NEW_EMP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await upsertPulled('employees', EMP_COLS, [employee({ id: NEW_EMP, name: 'Bhavna' })]);
  const inserted = raw.prepare('SELECT * FROM employees WHERE id = ?').get(NEW_EMP);
  check('a row pulled from the cloud lands locally', inserted && inserted.name === 'Bhavna');
  check('a pulled row is not queued straight back up', inserted && inserted.pending_sync === 0);

  // A local edit the user has made but not pushed must survive an older copy
  // of the same row arriving from the cloud.
  raw.prepare("UPDATE employees SET name = 'Asha (edited here)' WHERE id = ?").run(EMP);
  const localStamp = raw.prepare('SELECT updated_at FROM employees WHERE id = ?').get(EMP).updated_at;
  await upsertPulled('employees', EMP_COLS, [
    employee({ name: 'Asha (stale cloud copy)', updated_at: '2026-10-01 09:00:00' }),
  ]);
  const afterStale = raw.prepare('SELECT * FROM employees WHERE id = ?').get(EMP);
  check(
    'an older cloud row does not overwrite a newer local edit',
    afterStale.name === 'Asha (edited here)',
    afterStale.name,
  );
  check('the losing pull left the local row queued', afterStale.pending_sync === 1);

  // The same row arriving newer does win, and must not come back dirty.
  const newer = '2099-01-01 10:00:00';
  await upsertPulled('employees', EMP_COLS, [
    employee({ name: 'Asha (newer cloud copy)', updated_at: newer }),
  ]);
  const afterNewer = raw.prepare('SELECT * FROM employees WHERE id = ?').get(EMP);
  check(
    'a newer cloud row wins last-write-wins',
    afterNewer.name === 'Asha (newer cloud copy)',
    `${afterNewer.name} (local was ${localStamp})`,
  );
  check('the winning pull did not re-queue the row', afterNewer.pending_sync === 0);

  // ------------------------------------------------------- soft deletion
  await upsertPulled('employees', EMP_COLS, [
    employee({ id: NEW_EMP, name: 'Bhavna', deleted_at: '2099-01-02 08:00:00', updated_at: '2099-01-02 08:00:00' }),
  ]);
  const deleted = raw.prepare('SELECT deleted_at FROM employees WHERE id = ?').get(NEW_EMP);
  check('a deletion from another device lands as a soft delete', deleted.deleted_at !== null);

  // --------------------------------------- attendance (emp_id, date) clash
  // Two devices marked the same Saathi on the same day offline, so the rows
  // carry different uuids but collide on UNIQUE(emp_id, date). ON CONFLICT(id)
  // cannot see that, so the engine settles it before the insert.
  const LOCAL_MARK = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const CLOUD_MARK = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  raw
    .prepare(
      'INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(LOCAL_MARK, OWNER, EMP, '2026-10-07', 'Absent', 'manual', '2026-10-07 10:00:00');

  // Older incoming mark: the local one stands and the pull is a no-op.
  await upsertPulled('attendance', ATT_COLS, [
    mark({ id: CLOUD_MARK, date: '2026-10-07', status: 'Present', updated_at: '2026-10-06 10:00:00' }),
  ]);
  let day = raw.prepare('SELECT * FROM attendance WHERE emp_id = ? AND date = ?').all(EMP, '2026-10-07');
  check(
    'an older clashing mark is dropped, keeping the local one',
    day.length === 1 && day[0].id === LOCAL_MARK && day[0].status === 'Absent',
    JSON.stringify(day.map((d) => d.status)),
  );

  // Newer incoming mark: it replaces the local one, and only one row remains.
  await upsertPulled('attendance', ATT_COLS, [
    mark({ id: CLOUD_MARK, date: '2026-10-07', status: 'Present', updated_at: '2099-01-03 10:00:00' }),
  ]);
  day = raw.prepare('SELECT * FROM attendance WHERE emp_id = ? AND date = ?').all(EMP, '2026-10-07');
  check(
    'a newer clashing mark replaces the local one',
    day.length === 1 && day[0].id === CLOUD_MARK && day[0].status === 'Present',
    JSON.stringify(day.map((d) => `${d.id.slice(0, 4)}:${d.status}`)),
  );
  check(
    'UNIQUE(emp_id, date) is still intact after the swap',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === 1,
  );

  // A pulled mark for a day nobody marked yet is just an insert.
  await upsertPulled('attendance', ATT_COLS, [mark({ date: '2026-10-08' })]);
  check(
    'an unclashing mark inserts normally',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance').get().n === 2,
  );

  const queued = await countPending(OWNER);
  check('nothing the pull wrote is waiting to go back up', queued === 1, `${queued} queued`);

  // ------------------- attendance_payout (emp_id, year, month, service_name)
  // The table Auto Calculation writes. It is queued and pulled like any other,
  // but its UNIQUE is (emp_id, year, month, service_name) since v9, so it needs
  // its own clash settlement - without it a second device's line for the same
  // month and service fails the constraint and takes the whole pull cycle down
  // with it.
  const LOCAL_LINE = '12121212-1212-4121-8121-121212121212';
  const CLOUD_LINE = '13131313-1313-4131-8131-131313131313';

  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
          wage_type, calc_payout, actual_payout, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(LOCAL_LINE, OWNER, EMP, 'All', 10, 2026, 20, 8000, 'Monthly', 5333.33, 4000,
      '2026-10-31 09:00:00');

  const pendingLines = await listPending('attendance_payout', OWNER);
  check(
    'a generated payout line is queued for the push',
    pendingLines.length === 1 && pendingLines[0].id === LOCAL_LINE,
    `${pendingLines.length} rows`,
  );
  check(
    'countPending now includes the payout queue',
    (await countPending(OWNER)) === queued + 1,
    `${await countPending(OWNER)} queued`,
  );

  await clearPending('attendance_payout', [LOCAL_LINE]);
  check(
    'a pushed payout line comes clean',
    raw.prepare('SELECT pending_sync FROM attendance_payout WHERE id = ?').get(LOCAL_LINE)
      .pending_sync === 0,
  );

  // Older incoming line: the local one stands, and the amount actually handed
  // over here is not clobbered by a stale copy that never saw it.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: CLOUD_LINE, calc_payout: 1, actual_payout: null, updated_at: '2026-10-30 09:00:00' }),
  ]);
  let lines = raw
    .prepare('SELECT * FROM attendance_payout WHERE emp_id = ? AND year = ? AND month = ?')
    .all(EMP, 2026, 10);
  check(
    'an older clashing payout line is dropped, keeping the local one',
    lines.length === 1 && lines[0].id === LOCAL_LINE && lines[0].actual_payout === 4000,
    JSON.stringify(lines.map((l) => l.calc_payout)),
  );

  // Newer incoming line wins, and the month still holds exactly one.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: CLOUD_LINE, present_days: 24, calc_payout: 6400, actual_payout: 6400,
             updated_at: '2099-01-04 09:00:00' }),
  ]);
  lines = raw
    .prepare('SELECT * FROM attendance_payout WHERE emp_id = ? AND year = ? AND month = ?')
    .all(EMP, 2026, 10);
  check(
    'a newer clashing payout line replaces the local one',
    lines.length === 1 && lines[0].id === CLOUD_LINE && lines[0].calc_payout === 6400,
    JSON.stringify(lines.map((l) => `${l.id.slice(0, 4)}:${l.calc_payout}`)),
  );
  check(
    'UNIQUE(emp_id, year, month) is still intact after the swap',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === 1,
  );
  check('the pulled payout line is not queued straight back up', lines[0].pending_sync === 0);

  // A different month is a different line, not a clash.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: '14141414-1414-4141-8141-141414141414', month: 9, updated_at: '2099-01-04 09:00:00' }),
  ]);
  check(
    'each month keeps its own line',
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout').get().n === 2,
  );

  // The cloud columns are numeric(12,2), which PostgREST serialises as JSON
  // strings. src/services/sync.ts converts them, and SQLite's REAL affinity is
  // the backstop - either way a pulled amount must read back as a number, or
  // the Auto Calculation preview would compare a string against its own
  // arithmetic and call an unchanged line changed.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: CLOUD_LINE, present_days: '24.50', wage_amt: '8000.00',
             calc_payout: '6533.33', actual_payout: '6533.33',
             updated_at: '2099-01-05 09:00:00' }),
  ]);
  const coerced = raw.prepare('SELECT * FROM attendance_payout WHERE id = ?').get(CLOUD_LINE);
  check(
    'a numeric sent as a string reads back as a number',
    typeof coerced.calc_payout === 'number' && coerced.calc_payout === 6533.33 &&
      coerced.present_days === 24.5,
    `${typeof coerced.calc_payout} ${coerced.calc_payout}, ${coerced.present_days} days`,
  );

  // An empty actual_payout is the record that nothing has been handed over
  // yet, which is not the same fact as zero - it must not arrive as 0.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: CLOUD_LINE, actual_payout: null, updated_at: '2099-01-06 09:00:00' }),
  ]);
  check(
    'an unpaid line stays unpaid rather than becoming zero',
    raw.prepare('SELECT actual_payout FROM attendance_payout WHERE id = ?').get(CLOUD_LINE)
      .actual_payout === null,
  );

  // A deletion from another device lands as a tombstone, which is what holds
  // the UNIQUE slot that payouts.ts revives rather than duplicates.
  await upsertPulled('attendance_payout', PAYOUT_COLS, [
    payout({ id: CLOUD_LINE, deleted_at: '2099-01-07 09:00:00', updated_at: '2099-01-07 09:00:00' }),
  ]);
  check(
    'a payout deleted elsewhere lands as a soft delete',
    raw.prepare('SELECT deleted_at FROM attendance_payout WHERE id = ?').get(CLOUD_LINE)
      .deleted_at !== null,
  );

  // --------------- advance_payment (emp_id, year, month, service_name)  [v12]
  // The table the Advance Payment screen writes. Its UNIQUE is the same shape
  // as a payout line's, and it needs its own clash settlement for a sharper
  // reason: two devices that each record October's advance for the cooking mint
  // two uuids for one figure, and keeping both would deduct the advance twice -
  // real money, taken off a Saathi's wage twice over.
  const LOCAL_ADV = '14141414-1414-4141-8141-141414141414';
  const CLOUD_ADV = '15151515-1515-4151-8151-151515151515';

  raw
    .prepare(
      `INSERT INTO advance_payment
         (id, owner_id, emp_id, service_name, month, year, adv_amt, wage_amt, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(LOCAL_ADV, OWNER, EMP, 'All', 10, 2026, 2000, 8000, '2026-10-15 09:00:00');

  const pendingAdv = await listPending('advance_payment', OWNER);
  check(
    'a recorded advance is queued for the push',
    pendingAdv.length === 1 && pendingAdv[0].id === LOCAL_ADV,
    `${pendingAdv.length} rows`,
  );
  check(
    'countPending includes the advance queue',
    (await countPending(OWNER)) >= 1,
    `${await countPending(OWNER)} queued`,
  );

  await clearPending('advance_payment', [LOCAL_ADV]);
  check(
    'a pushed advance comes clean',
    raw.prepare('SELECT pending_sync FROM advance_payment WHERE id = ?').get(LOCAL_ADV)
      .pending_sync === 0,
  );

  // Older incoming advance: the local figure stands.
  await upsertPulled('advance_payment', ADVANCE_COLS, [
    advance({ id: CLOUD_ADV, adv_amt: 50, updated_at: '2026-10-14 09:00:00' }),
  ]);
  let advs = raw
    .prepare('SELECT * FROM advance_payment WHERE emp_id = ? AND year = ? AND month = ?')
    .all(EMP, 2026, 10);
  check(
    'an older clashing advance is dropped, keeping the local figure',
    advs.length === 1 && advs[0].id === LOCAL_ADV && advs[0].adv_amt === 2000,
    JSON.stringify(advs.map((a) => a.adv_amt)),
  );

  // Newer incoming advance: it replaces the local one, and only one row stays -
  // which is the whole point. Two rows here is money deducted twice.
  await upsertPulled('advance_payment', ADVANCE_COLS, [
    advance({ id: CLOUD_ADV, adv_amt: 2500, updated_at: '2099-01-03 09:00:00' }),
  ]);
  advs = raw
    .prepare('SELECT * FROM advance_payment WHERE emp_id = ? AND year = ? AND month = ?')
    .all(EMP, 2026, 10);
  check(
    'a newer clashing advance replaces the local one',
    advs.length === 1 && advs[0].id === CLOUD_ADV && advs[0].adv_amt === 2500,
    JSON.stringify(advs.map((a) => `${a.id.slice(0, 4)}:${a.adv_amt}`)),
  );
  check(
    'so the month never holds two advances for one job',
    raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n === 1,
  );
  check(
    'and the pulled advance is not queued straight back up',
    raw.prepare('SELECT pending_sync FROM advance_payment WHERE id = ?').get(CLOUD_ADV)
      .pending_sync === 0,
  );

  // A different service in the same month is not a clash at all - settling the
  // two against each other would throw away an advance nobody took back.
  await upsertPulled('advance_payment', ADVANCE_COLS, [
    advance({
      id: '16161616-1616-4161-8161-161616161616',
      service_name: 'Cleaning',
      adv_amt: 300,
    }),
  ]);
  check(
    'an advance for another job of the same month lands beside it',
    raw.prepare('SELECT COUNT(*) AS n FROM advance_payment').get().n === 2,
  );

  // A numeric column arrives from PostgREST as a string; it has to read back as
  // a number or a screen comparing it against a typed figure compares a string.
  await upsertPulled('advance_payment', ADVANCE_COLS, [
    advance({
      id: '17171717-1717-4171-8171-171717171717',
      service_name: 'Cooking',
      adv_amt: Number('1250.50'),
      updated_at: '2026-10-20 09:00:00',
    }),
  ]);
  const numericAdv = raw
    .prepare('SELECT adv_amt FROM advance_payment WHERE id = ?')
    .get('17171717-1717-4171-8171-171717171717').adv_amt;
  check(
    'an advance amount reads back as a number',
    typeof numericAdv === 'number' && Math.abs(numericAdv - 1250.5) < 0.005,
    `${typeof numericAdv} ${numericAdv}`,
  );

  // A removal elsewhere has to arrive as a tombstone, or this device keeps
  // deducting an advance the household took back.
  await upsertPulled('advance_payment', ADVANCE_COLS, [
    advance({
      id: CLOUD_ADV,
      adv_amt: 2500,
      deleted_at: '2026-11-02 08:00:00',
      updated_at: '2099-02-02 08:00:00',
    }),
  ]);
  check(
    'an advance removed elsewhere lands as a soft delete',
    raw.prepare('SELECT deleted_at FROM advance_payment WHERE id = ?').get(CLOUD_ADV)
      .deleted_at !== null,
  );

  raw.exec('DELETE FROM advance_payment');

  // Cleared explicitly: the adoption section below counts rows under the old
  // owner, and these would be adopted along with the register.
  raw.exec('DELETE FROM attendance_payout');

  // ------------------------------------------------- phase 6: adoption
  // The upgrade case: this device already held a register before the cloud
  // existed, so its rows carry a locally-minted owner id and `listPending`
  // scopes them out. Nothing would ever be backed up until they are adopted.
  const LEGACY = '99999999-9999-4999-8999-999999999999';
  const AUTH_UID = '88888888-8888-4888-8888-888888888888';
  const LEGACY_EMP = '77777777-7777-4777-8777-777777777777';

  raw.exec(
    'DELETE FROM advance_payment; DELETE FROM attendance_payout; DELETE FROM attendance;' +
      ' DELETE FROM employees; DELETE FROM users;',
  );
  raw
    .prepare('INSERT INTO users (id, name, phone, status) VALUES (?, ?, ?, ?)')
    .run(LEGACY, 'Shweta', '9876543210', 'active');
  raw
    .prepare(
      'INSERT INTO employees (id, owner_id, name, phone, status) VALUES (?, ?, ?, ?, ?)',
    )
    .run(LEGACY_EMP, LEGACY, 'Asha', '9000000009', 'active');
  raw
    .prepare(
      `INSERT INTO attendance
         (id, owner_id, emp_id, service_name, date, status, entry_type, entered_by)
       VALUES (?, ?, ?, 'All', ?, ?, ?, ?)`,
    )
    .run('66666666-6666-4666-8666-666666666666', LEGACY, LEGACY_EMP, '2026-09-01', 'Present', 'manual', LEGACY);
  // A payout generated before this account existed. It carries the same
  // locally-minted owner id, so without adoption the one table that records
  // what somebody was actually paid would never be backed up.
  raw
    .prepare(
      `INSERT INTO attendance_payout
         (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
          wage_type, calc_payout, actual_payout)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('15151515-1515-4151-8151-151515151515', LEGACY, LEGACY_EMP, 'All', 9, 2026, 18, 8000,
      'Monthly', 4800, 4800);

  check(
    'before adoption the new account sees none of it',
    (await countPending(AUTH_UID)) === 0,
    (await listPending('employees', AUTH_UID)).length + ' employees visible',
  );

  // Signing in writes the profile row. The pre-cloud row holds the SAME mobile
  // number under a different id and `users.phone` is UNIQUE, so without the
  // collision handling in upsertUserFromProfile this throws and the upgrade
  // can never get past the login screen.
  let signInFailed = null;
  try {
    await upsertUserFromProfile({
      id: AUTH_UID,
      name: 'Shweta',
      phone: '9876543210',
      status: 'active',
    });
  } catch (e) {
    signInFailed = e.message;
  }
  check('signing in over a pre-cloud register does not hit UNIQUE(phone)', !signInFailed, signInFailed);
  check(
    'the account row is now keyed by the auth uid',
    (await getUserById(AUTH_UID)) !== null && (await getUserById(LEGACY)) === null,
  );

  const adopted = await adoptLocalData(AUTH_UID);
  check('adoption reports every record it moved', adopted === 3, adopted + ' rows');

  const stray = raw
    .prepare('SELECT COUNT(*) AS n FROM employees WHERE owner_id <> ?').get(AUTH_UID).n +
    raw.prepare('SELECT COUNT(*) AS n FROM attendance WHERE owner_id <> ?').get(AUTH_UID).n +
    raw.prepare('SELECT COUNT(*) AS n FROM attendance_payout WHERE owner_id <> ?').get(AUTH_UID).n;
  check('no row is left behind under the old owner', stray === 0, stray + ' stray rows');

  // Three, not four: the Saathi, the mark and the payout line are queued, the
  // profile row is not. It was written from the cloud's own `profiles` row, so pushing it
  // would send the server its own data back. Nothing is lost either way - no
  // screen in the app edits a user's email or address, so the pre-cloud row
  // held only a name and a number, and the name comes down with the profile.
  const queuedAfterAdoption = await countPending(AUTH_UID);
  check(
    'the adopted records are queued for the ordinary push',
    queuedAfterAdoption === 3,
    queuedAfterAdoption + ' queued',
  );
  check(
    'the profile row is not queued back at the server',
    raw.prepare('SELECT pending_sync FROM users WHERE id = ?').get(AUTH_UID).pending_sync === 0,
  );

  const enteredBy = raw
    .prepare('SELECT entered_by FROM attendance').get().entered_by;
  check('entered_by was re-pointed at the new account', enteredBy === AUTH_UID, enteredBy);

  check(
    'the pre-cloud account row is gone',
    raw.prepare('SELECT COUNT(*) AS n FROM users').get().n === 1,
  );

  // The flag is only set after a successful push, so a failed first sync
  // retries this - which means it has to be safe to run twice.
  const again = await adoptLocalData(AUTH_UID);
  check('a repeated adoption is a no-op', again === 0, again + ' rows');

  // ------------------------------------------- join_date (write-once, v4)
  // join_date answers "when did this phone number first sign up". It must
  // survive a reinstall, a device change and the pre-cloud row being dropped,
  // and it must never move once set.
  const JD_UID = '55555555-5555-4555-8555-555555555555';
  const FIRST = '2024-03-01 07:30:00';

  await upsertUserFromProfile({
    id: JD_UID,
    name: 'Join Date User',
    phone: '9811111111',
    status: 'active',
    join_date: FIRST,
  });
  check(
    'join_date is stored on first sign-in',
    raw.prepare('SELECT join_date FROM users WHERE id = ?').get(JD_UID).join_date === FIRST,
  );

  // A later sign-in offers a different value (e.g. a changed auth record);
  // the stored one has to win.
  await upsertUserFromProfile({
    id: JD_UID,
    name: 'Renamed User',
    phone: '9811111111',
    status: 'active',
    join_date: '2026-10-30 12:00:00',
  });
  const afterResign = raw.prepare('SELECT name, join_date FROM users WHERE id = ?').get(JD_UID);
  check('a later sign-in cannot move join_date', afterResign.join_date === FIRST, afterResign.join_date);
  check('but the name still updates', afterResign.name === 'Renamed User');

  // The upgrade case: the pre-cloud row holds the real join date under a
  // locally-minted id, and is deleted on sign-in. Its join_date must be
  // carried over, or a register years old would look brand new.
  const OLD_LOCAL = '44444444-4444-4444-8444-444444444444';
  const NEW_UID = '33333333-3333-4333-8333-333333333333';
  raw
    .prepare('INSERT INTO users (id, name, phone, status, join_date) VALUES (?, ?, ?, ?, ?)')
    .run(OLD_LOCAL, 'Old Local', '9822222222', 'active', '2023-01-15 06:00:00');

  await upsertUserFromProfile({
    id: NEW_UID,
    name: 'Old Local',
    phone: '9822222222',
    status: 'active',
    join_date: '2026-10-30 12:00:00',
  });
  const carried = raw.prepare('SELECT join_date FROM users WHERE id = ?').get(NEW_UID).join_date;
  check(
    'the pre-cloud join_date is carried onto the new account row',
    carried === '2023-01-15 06:00:00',
    carried,
  );
  check(
    'the pre-cloud row is gone',
    raw.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(OLD_LOCAL).n === 0,
  );

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  raw.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('harness crashed:', e);
  process.exit(1);
});
