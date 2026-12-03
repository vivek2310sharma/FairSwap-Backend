import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { executeRoutineTest, selectRoutineTest } from '../../scripts/release/routine-test-delivery.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const commit = 'a'.repeat(40);
const path = 'supabase/forward-migrations/fixture/20261203000000_fixture.sql';
const intent = 'releases/routine-test.json';
const baseline = [{ version: '20261201000000', name: 'previous', statementsSha256: 'a'.repeat(64) }];
const authorization = { scope: 'staging-only', migration: path, baselineSha256: hash(JSON.stringify(baseline)),
  statementsSha256: 'b'.repeat(64), newRelation: 'public.fixture' };
const bytes = Buffer.from('create table public.fixture(id int);\n');
function source(change = {}) {
  const values = {
    'rev-parse': commit,
    diff: `A\0${path}\0M\0${intent}\0`,
    ...change,
  };
  return { commit, readGit: ([command, key, , file]) => {
    if (command === 'show') return key.endsWith(intent) ? Buffer.from(JSON.stringify(change.authorization ?? authorization)) : bytes;
    if (command === 'ls-tree') return Buffer.from(`100644 blob ${commit}\t${file ?? ''}\0`);
    return Buffer.from(values[command]);
  } };
}

test('routine Test derives exact SQL and requires immutable scoped intent', () => {
  const sample = source();
  const original = sample.readGit;
  sample.readGit = args => args[0] === 'ls-tree'
    ? Buffer.from(`100644 blob ${commit}\t${args.at(-1)}\0`) : original(args);
  const plan = selectRoutineTest(sample);
  assert.equal(plan.approvedSha, hash(bytes));
  assert.equal(plan.filename, path.split('/').at(-1));
  assert.equal(selectRoutineTest(source({ diff: 'M\0README.md\0' })), null);
  const unauthorized = source({ authorization: { ...authorization, scope: 'production' } });
  assert.throws(() => selectRoutineTest({
    ...unauthorized, readGit: args => args[0] === 'ls-tree' ? sample.readGit(args) : unauthorized.readGit(args),
  }), /ROUTINE_BAD_AUTHORIZATION/);
});

test('serial Test adapter retries by verifying the exact installed ledger and refuses failure', async () => {
  const plan = { ...authorization, filename: path.split('/').at(-1), bytes, approvedSha: hash(bytes) };
  let ledger = baseline;
  let relation = false;
  let writes = 0;
  let failed = false;
  let locked = false;
  const adapter = {
    withWriter: async (target, task) => {
      assert.equal(target, 'wpppxlnbzqynvhpeuavd');
      assert.equal(locked, false);
      locked = true;
      try { return await task(); } finally { locked = false; }
    },
    readLedger: () => { assert.ok(locked); return ledger; },
    probe: () => relation,
    dryRun: () => ({ exitCode: 0, output: plan.filename }),
    push: () => {
      writes++;
      if (failed) return 1;
      relation = true;
      ledger = [...baseline, { version: '20261203000000', name: 'fixture', statementsSha256: plan.statementsSha256 }];
      return 0;
    },
  };
  failed = true;
  await assert.rejects(executeRoutineTest(plan, adapter), /MIGRATION_APPLY_FAILED/);
  failed = false;
  assert.equal(await executeRoutineTest(plan, adapter), 'apply-pending');
  assert.equal(await executeRoutineTest(plan, adapter), 'verify-installed');
  assert.equal(writes, 2);
  relation = false;
  await assert.rejects(executeRoutineTest(plan, adapter), /MIGRATION_PARTIAL_STATE/);
  assert.equal(writes, 2);
});

test('disposable PostgreSQL verifies schema and ledger across apply and retry', {
  skip: !process.env.FSW_PGLITE_MODULE && !existsSync('tests/ratings/node_modules/@electric-sql/pglite/dist/index.js'),
}, async () => {
  const { PGlite } = await import(pathToFileURL(resolve(process.env.FSW_PGLITE_MODULE ??
    'tests/ratings/node_modules/@electric-sql/pglite/dist/index.js')).href);
  const db = new PGlite();
  try {
    await db.exec('create table ledger (version text, name text, "statementsSha256" text);');
    await db.query('insert into ledger values ($1,$2,$3)', Object.values(baseline[0]));
    let calls = 0;
    const plan = { ...authorization, filename: path.split('/').at(-1), bytes, approvedSha: hash(bytes) };
    const adapter = {
      withWriter: (_project, task) => task(),
      readLedger: async () => (await db.query('select * from ledger order by version')).rows,
      probe: async relation => (await db.query('select to_regclass($1) is not null as present', [relation])).rows[0].present,
      dryRun: () => ({ exitCode: 0, output: plan.filename }),
      push: async () => {
        calls++;
        await db.transaction(async tx => {
          await tx.exec(bytes.toString());
          await tx.query('insert into ledger values ($1,$2,$3)', ['20261203000000', 'fixture', plan.statementsSha256]);
        });
        return 0;
      },
    };
    assert.equal(await executeRoutineTest(plan, adapter), 'apply-pending');
    assert.equal(await executeRoutineTest(plan, adapter), 'verify-installed');
    assert.equal(calls, 1);
  } finally { await db.close(); }
});
