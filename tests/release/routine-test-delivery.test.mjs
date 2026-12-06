import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { routineDefaultAclSql, routineDefaultGrantsSql, routineProbeSql, verifyRoutineRehearsal, executeRoutineTest, selectRoutineTest, requireRoutineProductionReceipt, inspectRoutineWebStaging, waitForRoutineWebStaging } from '../../scripts/release/routine-test-delivery.mjs';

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
  const hashless = source({ authorization: { scope: 'staging-only', testLedger: baseline, newRelation: 'public.fixture' } });
  const selected = selectRoutineTest({ ...hashless, readGit: args =>
    args[0] === 'ls-tree' ? sample.readGit(args) : hashless.readGit(args) });
  assert.equal(selected.approvedSha, hash(bytes));
  assert.equal(selected.statementsSha256, undefined);
  assert.equal(selectRoutineTest(source({ diff: 'M\0README.md\0' })), null);
  const unauthorized = source({ authorization: { ...authorization, scope: 'production' } });
  assert.throws(() => selectRoutineTest({
    ...unauthorized, readGit: args => args[0] === 'ls-tree' ? sample.readGit(args) : unauthorized.readGit(args),
  }), /ROUTINE_BAD_AUTHORIZATION/);
  for (const scope of [undefined, 'production']) {
    const reviewed = source({authorization: {...authorization, scope, backendOnly:true}});
    const selected = selectRoutineTest({...reviewed, readGit: args => args[0] === 'ls-tree' ? sample.readGit(args) : reviewed.readGit(args)});
    assert.equal(selected.scope, 'production');
  }
  const pin = {base:'b'.repeat(40),head:'c'.repeat(40),tree:'d'.repeat(40)};
  const from = authorization => {const reviewed = source({authorization}); return selectRoutineTest({...reviewed, readGit: args => args[0] === 'ls-tree' ? sample.readGit(args) : reviewed.readGit(args)});};
  assert.deepEqual(from({...authorization,scope:undefined,webStaging:pin}).webStaging,pin);
  assert.equal(from({...authorization,scope:undefined,webStaging:pin}).scope,'production');
  for (const invalid of [{...authorization,scope:'production',webStaging:{...pin,tree:'invalid'}},
    {...authorization,scope:'production',webStaging:pin,backendOnly:true},
    {...authorization,scope:'production',webStaging:{...pin,head:pin.base}}]) {
    assert.throws(()=>from(invalid),/ROUTINE_BAD_AUTHORIZATION/);
  }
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


test('routine Backend-only Production requires a successful same-run exact Test receipt and preserves environment isolation', async () => {
  const plan = {...authorization, scope:'production', backendOnly:true, filename:path.split('/').at(-1), bytes, approvedSha:hash(bytes)};
  const context = {commit, run:'45', attempt:'1', ciRun:12, ciAttempt:2};
  const receipt = {environment:'FairSwapTest', project:'wpppxlnbzqynvhpeuavd', commit, releaseRun:'45', releaseAttempt:'1',
    ciRun:12, ciAttempt:2, migrationFile:plan.filename, candidateSha256:plan.approvedSha,
    statementsSha256:plan.statementsSha256, postflightVerified:true, cliDecision:'apply-pending'};
  assert.equal(requireRoutineProductionReceipt(plan, receipt, context), plan.statementsSha256);
  let ledger = baseline, installed = false, writes = 0;
  const adapter = {
    withWriter: (project, task) => {assert.equal(project,'kriuhwppxgxsyyrbjsau'); return task();},
    readLedger: () => ledger,
    probe: () => installed,
    dryRun: () => ({exitCode:0,output:plan.filename}),
    push: () => {writes++; installed=true; ledger=[...baseline,{version:'20261203000000',name:'fixture',statementsSha256:plan.statementsSha256}]; return 0;},
  };
  for (const bad of [undefined,{...receipt,environment:'FairSwapProd'},{...receipt,project:'kriuhwppxgxsyyrbjsau'},
    {...receipt,commit:'b'.repeat(40)},{...receipt,releaseAttempt:'2'},{...receipt,ciRun:99},
    {...receipt,postflightVerified:false},{...receipt,statementsSha256:'c'.repeat(64)}]) {
    await assert.rejects(executeRoutineTest(plan,adapter,{environment:'FairSwapProd',receipt:bad,context}),/ROUTINE_PRODUCTION_TEST_RECEIPT_INVALID/);
  }
  for (const restricted of [{...plan,scope:'staging-only'},{...plan,backendOnly:false},{...plan,postflightScope:'automatic-upload-session-rotation'}]) {
    await assert.rejects(executeRoutineTest(restricted,adapter,{environment:'FairSwapProd',receipt,context}),/ROUTINE_PRODUCTION_TEST_RECEIPT_INVALID/);
  }
  await assert.rejects(executeRoutineTest({...plan,productionBaselineSha256:'0'.repeat(64)},adapter,{environment:'FairSwapProd',receipt,context}),/ROUTINE_BASELINE_MISMATCH/);
  assert.equal(writes,0);
  assert.equal(await executeRoutineTest(plan,adapter,{environment:'FairSwapProd',receipt,context}),'apply-pending');
  assert.equal(await executeRoutineTest(plan,adapter,{environment:'FairSwapProd',receipt,context}),'verify-installed');
  assert.equal(writes,1);
});


test('coordinated routine Production requires reviewed staging source, CI and deployment after Test', async () => {
  const repo = 'vivek2310sharma/FairSwap-Web';
  const base = 'b'.repeat(40), head = 'c'.repeat(40), tree = 'd'.repeat(40), merged = 'e'.repeat(40);
  const pin = {base,head,tree};
  const receipt = {timestamp:'2026-12-06T12:00:00Z'};
  const ci = {id:101,workflow_id:22,run_attempt:1,head_sha:merged,head_branch:'staging',
    head_repository:{full_name:repo},repository:{full_name:repo},path:'.github/workflows/ci.yml',event:'push',
    status:'completed',conclusion:'success'};
  const deployment = {id:201,sha:merged,environment:'Preview',created_at:'2026-12-06T12:01:00Z'};
  const fixture = (options = {}) => async (url, request) => {
    assert.ok(url.startsWith('https://api.github.com/repos/'+repo+'/'));
    assert.equal(request.headers.authorization,'Bearer fixture');
    assert.equal(request.redirect,'error');
    let body;
    if (url.endsWith('/git/ref/heads/staging')) body={object:{sha:options.branch ?? merged}};
    else if (url.includes('/git/commits/')) body={sha:merged,tree:{sha:options.tree ?? tree},parents:[{sha:base},{sha:options.head ?? head}]};
    else if (url.includes('/actions/workflows/ci.yml/runs?')) body={workflow_runs:options.runs ?? [{...ci,...options.ci}]};
    else if (url.endsWith('/actions/runs/101')) body={...ci,...options.run};
    else if (url.includes('/attempts/1/jobs?')) body={total_count:1,jobs:[{name:'web-ci-success',run_id:101,status:'completed',conclusion:options.gate ?? 'success'}]};
    else if (url.includes('/deployments?')) body=options.deployments ?? [{...deployment,...options.deployment}];
    else if (url.endsWith('/deployments/201/statuses?per_page=1')) body=[{state:options.status ?? 'success'}];
    else assert.fail(url);
    return {ok:!options.denied,json:async()=>body};
  };
  const inspect = options => inspectRoutineWebStaging(pin,receipt,'fixture',fixture(options));
  assert.deepEqual(await inspect(),{commit:merged,deploymentId:201,ciRun:101});
  for (const pending of [{branch:base},{runs:[]},{ci:{status:'in_progress'}},{deployments:[]},
    {deployment:{environment:'Production'}},{status:'pending'}]) assert.equal(await inspect(pending),null);
  for (const [invalid, reason] of [[{tree:head},/STAGING_SOURCE_MISMATCH/],[{head:tree},/STAGING_SOURCE_MISMATCH/],
    [{ci:{conclusion:'failure'}},/STAGING_CI_FAILED/],[{status:'failure'},/STAGING_DEPLOYMENT_FAILED/],
    [{deployment:{created_at:'2026-12-06T11:59:00Z'}},/STAGING_BEFORE_TEST/],[{gate:'failure'},/CI_GATE_MISMATCH/],
    [{denied:true},/WEB_EVIDENCE_UNAVAILABLE/]]) await assert.rejects(inspect(invalid),reason);
  await assert.rejects(inspectRoutineWebStaging(pin,receipt,'',fixture()),/WEB_EVIDENCE_UNAVAILABLE/);
  let polls=0;
  const waiting = async (url, req) => {
    if(url.endsWith('/git/ref/heads/staging')) polls++;
    return fixture(polls===1?{branch:base}:{})(url,req);
  };
  assert.deepEqual(await waitForRoutineWebStaging(pin,receipt,'fixture',waiting,{attempts:2,sleep:async()=>{}}),
    {commit:merged,deploymentId:201,ciRun:101});
  await assert.rejects(waitForRoutineWebStaging(pin,receipt,'fixture',fixture({branch:base}),{attempts:1}),/STAGING_NOT_READY/);

  const plan = {...authorization,scope:'production',webStaging:pin,filename:path.split('/').at(-1),bytes,approvedSha:hash(bytes)};
  const context = {commit,run:'45',attempt:'1',ciRun:12,ciAttempt:2};
  const testReceipt = {...receipt,environment:'FairSwapTest',project:'wpppxlnbzqynvhpeuavd',commit,releaseRun:'45',
    releaseAttempt:'1',ciRun:12,ciAttempt:2,migrationFile:plan.filename,candidateSha256:plan.approvedSha,
    statementsSha256:plan.statementsSha256,postflightVerified:true,cliDecision:'apply-pending'};
  let reads=0;
  const adapter = {withWriter:(_p,task)=>task(),readLedger:()=>{reads++; throw Error('unexpected write boundary');}};
  await assert.rejects(executeRoutineTest(plan,adapter,{environment:'FairSwapProd',receipt:testReceipt,context}),/WEB_EVIDENCE_UNAVAILABLE/);
  await assert.rejects(executeRoutineTest(plan,{...adapter,verifyWebStaging:()=>null},{environment:'FairSwapProd',receipt:testReceipt,context}),/STAGING_NOT_READY/);
  assert.equal(reads,0);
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

test('the routine SQL probe rejects missing RLS and direct column grants', {
  skip: !process.env.FSW_PGLITE_MODULE && !existsSync('tests/ratings/node_modules/@electric-sql/pglite/dist/index.js'),
}, async () => {
  const { PGlite } = await import(pathToFileURL(resolve(process.env.FSW_PGLITE_MODULE ??
    'tests/ratings/node_modules/@electric-sql/pglite/dist/index.js')).href);
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated;');
    const status = async () => Object.values((await db.query(routineProbeSql('public.fixture'))).rows[0])[0];
    assert.equal(await status(), 'absent');
    await db.exec('create table public.fixture(id int);');
    assert.equal(await status(), 'unsafe');
    await db.exec('alter table public.fixture enable row level security;');
    assert.equal(await status(), 'secure');
    await db.exec('grant select(id) on public.fixture to authenticated;');
    assert.equal(await status(), 'unsafe');
  } finally { await db.close(); }
});

test('target default grants require an explicit client revocation before hosted apply', {
  skip: !process.env.FSW_PGLITE_MODULE && !existsSync('tests/ratings/node_modules/@electric-sql/pglite/dist/index.js'),
}, async () => {
  const { PGlite } = await import(pathToFileURL(resolve(process.env.FSW_PGLITE_MODULE ??
    'tests/ratings/node_modules/@electric-sql/pglite/dist/index.js')).href);
  const target = new PGlite();
  const local = new PGlite();
  const relation = 'public.fixture';
  const roles = 'CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;';
  const candidate = 'CREATE TABLE public.fixture(id int); ALTER TABLE public.fixture ENABLE ROW LEVEL SECURITY;';
  const plan = { filename: path.split('/').at(-1) };
  const rows = [{ version: plan.filename.slice(0, 14), statementsSha256: authorization.statementsSha256 }];
  let hostedWrites = 0;
  try {
    await target.exec(roles + `
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO anon;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
        GRANT INSERT ON TABLES TO authenticated, service_role;
    `);
    const value = async (db, sql) => Object.values((await db.query(sql)).rows[0])[0];
    const defaults = await value(target, routineDefaultAclSql(relation));
    await local.exec(roles + routineDefaultGrantsSql(relation, defaults));
    assert.deepEqual(await value(local, routineDefaultAclSql(relation)), defaults);
    const applyAfterRehearsal = async sql => {
      await local.exec(sql);
      verifyRoutineRehearsal(plan, rows, await value(local, routineProbeSql(relation)));
      hostedWrites++;
    };
    await assert.rejects(applyAfterRehearsal(candidate), /ROUTINE_REHEARSAL_FAILED/);
    assert.equal(hostedWrites, 0);
    await applyAfterRehearsal('REVOKE ALL ON public.fixture FROM anon, authenticated;');
    assert.equal(hostedWrites, 1);
    assert.equal(await value(local, "SELECT has_table_privilege('service_role', 'public.fixture', 'INSERT')"), true);
  } finally {
    await Promise.all([target.close(), local.close()]);
  }
});

test('FS-01 rehearses the existing posting schema and rejects trigger and grant drift', async () => {
  const { readFileSync } = await import('node:fs');
  const { FS01, fs01ProbeSql, setupFs01Rehearsal } = await import('../../scripts/release/fs01-delivery.mjs');
  const { PGlite } = await import(pathToFileURL(resolve(process.env.FSW_PGLITE_MODULE ??
    'tests/ratings/node_modules/@electric-sql/pglite/dist/index.js')).href);
  const db = new PGlite();
  try {
    await setupFs01Rehearsal(sql => db.exec(sql));
    const status = async () => Object.values((await db.query(fs01ProbeSql())).rows[0])[0];
    assert.equal(await status(), 'absent');
    await db.exec(readFileSync(FS01.path, 'utf8'));
    assert.equal(await status(), 'secure');
    for (const drift of [
      'alter table public.posting_upload_sessions disable trigger remember_posting_session_id',
      'grant execute on function app_security.make_posting_session_room(uuid,boolean) to authenticated',
      'grant select on app_security.retired_posting_session_ids to service_role',
      'alter table app_security.retired_posting_session_ids disable row level security',
    ]) {
      await db.exec('begin');
      await db.exec(drift);
      assert.equal(await status(), 'unsafe', drift);
      await db.exec('rollback');
    }
  } finally { await db.close(); }
});

test('FS-01 renewable budget rehearses on top of 20261204180114 and rejects budget table drift', async () => {
  const { readFileSync } = await import('node:fs');
  const { FS01_BUDGET, fs01BudgetProbeSql, setupFs01BudgetRehearsal } = await import('../../scripts/release/fs01-delivery.mjs');
  const { PGlite } = await import(pathToFileURL(resolve(process.env.FSW_PGLITE_MODULE ??
    'tests/ratings/node_modules/@electric-sql/pglite/dist/index.js')).href);
  const db = new PGlite();
  try {
    await setupFs01BudgetRehearsal(sql => db.exec(sql));
    const status = async () => Object.values((await db.query(fs01BudgetProbeSql())).rows[0])[0];
    assert.equal(await status(), 'absent');
    await db.exec(readFileSync(FS01_BUDGET.path, 'utf8'));
    assert.equal(await status(), 'secure');
    for (const drift of [
      'grant select on app_security.posting_session_allocation_budgets to service_role',
      'alter table app_security.posting_session_allocation_budgets disable row level security',
      'grant select on app_security.retired_posting_session_ids to service_role',
      'alter table app_security.retired_posting_session_ids disable row level security',
    ]) {
      await db.exec('begin');
      await db.exec(drift);
      assert.equal(await status(), 'unsafe', drift);
      await db.exec('rollback');
    }
  } finally { await db.close(); }
});

test('reviewed FS-01 nested source permits its exact companion and read-only postflight only', async () => {
  const { readFileSync } = await import('node:fs');
  const { FS01, FS01_POSTFLIGHT } = await import('../../scripts/release/fs01-delivery.mjs');
  const selected = `A\0${FS01.path}\0M\0${FS01.companion}\0A\0${FS01_POSTFLIGHT}\0M\0${intent}\0`;
  const fixture = (changes = selected, mode = '100644', sourceCommit = 'b'.repeat(40)) => ({
    commit,
    readGit: ([command, ...args]) => {
      if (command === 'rev-parse') return Buffer.from('b'.repeat(40));
      if (command === 'diff') return Buffer.from(changes);
      if (command === 'ls-tree') return Buffer.from(`${mode} blob ${commit}\t${args.at(-1)}\0`);
      if (command === 'show' && args[0].endsWith(':' + intent))
        return Buffer.from(JSON.stringify({ ...authorization, sourceCommit, migration: FS01.path, newRelation: FS01.relation }));
      if (command === 'show' && args[0].endsWith(':' + FS01.path)) return readFileSync(FS01.path);
      assert.fail(command);
    },
  });
  const plan = selectRoutineTest(fixture());
  assert.equal(plan.approvedSha, FS01.sha256);
  assert.equal(plan.postflightScope, FS01.id);
  const markerOnly = `M\0${intent}\0`;
  assert.equal(selectRoutineTest(fixture(markerOnly)).approvedSha, FS01.sha256);
  assert.throws(() => selectRoutineTest(fixture(markerOnly, '100644', 'c'.repeat(40))), /PROTECTED_PATH/);
  await assert.rejects(executeRoutineTest(plan, {
    withWriter: (_project, task) => task(),
    readLedger: () => baseline,
  }), /ROUTINE_FS01_PREREQUISITE_MISSING/);
  assert.throws(() => selectRoutineTest(fixture(selected + 'M\0tests/ordinary-goods/fixture.mjs\0')), /PROTECTED_PATH/);
  assert.throws(() => selectRoutineTest(fixture(selected, '120000')), /TREE_ENTRY_INVALID/);
  assert.throws(() => selectRoutineTest(fixture(selected.replace('M\0' + FS01.companion, 'D\0' + FS01.companion))), /PROTECTED_PATH/);

  const { FS01_BUDGET, FS01_BUDGET_POSTFLIGHT } = await import('../../scripts/release/fs01-delivery.mjs');
  const budgetSelected = `A\0${FS01_BUDGET.path}\0M\0${FS01_BUDGET.companion}\0A\0${FS01_BUDGET_POSTFLIGHT}\0M\0${intent}\0`;
  const budgetFixture = () => ({
    commit,
    readGit: ([command, ...args]) => {
      if (command === 'rev-parse') return Buffer.from('b'.repeat(40));
      if (command === 'diff') return Buffer.from(budgetSelected);
      if (command === 'ls-tree') return Buffer.from(`100644 blob ${commit}\t${args.at(-1)}\0`);
      if (command === 'show' && args[0].endsWith(':' + intent))
        return Buffer.from(JSON.stringify({ ...authorization, sourceCommit: 'b'.repeat(40), migration: FS01_BUDGET.path, newRelation: FS01_BUDGET.relation }));
      if (command === 'show' && args[0].endsWith(':' + FS01_BUDGET.path)) return readFileSync(FS01_BUDGET.path);
      assert.fail(command);
    },
  });
  const budgetPlan = selectRoutineTest(budgetFixture());
  assert.equal(budgetPlan.approvedSha, FS01_BUDGET.sha256);
  assert.equal(budgetPlan.postflightScope, FS01_BUDGET.id);
  await assert.rejects(executeRoutineTest(budgetPlan, {
    withWriter: (_project, task) => task(),
    readLedger: () => baseline,
  }), /ROUTINE_FS01_PREREQUISITE_MISSING/);
});
