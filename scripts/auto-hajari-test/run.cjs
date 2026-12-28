/**
 * Verifies "Generate Entry" on the Auto Hajari screen against a real SQLite
 * database.
 *
 *   node scripts/auto-hajari-test/run.cjs      (or: npm run test:auto-hajari)
 *
 * autoMarkMonthPresent carries four promises a typecheck cannot see, because
 * breaking any of them throws nothing - it quietly corrupts somebody's wage
 * sheet:
 *
 *   - an existing entry is never changed, so a hand-marked Absent survives;
 *   - no (Saathi, date, service) is ever doubled up, however many times it is
 *     run;
 *   - a Rokadi service generates nothing at all, while the Saathi's other
 *     services still do;
 *   - a Bi-weekly service stops at 15 present days for the month;
 *   - every service is marked over *its own* Kaam period, so a day the Saathi
 *     did one job and not another is not invented;
 *   - every generated day is stamped entry_type 'auto', so an assumed day can
 *     still be told from an observed one afterwards.
 *
 * So this drives the *real* compiled query module through an adapter over
 * node:sqlite, on a database built by the real migration chain - the same code
 * that runs on the phone, not a reimplementation. Both native modules are
 * swapped for node equivalents, reusing the stubs the sync and migration
 * harnesses already ship.
 *
 * Months in the past are used wherever the point is the whole month, so a
 * run's expectations do not move with the calendar; the today cap has a test
 * of its own that computes what it expects from the clock.
 */
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const { join } = require('node:path');
const { rmSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');

const ROOT = join(__dirname, '..', '..');
const OUT = join(__dirname, 'build');
const OUT_REL = 'scripts/auto-hajari-test/build';

const dir = mkdtempSync(join(tmpdir(), 'gharsaathi-auto-'));
process.env.GHARSAATHI_TEST_DB = join(dir, 'gharsaathi.db');

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'expo-crypto') return require.resolve('../migration-test/stub-expo-crypto.cjs');
  if (request === 'expo-sqlite') return require.resolve('../sync-test/stub-expo-sqlite.cjs');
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
    'src/db/queries/attendance.ts',
    'src/db/client.ts',
    '--outDir',
    OUT_REL,
    '--module',
    'commonjs',
    '--target',
    'es2020',
    '--esModuleInterop',
    '--skipLibCheck',
    '--resolveJsonModule',
    '--rootDir',
    '.',
  ],
  { cwd: ROOT, stdio: 'inherit', shell: true },
);

const { autoMarkMonthPresent } = require(join(OUT, 'src/db/queries/attendance.js'));
const { getDb } = require(join(OUT, 'src/db/client.js'));
const { __raw } = require('../sync-test/stub-expo-sqlite.cjs');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures++;
};

const OWNER = '11111111-1111-4111-8111-111111111111';
const USER = OWNER;

/** A past month with 31 days, so the counts below are fixed. */
const MONTH = '2026-10';
const DAYS_IN_MONTH = 31;

let seq = 0;
/** A fresh Saathi per case, so no test can be polluted by another's rows. */
function seed(raw, over = {}) {
  seq += 1;
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(seq).padStart(12, '0')}`;
  const row = {
    name: 'Saathi ' + seq,
    status: 'active',
    start_date: null,
    end_date: null,
    wage_type: 'Monthly',
    wage_amt: 8000,
    deleted_at: null,
    ...over,
  };
  raw
    .prepare(
      `INSERT INTO employees (id, owner_id, name, phone, status, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, OWNER, row.name, '9876543210', row.status, row.deleted_at);

  // Since v8 the wage is a service row, not two columns on the Saathi - and
  // since v10 so is the Kaam period. Both are what this screen reads: the wage
  // *type* decides whether a month may be assumed at all, and the dates decide
  // which days of it are the Saathi's to be Present on. `services: [...]` seeds
  // several, which is how the mixed cases are built; a bare `start_date` /
  // `end_date` on the seed lands on the single "All" service, so every case
  // written before v10 still means what it did.
  const services = row.services ?? [
    {
      service_name: 'All',
      wage_type: row.wage_type,
      wage_amt: row.wage_amt,
      start_date: row.start_date,
      end_date: row.end_date,
    },
  ];
  let svc = 0;
  for (const service of services) {
    svc += 1;
    raw
      .prepare(
        `INSERT INTO employee_services
           (id, owner_id, emp_id, service_name, wage_amt, wage_type, start_date, end_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `cccccccc-cccc-4ccc-8ccc-${String(seq).padStart(9, '0')}${String(svc).padStart(3, '0')}`,
        OWNER,
        id,
        service.service_name,
        service.wage_amt,
        service.wage_type,
        service.start_date ?? null,
        service.end_date ?? null,
      );
  }
  return id;
}

const liveRows = (raw, empId) =>
  raw
    .prepare(
      `SELECT date, service_name, status, entry_type, remarks FROM attendance
        WHERE emp_id = ? AND deleted_at IS NULL ORDER BY date, service_name`,
    )
    .all(empId);

const allRows = (raw, empId) =>
  raw.prepare('SELECT COUNT(*) AS n FROM attendance WHERE emp_id = ?').get(empId).n;

const generate = (empId, month = MONTH, service_names) =>
  autoMarkMonthPresent({ emp_id: empId, month, entered_by: USER, service_names });

/** The one service line of a single-service Saathi's result. */
const one = (result) => {
  if (result.services.length !== 1) {
    throw new Error('expected one service, got ' + result.services.length);
  }
  return result.services[0];
};

/** One named service line of a result. */
const svc = (result, name) => {
  const row = result.services.find((r) => r.service_name === name);
  if (!row) throw new Error('no service line for ' + name);
  return row;
};

/** The error message, or null when the call unexpectedly succeeded. */
async function refusal(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e.message;
  }
}

(async () => {
  await getDb(); // runs the whole migration chain
  const raw = __raw();

  raw
    .prepare('INSERT INTO users (id, name, phone, status) VALUES (?, ?, ?, ?)')
    .run(OWNER, 'Shweta', '9000000001', 'active');

  // ------------------------------------------------- a plain monthly Saathi
  {
    const emp = seed(raw);
    const result = await generate(emp);
    const rows = liveRows(raw, emp);

    check(
      'a full past month is generated',
      result.added === DAYS_IN_MONTH &&
        result.skipped === 0 &&
        one(result).days === DAYS_IN_MONTH,
      `added ${result.added}, skipped ${result.skipped}, days ${one(result).days}`,
    );
    check('the window is not reported as trimmed', one(result).trimmed === false);
    check(
      'every row carries the service it was generated for',
      rows.every((r) => r.service_name === 'All'),
      [...new Set(rows.map((r) => r.service_name))].join(', '),
    );
    check(
      'every generated day is Present',
      rows.length === DAYS_IN_MONTH && rows.every((r) => r.status === 'Present'),
      `${rows.length} rows`,
    );
    check(
      'the month is covered end to end',
      rows[0].date === '2026-10-01' && rows[rows.length - 1].date === '2026-10-31',
      `${rows[0].date} .. ${rows[rows.length - 1].date}`,
    );
    check(
      "every generated row is stamped entry_type 'auto'",
      rows.every((r) => r.entry_type === 'auto'),
      [...new Set(rows.map((r) => r.entry_type))].join(', '),
    );
    check(
      'generated rows are queued for sync',
      raw
        .prepare('SELECT COUNT(*) AS n FROM attendance WHERE emp_id = ? AND pending_sync = 1')
        .get(emp).n === DAYS_IN_MONTH,
    );

    // ------------------------------------------------------ running it twice
    const again = await generate(emp);
    check(
      'a second run adds nothing',
      again.added === 0 && again.skipped === DAYS_IN_MONTH,
      `added ${again.added}, skipped ${again.skipped}`,
    );
    check(
      'a second run creates no duplicate row',
      allRows(raw, emp) === DAYS_IN_MONTH,
      `${allRows(raw, emp)} rows in the table`,
    );
  }

  // ------------------------------------------- an existing entry is untouched
  {
    const emp = seed(raw);
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, remarks, entry_type)
         VALUES (?, ?, ?, ?, 'Absent', 'went to the village', 'manual')`,
      )
      .run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', OWNER, emp, '2026-10-05');

    const result = await generate(emp);
    const kept = liveRows(raw, emp).find((r) => r.date === '2026-10-05');

    check(
      'the day already marked is skipped, not overwritten',
      result.added === DAYS_IN_MONTH - 1 && result.skipped === 1,
      `added ${result.added}, skipped ${result.skipped}`,
    );
    check(
      'the hand-marked Absent survives intact',
      kept.status === 'Absent' && kept.remarks === 'went to the village',
      `${kept.status} / ${kept.remarks}`,
    );
    check(
      "the hand-marked day keeps entry_type 'manual'",
      kept.entry_type === 'manual',
      kept.entry_type,
    );
    check('no duplicate for that date', allRows(raw, emp) === DAYS_IN_MONTH);
  }

  // ----------------------------------------------- a soft-deleted day revives
  {
    const emp = seed(raw);
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, date, status, entry_type, deleted_at)
         VALUES (?, ?, ?, ?, 'Absent', 'manual', '2026-10-06 10:00:00')`,
      )
      .run('dddddddd-dddd-4ddd-8ddd-dddddddddddd', OWNER, emp, '2026-10-06');

    const result = await generate(emp);
    const revived = liveRows(raw, emp).find((r) => r.date === '2026-10-06');

    // A deleted day is not an entry the user can see, so it is generated over
    // rather than counted as already marked - and it must not leave a second
    // row behind, because the tombstone still holds the UNIQUE slot.
    check(
      'a deleted day is generated again rather than skipped',
      result.added === DAYS_IN_MONTH && revived && revived.status === 'Present',
      `added ${result.added}, day is ${revived && revived.status}`,
    );
    check(
      "a revived day is restamped 'auto' rather than keeping its old 'manual'",
      revived.entry_type === 'auto',
      revived.entry_type,
    );
    check('reviving leaves no duplicate', allRows(raw, emp) === DAYS_IN_MONTH);
  }

  // ------------------------------------------------- the wage-type gate
  // Rokadi is refused outright: an assumed day on a per-day wage is money.
  {
    const emp = seed(raw, { wage_type: 'Rokadi' });
    const message = await refusal(() => generate(emp));

    check(
      'a Rokadi Saathi is refused',
      !!message && message.includes('Rokadi'),
      message || 'the call succeeded',
    );
    check('a Rokadi Saathi gets no rows at all', allRows(raw, emp) === 0);
  }

  // One Rokadi service among several is no longer a refusal: since v11 the
  // marks are per job, so the Monthly work generates and the per-day work is
  // left for the Hajari form. That is the whole point of the column.
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 8000 },
        { service_name: 'Extra cleaning', wage_type: 'Rokadi', wage_amt: 150 },
      ],
    });
    const result = await generate(emp);

    check(
      'the Monthly service is generated',
      svc(result, 'Cooking').added === DAYS_IN_MONTH,
      `added ${svc(result, 'Cooking').added}`,
    );
    check(
      'the Rokadi service is skipped, and says why',
      svc(result, 'Extra cleaning').added === 0 &&
        (svc(result, 'Extra cleaning').skipped_reason || '').includes('Rokadi'),
      svc(result, 'Extra cleaning').skipped_reason || 'it was generated',
    );
    check(
      'so no row carries the Rokadi service',
      liveRows(raw, emp).every((r) => r.service_name === 'Cooking'),
      [...new Set(liveRows(raw, emp).map((r) => r.service_name))].join(', '),
    );
  }

  // Every service Rokadi is still a refusal - there is nothing Auto Hajari may
  // assume for that Saathi at all.
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Rokadi', wage_amt: 150 },
        { service_name: 'Cleaning', wage_type: 'Rokadi', wage_amt: 100 },
      ],
    });
    const message = await refusal(() => generate(emp));
    check(
      'a Saathi paid Rokadi for everything is refused',
      !!message && message.includes('Rokadi'),
      message || 'the call succeeded',
    );
    check('and nothing is written', allRows(raw, emp) === 0);
  }

  // ---------------------------------------- the Bi-weekly 15-day ceiling
  {
    const emp = seed(raw, { wage_type: 'Bi-weekly' });
    const result = await generate(emp);

    check(
      'a Bi-weekly service stops at 15 days',
      result.added === 15 && one(result).capped === true,
      `added ${result.added}, capped ${one(result).capped}`,
    );
    check(
      'and it is the first 15 days of the month',
      liveRows(raw, emp).every((r) => r.date >= '2026-10-01' && r.date <= '2026-10-15'),
      liveRows(raw, emp).map((r) => r.date).join(' '),
    );

    // Run it again: the ceiling counts what is already marked, so a second run
    // cannot walk the month past 15.
    const again = await generate(emp);
    check(
      'a second run adds nothing once the ceiling is reached',
      again.added === 0 && allRows(raw, emp) === 15,
      `added ${again.added}, ${allRows(raw, emp)} rows`,
    );
  }

  {
    // Days marked by hand count towards the ceiling too.
    const emp = seed(raw, { wage_type: 'Bi-weekly' });
    for (let d = 20; d <= 29; d += 1) {
      raw
        .prepare(
          `INSERT INTO attendance (id, owner_id, emp_id, service_name, date, status, entry_type)
           VALUES (?, ?, ?, 'All', ?, 'Present', 'manual')`,
        )
        .run(
          `eeeeeeee-eeee-4eee-8eee-${String(d).padStart(12, '0')}`,
          OWNER,
          emp,
          `2026-10-${d}`,
        );
    }
    const result = await generate(emp);
    check(
      'ten days already marked leaves room for five',
      result.added === 5,
      `added ${result.added}`,
    );
    check(
      'and the month stops at the ceiling',
      allRows(raw, emp) === 15,
      allRows(raw, emp) + ' rows',
    );
  }

  {
    // A Monthly and a Bi-weekly service in one run: each gets its own rule.
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 8000 },
        { service_name: 'Cleaning', wage_type: 'Bi-weekly', wage_amt: 3000 },
      ],
    });
    const result = await generate(emp);
    check(
      'the Monthly service gets the whole month and the Bi-weekly one 15 days',
      svc(result, 'Cooking').added === DAYS_IN_MONTH &&
        svc(result, 'Cleaning').added === 15,
      `${svc(result, 'Cooking').added} / ${svc(result, 'Cleaning').added}`,
    );
    check(
      'and the two sets of rows are kept apart',
      allRows(raw, emp) === DAYS_IN_MONTH + 15,
      allRows(raw, emp) + ' rows',
    );
  }

  // ------------------------------------------ generating for one service
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 8000 },
        { service_name: 'Laundry', wage_type: 'Monthly', wage_amt: 2000 },
      ],
    });
    const result = await generate(emp, MONTH, ['Laundry']);

    check(
      'naming one service generates only that one',
      result.services.length === 1 && result.added === DAYS_IN_MONTH,
      `${result.services.length} lines, added ${result.added}`,
    );
    check(
      'and only its rows exist',
      liveRows(raw, emp).every((r) => r.service_name === 'Laundry'),
      [...new Set(liveRows(raw, emp).map((r) => r.service_name))].join(', '),
    );

    const unknown = await refusal(() => generate(emp, MONTH, ['Gardening']));
    check(
      'a service they do not have is refused by name',
      !!unknown && unknown.includes('Gardening'),
      unknown || 'the call succeeded',
    );
  }

  // ----------------------------------- the Kaam period is per service (v10)
  {
    // Two jobs, two windows. Each job is marked over its own - not over the
    // span of both, which would invent days in the gap for work that was not
    // on record.
    const emp = seed(raw, {
      services: [
        {
          service_name: 'Cooking',
          wage_type: 'Monthly',
          wage_amt: 8000,
          start_date: '2026-10-05',
          end_date: '2026-10-10',
        },
        {
          service_name: 'Laundry',
          wage_type: 'Monthly',
          wage_amt: 2000,
          start_date: '2026-10-20',
          end_date: '2026-10-25',
        },
      ],
    });
    const result = await generate(emp);
    check(
      'each service is marked over its own window',
      svc(result, 'Cooking').from === '2026-10-05' &&
        svc(result, 'Cooking').to === '2026-10-10' &&
        svc(result, 'Laundry').from === '2026-10-20' &&
        svc(result, 'Laundry').to === '2026-10-25',
      `${svc(result, 'Cooking').from}..${svc(result, 'Cooking').to} / ` +
        `${svc(result, 'Laundry').from}..${svc(result, 'Laundry').to}`,
    );
    check(
      'and the gap between the two jobs is left alone',
      result.added === 12,
      `added ${result.added}`,
    );
    check(
      'so no day of the gap was marked',
      liveRows(raw, emp).every(
        (r) =>
          (r.date >= '2026-10-05' && r.date <= '2026-10-10') ||
          (r.date >= '2026-10-20' && r.date <= '2026-10-25'),
      ),
      liveRows(raw, emp).map((r) => r.date).join(' '),
    );
    check(
      "and every row names the job whose window let it in",
      liveRows(raw, emp).every((r) =>
        r.date <= '2026-10-10' ? r.service_name === 'Cooking' : r.service_name === 'Laundry',
      ),
      liveRows(raw, emp).map((r) => r.service_name).join(' '),
    );
  }

  {
    // One job still running means the Saathi has not left, even though the
    // other job has an end date.
    const emp = seed(raw, {
      services: [
        {
          service_name: 'Cooking',
          wage_type: 'Monthly',
          wage_amt: 8000,
          start_date: '2026-10-01',
          end_date: '2026-10-05',
        },
        { service_name: 'Laundry', wage_type: 'Monthly', wage_amt: 2000 },
      ],
    });
    const result = await generate(emp);
    check(
      'an open-ended service gets the whole month while the closed one is cut',
      svc(result, 'Laundry').added === DAYS_IN_MONTH &&
        svc(result, 'Laundry').trimmed === false &&
        svc(result, 'Cooking').added === 5 &&
        svc(result, 'Cooking').trimmed === true,
      `Laundry ${svc(result, 'Laundry').added}, Cooking ${svc(result, 'Cooking').added}`,
    );
  }

  // ------------------------------------------------- the Kaam-period trim
  {
    const emp = seed(raw, { start_date: '2026-10-10', end_date: '2026-10-20' });
    const result = await generate(emp);

    check(
      'the month is trimmed to the Kaam period',
      result.added === 11 &&
        one(result).from === '2026-10-10' &&
        one(result).to === '2026-10-20',
      `added ${result.added}, ${one(result).from} .. ${one(result).to}`,
    );
    check('the trim is reported', one(result).trimmed === true);
  }

  // ------------------------- a month entirely outside the Kaam period
  {
    const emp = seed(raw, { start_date: '2026-11-01' });
    const result = await generate(emp);

    check(
      'a month before the Saathi joined writes nothing',
      result.added === 0 && one(result).days === 0 && one(result).trimmed === true,
      `added ${result.added}, days ${one(result).days}`,
    );
    check('no rows for an ineligible month', allRows(raw, emp) === 0);
  }

  // ------------------------------------------------- an empty date column
  {
    // The Saathi form stores '' rather than NULL when a date is left blank;
    // treated as a real bound it would trim the month down to nothing.
    const emp = seed(raw, { start_date: '', end_date: '' });
    const result = await generate(emp);

    check(
      'a blank Kaam date is not read as a bound',
      result.added === DAYS_IN_MONTH && one(result).trimmed === false,
      `added ${result.added}, trimmed ${one(result).trimmed}`,
    );
  }

  // ------------------------------------------------- the future is never marked
  {
    const emp = seed(raw);
    const now = new Date();
    const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const dayOfMonth = now.getDate();

    const result = await generate(emp, thisMonth);
    const rows = liveRows(raw, emp);
    const last = rows[rows.length - 1].date;

    check(
      'the current month stops at today',
      result.added === dayOfMonth && one(result).days === dayOfMonth,
      `added ${result.added} of ${dayOfMonth}`,
    );
    check(
      'no row carries a future date',
      Number(last.slice(8, 10)) === dayOfMonth,
      `last row is ${last}`,
    );

    const future = new Date(now.getFullYear() + 1, 0, 1);
    const ahead = await generate(emp, `${future.getFullYear()}-01`);
    check(
      'a month in the future writes nothing',
      ahead.added === 0 && one(ahead).days === 0,
      `added ${ahead.added}, days ${one(ahead).days}`,
    );
  }

  // ------------------------------------------------- a Saathi that is gone
  {
    const emp = seed(raw, { deleted_at: '2026-09-01 10:00:00' });
    const message = await refusal(() => generate(emp));
    check(
      'a deleted Saathi is refused',
      !!message && message.includes('no longer in your register'),
      message || 'the call succeeded',
    );
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  // Windows holds the file open for as long as the connection is, so the
  // handle is closed before the temp directory goes.
  raw.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(OUT, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('harness crashed:', e);
  process.exit(1);
});
