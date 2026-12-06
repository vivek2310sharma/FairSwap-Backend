import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { authenticateProtectedTestArtifact } from '../../scripts/release/migration-delivery.mjs';
import { PROJECT_REFS } from '../../scripts/release/reusable-candidates.mjs';
import { prepareForwardDelivery, readCheckoutEvidence, verifyEquivalentCiRun, verifyWebDelivery, coordinateDelivery, retrieveCiRun, deriveForwardMigration, equivalentCi, executePreparedMigration, nextDeliveryStep, planMigration } from '../../scripts/release/migration-delivery.mjs';

const base = '1'.repeat(40);
const tree = '2'.repeat(40);
const backend = '3'.repeat(40);
const staging = '4'.repeat(40);
const production = '5'.repeat(40);
const migration = '6'.repeat(64);

test('reuse needs a successful full run and identical immutable inputs', () => {
  const expected = { repository: 'Web', branch: 'main', workflowId: 7, base, tree, inputs: migration };
  const evidence = { ...expected, event: 'pull_request', conclusion: 'success', aggregate: 'success', coverage: 'full' };
  assert.equal(equivalentCi(expected, evidence), true);
  for (const [key, value] of Object.entries({
    repository: 'Backend', branch: 'staging', workflowId: 9, base: staging, tree: backend, inputs: '0'.repeat(64),
    event: 'push', conclusion: 'cancelled', aggregate: 'failure', coverage: 'docs-only',
  })) assert.equal(equivalentCi(expected, { ...evidence, [key]: value }), false, key);
  assert.equal(equivalentCi(expected, undefined), false);
});

const approval = { runId: '44', scope: 'production', backend, web: { staging, production }, migration };

function successfulRelease(approved) {
  const receipts = [];
  let next;
  while ((next = nextDeliveryStep(approved, receipts))) {
    assert.ok(receipts.length < 10);
    receipts.push({
      ...next, runId: approved.runId, status: 'success',
      deploymentId: next.environment === 'FairSwapTest' ? 'test-build' : 'production-build',
    });
  }
  return receipts;
}

test('migration and application dependencies preserve Test-before-Production', () => {
  const receipts = successfulRelease(approval);
  assert.deepEqual(receipts.map(r => [r.name, r.environment]), [
    ['backend-ci', undefined], ['web-staging-ci', undefined], ['web-production-ci', undefined],
    ['migration', 'FairSwapTest'], ['web-deploy', 'FairSwapTest'], ['verify', 'FairSwapTest'],
    ['migration', 'FairSwapProd'], ['web-deploy', 'FairSwapProd'], ['verify', 'FairSwapProd'],
  ]);
  assert.equal(receipts[3].project, PROJECT_REFS.FairSwapTest);
  assert.equal(receipts[6].project, PROJECT_REFS.FairSwapProd);
  for (const [index, alterations] of [
    [0, { status: 'failure' }], [0, { runId: '43' }], [3, { migration: '0'.repeat(64) }],
    [3, { project: PROJECT_REFS.FairSwapProd }], [4, { status: 'failure' }],
    [5, { deploymentId: 'stale-build' }], [7, { deploymentId: 'test-build' }],
  ]) {
    const wrong = structuredClone(receipts);
    Object.assign(wrong[index], alterations);
    assert.throws(() => nextDeliveryStep(approval, wrong));
  }
  assert.throws(() => nextDeliveryStep(approval, [receipts[1], receipts[0]]));
});

test('staging-only stops, Web-only skips Backend, Backend-only skips Web', () => {
  const testOnly = { ...approval, scope: 'staging-only', web: { staging } };
  const receipts = successfulRelease(testOnly);
  assert.ok(receipts.every(r => r.environment !== 'FairSwapProd'));
  assert.throws(() => nextDeliveryStep(testOnly, [...receipts, {}]));
  const webOnly = successfulRelease({ runId: '45', scope: 'production', web: { staging, production: staging } });
  assert.equal(webOnly.filter(r => r.name.endsWith('-ci')).length, 2);
  assert.ok(webOnly.every(r => r.name !== 'backend-ci' && r.name !== 'migration'));
  const backendOnly = successfulRelease({ runId: '46', scope: 'production', backend, migration });
  assert.ok(backendOnly.every(r => !r.name.startsWith('web')));
});

test('migration needs exact history, dry-run, and retry postflight', () => {
  const previous = { version: '20261001000000', name: 'baseline_fixture', statementsSha256: migration };
  const row = { version: '20261002000000', name: 'candidate_fixture', statementsSha256: '7'.repeat(64) };
  const filename = `${row.version}_${row.name}.sql`;
  const bytes = Buffer.from('select 1;\n');
  const options = {
    environment: 'FairSwapTest', project: PROJECT_REFS.FairSwapTest, filename, bytes,
    baseline: [previous], ledger: [previous], schemaState: 'baseline', dryRun: { exitCode: 0, output: `Would push these migrations:\n • ${filename}` },
    approvedSha: createHash('sha256').update(bytes).digest('hex'), statementsSha256: row.statementsSha256,
  };
  assert.equal(planMigration(options), 'apply-pending');
  assert.equal(planMigration({ ...options, ledger: [previous, row], schemaState: 'installed', dryRun: undefined }), 'verify-installed');
  // A transaction rolled back to the exact baseline can re-enter dry-run.
  assert.equal(planMigration({ ...options, ledger: [previous] }), 'apply-pending');
  for (const wrong of [
    { project: PROJECT_REFS.FairSwapProd }, { bytes: Buffer.from('select 2;\n') },
    { dryRun: undefined }, { dryRun: { ...options.dryRun, exitCode: 1 } },
    { dryRun: { exitCode: 0, output: options.dryRun.output + '\n20261002000001_extra.sql' } },
    { schemaState: 'indeterminate' }, { ledger: [previous, row] }, { ledger: [] }, { ledger: [previous, { ...row, statementsSha256: migration }] },
    { baseline: [row] }, { baseline: [previous, previous] },
  ]) assert.throws(() => planMigration({ ...options, ...wrong }));
});

test('prepared execution applies once under the writer and rechecks on retry', async () => {
  const events = [];
  const previous = { version: '20261001000000', name: 'baseline_fixture', statementsSha256: migration };
  const row = { version: '20261002000000', name: 'candidate_fixture', statementsSha256: '7'.repeat(64) };
  const filename = `${row.version}_${row.name}.sql`;
  const bytes = Buffer.from('select 1;\n');
  const project = PROJECT_REFS.FairSwapTest;
  const candidate = {
    project, environment: 'FairSwapTest', baseline: [previous], filename, bytes,
    approvedSha: createHash('sha256').update(bytes).digest('hex'), statementsSha256: row.statementsSha256,
  };
  let ledger = [previous];
  let pushResult = 1;
  let flight = true;
  async function observe() {
    events.push('observe');
    return { project, ledger, schemaState: ledger.length === 2 ? 'installed' : 'baseline', dryRun: { exitCode: 0, output: `Would push these migrations:\n • ${filename}` } };
  }
  const adapter = {
    async withWriter(target, task) {
      assert.equal(target, project);
      events.push('lock');
      try { return await task(); } finally { events.push('unlock'); }
    },
    observe,
    async push() {
      events.push('push');
      if (pushResult === 0) ledger = [previous, row];
      return pushResult;
    },
    async postflight() { events.push('postflight'); return flight; },
  };
  await assert.rejects(executePreparedMigration(candidate, adapter), /APPLY_FAILED/);
  assert.deepEqual(events.splice(0), ['lock', 'observe', 'push', 'unlock']);
  pushResult = 0;
  assert.equal(await executePreparedMigration(candidate, adapter), 'apply-pending');
  assert.deepEqual(events.splice(0), ['lock', 'observe', 'push', 'observe', 'postflight', 'unlock']);
  assert.equal(await executePreparedMigration(candidate, adapter), 'verify-installed');
  assert.deepEqual(events.splice(0), ['lock', 'observe', 'postflight', 'unlock']);
  flight = false;
  await assert.rejects(executePreparedMigration(candidate, adapter), /POSTFLIGHT_FAILED/);
  assert.deepEqual(events.splice(0), ['lock', 'observe', 'postflight', 'unlock']);
});

test('candidate discovery hashes exactly one added regular forward migration from immutable Git', () => {
  const filename = '20261002000000_candidate_fixture.sql';
  const path = `supabase/forward-migrations/fixture/${filename}`;
  const content = Buffer.from('select 1;\n');
  const changes = `A\0${path}\0`;
  const treeEntry = `100644 blob ${staging}\t${path}\0`;
  function readGit({ diff = changes, treeRecord = treeEntry } = {}) {
    return ([command, ...args]) => {
      switch (command) {
        case 'merge-base':
          assert.deepEqual(args, ['--is-ancestor', base, backend]);
          return Buffer.alloc(0);
        case 'diff':
          assert.deepEqual(args.slice(0, 6), ['--no-renames', '--name-status', '-z', base, backend, '--']);
          return Buffer.from(diff);
        case 'ls-tree':
          assert.deepEqual(args, ['-z', backend, '--', path]);
          return Buffer.from(treeRecord);
        case 'show':
          assert.deepEqual(args, [`${backend}:${path}`]);
          return content;
        default: assert.fail(command);
      }
    };
  }
  assert.deepEqual(deriveForwardMigration({ base, commit: backend, readGit: readGit() }),
    { filename, bytes: content, sha256: createHash('sha256').update(content).digest('hex') });
  assert.equal(deriveForwardMigration({ base, commit: backend, readGit: readGit({ diff: '' }) }), null);
  for (const bad of [
    { diff: changes + changes }, { diff: `M\0${path}\0` },
    { diff: changes.replace('forward-migrations/fixture', 'migrations') },
    { treeRecord: treeEntry.replace('100644', '120000') },
  ]) assert.throws(() => deriveForwardMigration({ base, commit: backend, readGit: readGit(bad) }));
  assert.throws(() => deriveForwardMigration({ base, commit: 'main', readGit: () => assert.fail() }),
    /GIT_BOUNDARY_INVALID/);
});

test('GitHub run and aggregate evidence reject wrong attempts, commits and missing gates', async () => {
  const request = { repository: 'Backend', workflowId: 7, runId: 9, attempt: 2, commit: backend, event: 'push', token: 'fixture' };
  const run = { id: 9, workflow_id: 7, run_attempt: 2, head_sha: backend, event: 'push',
    repository: { full_name: 'vivek2310sharma/FairSwap-Backend' }, path: '.github/workflows/backend-ci.yml',
    status: 'completed', conclusion: 'success' };
  const job = { name: 'backend-ci-success', run_id: 9, status: 'completed', conclusion: 'success' };
  const fetcher = (record = run, jobs = [job]) => async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => url.includes('/jobs?') ? { jobs, total_count: jobs.length } : record };
  };
  assert.deepEqual(await retrieveCiRun(request, fetcher()), run);
  for (const change of [{ run_attempt: 1 }, { head_sha: staging }, { conclusion: 'failure' },
    { repository: { full_name: 'another/FairSwap-Backend' } }, { path: '.github/workflows/other.yml' }]) {
    await assert.rejects(retrieveCiRun(request, fetcher({ ...run, ...change })), /CI_RUN_MISMATCH/);
  }
  await assert.rejects(retrieveCiRun(request, fetcher(run, [])), /CI_GATE_MISMATCH/);
  await assert.rejects(retrieveCiRun(request, fetcher(run, [{ ...job, conclusion: 'failure' }])), /CI_GATE_MISMATCH/);
});

test('serialized delivery persists successes once and stops on a failed Test deployment', async () => {
  const saved = [];
  const events = [];
  let queue = Promise.resolve();
  let fail = true;
  const adapter = {
    withReleaseLock(_approval, task) {
      const current = queue.then(task);
      queue = current.catch(() => {});
      return current;
    },
    readReceipts: () => saved,
    verifyReceipt: async (_, receipt) => saved.includes(receipt),
    authorizeProduction: async () => true,
    recordReceipt: (_, receipt) => saved.push(receipt),
    async execute(stage) {
      events.push(stage);
      const deploymentId = stage.environment === 'FairSwapTest' ? 'test-build' : 'production-build';
      return { ...stage, deploymentId, status: stage.name === 'web-deploy' && fail ? 'failure' : 'success' };
    },
  };
  await assert.rejects(coordinateDelivery(approval, adapter), /DELIVERY_RECEIPT_MISMATCH/);
  assert.ok(events.every(stage => stage.environment !== 'FairSwapProd'));
  fail = false;
  const [first, second] = await Promise.all([coordinateDelivery(approval, adapter), coordinateDelivery(approval, adapter)]);
  assert.deepEqual(first, second);
  assert.equal(events.filter(stage => stage.name === 'migration').length, 2);
  assert.equal(saved.length, 9);
});

test('Web verification accepts only the recorded exact Vercel deployment and a passing probe', async () => {
  const stage = { name: 'verify', commit: staging, environment: 'FairSwapTest' };
  const options = { stage, deploymentId: 71, target: { environment: 'FairSwapTest', vercelEnvironment: 'Preview' },
    token: 'fixture', probe: async () => true };
  const deployment = { id: 71, sha: staging, environment: 'Preview', creator: { login: 'vercel[bot]' } };
  const fetcher = (record = deployment) => async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => url.includes('/statuses') ? [{ state: 'success' }] : [record] };
  };
  assert.equal((await verifyWebDelivery(options, fetcher())).deploymentId, '71');
  for (const change of [{ id: 72 }, { sha: production }, { environment: 'Production' }, { creator: null }]) {
    await assert.rejects(verifyWebDelivery(options, fetcher({ ...deployment, ...change })), /WEB_DEPLOYMENT_MISMATCH/);
  }
  await assert.rejects(verifyWebDelivery({ ...options, probe: async () => false }, fetcher()), /WEB_POSTFLIGHT_FAILED/);
});

test('equivalence compares trusted Git trees, first parents and target inputs', async () => {
  const run = { repository: 'Backend', workflowId: 7, runId: 9, attempt: 2, commit: backend,
    event: 'pull_request', coverage: 'full', token: 'fixture' };
  const expected = { repository: 'Backend', branch: 'main', workflowId: 7, base, tree, inputs: createHash('sha256').update(JSON.stringify(['vivek2310sharma/FairSwap-Backend', 'main', base, tree])).digest('hex') };
  const options = { run, expected, mergedCommit: production, checkoutEvidence: { repository: 'vivek2310sharma/FairSwap-Backend', branch: 'main', runId: 9, attempt: 2, checkout: staging, tree, base, head: backend, inputs: expected.inputs } };
  const jobs = ['backend-ci-success', 'unit-integrity', 'database-pg15', 'forward-db-pg15',
    'ratings-native-pg17', 'ratings-hosted-readiness-pg17', 'chat-inbox-native-pg17']
    .map(name => ({ name, run_id: 9, status: 'completed', conclusion: 'success' }));
  const fetcher = (mergedTree = tree, mergedBase = base, evidence = jobs) => async url => {
    let payload;
    if (url.includes('/jobs?')) payload = { total_count: evidence.length, jobs: evidence };
    else if (url.includes('/git/commits/')) {
      const sha = url.split('/').at(-1);
      const parents = sha === staging ? [{ sha: base }, { sha: backend }] : [{ sha: mergedBase }];
      payload = { sha, tree: { sha: sha === staging ? tree : mergedTree }, parents };
    } else payload = { id: 9, workflow_id: 7, run_attempt: 2, head_sha: backend, event: 'pull_request',
      repository: { full_name: 'vivek2310sharma/FairSwap-Backend' }, path: '.github/workflows/backend-ci.yml',
      pull_requests: [],
      status: 'completed', conclusion: 'success' };
    return { ok: true, json: async () => payload };
  };
  assert.equal(await verifyEquivalentCiRun(options, fetcher()), true);
  await assert.rejects(verifyEquivalentCiRun(options, fetcher(tree, base, jobs.slice(0, -1))), /CI_FULL_COVERAGE_REQUIRED/);
  await assert.rejects(verifyEquivalentCiRun(options, fetcher(backend)), /CI_SOURCE_OR_INPUT_MISMATCH/);
  await assert.rejects(verifyEquivalentCiRun(options, fetcher(tree, backend)), /CI_SOURCE_OR_INPUT_MISMATCH/);
  await assert.rejects(verifyEquivalentCiRun({ ...options, checkoutEvidence: { ...options.checkoutEvidence, attempt: 1 } }, fetcher()), /CI_CHECKOUT_BINDING_MISMATCH/);
});

test('distinct recorded environment histories require exact rows even when counts agree', () => {
  const filename = '20261203000000_candidate.sql';
  const bytes = Buffer.from('select 1;\n');
  for (const [environment, count] of [['FairSwapTest', 144], ['FairSwapProd', 124]]) {
    const baseline = Array.from({ length: count }, (_, i) => ({
      version: String(20261101000000 + i), name: 'migration_' + i, statementsSha256: migration,
    }));
    const options = { environment, project: PROJECT_REFS[environment], baseline, ledger: baseline,
      filename, bytes, approvedSha: createHash('sha256').update(bytes).digest('hex'),
      statementsSha256: migration, schemaState: 'baseline',
      dryRun: { exitCode: 0, output: filename },
    };
    assert.equal(planMigration(options), 'apply-pending');
    const path = `supabase/forward-migrations/fixture/${filename}`;
    const outputs = { 'merge-base': '', diff: `A\0${path}\0`, 'ls-tree': `100644 blob ${tree}\t${path}\0` };
    const source = { base, commit: backend, readGit: ([command]) =>
      command === 'show' ? bytes : Buffer.from(outputs[command]) };
    assert.deepEqual(prepareForwardDelivery({ ...options, source }),
      { filename, sha256: options.approvedSha, decision: 'apply-pending' });

    const changed = structuredClone(baseline);
    changed[0].name = 'unexpected';
    assert.throws(() => planMigration({ ...options, ledger: changed }), /MIGRATION_LEDGER_MISMATCH/);
  }
});

test('checkout artifact retrieval binds the canonical run, attempt and archive bytes', async () => {
  const run = { repository: 'Backend', runId: 50, attempt: 2, token: 'fixture' };
  const bytes = Buffer.from('archive fixture');
  const artifact = { id: 4, name: 'reviewed-checkout-50-2', expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  const fetcher = (change = {}) => async url => {
    assert.match(url, /FairSwap-Backend\/actions\/runs\/50\/artifacts\?name=reviewed-checkout-50-2/);
    return { ok: true, json: async () => ({ total_count: 1, artifacts: [{ ...artifact, ...change }] }) };
  };
  const transport = {
    download: async url => { assert.match(url, /\/artifacts\/4\/zip$/); return bytes; },
    decode: (archive, filename) => { assert.equal(archive, bytes); return filename; },
  };
  assert.equal(await readCheckoutEvidence(run, transport, fetcher()), 'checkout-evidence.json');
  await assert.rejects(readCheckoutEvidence(run, transport, fetcher({ expired: true })), /METADATA_INVALID/);
  await assert.rejects(readCheckoutEvidence(run, transport, fetcher({ digest: 'sha256:' + '0'.repeat(64) })), /DIGEST_MISMATCH/);
});

test('resume authenticates saved receipts and Production requires separate authorization', async () => {
  const approved = { runId: '51', scope: 'production', backend, migration };
  const receipts = [];
  const adapter = {
    withReleaseLock: (_, task) => task(),
    readReceipts: () => receipts,
    verifyReceipt: async () => false,
    authorizeProduction: async () => false,
    execute: async stage => ({ ...stage, status: 'success' }),
    recordReceipt: (_, receipt) => receipts.push(receipt),
  };
  await assert.rejects(coordinateDelivery(approved, adapter), /DELIVERY_PRODUCTION_UNAUTHORIZED/);
  assert.deepEqual(receipts.map(r => r.environment).filter(Boolean), ['FairSwapTest', 'FairSwapTest']);
  await assert.rejects(coordinateDelivery(approved, adapter), /DELIVERY_UNAUTHENTICATED_RECEIPT/);
});

test('protected delivery authenticates the Test artifact for the exact run, attempt and revision', async () => {
  const request = { repository: 'vivek2310sharma/FairSwap-Backend', commit: backend,
    runId: '44', attempt: '2', artifactId: '55', candidate: 'fixture-migration', token: 'fixture' };
  const artifact = { id: 55, name: 'reusable-test-fixture-migration-44-2',
    expired: false, digest: 'sha256:' + migration, workflow_run: { id: 44, head_sha: backend } };
  const fetcher = (change = {}) => async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/vivek2310sharma/FairSwap-Backend/actions/runs/44/artifacts?name=reusable-test-fixture-migration-44-2&per_page=100');
    assert.equal(options.headers.authorization, 'Bearer fixture');
    assert.equal(options.redirect, 'error');
    return Response.json({ total_count: 1, artifacts: [{ ...artifact, ...change }] });
  };
  assert.equal(await authenticateProtectedTestArtifact(request, fetcher()), '55');
  for (const change of [{ id: 56 }, { name: 'reusable-test-fixture-migration-44-1' },
    { expired: true }, { digest: undefined }, { workflow_run: { id: 45, head_sha: backend } },
    { workflow_run: { id: 44, head_sha: staging } }]) {
    await assert.rejects(authenticateProtectedTestArtifact(request, fetcher(change)), /TEST_ARTIFACT_IDENTITY_MISMATCH/);
  }
});

test('protected Production follows Test artifact authentication and existing postflight', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/reusable-supabase-release.yml', import.meta.url), 'utf8');
  const verify = workflow.split('\n  verify_test:\n')[1].split('\n  production:\n')[0];
  const production = workflow.split('\n  production:\n')[1].split('\n  routine-test:\n')[0];
  assert.ok(verify.indexOf('Authenticate Test receipt artifact') < verify.indexOf('actions/download-artifact'));
  assert.ok(verify.includes('artifact-ids: ${{ steps.authenticated_artifact.outputs.id }}'));
  assert.ok(verify.includes('Verify Test receipt integrity'));
  assert.match(production, /needs: \[verify, test, verify_test\]/);
  assert.ok(production.includes("needs.test.result == 'success' && needs.verify_test.result == 'success' &&\n      needs.verify_test.outputs.authenticated_artifact_id != '' &&"));
});

test('FS-01 coordination gates Production on the exact Test postflight and verified Web staging', async () => {
  const { FS01 } = await import('../../scripts/release/fs01-delivery.mjs');
  const approved = { ...approval, migration: FS01.sha256 };
  const receipts = [];
  let stage;
  while ((stage = nextDeliveryStep(approved, receipts)).environment !== 'FairSwapProd') {
    const receipt = { ...stage, runId: approved.runId, status: 'success' };
    if (stage.name === 'migration') {
      assert.throws(() => nextDeliveryStep(approved, [...receipts, receipt]), /DELIVERY_MIGRATION_POSTFLIGHT_MISMATCH/);
      Object.assign(receipt, { postflightVerified: true, statementsSha256: FS01.statementsSha256 });
    }
    if (stage.name === 'web-deploy' || stage.name === 'verify') receipt.deploymentId = 'staging-fs01';
    receipts.push(receipt);
  }
  assert.equal(receipts.at(-1).name, 'verify');
  assert.equal(receipts.at(-1).environment, 'FairSwapTest');
  assert.equal(stage.postflightScope, FS01.id);
  assert.throws(() => nextDeliveryStep(approved, [...receipts, {
    ...stage, runId: approved.runId, status: 'success', postflightVerified: true, statementsSha256: 'a'.repeat(64),
  }]), /DELIVERY_MIGRATION_POSTFLIGHT_MISMATCH/);
});


test('routine Production authenticates only the exact same-attempt Test artifact', async () => {
  const {authenticateRoutineTestArtifact} = await import('../../scripts/release/migration-delivery.mjs');
  const args = {repository:'vivek2310sharma/FairSwap-Backend',commit:backend,runId:'44',attempt:'2',artifactId:'17',token:'fixture'};
  const artifact = {id:17,name:'routine-test-44-2',expired:false,digest:'sha256:'+migration,workflow_run:{id:44,head_sha:backend}};
  const fetcher = (change = {}) => async url => {
    assert.match(url,/\/runs\/44\/artifacts\?name=routine-test-44-2&per_page=100$/);
    return {ok:true,json:async()=>({total_count:1,artifacts:[{...artifact,...change}]})};
  };
  assert.equal(await authenticateRoutineTestArtifact(args,fetcher()),'17');
  for (const change of [{name:'routine-test-44-1'},{id:18},{expired:true},{digest:undefined},{workflow_run:{id:45,head_sha:backend}},{workflow_run:{id:44,head_sha:staging}}]) {
    await assert.rejects(authenticateRoutineTestArtifact(args,fetcher(change)),/TEST_ARTIFACT_IDENTITY_MISMATCH/);
  }
  const workflow = readFileSync(new URL('../../.github/workflows/reusable-supabase-release.yml', import.meta.url), 'utf8');
  const prod = workflow.split('\n  routine-prod:\n')[1];
  assert.ok(prod.indexOf('Authenticate exact same-attempt routine Test artifact') < prod.indexOf('actions/download-artifact'));
  assert.ok(prod.indexOf('Verify routine Test receipt bytes') < prod.indexOf('secrets.FAIRSWAP_PROD_'));
});
