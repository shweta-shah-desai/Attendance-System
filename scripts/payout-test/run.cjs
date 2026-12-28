/**
 * Verifies both Payment writers - "Generate Entry" on Auto Calculation and
 * "Save" on Manual Payment - against a real SQLite database.
 *
 *   node scripts/payout-test/run.cjs      (or: npm run test:payout)
 *
 * generatePayout carries promises a typecheck cannot see, because breaking any
 * of them throws nothing - it quietly rewrites somebody's payslip:
 *
 *   - a re-run updates present_days and calc_payout and *only* those, so the
 *     emp_id, the wage_amt agreed at the time and the actual_payout that was
 *     handed over all survive;
 *   - present_days counts Present and WFH as a day and a Half-day as half of
 *     one, off live attendance rows only - and since v11 off the rows carrying
 *     *that line's own service*, so two services with different day counts are
 *     paid differently;
 *   - calc_payout is (wage/30) x days for Monthly and Bi-weekly, and wage x
 *     days for Rokadi;
 *   - since v9 that is one line *per service*, so a Saathi with two services
 *     gets two lines priced over the same days, the month is their sum, and no
 *     (Saathi, month, service) ever ends up with two lines however often it
 *     runs;
 *   - a line whose service is gone stops counting - unless a payment is
 *     recorded on it, which is the one case where the line must survive.
 *
 * v12 adds two adjustment columns and a table behind one of them, and they
 * carry promises of their own - all of them about money, none of them visible
 * to a typecheck:
 *
 *   - Payable is calc_payout + extra_amt - adv_amt, in that direction: an
 *     advance comes *off* the month and an extra goes *on*, and a sign the
 *     wrong way round is a payslip that is wrong by twice the figure;
 *   - Auto Calculation owns adv_amt and copies it off `advance_payment`, so
 *     recording an advance and then generating deducts it - and generating
 *     *before* recording it does not, until the next run;
 *   - Manual Payment owns extra_amt and Auto Calculation must not clear it,
 *     which is the v12 half of the two-screens-two-halves rule;
 *   - an advance is one figure per (Saathi, month, service): saving twice
 *     replaces it rather than adding a second row that would deduct twice;
 *   - a removed advance is soft-deleted and stops counting on the next run.
 *
 * The Payment report reads those same lines back, and carries one promise of
 * its own: every total it shows is the sum of the service lines underneath it,
 * so a household can check the breakdown against the headline and have the two
 * agree. A Saathi whose month was never worked out is absent rather than
 * present at zero, because the two are different facts.
 *
 * setActualPayout and setActualPayouts carry the mirror promises, and one
 * refusal the spec states outright:
 *
 *   - a month with no entry is never paid into, so a payment can never exist
 *     without the days worked and the wage snapshot that justify it;
 *   - only actual_payout is written, so recording cash cannot restate what was
 *     owed;
 *   - a sheet with a bad figure on any row writes none of them, so a month is
 *     never left half-saved;
 *   - the two writers can be run in either order, any number of times, without
 *     either erasing the other's half of the row.
 *
 * So this drives the *real* compiled query module through an adapter over
 * node:sqlite, on a database built by the real migration chain - the same code
 * that runs on the phone, not a reimplementation. Both native modules are
 * swapped for node equivalents, reusing the stubs the sync and migration
 * harnesses already ship.
 *
 * A past month is used throughout, so no expectation moves with the calendar.
 */
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const { join } = require('node:path');
const { rmSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');

const ROOT = join(__dirname, '..', '..');
const OUT = join(__dirname, 'build');
const OUT_REL = 'scripts/payout-test/build';

const dir = mkdtempSync(join(tmpdir(), 'gharsaathi-payout-'));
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
    'src/db/queries/payouts.ts',
    'src/db/queries/advances.ts',
    'src/db/queries/reports.ts',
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

const {
  generatePayout,
  listPayoutLines,
  getPayoutLine,
  payoutSheet,
  presentDaysInMonth,
  calcPayoutFor,
  setActualPayout,
  setActualPayouts,
  payableFor,
  NO_PAYOUT_LINE,
} = require(join(OUT, 'src/db/queries/payouts.js'));
const {
  saveAdvance,
  removeAdvance,
  listAdvancesFor,
  listAdvancesInMonth,
} = require(join(OUT, 'src/db/queries/advances.js'));
const { paymentReport } = require(join(OUT, 'src/db/queries/reports.js'));
const { getDb } = require(join(OUT, 'src/db/client.js'));
const { __raw } = require('../sync-test/stub-expo-sqlite.cjs');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` -- ${detail}` : ''}`);
  if (!ok) failures++;
};

const OWNER = '11111111-1111-4111-8111-111111111111';

/** A past month, so the counts below are fixed. */
const MONTH = '2026-10';

let seq = 0;
let svcSeq = 0;
/**
 * A fresh Saathi per case, so no test can be polluted by another's rows.
 *
 * Since v8 the wage is not on the Saathi but on `employee_services`, so a
 * seeded Saathi gets one service named "All" carrying it - exactly what the v8
 * migration gives an upgraded register. `services: [...]` seeds a Saathi with
 * several instead, which is what the v9 cases are about.
 */
function seed(raw, over = {}) {
  seq += 1;
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(seq).padStart(12, '0')}`;
  const row = {
    name: 'Saathi ' + seq,
    status: 'active',
    wage_type: 'Monthly',
    wage_amt: 9000,
    deleted_at: null,
    ...over,
  };
  raw
    .prepare(
      `INSERT INTO employees
         (id, owner_id, name, phone, status, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, OWNER, row.name, '9876543210', row.status, row.deleted_at);

  const services = row.services ?? [
    { service_name: 'All', wage_type: row.wage_type, wage_amt: row.wage_amt },
  ];
  for (const service of services) addService(raw, id, service, row.deleted_at);
  return id;
}

/** One `employee_services` row - also used mid-test to add a job. */
function addService(raw, empId, service, deletedAt = null) {
  svcSeq += 1;
  raw
    .prepare(
      `INSERT INTO employee_services
         (id, owner_id, emp_id, service_name, wage_amt, wage_type, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `cccccccc-cccc-4ccc-8ccc-${String(svcSeq).padStart(12, '0')}`,
      OWNER,
      empId,
      service.service_name,
      service.wage_amt,
      service.wage_type ?? 'Monthly',
      deletedAt,
    );
}

/** Tombstones a service, the way the Saathi form's save does. */
const dropService = (raw, empId, name) =>
  raw
    .prepare(
      `UPDATE employee_services SET deleted_at = '2026-11-01 10:00:00'
        WHERE emp_id = ? AND service_name = ?`,
    )
    .run(empId, name);

/** Gives every one of a Saathi's services a new wage - "they got a raise". */
const raiseWage = (raw, empId, amount) =>
  raw.prepare('UPDATE employee_services SET wage_amt = ? WHERE emp_id = ?').run(amount, empId);

let markSeq = 0;
/**
 * Marks `n` days of MONTH with one status, starting at `from`.
 *
 * Since v11 a mark belongs to a service, so `over.service_name` says which -
 * defaulting to the "All" every single-service seed carries, which keeps every
 * case written before v11 meaning what it did.
 */
function mark(raw, empId, status, n, from = 1, over = {}) {
  for (let i = 0; i < n; i += 1) {
    markSeq += 1;
    const date = `${MONTH}-${String(from + i).padStart(2, '0')}`;
    raw
      .prepare(
        `INSERT INTO attendance
           (id, owner_id, emp_id, service_name, date, status, entry_type, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)`,
      )
      .run(
        `bbbbbbbb-bbbb-4bbb-8bbb-${String(markSeq).padStart(12, '0')}`,
        OWNER,
        empId,
        over.service_name ?? 'All',
        date,
        status,
        over.deleted_at ?? null,
      );
  }
}

const lines = (raw, empId) =>
  raw
    .prepare(
      'SELECT * FROM attendance_payout WHERE emp_id = ? ORDER BY year, month, service_name',
    )
    .all(empId);

/** Only the lines a screen can see - the v9 month, tombstones excluded. */
const live = (raw, empId) => lines(raw, empId).filter((l) => l.deleted_at == null);

/** The error message, or null when the call unexpectedly succeeded. */
async function refusal(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e.message;
  }
}

const near = (a, b) => Math.abs(a - b) < 0.005;

/** One service's line out of a list of them. */
const svcLine = (lines, name) => {
  const row = lines.find((l) => l.service_name === name);
  if (!row) throw new Error('no payout line for ' + name);
  return row;
};

/** One service out of a Payment report row. */
const svcOf = (row, name) => {
  const sv = row.services.find((s) => s.serviceName === name);
  if (!sv) throw new Error('no report line for ' + name);
  return sv;
};

/** The Saathi's name straight off the row, so the assertion has a source. */
const before_name = (raw, empId) =>
  raw.prepare('SELECT name FROM employees WHERE id = ?').get(empId).name;

(async () => {
  await getDb(); // runs the whole migration chain
  const raw = __raw();

  raw
    .prepare('INSERT INTO users (id, name, phone, status) VALUES (?, ?, ?, ?)')
    .run(OWNER, 'Shweta', '9000000001', 'active');

  // --------------------------------------------- the pure calculation rules
  {
    check(
      'Monthly is wage / 30 per day',
      near(calcPayoutFor('Monthly', 9000, 20), 6000),
      String(calcPayoutFor('Monthly', 9000, 20)),
    );
    check(
      'Bi-weekly is wage / 30 per day, the same as Monthly',
      near(calcPayoutFor('Bi-weekly', 9000, 20), 6000),
      String(calcPayoutFor('Bi-weekly', 9000, 20)),
    );
    check(
      'Rokadi is wage x days',
      near(calcPayoutFor('Rokadi', 400, 20), 8000),
      String(calcPayoutFor('Rokadi', 400, 20)),
    );
    check(
      'the amount is rounded to paise, not left as a long float',
      calcPayoutFor('Monthly', 10000, 7) === 2333.33,
      String(calcPayoutFor('Monthly', 10000, 7)),
    );
  }

  // ------------------------------------------------------- counting the days
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 10, 1); // 10
    mark(raw, emp, 'WFH', 2, 11); //      +2
    mark(raw, emp, 'Half-day', 3, 13); // +1.5
    mark(raw, emp, 'Absent', 4, 16); //    0
    mark(raw, emp, 'Leave', 2, 20); //     0
    mark(raw, emp, 'Holiday', 1, 22); //   0
    mark(raw, emp, 'Weekend', 1, 23); //   0

    const days = await presentDaysInMonth(emp, MONTH);
    check(
      'Present and WFH count a day, a Half-day counts half, the rest count none',
      near(days, 13.5),
      String(days),
    );

    // A day in a neighbouring month must not leak in.
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, service_name, date, status, entry_type)
         VALUES (?, ?, ?, 'All', '2026-11-01', 'Present', 'manual')`,
      )
      .run('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', OWNER, emp);
    check(
      'a day outside the month is not counted',
      near(await presentDaysInMonth(emp, MONTH), 13.5),
      String(await presentDaysInMonth(emp, MONTH)),
    );
  }

  // ------------------------------------------- a deleted day stops counting
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 5, 1);
    mark(raw, emp, 'Present', 2, 6, { deleted_at: '2026-10-20 10:00:00' });

    const days = await presentDaysInMonth(emp, MONTH);
    check('a soft-deleted day is not counted', near(days, 5), String(days));
  }

  // ------------------------------------------------------- a brand-new line
  {
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 20, 1);

    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const [row] = lines(raw, emp);

    check('a new entry reports itself as created', result.action === 'created', result.action);
    check(
      'the month is stored as the two integer columns',
      row.year === 2026 && row.month === 10,
      `${row.year} / ${row.month}`,
    );
    check(
      'present_days and calc_payout are written',
      near(row.present_days, 20) && near(row.calc_payout, 6000),
      `${row.present_days} days, ${row.calc_payout}`,
    );
    check(
      "wage_amt is snapshotted off the Saathi",
      near(row.wage_amt, 9000),
      String(row.wage_amt),
    );
    check('actual_payout starts empty', row.actual_payout == null, String(row.actual_payout));
    check('the line inherits the Saathi owner', row.owner_id === OWNER, row.owner_id);
    check('the line is queued for sync', row.pending_sync === 1, String(row.pending_sync));
  }

  // ----------------------------------- a re-run touches two columns and no more
  {
    const emp = seed(raw, { wage_amt: 9000 });
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    // The household pays a rounded-up amount, then the Saathi gets a raise,
    // then four more days get marked - the hardest case for the update rule.
    raw
      .prepare('UPDATE attendance_payout SET actual_payout = 6500 WHERE emp_id = ?')
      .run(emp);
    raiseWage(raw, emp, 12000);
    mark(raw, emp, 'Present', 4, 21);

    const before = lines(raw, emp)[0];
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const after = lines(raw, emp)[0];

    check('a re-run reports itself as updated', result.action === 'updated', result.action);
    check(
      'present_days is brought up to date',
      near(after.present_days, 24),
      String(after.present_days),
    );
    check(
      'calc_payout is recomputed from the stored wage, not the new one',
      near(after.calc_payout, 7200),
      `${after.calc_payout} (12000/30*24 would be ${(12000 / 30) * 24})`,
    );
    check(
      'the wage_amt snapshot is left alone after a raise',
      near(after.wage_amt, 9000),
      String(after.wage_amt),
    );
    check(
      'actual_payout survives the update',
      near(after.actual_payout, 6500),
      String(after.actual_payout),
    );
    check('emp_id is unchanged', after.emp_id === before.emp_id);
    check('the row is the same row, not a replacement', after.id === before.id);
    check('created_at is not rewritten', after.created_at === before.created_at);
    check('no second line for the month', lines(raw, emp).length === 1);
    check(
      'the result reports what the entry held before',
      result.previous &&
        near(result.previous.present_days, 20) &&
        near(result.previous.calc_payout, 6000),
      JSON.stringify(result.previous),
    );
    check('the wage drift is reported to the screen', result.wage_changed === true);
  }

  // ------------------------------------------------- running it twice over
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 12, 1);

    const first = await generatePayout({ emp_id: emp, month: MONTH });
    const second = await generatePayout({ emp_id: emp, month: MONTH });

    check(
      'a second identical run changes nothing',
      near(second.present_days, first.present_days) &&
        near(second.calc_payout, first.calc_payout),
      `${second.present_days} days, ${second.calc_payout}`,
    );
    check('and still leaves exactly one line', lines(raw, emp).length === 1);
  }

  // ------------------------------------------------------ the wage types
  {
    const rokadi = seed(raw, { wage_type: 'Rokadi', wage_amt: 400 });
    mark(raw, rokadi, 'Present', 18, 1);
    const r = await generatePayout({ emp_id: rokadi, month: MONTH });
    check(
      'a Rokadi Saathi is paid per day worked',
      near(r.calc_payout, 7200),
      String(r.calc_payout),
    );

    const biweekly = seed(raw, { wage_type: 'Bi-weekly', wage_amt: 6000 });
    mark(raw, biweekly, 'Present', 18, 1);
    const b = await generatePayout({ emp_id: biweekly, month: MONTH });
    check(
      'a Bi-weekly Saathi uses the thirtieth, as the Payment spec fixes it',
      near(b.calc_payout, 3600),
      String(b.calc_payout),
    );
  }

  // -------------------------------------------------- a month with no Hajari
  {
    const emp = seed(raw);
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'an unmarked month is an entry of zero, not an error',
      result.action === 'created' && result.present_days === 0 && result.calc_payout === 0,
      `${result.present_days} days, ${result.calc_payout}`,
    );
  }

  // --------------------------------------------------- months are kept apart
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 10, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    await generatePayout({ emp_id: emp, month: '2026-09' });

    const all = lines(raw, emp);
    check(
      'each month gets its own line',
      all.length === 2 && all[0].month === 9 && all[1].month === 10,
      all.map((r) => r.month).join(', '),
    );
    check(
      'the empty month did not borrow the other month\'s days',
      near(all[0].present_days, 0) && near(all[1].present_days, 10),
      `${all[0].present_days} / ${all[1].present_days}`,
    );
  }

  // ------------------------------------------------- a deleted line revives
  {
    const emp = seed(raw, { wage_amt: 9000 });
    mark(raw, emp, 'Present', 10, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    raw
      .prepare(
        "UPDATE attendance_payout SET deleted_at = '2026-11-01 10:00:00', actual_payout = 3000 WHERE emp_id = ?",
      )
      .run(emp);
    raiseWage(raw, emp, 12000);

    check(
      'a deleted line is not readable',
      (await getPayoutLine(emp, MONTH, 'All')) == null &&
        (await listPayoutLines(emp, MONTH)).length === 0,
    );

    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const all = lines(raw, emp);

    check(
      'reviving a deleted line leaves no duplicate',
      all.length === 1 && all[0].deleted_at == null,
      `${all.length} rows`,
    );
    check(
      'a revived line counts as created and takes a fresh wage snapshot',
      result.action === 'created' && near(all[0].wage_amt, 12000),
      `${result.action}, wage ${all[0].wage_amt}`,
    );
    check(
      'a revived line starts again with nothing paid',
      all[0].actual_payout == null,
      String(all[0].actual_payout),
    );
  }

  // ------------------------------------------------- a Saathi that is gone
  {
    const emp = seed(raw, { deleted_at: '2026-09-01 10:00:00' });
    const message = await refusal(() => generatePayout({ emp_id: emp, month: MONTH }));
    check(
      'a deleted Saathi is refused',
      !!message && message.includes('no longer in your register'),
      message || 'the call succeeded',
    );
    check('a deleted Saathi gets no line', lines(raw, emp).length === 0);
  }

  // ------------------------------------------- an inactive Saathi still works
  {
    // Unlike Auto Hajari, no wage type or status gate: last month's payout is
    // still owed to someone who has stopped coming.
    const emp = seed(raw, { status: 'inactive' });
    mark(raw, emp, 'Present', 8, 1);
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'a Saathi who has stopped working can still be paid',
      result.action === 'created' && near(result.present_days, 8),
      `${result.action}, ${result.present_days} days`,
    );
  }

  // ======================================================================
  // Manual Payment - setActualPayout
  // ======================================================================

  // ------------------------------------- the refusal the spec asks for first
  {
    // No Generate has run, so there is nothing to pay against.
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);

    const message = await refusal(() =>
      setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5000 }),
    );
    check(
      'a month with no entry is refused',
      message === NO_PAYOUT_LINE,
      message || 'the call succeeded',
    );
    check(
      'the refusal did not mint a line to hold the payment',
      lines(raw, emp).length === 0,
      lines(raw, emp).length + ' rows',
    );
  }

  // ------------------------------------------------- the ordinary save
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    const before = lines(raw, emp)[0];
    const result = await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5500 });

    const after = lines(raw, emp)[0];
    check('the payment is stored', near(after.actual_payout, 5500), String(after.actual_payout));
    check(
      'the month is reported back as the two integer columns',
      result.year === 2026 && result.month === 10,
      `${result.year} / ${result.month}`,
    );
    check(
      'the result carries the Saathi name the banner needs',
      result.emp_name === before_name(raw, emp),
      result.emp_name,
    );
    check(
      'nothing was recorded as paid before this',
      result.previous === null,
      String(result.previous),
    );

    // The half of the row Auto Calculation owns, column by column.
    check('present_days is left alone', near(after.present_days, before.present_days));
    check('the wage snapshot is left alone', near(after.wage_amt, before.wage_amt));
    check(
      'calc_payout is left alone',
      near(after.calc_payout, before.calc_payout),
      `${after.calc_payout} (was ${before.calc_payout})`,
    );
    check('it is the same row, not a replacement', after.id === before.id);
    check('created_at is not rewritten', after.created_at === before.created_at);
    check('no second line for the month', lines(raw, emp).length === 1);

    // The touch trigger is what queues the row for the cloud; without it the
    // payment would sit on the phone and never reach Supabase.
    check('the payment is queued for sync', after.pending_sync === 1, String(after.pending_sync));
    // Not "moved": datetime('now','localtime') has one-second resolution, so a
    // save in the same second as the generate is legitimately equal. What must
    // never happen is it going backwards, which would park the row behind the
    // cloud cursor and hide the payment from a pull.
    check(
      'updated_at is never left behind the previous write',
      after.updated_at >= before.updated_at,
      `${after.updated_at} (was ${before.updated_at})`,
    );
  }

  // -------------------------------------- correcting an amount already saved
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5500 });

    const result = await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 6000 });
    check(
      'a correction reports what it replaced',
      near(result.previous, 5500) && near(result.actual_payout, 6000),
      `${result.previous} -> ${result.actual_payout}`,
    );
    check(
      'the corrected amount is what is stored',
      near(lines(raw, emp)[0].actual_payout, 6000),
    );
  }

  // --------------------------------- clearing it back to "not paid yet"
  {
    // Null is a real value here, and not the same fact as zero: one says
    // nothing has been handed over, the other says nothing is owed.
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5500 });

    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: null });
    check(
      'clearing the payment stores null, not zero',
      lines(raw, emp)[0].actual_payout === null,
      String(lines(raw, emp)[0].actual_payout),
    );

    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 0 });
    check(
      'and a deliberate zero is kept as zero',
      lines(raw, emp)[0].actual_payout === 0,
      String(lines(raw, emp)[0].actual_payout),
    );
  }

  // ------------------------------------ a re-generate after a payment
  {
    // The whole point of the two writers owning disjoint columns: a few more
    // days get marked, Auto Calculation is re-run, and the cash that already
    // changed hands is still on the record.
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5500 });

    mark(raw, emp, 'Present', 4, 21);
    const regen = await generatePayout({ emp_id: emp, month: MONTH });

    check(
      'a re-generate brings the days up to date',
      near(regen.present_days, 24),
      String(regen.present_days),
    );
    check(
      'and the payment already recorded survives it',
      near(lines(raw, emp)[0].actual_payout, 5500),
      String(lines(raw, emp)[0].actual_payout),
    );

    // ...and the save still works afterwards, on the new figure.
    const settled = await setActualPayout({
      emp_id: emp,
      month: MONTH,
      service_name: 'All',
      actual_payout: regen.calc_payout,
    });
    check(
      'the payment can then be topped up to the new calculation',
      near(settled.actual_payout, regen.calc_payout) && near(settled.previous, 5500),
      `${settled.previous} -> ${settled.actual_payout}`,
    );
  }

  // --------------------------------------- paying a month that is not the one
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    await generatePayout({ emp_id: emp, month: '2026-09' });

    await setActualPayout({
      emp_id: emp,
      month: '2026-09',
      service_name: 'All',
      actual_payout: 1200,
    });
    const all = lines(raw, emp);
    const sep = all.find((l) => l.month === 9);
    const oct = all.find((l) => l.month === 10);
    check(
      'a payment lands on the month it was entered for',
      near(sep.actual_payout, 1200) && oct.actual_payout === null,
      `Sep ${sep.actual_payout}, Oct ${oct.actual_payout}`,
    );
  }

  // --------------------------------------------- a soft-deleted line
  {
    // A tombstone still holds the UNIQUE slot, but it is not a line the user
    // can see. Writing a payment into it would resurrect a half-row.
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    raw
      .prepare('UPDATE attendance_payout SET deleted_at = ? WHERE emp_id = ?')
      .run('2026-11-01 10:00:00', emp);

    const message = await refusal(() =>
      setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5000 }),
    );
    check(
      'a deleted line is refused like a missing one',
      message === NO_PAYOUT_LINE,
      message || 'the call succeeded',
    );
    check(
      'the tombstone was not written into',
      lines(raw, emp)[0].actual_payout === null,
      String(lines(raw, emp)[0].actual_payout),
    );
  }

  // --------------------------------------------- a Saathi that is gone
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });
    raw.prepare('UPDATE employees SET deleted_at = ? WHERE id = ?').run('2026-11-01 10:00:00', emp);

    const message = await refusal(() =>
      setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5000 }),
    );
    check(
      'a payment to a deleted Saathi is refused',
      !!message && message.includes('no longer in your register'),
      message || 'the call succeeded',
    );
    check(
      'and nothing was written',
      lines(raw, emp)[0].actual_payout === null,
      String(lines(raw, emp)[0].actual_payout),
    );
  }

  // ------------------------------------------------- a bad amount
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    for (const [label, bad] of [
      ['a negative amount', -1],
      ['a NaN', Number.NaN],
      ['an Infinity', Number.POSITIVE_INFINITY],
    ]) {
      const message = await refusal(() =>
        setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: bad }),
      );
      check(
        label + ' is refused before it reaches the column',
        !!message && message.includes('could not be read'),
        message || 'the call succeeded',
      );
    }
    check(
      'none of the bad amounts was stored',
      lines(raw, emp)[0].actual_payout === null,
      String(lines(raw, emp)[0].actual_payout),
    );

    // Paise are rounded once, the same way calc_payout is.
    await setActualPayout({ emp_id: emp, month: MONTH, service_name: 'All', actual_payout: 5000.456 });
    check(
      'paise are rounded to two places',
      near(lines(raw, emp)[0].actual_payout, 5000.46),
      String(lines(raw, emp)[0].actual_payout),
    );
  }

  // ------------------------------------------------- an unreadable month
  {
    const emp = seed(raw);
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    const message = await refusal(() =>
      setActualPayout({ emp_id: emp, month: '2026-13', service_name: 'All', actual_payout: 500 }),
    );
    check(
      'a month outside 1-12 is refused',
      !!message && message.includes('could not be read'),
      message || 'the call succeeded',
    );
  }

  // ======================================================================
  // v9 - a line per service
  // ======================================================================

  // ----------------------------------------- two services, two lines
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Rokadi', wage_amt: 100 },
      ],
    });
    // Both jobs on the same 22 days - the v11 way of saying what one row per
    // day used to say for every service at once.
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cleaning' });

    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const all = live(raw, emp);

    check(
      'a Saathi with two services gets two lines',
      all.length === 2 && all[0].service_name === 'Cleaning' && all[1].service_name === 'Cooking',
      all.map((l) => l.service_name).join(', '),
    );
    check(
      'each line carries its own wage, not the Saathi total',
      near(all.find((l) => l.service_name === 'Cooking').wage_amt, 9000) &&
        near(all.find((l) => l.service_name === 'Cleaning').wage_amt, 100),
      all.map((l) => `${l.service_name} ${l.wage_amt}`).join(', '),
    );
    check(
      'each line is priced on its own wage over the same days',
      // 9000/30 x 22 = 6600, and 100 x 22 = 2200.
      near(all.find((l) => l.service_name === 'Cooking').calc_payout, 6600) &&
        near(all.find((l) => l.service_name === 'Cleaning').calc_payout, 2200),
      all.map((l) => `${l.service_name} ${l.calc_payout}`).join(', '),
    );
    check(
      'both lines are priced over the same present_days',
      all.every((l) => near(l.present_days, 22)),
      all.map((l) => l.present_days).join(', '),
    );
    check(
      'the month reported back is the sum of its lines',
      near(result.calc_payout, 8800) && result.service_count === 2,
      `${result.calc_payout} over ${result.service_count}`,
    );
    check(
      'the result breaks the month down per service, for the table',
      result.lines.length === 2 &&
        near(result.lines.find((l) => l.service_name === 'Cooking').calc_payout, 6600),
      result.lines.map((l) => `${l.service_name} ${l.calc_payout}`).join(', '),
    );
    check(
      'the agreed total is the sum of the per-service wages',
      near(result.wage_amt, 9100),
      String(result.wage_amt),
    );

    // The money must not move when nothing else has.
    const again = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'a second run still leaves exactly two lines',
      live(raw, emp).length === 2 && again.action === 'updated',
      `${live(raw, emp).length} lines, ${again.action}`,
    );
    check('and the same money', near(again.calc_payout, 8800), String(again.calc_payout));
  }

  // ------------------------------- a service added after the first generate
  {
    const emp = seed(raw, {
      services: [{ service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 }],
    });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Cooking' });
    await generatePayout({ emp_id: emp, month: MONTH });
    raw.prepare('UPDATE attendance_payout SET actual_payout = 6000 WHERE emp_id = ?').run(emp);

    addService(raw, emp, { service_name: 'Laundry', wage_type: 'Rokadi', wage_amt: 50 });
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const all = live(raw, emp);

    check(
      'a service added later gets its own line, beside the one already there',
      all.length === 2,
      all.map((l) => l.service_name).join(', '),
    );
    check(
      'the new line starts with nothing paid',
      all.find((l) => l.service_name === 'Laundry').actual_payout == null,
    );
    check(
      'and the payment on the existing line survives',
      near(all.find((l) => l.service_name === 'Cooking').actual_payout, 6000),
      String(all.find((l) => l.service_name === 'Cooking').actual_payout),
    );
    // The new line comes to nothing yet, and that is the v11 point: the
    // laundry has no day marked against it, so it is owed nothing. Before v11
    // it would have inherited the cooking's 20 days and quietly added 1,000 to
    // the month for work nobody recorded.
    check(
      'the new line is priced on its own days - none yet',
      near(svcLine(all, 'Laundry').present_days, 0) &&
        near(svcLine(all, 'Laundry').calc_payout, 0),
      `${svcLine(all, 'Laundry').present_days} days, ${svcLine(all, 'Laundry').calc_payout}`,
    );
    check(
      'so the month is still just the cooking',
      near(result.calc_payout, 6000),
      String(result.calc_payout),
    );

    // Mark the laundry and the month grows by exactly its own days.
    mark(raw, emp, 'Present', 4, 21, { service_name: 'Laundry' });
    const after = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'and once its days are marked, it is paid for those',
      near(svcLine(live(raw, emp), 'Laundry').calc_payout, 200) &&
        near(after.calc_payout, 6200),
      `${svcLine(live(raw, emp), 'Laundry').calc_payout} / ${after.calc_payout}`,
    );
  }

  // --------------------------- a raise touches a new line, not an old one
  {
    const emp = seed(raw, {
      services: [{ service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 }],
    });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Cooking' });
    await generatePayout({ emp_id: emp, month: MONTH });

    raiseWage(raw, emp, 12000);
    const same = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'an existing line keeps its own wage after a raise',
      near(same.calc_payout, 6000) && same.wage_changed === true,
      `${same.calc_payout}, drift reported ${same.wage_changed}`,
    );

    // ...while a month that has never been generated takes the new wage.
    markSeq += 1;
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, service_name, date, status, entry_type)
         VALUES (?, ?, ?, 'Cooking', '2026-09-05', 'Present', 'manual')`,
      )
      .run(`ffffffff-ffff-4fff-8fff-${String(markSeq).padStart(12, '0')}`, OWNER, emp);
    const fresh = await generatePayout({ emp_id: emp, month: '2026-09' });
    check(
      'a fresh month is priced at the wage as it stands today',
      near(fresh.calc_payout, 400) && fresh.wage_changed === false,
      String(fresh.calc_payout),
    );
  }

  // -------------------------- a service the Saathi no longer does
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Driving', wage_type: 'Rokadi', wage_amt: 200 },
      ],
    });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Driving' });
    await generatePayout({ emp_id: emp, month: MONTH });

    dropService(raw, emp, 'Driving');
    const result = await generatePayout({ emp_id: emp, month: MONTH });

    check(
      'a line with no service left and nothing paid is removed',
      live(raw, emp).length === 1 && live(raw, emp)[0].service_name === 'Cooking',
      live(raw, emp)
        .map((l) => l.service_name)
        .join(', '),
    );
    check(
      'it is tombstoned rather than deleted, so the cloud learns about it',
      lines(raw, emp).length === 2 &&
        lines(raw, emp).find((l) => l.service_name === 'Driving').deleted_at != null,
    );
    check(
      'the removal is reported to the screen',
      result.stale.length === 1 &&
        result.stale[0].service_name === 'Driving' &&
        result.stale[0].outcome === 'removed',
      JSON.stringify(result.stale),
    );
    check(
      'and the month no longer counts it',
      near(result.calc_payout, 6000),
      String(result.calc_payout),
    );
  }

  // ----------------- ...unless a payment is already recorded against it
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Driving', wage_type: 'Rokadi', wage_amt: 200 },
      ],
    });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Driving' });
    await generatePayout({ emp_id: emp, month: MONTH });
    await setActualPayout({
      emp_id: emp,
      month: MONTH,
      service_name: 'Driving',
      actual_payout: 4000,
    });

    dropService(raw, emp, 'Driving');
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    const driving = live(raw, emp).find((l) => l.service_name === 'Driving');

    check(
      'a paid line survives its service being dropped',
      !!driving && near(driving.actual_payout, 4000),
      driving ? String(driving.actual_payout) : 'the line was removed',
    );
    check(
      'its calculation is left exactly as it was',
      near(driving.calc_payout, 4000),
      String(driving.calc_payout),
    );
    check(
      'and it is reported as kept, not removed',
      result.stale.length === 1 && result.stale[0].outcome === 'kept',
      JSON.stringify(result.stale),
    );
    check(
      'the month still counts the money it owes on it',
      near(result.calc_payout, 10000),
      String(result.calc_payout),
    );
  }

  // ------------------------------------------- the sheet both screens read
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Rokadi', wage_amt: 100 },
      ],
    });
    // Both jobs on the same 22 days - the v11 way of saying what one row per
    // day used to say for every service at once.
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cleaning' });

    const before = await payoutSheet(emp, MONTH);
    check(
      'the sheet previews a month that has no lines yet',
      before.has_lines === false &&
        before.rows.length === 2 &&
        near(before.calc_total, 8800) &&
        before.stored_calc_total === null,
      `${before.rows.length} rows, ${before.calc_total}`,
    );
    check(
      'the preview is what Generate then writes',
      near((await generatePayout({ emp_id: emp, month: MONTH })).calc_payout, before.calc_total),
    );

    const after = await payoutSheet(emp, MONTH);
    check(
      'and afterwards the sheet reads the stored lines',
      after.has_lines === true && near(after.stored_calc_total, 8800),
      String(after.stored_calc_total),
    );
    check(
      'every row carries the wage type the table column shows',
      after.rows.every((r) => r.wage_type != null) && after.rows.every((r) => !r.stale),
    );

    // A raise is shown as drift rather than silently re-pricing the month.
    raiseWage(raw, emp, 300);
    const drifted = await payoutSheet(emp, MONTH);
    check(
      'a wage changed since is flagged on the row it affects',
      drifted.rows.filter((r) => r.wage_changed).length === 2,
      JSON.stringify(drifted.rows.map((r) => r.wage_changed)),
    );
    check(
      'but the sheet still prices the month at the stored rates',
      near(drifted.calc_total, 8800),
      String(drifted.calc_total),
    );
  }

  // ------------------------------------- the whole sheet saved in one go
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Rokadi', wage_amt: 100 },
      ],
    });
    // Both jobs on the same 22 days - the v11 way of saying what one row per
    // day used to say for every service at once.
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cleaning' });
    await generatePayout({ emp_id: emp, month: MONTH });

    const result = await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [
        { service_name: 'Cooking', actual_payout: 6600 },
        { service_name: 'Cleaning', actual_payout: 2000 },
      ],
    });
    const all = live(raw, emp);

    check(
      'each amount lands on its own service',
      near(all.find((l) => l.service_name === 'Cooking').actual_payout, 6600) &&
        near(all.find((l) => l.service_name === 'Cleaning').actual_payout, 2000),
      all.map((l) => `${l.service_name} ${l.actual_payout}`).join(', '),
    );
    check(
      'the month totals what was handed over',
      near(result.actual_total, 8600) && result.previous_total === null,
      `${result.previous_total} -> ${result.actual_total}`,
    );
    check(
      'and reports what was owed, unchanged',
      near(result.calc_total, 8800),
      String(result.calc_total),
    );

    // One row cleared, one row left alone.
    const second = await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [
        { service_name: 'Cooking', actual_payout: 6600 },
        { service_name: 'Cleaning', actual_payout: null },
      ],
    });
    check(
      'clearing one line stores null there and leaves the other',
      live(raw, emp).find((l) => l.service_name === 'Cleaning').actual_payout === null &&
        near(live(raw, emp).find((l) => l.service_name === 'Cooking').actual_payout, 6600),
    );
    check('an unchanged row is not rewritten', second.changed === 1, String(second.changed));
  }

  // -------------------------- a bad figure saves none of the sheet
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Rokadi', wage_amt: 100 },
      ],
    });
    // Both jobs on the same 22 days - the v11 way of saying what one row per
    // day used to say for every service at once.
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 22, 1, { service_name: 'Cleaning' });
    await generatePayout({ emp_id: emp, month: MONTH });

    const message = await refusal(() =>
      setActualPayouts({
        emp_id: emp,
        month: MONTH,
        payments: [
          { service_name: 'Cooking', actual_payout: 6600 },
          { service_name: 'Cleaning', actual_payout: Number.NaN },
        ],
      }),
    );
    check(
      'a bad amount anywhere on the sheet is refused',
      !!message && message.includes('could not be read'),
      message || 'the call succeeded',
    );
    check(
      'and the good row before it was not written either',
      live(raw, emp).every((l) => l.actual_payout == null),
      live(raw, emp)
        .map((l) => String(l.actual_payout))
        .join(', '),
    );

    const unknown = await refusal(() =>
      setActualPayouts({
        emp_id: emp,
        month: MONTH,
        payments: [
          { service_name: 'Cooking', actual_payout: 6600 },
          { service_name: 'Gardening', actual_payout: 500 },
        ],
      }),
    );
    check(
      'a service with no line in this month is refused by name',
      !!unknown && unknown.includes('Gardening'),
      unknown || 'the call succeeded',
    );
    check(
      'and that refusal wrote nothing either',
      live(raw, emp).every((l) => l.actual_payout == null),
      live(raw, emp)
        .map((l) => String(l.actual_payout))
        .join(', '),
    );
  }

  // ------------------- a line is re-priced off its own wage *type*, not the
  //                     service's
  {
    // The sharp end of snapshotting the pair: 250 is 250 a day as Rokadi and
    // 8.33 a day as Monthly. If a re-run read the type off the service instead
    // of off the line, switching the service would restate the month by 30x -
    // in the household's favour or the Saathi's, depending which way it went.
    const emp = seed(raw, {
      services: [{ service_name: 'Cooking', wage_type: 'Rokadi', wage_amt: 250 }],
    });
    mark(raw, emp, 'Present', 20, 1, { service_name: 'Cooking' });
    await generatePayout({ emp_id: emp, month: MONTH });

    check(
      'the line stores the wage type it was priced at',
      live(raw, emp)[0].wage_type === 'Rokadi',
      live(raw, emp)[0].wage_type,
    );

    raw
      .prepare("UPDATE employee_services SET wage_type = 'Monthly' WHERE emp_id = ?")
      .run(emp);
    const result = await generatePayout({ emp_id: emp, month: MONTH });

    check(
      'a wage type changed since does not restate the month',
      near(result.calc_payout, 5000) && live(raw, emp)[0].wage_type === 'Rokadi',
      `${result.calc_payout} at ${live(raw, emp)[0].wage_type}`,
    );
    check(
      'and the change is reported as drift, so the screen can explain it',
      result.wage_changed === true,
    );

    // A month never generated takes the service as it stands now: 250/30 x 1.
    raw
      .prepare(
        `INSERT INTO attendance (id, owner_id, emp_id, service_name, date, status, entry_type)
         VALUES (?, ?, ?, 'Cooking', '2026-09-10', 'Present', 'manual')`,
      )
      .run('a9999999-9999-4999-8999-999999999999', OWNER, emp);
    const fresh = await generatePayout({ emp_id: emp, month: '2026-09' });
    check(
      'while a fresh month takes the type as it stands today',
      near(fresh.calc_payout, 8.33) && fresh.lines[0].wage_type === 'Monthly',
      `${fresh.calc_payout} at ${fresh.lines[0].wage_type}`,
    );
  }

  // ---------------------------- a pre-v9 line keeps working after the upgrade
  {
    // What the v9 migration leaves behind: one line named "All" covering
    // everything the Saathi does, at one wage. It must still re-price to the
    // same money, and must not be mistaken for a service nobody does.
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 20, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    const [row] = live(raw, emp);
    check('an undivided wage lands on a line named "All"', row.service_name === 'All', row.service_name);

    mark(raw, emp, 'Present', 2, 21);
    const result = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'and re-pricing it still goes through the stored rate',
      near(result.calc_payout, 6600) && result.stale.length === 0,
      `${result.calc_payout}, ${result.stale.length} stale`,
    );
  }

  // ======================================================================
  // v12 - advances, extra, and the Payable arithmetic
  // ======================================================================

  // ------------------------------------------------- the arithmetic itself
  {
    check(
      'payable is calculated + extra - advance',
      near(payableFor(6600, 2000, 300), 4900),
      String(payableFor(6600, 2000, 300)),
    );
    check(
      'an advance bigger than the month goes negative rather than clamping',
      near(payableFor(1000, 2500, 0), -1500),
      String(payableFor(1000, 2500, 0)),
    );
  }

  // ------------------------------------- an advance recorded, then generated
  {
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 22, 1); // 6,600

    const saved = await saveAdvance({
      emp_id: emp,
      month: MONTH,
      service_name: 'All',
      adv_amt: 2000,
    });
    check(
      'saving an advance reports it as created, with the wage snapshotted',
      saved.action === 'created' && near(saved.wage_amt, 9000) && saved.previous === null,
      `${saved.action}, wage ${saved.wage_amt}`,
    );
    check(
      'and it does not touch the payout, so the screen has to say so',
      saved.payout_exists === false && live(raw, emp).length === 0,
      `payout_exists ${saved.payout_exists}`,
    );

    const result = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'generating copies the advance onto the line and deducts it',
      near(result.calc_payout, 6600) &&
        near(result.adv_amt, 2000) &&
        near(result.payable, 4600),
      `calc ${result.calc_payout}, adv ${result.adv_amt}, payable ${result.payable}`,
    );
    const [row] = live(raw, emp);
    check(
      'the stored line carries it, with extra still at zero',
      near(row.adv_amt, 2000) && near(row.extra_amt, 0),
      `adv ${row.adv_amt}, extra ${row.extra_amt}`,
    );
  }

  // ------------------------------- generated first, advance recorded after
  {
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 22, 1);
    await generatePayout({ emp_id: emp, month: MONTH });

    const saved = await saveAdvance({
      emp_id: emp,
      month: MONTH,
      service_name: 'All',
      adv_amt: 1500,
    });
    check(
      'an advance entered after the run is reported against an existing payout',
      saved.payout_exists === true,
      `payout_exists ${saved.payout_exists}`,
    );
    check(
      'and the line still deducts nothing until it is generated again',
      near(live(raw, emp)[0].adv_amt, 0),
      String(live(raw, emp)[0].adv_amt),
    );

    const again = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      're-generating picks it up',
      near(again.adv_amt, 1500) && near(again.payable, 5100),
      `adv ${again.adv_amt}, payable ${again.payable}`,
    );
    check(
      'and reports what the advance was before it',
      again.previous && near(again.previous.adv_amt, 0),
      String(again.previous && again.previous.adv_amt),
    );
  }

  // ------------------------------------- one figure per month, not a ledger
  {
    const emp = seed(raw, { wage_amt: 9000 });
    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: 500 });
    const second = await saveAdvance({
      emp_id: emp,
      month: MONTH,
      service_name: 'All',
      adv_amt: 1200,
    });
    check(
      'saving again replaces the figure rather than adding a second row',
      second.action === 'updated' && near(second.previous, 500),
      `${second.action}, was ${second.previous}`,
    );
    const rows = await listAdvancesFor(emp, MONTH);
    check(
      'so the month holds exactly one advance for the service',
      rows.length === 1 && near(rows[0].adv_amt, 1200),
      `${rows.length} row(s), ${rows[0].adv_amt}`,
    );
  }

  // --------------------------- an advance per service, not per Saathi
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Monthly', wage_amt: 3000 },
      ],
    });
    mark(raw, emp, 'Present', 30, 1, { service_name: 'Cooking' }); //  9,000
    mark(raw, emp, 'Present', 30, 1, { service_name: 'Cleaning' }); // 3,000

    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'Cooking', adv_amt: 2000 });
    const result = await generatePayout({ emp_id: emp, month: MONTH });

    const cooking = result.lines.find((l) => l.service_name === 'Cooking');
    const cleaning = result.lines.find((l) => l.service_name === 'Cleaning');
    check(
      'the advance lands on the job it was recorded against',
      near(cooking.adv_amt, 2000) && near(cooking.payable, 7000),
      `cooking adv ${cooking.adv_amt}, payable ${cooking.payable}`,
    );
    check(
      'and the other job is untouched by it',
      near(cleaning.adv_amt, 0) && near(cleaning.payable, 3000),
      `cleaning adv ${cleaning.adv_amt}, payable ${cleaning.payable}`,
    );
    check(
      "the month's totals are the sum of the two",
      near(result.calc_payout, 12000) &&
        near(result.adv_amt, 2000) &&
        near(result.payable, 10000),
      `calc ${result.calc_payout}, adv ${result.adv_amt}, payable ${result.payable}`,
    );
  }

  // ----------------------------- an advance against a job they do not have
  {
    const emp = seed(raw, { services: [{ service_name: 'Cooking', wage_amt: 9000 }] });
    const message = await refusal(() =>
      saveAdvance({ emp_id: emp, month: MONTH, service_name: 'Gardening', adv_amt: 500 }),
    );
    check(
      'an advance against a service they do not have is refused',
      !!message && message.includes('Gardening'),
      message,
    );
  }

  // ------------------------------------------------- removing an advance
  {
    const emp = seed(raw, { wage_amt: 9000 });
    mark(raw, emp, 'Present', 30, 1);
    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: 1000 });
    await generatePayout({ emp_id: emp, month: MONTH });

    const [adv] = await listAdvancesFor(emp, MONTH);
    const removed = await removeAdvance(adv.id);
    check(
      'removing reports the figure and that the payout still carries it',
      near(removed.adv_amt, 1000) && removed.payout_exists === true,
      `${removed.adv_amt}, payout_exists ${removed.payout_exists}`,
    );
    check(
      'it is a soft delete, so the deletion can reach the other devices',
      raw.prepare('SELECT deleted_at FROM advance_payment WHERE id = ?').get(adv.id)
        .deleted_at != null,
      'tombstoned',
    );
    check(
      'and the month lists no advance any more',
      (await listAdvancesFor(emp, MONTH)).length === 0,
      '0 rows',
    );

    const after = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'generating again clears the deduction',
      near(after.adv_amt, 0) && near(after.payable, 9000),
      `adv ${after.adv_amt}, payable ${after.payable}`,
    );

    // The tombstone still holds the UNIQUE slot, so this is the revive path.
    const revived = await saveAdvance({
      emp_id: emp,
      month: MONTH,
      service_name: 'All',
      adv_amt: 700,
    });
    check(
      'a removed advance is revived in place rather than duplicated',
      revived.action === 'created' &&
        raw
          .prepare('SELECT COUNT(*) AS n FROM advance_payment WHERE emp_id = ?')
          .get(emp).n === 1,
      revived.action,
    );
  }

  // ------------------------------------ extra: Manual Payment's own column
  {
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 30, 1); // 9,000
    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: 1000 });
    await generatePayout({ emp_id: emp, month: MONTH });

    const saved = await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [{ service_name: 'All', actual_payout: 8300, extra_amt: 300 }],
    });
    check(
      'Save writes the extra beside the payment',
      near(saved.extra_total, 300) &&
        near(saved.adv_total, 1000) &&
        near(saved.payable_total, 8300),
      `extra ${saved.extra_total}, adv ${saved.adv_total}, payable ${saved.payable_total}`,
    );
    check(
      'and the stored line carries both',
      near(live(raw, emp)[0].extra_amt, 300) && near(live(raw, emp)[0].actual_payout, 8300),
      `extra ${live(raw, emp)[0].extra_amt}, paid ${live(raw, emp)[0].actual_payout}`,
    );

    // The v12 half of the two-screens-two-halves rule.
    const regenerated = await generatePayout({ emp_id: emp, month: MONTH });
    check(
      'Auto Calculation leaves the extra alone',
      near(live(raw, emp)[0].extra_amt, 300) && near(regenerated.extra_amt, 300),
      String(live(raw, emp)[0].extra_amt),
    );
    check(
      'and leaves the payment alone, as it always has',
      near(live(raw, emp)[0].actual_payout, 8300),
      String(live(raw, emp)[0].actual_payout),
    );

    // Clearing the box is how an extra is taken back off.
    await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [{ service_name: 'All', actual_payout: 8000, extra_amt: 0 }],
    });
    check(
      'clearing the extra takes it off the line',
      near(live(raw, emp)[0].extra_amt, 0),
      String(live(raw, emp)[0].extra_amt),
    );

    // A caller that knows nothing about extra must not blank it.
    await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [{ service_name: 'All', actual_payout: 8000, extra_amt: 500 }],
    });
    await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [{ service_name: 'All', actual_payout: 7000 }],
    });
    check(
      'omitting extra leaves the stored figure alone',
      near(live(raw, emp)[0].extra_amt, 500) && near(live(raw, emp)[0].actual_payout, 7000),
      `extra ${live(raw, emp)[0].extra_amt}, paid ${live(raw, emp)[0].actual_payout}`,
    );
  }

  // ---------------------------------- a bad extra stops the whole sheet
  {
    const emp = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_amt: 3000 },
      ],
    });
    mark(raw, emp, 'Present', 30, 1, { service_name: 'Cooking' });
    mark(raw, emp, 'Present', 30, 1, { service_name: 'Cleaning' });
    await generatePayout({ emp_id: emp, month: MONTH });

    const message = await refusal(() =>
      setActualPayouts({
        emp_id: emp,
        month: MONTH,
        payments: [
          { service_name: 'Cooking', actual_payout: 9000, extra_amt: 100 },
          { service_name: 'Cleaning', actual_payout: 3000, extra_amt: Number('x') },
        ],
      }),
    );
    check('a NaN extra on the last row is refused', !!message, message);
    check(
      'and the first row was not written',
      live(raw, emp).every((l) => l.actual_payout == null && near(l.extra_amt, 0)),
      'nothing saved',
    );
  }

  // ------------------------------------- a negative advance is refused
  {
    const emp = seed(raw, { wage_amt: 9000 });
    const message = await refusal(() =>
      saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: -100 }),
    );
    check('a negative advance is refused', !!message, message);
    check(
      'and nothing was written',
      (await listAdvancesFor(emp, MONTH)).length === 0,
      '0 rows',
    );
  }

  // ------------------------------------------- the month's advance listing
  {
    const rows = await listAdvancesInMonth(MONTH, OWNER);
    check(
      "the month's advances list for the household, with their Saathi's name",
      rows.length > 0 && rows.every((r) => !!r.emp_name && r.deleted_at == null),
      `${rows.length} row(s)`,
    );
  }

  // ------------------------------- the sheet both Payment screens read
  {
    const emp = seed(raw, { wage_amt: 9000, wage_type: 'Monthly' });
    mark(raw, emp, 'Present', 30, 1);
    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: 1000 });
    await generatePayout({ emp_id: emp, month: MONTH });
    await setActualPayouts({
      emp_id: emp,
      month: MONTH,
      payments: [{ service_name: 'All', actual_payout: 8200, extra_amt: 200 }],
    });

    const sheet = await payoutSheet(emp, MONTH);
    check(
      'the sheet carries the whole arithmetic',
      near(sheet.calc_total, 9000) &&
        near(sheet.adv_total, 1000) &&
        near(sheet.extra_total, 200) &&
        near(sheet.payable_total, 8200),
      `calc ${sheet.calc_total}, adv ${sheet.adv_total}, extra ${sheet.extra_total},` +
        ` payable ${sheet.payable_total}`,
    );
    check(
      'and the row agrees with it',
      near(sheet.rows[0].payable, 8200) && sheet.rows[0].adv_changed === false,
      `${sheet.rows[0].payable}, adv_changed ${sheet.rows[0].adv_changed}`,
    );

    // An advance raised after the run: the line keeps its snapshot, and the
    // sheet has to say the two have parted company.
    await saveAdvance({ emp_id: emp, month: MONTH, service_name: 'All', adv_amt: 2500 });
    const drifted = await payoutSheet(emp, MONTH);
    check(
      'an advance changed since the run is flagged, not silently applied',
      drifted.rows[0].adv_changed === true &&
        near(drifted.rows[0].adv_amt, 1000) &&
        near(drifted.rows[0].recorded_adv_amt, 2500),
      `stored ${drifted.rows[0].adv_amt}, recorded ${drifted.rows[0].recorded_adv_amt}`,
    );
  }

  // ======================================================================
  // the Payment report - what the month was settled at, read back
  // ======================================================================
  {
    // A month of its own, so the Saathi seeded above cannot wander into these
    // assertions - the report is per household, not per Saathi.
    const REPORT_MONTH = '2026-08';

    const asha = seed(raw, {
      services: [
        { service_name: 'Cooking', wage_type: 'Monthly', wage_amt: 9000 },
        { service_name: 'Cleaning', wage_type: 'Monthly', wage_amt: 3000 },
      ],
    });
    // 30 days of each, so the arithmetic is round: 9,000 and 3,000.
    for (let d = 1; d <= 30; d += 1) {
      for (const name of ['Cooking', 'Cleaning']) {
        markSeq += 1;
        raw
          .prepare(
            `INSERT INTO attendance
               (id, owner_id, emp_id, service_name, date, status, entry_type)
             VALUES (?, ?, ?, ?, ?, 'Present', 'manual')`,
          )
          .run(
            `eeeeeeee-eeee-4eee-8eee-${String(markSeq).padStart(12, '0')}`,
            OWNER,
            asha,
            name,
            `${REPORT_MONTH}-${String(d).padStart(2, '0')}`,
          );
      }
    }

    await saveAdvance({
      emp_id: asha,
      month: REPORT_MONTH,
      service_name: 'Cooking',
      adv_amt: 2000,
    });
    await generatePayout({ emp_id: asha, month: REPORT_MONTH });
    await setActualPayouts({
      emp_id: asha,
      month: REPORT_MONTH,
      payments: [
        { service_name: 'Cooking', actual_payout: 7300, extra_amt: 300 },
        { service_name: 'Cleaning', actual_payout: 3000, extra_amt: 0 },
      ],
    });

    // A second Saathi whose month was never worked out - no payout line at all.
    const unworked = seed(raw, { wage_amt: 5000 });
    mark(raw, unworked, 'Present', 10, 1);

    const report = await paymentReport(REPORT_MONTH, OWNER);
    const row = report.rows.find((r) => r.empId === asha);

    check(
      'the report has a row per Saathi whose month was worked out',
      !!row && report.rows.every((r) => r.empId !== unworked),
      `${report.rows.length} row(s)`,
    );
    check(
      "a Saathi's totals are the sum of their service lines",
      near(row.calcAmt, 12000) &&
        near(row.advAmt, 2000) &&
        near(row.extraAmt, 300) &&
        near(row.payableAmt, 10300) &&
        near(row.paidAmt, 10300),
      `calc ${row.calcAmt}, adv ${row.advAmt}, extra ${row.extraAmt},` +
        ` payable ${row.payableAmt}, paid ${row.paidAmt}`,
    );
    check(
      'the service-wise sub-table carries the same five figures per job',
      row.services.length === 2 &&
        near(svcOf(row, 'Cooking').payableAmt, 7300) &&
        near(svcOf(row, 'Cooking').advAmt, 2000) &&
        near(svcOf(row, 'Cleaning').payableAmt, 3000) &&
        near(svcOf(row, 'Cleaning').advAmt, 0),
      `cooking ${svcOf(row, 'Cooking').payableAmt}, cleaning ${svcOf(row, 'Cleaning').payableAmt}`,
    );
    check(
      'and the sub-table adds up to the row above it',
      near(
        row.services.reduce((a, sv) => a + sv.payableAmt, 0),
        row.payableAmt,
      ),
      `${row.services.reduce((a, sv) => a + sv.payableAmt, 0)} vs ${row.payableAmt}`,
    );
    check(
      "the month's totals are the sum of the rows",
      near(report.calcTotal, 12000) &&
        near(report.advTotal, 2000) &&
        near(report.extraTotal, 300) &&
        near(report.payableTotal, 10300),
      `calc ${report.calcTotal}, payable ${report.payableTotal}`,
    );
    check(
      'the services come out in name order, so the sub-table reads the same way twice',
      row.services.map((sv) => sv.serviceName).join(',') === 'Cleaning,Cooking',
      row.services.map((sv) => sv.serviceName).join(','),
    );

    // "Not paid yet" has to survive as null: a month nobody has settled is not
    // a month settled at zero.
    const unpaid = seed(raw, { wage_amt: 6000, wage_type: 'Monthly' });
    for (let d = 1; d <= 30; d += 1) {
      markSeq += 1;
      raw
        .prepare(
          `INSERT INTO attendance
             (id, owner_id, emp_id, service_name, date, status, entry_type)
           VALUES (?, ?, ?, 'All', ?, 'Present', 'manual')`,
        )
        .run(
          `eeeeeeee-eeee-4eee-8eee-${String(markSeq).padStart(12, '0')}`,
          OWNER,
          unpaid,
          `${REPORT_MONTH}-${String(d).padStart(2, '0')}`,
        );
    }
    await generatePayout({ emp_id: unpaid, month: REPORT_MONTH });

    const withUnpaid = await paymentReport(REPORT_MONTH, OWNER);
    const unpaidRow = withUnpaid.rows.find((r) => r.empId === unpaid);
    check(
      'a month with nothing paid reads as null, not as zero',
      unpaidRow.paidAmt === null && near(unpaidRow.payableAmt, 6000),
      `paid ${unpaidRow.paidAmt}, payable ${unpaidRow.payableAmt}`,
    );
    check(
      "but it still counts towards the month's payable",
      near(withUnpaid.payableTotal, 16300) && near(withUnpaid.paidTotal, 10300),
      `payable ${withUnpaid.payableTotal}, paid ${withUnpaid.paidTotal}`,
    );

    // A tombstoned line is a line the household removed; the report must not
    // keep charging the month for it.
    raw
      .prepare(
        `UPDATE attendance_payout SET deleted_at = '2026-09-01 09:00:00'
          WHERE emp_id = ? AND service_name = 'All'`,
      )
      .run(unpaid);
    const pruned = await paymentReport(REPORT_MONTH, OWNER);
    check(
      'a removed payout line drops out of the report entirely',
      !pruned.rows.some((r) => r.empId === unpaid) && near(pruned.payableTotal, 10300),
      `${pruned.rows.length} row(s), payable ${pruned.payableTotal}`,
    );

    // Another household's month must never appear in this one's report.
    const other = await paymentReport(REPORT_MONTH, '22222222-2222-4222-8222-222222222222');
    check(
      "another household's report is empty",
      other.rows.length === 0 && other.paidTotal === null,
      `${other.rows.length} row(s)`,
    );

    const emptyMonth = await paymentReport('2026-07', OWNER);
    check(
      'a month with no payout at all reports nothing rather than zeros',
      emptyMonth.rows.length === 0 && emptyMonth.paidTotal === null,
      `${emptyMonth.rows.length} row(s)`,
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
