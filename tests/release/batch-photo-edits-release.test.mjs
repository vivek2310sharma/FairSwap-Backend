import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { deflateRawSync } from 'node:zlib';
import { CANDIDATES, planDispatch, verifyCandidateSha, webPin } from '../../scripts/release/reusable-candidates.mjs';
import { requireStageEvidence } from '../../scripts/release/accessories-v1-release.mjs';
import { releaseReusable } from '../../scripts/release/reusable-supabase-release.mjs';
import {
  deriveNormalReleasePlan,
  inspectCoordinatedWebStaging,
  requireCurrentMain,
  requireReviewedMainMerge,
  verifyCatalogueTestReceiptForWorkflow,
  verifyNormalWorkflowRunContext,
  verifyWorkflowWeb,
  waitForCoordinatedWebStaging,
} from '../../scripts/release/reusable-workflow-guards.mjs';

test('batch-photo-edits is registered as a coordinated FS-15 release (not a catalogue release)', () => {
  const c = CANDIDATES['batch-photo-edits'];
  assert.ok(c, 'batch-photo-edits candidate must exist');
  assert.equal(c.version, '20261206120000');
  assert.equal(c.coordinatedBatchPhotoEdits, true);
  assert.equal(c.postAdQualityRelease, undefined);
  assert.notEqual(c.stage, 'catalogue');
  assert.equal(c.autoPromote, false);
  assert.deepEqual(c.requiredLedgerVersions, ['20261204211000']);
  assert.equal(webPin(c).stagingSha, null);
  const result = verifyCandidateSha('batch-photo-edits');
  assert.equal(result.sha256, c.sha256);
});

test('batch-photo-edits enforces coordinated Test-before-Production and web_staging_sha gates', () => {
  assert.throws(
    () => planDispatch({ candidateId: 'batch-photo-edits', target: 'adopt', inputs: {} }),
    /FS15_INVALID_TARGET/
  );
  assert.throws(
    () => planDispatch({ candidateId: 'batch-photo-edits', target: 'production', inputs: {} }),
    /FS15_TEST_EVIDENCE_REQUIRED/
  );
  assert.throws(
    () => planDispatch({ candidateId: 'batch-photo-edits', target: 'production', inputs: { test_catalogue_run_id: '123456' } }),
    /FS15_WEB_STAGING_SHA_REQUIRED/
  );

  const testPlan = planDispatch({ candidateId: 'batch-photo-edits', target: 'test', inputs: {} });
  assert.equal(testPlan.target, 'test');
  assert.equal(testPlan.priorRuns.length, 0);

  const prodPlan = planDispatch({
    candidateId: 'batch-photo-edits',
    target: 'production',
    inputs: {
      test_catalogue_run_id: '123456',
      web_staging_sha: 'a'.repeat(40),
    },
  });
  assert.equal(prodPlan.target, 'production');
  assert.equal(prodPlan.priorRuns[0].runId, '123456');
  assert.equal(prodPlan.webStagingSha, 'a'.repeat(40));
});

const hash = data => createHash('sha256').update(data).digest('hex');

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const compressed = deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('normal release derivation handles simple, complex (#428), staging-only, testOnly, no-op, and restricted/invalid changes', () => {
  const commit = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const pin = { base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) };
  const fs15 = CANDIDATES['batch-photo-edits'];
  const mockGit = (diffText, shows = {}) => args => {
    if (args[0] === 'rev-parse') return Buffer.from(base + '\n');
    if (args[0] === 'diff') return Buffer.from(diffText);
    if (args[0] === 'show') return Buffer.from(shows[args[1]] ?? '');
    if (args[0] === 'ls-tree') return Buffer.from(`100644 blob ${commit}\t${args.at(-1)}\0`);
    throw new Error(`unexpected git: ${args.join(' ')}`);
  };

  // 1. Complex FS-15 (#428) with reviewed release intent & Web staging pin defaults to Production
  const fs15Plan = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${fs15.path}\0A\0releases/routine-test.json\0M\0scripts/release/reusable-candidates.mjs\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({ webStaging: pin }) }
    ),
  });
  assert.equal(fs15Plan.kind, 'candidate');
  assert.equal(fs15Plan.candidateId, 'batch-photo-edits');
  assert.equal(fs15Plan.expectedSha, fs15.sha256);
  assert.equal(fs15Plan.scope, 'production');
  assert.equal(fs15Plan.autoPromote, true);
  assert.equal(fs15Plan.coordinatedWeb, true);
  assert.deepEqual(fs15Plan.webStaging, pin);
  assert.equal(CANDIDATES['batch-photo-edits'].autoPromote, false);

  // 1b. Coordinated Production release without reviewed Web staging pin fails closed
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `A\0${fs15.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ scope: 'production' }) }
      ),
    }),
    /NORMAL_RELEASE_WEB_PIN_REQUIRED/
  );

  // 1c. Candidate without explicit releases/routine-test.json intent is not auto-released
  assert.equal(
    deriveNormalReleasePlan({ commit, readGit: mockGit(`A\0${fs15.path}\0`) }),
    null
  );

  // 1d. Mandatory coordination on existing coordinated candidates rejects backendOnly: true
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `A\0${fs15.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ backendOnly: true }) }
      ),
    }),
    /NORMAL_RELEASE_COORDINATION_REQUIRED/
  );

  // 1e. Contradictory or missing dependency classification fails closed
  const cleanup = CANDIDATES['backend-cleanup-v1'];
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `A\0${cleanup.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ backendOnly: true, webStaging: pin }) }
      ),
    }),
    /NORMAL_RELEASE_CONTRADICTORY_INTENT/
  );
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `A\0${cleanup.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ scope: 'production' }) }
      ),
    }),
    /NORMAL_RELEASE_DEPENDENCY_REQUIRED/
  );

  // 1f. Future/non-hardcoded complex candidate follows reviewed intent (backendOnly OR coordinated Web pin)
  const cleanupBackendOnly = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${cleanup.path}\0A\0releases/routine-test.json\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({ backendOnly: true }) }
    ),
  });
  assert.equal(cleanupBackendOnly.coordinatedWeb, false);
  assert.equal(cleanupBackendOnly.backendOnly, true);
  assert.equal(cleanupBackendOnly.autoPromote, true);

  const cleanupCoordinated = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${cleanup.path}\0A\0releases/routine-test.json\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({ webStaging: pin }) }
    ),
  });
  assert.equal(cleanupCoordinated.coordinatedWeb, true);
  assert.equal(cleanupCoordinated.backendOnly, false);
  assert.deepEqual(cleanupCoordinated.webStaging, pin);
  assert.equal(cleanupCoordinated.autoPromote, true);

  // 2. Explicit staging-only scope overrides default Production promotion (no Web pin needed)
  const fs15StagingOnly = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${fs15.path}\0A\0releases/routine-test.json\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({ scope: 'staging-only' }) }
    ),
  });
  assert.equal(fs15StagingOnly.scope, 'staging-only');
  assert.equal(fs15StagingOnly.autoPromote, false);

  // 3. Test-only registered candidate can never promote to Production
  const testOnly = CANDIDATES['idv-digilocker-required-gate'];
  const testOnlyPlan = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${testOnly.path}\0A\0releases/routine-test.json\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({}) }
    ),
  });
  assert.equal(testOnlyPlan.scope, 'staging-only');
  assert.equal(testOnlyPlan.autoPromote, false);
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `A\0${testOnly.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ scope: 'production' }) }
      ),
    }),
    /NORMAL_RELEASE_TEST_ONLY_CANNOT_PROMOTE/
  );

  // 3b. Modified historical migration or modified candidate SQL is rejected
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(`M\0supabase/migrations/20260101000000_base.sql\0`),
    }),
    /NORMAL_RELEASE_HISTORICAL_MIGRATION_FORBIDDEN/
  );
  assert.throws(
    () => deriveNormalReleasePlan({
      commit,
      readGit: mockGit(
        `M\0${fs15.path}\0A\0releases/routine-test.json\0`,
        { [`${commit}:releases/routine-test.json`]: JSON.stringify({ webStaging: pin }) }
      ),
    }),
    /NORMAL_RELEASE_MODIFIED_CANDIDATE_FORBIDDEN/
  );

  // 3c. Restricted recovery/activation candidates are never auto-derived
  for (const restrictedId of ['v3-provider-neutral-activation', 'idv-digilocker-prod-parity', 'account-security-email-v2', 'accessories-v1-activation']) {
    const restricted = CANDIDATES[restrictedId];
    assert.throws(
      () => deriveNormalReleasePlan({
        commit,
        readGit: mockGit(
          `A\0${restricted.path}\0A\0releases/routine-test.json\0`,
          { [`${commit}:releases/routine-test.json`]: JSON.stringify({}) }
        ),
      }),
      /NORMAL_RELEASE_RESTRICTED_CANDIDATE/
    );
  }

  // 4. Simple forward migration via releases/routine-test.json defaults to Production
  const simplePath = 'supabase/forward-migrations/simple-feature/20261207000000_simple_feature.sql';
  const simpleBytes = 'create table public.simple_feature(id int);\n';
  const baseline = [{ version: '20261206120000', name: 'batch_photo_edits', statementsSha256: 'c'.repeat(64) }];
  const simplePlan = deriveNormalReleasePlan({
    commit,
    readGit: mockGit(
      `A\0${simplePath}\0A\0releases/routine-test.json\0`,
      {
        [`${commit}:releases/routine-test.json`]: JSON.stringify({
          backendOnly: true,
          migration: simplePath,
          baselineSha256: hash(JSON.stringify(baseline)),
          newRelation: 'public.simple_feature',
        }),
        [`${commit}:${simplePath}`]: simpleBytes,
      }
    ),
  });
  assert.equal(simplePlan.kind, 'routine');
  assert.equal(simplePlan.scope, 'production');
  assert.equal(simplePlan.autoPromote, true);
  assert.equal(simplePlan.coordinatedWeb, false);

  // 5. Non-migration change returns null (clean no-op)
  assert.equal(deriveNormalReleasePlan({ commit, readGit: mockGit('M\0README.md\0') }), null);

  // A registered release must not silently leave another forward migration unapplied.
  assert.throws(
    () => deriveNormalReleasePlan({ commit, readGit: mockGit(
      `A\0${fs15.path}\0A\0supabase/forward-migrations/another-feature/20261207120000_another.sql\0A\0releases/routine-test.json\0`,
      { [`${commit}:releases/routine-test.json`]: JSON.stringify({ webStaging: pin }) }
    ) }),
    /NORMAL_RELEASE_UNPLANNED_MIGRATION/
  );

  // 6. Ambiguous commit with multiple registered candidates fails closed
  const other = CANDIDATES['backend-cleanup-v1'];
  assert.throws(
    () => deriveNormalReleasePlan({ commit, readGit: mockGit(`A\0${fs15.path}\0A\0${other.path}\0`) }),
    /NORMAL_RELEASE_AMBIGUOUS_CANDIDATE/
  );
});

test('coordinated Web staging wait requires exact reviewed pin, rejects unrelated merges, and enforces Test-before-Web ordering', async () => {
  const pin = { base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) };
  const webSha = 'd'.repeat(40);
  const testReceipt = { timestamp: '2026-12-07T00:10:00Z' };
  const makeFetcher = (over = {}) => {
    let polls = 0;
    return async url => {
      if (url.endsWith('/git/ref/heads/staging')) {
        polls++;
        const sha = over.waitThenMerge && polls === 1 ? pin.base : webSha;
        return { ok: true, json: async () => ({ object: { sha } }) };
      }
      if (url.includes('/git/commits/')) {
        return {
          ok: true,
          json: async () => ({
            sha: webSha,
            tree: { sha: over.tree ?? pin.tree },
            parents: [{ sha: pin.base }, { sha: over.head ?? pin.head }],
          }),
        };
      }
      if (url.includes('/actions/workflows/ci.yml/runs?')) {
        return {
          ok: true,
          json: async () => ({
            workflow_runs: [{
              id: 501, workflow_id: 22, run_attempt: 1, head_sha: webSha, head_branch: 'staging',
              head_repository: { full_name: 'vivek2310sharma/FairSwap-Web' },
              event: 'push', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success',
              ...over.ciRun,
            }],
          }),
        };
      }
      if (url.endsWith('/actions/runs/501')) {
        return {
          ok: true,
          json: async () => ({
            id: 501, run_attempt: 1, workflow_id: 22, repository: { full_name: 'vivek2310sharma/FairSwap-Web' },
            path: '.github/workflows/ci.yml', head_sha: webSha, event: 'push', status: 'completed', conclusion: 'success',
          }),
        };
      }
      if (url.includes('/attempts/1/jobs?')) {
        return {
          ok: true,
          json: async () => ({
            total_count: 1,
            jobs: [{ name: 'web-ci-success', run_id: 501, status: 'completed', conclusion: 'success' }],
          }),
        };
      }
      if (url.includes('/deployments?sha=')) {
        return {
          ok: true,
          json: async () => ([{ id: 701, sha: webSha, environment: 'Preview', created_at: '2026-12-07T00:11:00Z', ...over.deployment }]),
        };
      }
      if (url.includes('/deployments/701/statuses?')) {
        return { ok: true, json: async () => ([{ state: over.deployState ?? 'success' }]) };
      }
      throw new Error(`unexpected web url: ${url}`);
    };
  };

  // Unpinned call fails closed
  await assert.rejects(
    inspectCoordinatedWebStaging({ testReceipt, token: 'tok' }, makeFetcher()),
    /COORDINATED_WEB_PIN_REQUIRED/
  );
  await assert.rejects(
    waitForCoordinatedWebStaging({ testReceipt, token: 'tok' }, makeFetcher(), { attempts: 1, sleep: async () => {} }),
    /COORDINATED_WEB_PIN_REQUIRED/
  );

  // Unmerged staging (at pin.base) waits, then succeeds once exact reviewed merge + CI + deployment complete
  const waited = await waitForCoordinatedWebStaging(
    { pin, testReceipt, token: 'tok' },
    makeFetcher({ waitThenMerge: true }),
    { attempts: 2, sleep: async () => {} }
  );
  assert.deepEqual(waited, { webStagingSha: webSha, stagingDeploymentId: 701, stagingCiRunId: 501 });

  // Unrelated staging merge (wrong tree/head) fails closed
  await assert.rejects(
    inspectCoordinatedWebStaging({ pin, testReceipt, token: 'tok' }, makeFetcher({ tree: '9'.repeat(40) })),
    /ROUTINE_WEB_STAGING_SOURCE_MISMATCH/
  );
  await assert.rejects(
    inspectCoordinatedWebStaging({ pin, testReceipt, token: 'tok' }, makeFetcher({ ciRun: { conclusion: 'failure' } })),
    /ROUTINE_WEB_STAGING_CI_FAILED/
  );
  await assert.rejects(
    inspectCoordinatedWebStaging({ pin, testReceipt, token: 'tok' }, makeFetcher({ deployState: 'failure' })),
    /ROUTINE_WEB_STAGING_DEPLOYMENT_FAILED/
  );
  await assert.rejects(
    inspectCoordinatedWebStaging({ pin, testReceipt, token: 'tok' }, makeFetcher({ deployment: { created_at: '2026-12-07T00:01:00Z' } })),
    /ROUTINE_WEB_STAGING_BEFORE_TEST/
  );
});

test('FS-15 same-run Test evidence authenticates ongoing coordinated workflow_run without weakening historical checks', async () => {
  const id = 'batch-photo-edits';
  const candidate = verifyCandidateSha(id).candidate;
  const commit = 'c'.repeat(40);
  const webSha = 'd'.repeat(40);
  const runId = '777';
  const attempt = '1';
  const ledgerDigest = 'e'.repeat(64);
  const prereqDigest = 'f'.repeat(64);

  const testDir = mkdtempSync(join(tmpdir(), 'fs15-same-run-test-'));
  const prodDir = mkdtempSync(join(tmpdir(), 'fs15-same-run-prod-'));
  const baseEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'vivek2310sharma/FairSwap-Backend',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'vivek2310sharma/FairSwap-Backend/.github/workflows/reusable-supabase-release.yml@refs/heads/main',
    GITHUB_ACTOR: 'vivek2310sharma',
    GITHUB_TRIGGERING_ACTOR: 'vivek2310sharma',
    GITHUB_SHA: commit,
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_TOKEN: 'tok',
    WEB_EVIDENCE_TOKEN: 'web-tok',
    APPROVED_SHA: commit,
    EXPECTED_SHA: candidate.sha256,
    TARGET: 'test',
    SUPABASE_ACCESS_TOKEN: 'sb-tok',
    CHAT_DATABASE_PASSWORD: 'pw',
    CHAT_DB_POOLER_HOST: 'aws-0-ap-south-1.pooler.supabase.com',
    CHAT_DB_SSL_ROOT_CERT_PEM: rootCertificates.find(p => {
      const c = new X509Certificate(p);
      return c.ca && Date.parse(c.validFrom) <= Date.now() && Date.parse(c.validTo) > Date.now();
    }),
  };

  let installed = false;
  let pushes = 0;
  const runner = (cmd, args, _env, input) => {
    if (cmd === 'supabase' && args[0] === '--version') return '2.117.0';
    if (cmd === 'supabase' && args[0] === 'init') return '';
    if (cmd === 'supabase' && args[0] === 'link') {
      const workdir = args[args.indexOf('--workdir') + 1];
      const ref = args[args.indexOf('--project-ref') + 1];
      mkdirSync(join(workdir, 'supabase', '.temp'), { recursive: true });
      writeFileSync(join(workdir, 'supabase', '.temp', 'project-ref'), ref);
      return '';
    }
    if (cmd === 'supabase' && args[0] === 'migration' && args[1] === 'fetch') {
      const workdir = args[args.indexOf('--workdir') + 1];
      const migDir = join(workdir, 'supabase', 'migrations');
      mkdirSync(migDir, { recursive: true });
      for (let i = 0; i < 50; i++) {
        writeFileSync(join(migDir, `202610010000${String(i).padStart(2, '0')}_base_${i}.sql`), '-- base\n');
      }
      writeFileSync(join(migDir, '20261204211000_renewable_upload_session_budget.sql'), '-- prereq\n');
      if (installed) writeFileSync(join(migDir, candidate.filename), '-- installed\n');
      return '';
    }
    if (cmd === 'supabase' && args[0] === 'migration' && args[1] === 'list') {
      const rows = installed
        ? ['20261204211000 | 20261204211000 | t', `${candidate.version} | ${candidate.version} | t`]
        : ['20261204211000 | 20261204211000 | t'];
      return ['Local | Remote | Time (UTC)', ...rows].join('\n');
    }
    if (cmd === 'supabase' && args[0] === 'db' && args[1] === 'push' && args.includes('--dry-run')) {
      return `Would push these migrations:\n  • ${candidate.filename}\n`;
    }
    if (cmd === 'supabase' && args[0] === 'db' && args[1] === 'push') {
      pushes++;
      installed = true;
      return '';
    }
    if (cmd === 'psql') {
      const sqlText = input ?? args.join(' ');
      if (sqlText.includes('supabase_migrations.schema_migrations')) {
        const rows = [
          { version: '20261204211000', name: 'renewable_upload_session_budget', statementCount: 1, hasStatements: true, statementsSha256: prereqDigest },
        ];
        if (installed) {
          rows.push({ version: candidate.version, name: 'batch_photo_edits', statementCount: 1, hasStatements: true, statementsSha256: ledgerDigest });
        }
        return JSON.stringify(rows);
      }
      return JSON.stringify({ authenticated_rpc_only: true, private_tables: true, v1_moderation_triggers_active: true, moderation_v2_retired: true });
    }
    throw new Error(`unexpected cmd: ${cmd} ${args.join(' ')}`);
  };

  try {
    // 1. Run FairSwapTest
    const testReceipt = await releaseReusable({
      environment: 'FairSwapTest',
      candidateId: id,
      context: baseEnv,
      runner,
      receiptDir: testDir,
    });
    const receiptBytes = readFileSync(join(testDir, `${id}-fairswaptest.json`));
    assert.equal(verifyCatalogueTestReceiptForWorkflow(id, receiptBytes, baseEnv), ledgerDigest);

    // 2. Build same-run ongoing workflow_run fetcher (status: 'in_progress', test+verify_test completed)
    const zip = makeZip({
      [`${id}-fairswaptest.json`]: receiptBytes,
      SHA256SUMS_fairswaptest: `${hash(receiptBytes)}  ${id}-fairswaptest.json\n`,
    });
    const artUrl = `https://api.github.com/repos/vivek2310sharma/FairSwap-Backend/actions/artifacts/99/zip`;
    const makeSameRunFetcher = (over = {}) => async url => {
      if (url === artUrl) return { ok: true, status: 200, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length) };
      if (url.endsWith(`/actions/runs/${runId}`)) {
        return {
          ok: true, status: 200,
          json: async () => ({
            id: Number(runId), workflow_id: 404601811, run_attempt: 1,
            event: 'workflow_run', status: 'in_progress', conclusion: null,
            head_branch: 'main', head_sha: commit,
            path: '.github/workflows/reusable-supabase-release.yml',
            head_repository: { full_name: 'vivek2310sharma/FairSwap-Backend' },
            actor: { login: 'vivek2310sharma' }, triggering_actor: { login: 'vivek2310sharma' },
            ...over.run,
          }),
        };
      }
      if (url.endsWith(`/attempts/1/jobs?per_page=100`)) {
        return {
          ok: true, status: 200,
          json: async () => ({
            jobs: over.jobs ?? [
              { name: 'test', run_id: Number(runId), status: 'completed', conclusion: 'success' },
              { name: 'verify_test', run_id: Number(runId), status: 'completed', conclusion: 'success' },
            ],
          }),
        };
      }
      if (url.endsWith(`/actions/runs/${runId}/artifacts?per_page=100`)) {
        return {
          ok: true, status: 200,
          json: async () => ({
            artifacts: [{
              id: 99, name: `reusable-test-${id}-${runId}-1`, expired: false,
              workflow_run: { id: Number(runId), head_sha: commit },
              archive_download_url: artUrl, digest: `sha256:${hash(zip)}`,
            }],
          }),
        };
      }
      if (url.includes('/repos/vivek2310sharma/FairSwap-Web/deployments?sha=')) {
        return { ok: true, status: 200, json: async () => ([{ id: 801, sha: webSha, environment: 'Preview', created_at: new Date(Date.parse(testReceipt.timestamp) + 5000).toISOString() }]) };
      }
      if (url.includes('/repos/vivek2310sharma/FairSwap-Web/deployments/801/statuses?')) {
        return { ok: true, status: 200, json: async () => ([{ state: 'success' }]) };
      }
      if (url.includes('/repos/vivek2310sharma/FairSwap-Web/actions/runs?')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            workflow_runs: [{
              id: 802, head_sha: webSha, head_branch: 'staging',
              head_repository: { full_name: 'vivek2310sharma/FairSwap-Web' },
              path: '.github/workflows/ci.yml', event: 'push', status: 'completed', conclusion: 'success',
            }],
          }),
        };
      }
      throw new Error(`unexpected same-run url: ${url}`);
    };

    // 3. Historical run (different runId) with in_progress MUST still fail
    await assert.rejects(
      requireStageEvidence(
        [{ key: 'test_catalogue_run_id', runId, candidateId: id, environment: 'test' }],
        { ...baseEnv, GITHUB_RUN_ID: '888' },
        makeSameRunFetcher()
      ),
      /EVIDENCE_RUN_NOT_VERIFIED/
    );

    // 4. Same-run with failed/incomplete test job or missing verify_test job MUST fail
    await assert.rejects(
      requireStageEvidence(
        [{ key: 'test_catalogue_run_id', runId, candidateId: id, environment: 'test' }],
        baseEnv,
        makeSameRunFetcher({ jobs: [{ name: 'test', run_id: Number(runId), status: 'completed', conclusion: 'failure' }] })
      ),
      /EVIDENCE_RUN_NOT_VERIFIED/
    );
    await assert.rejects(
      requireStageEvidence(
        [{ key: 'test_catalogue_run_id', runId, candidateId: id, environment: 'test' }],
        baseEnv,
        makeSameRunFetcher({ jobs: [{ name: 'test', run_id: Number(runId), status: 'completed', conclusion: 'success' }] })
      ),
      /EVIDENCE_RUN_NOT_VERIFIED/
    );
    await assert.rejects(
      requireStageEvidence(
        [{ key: 'test_catalogue_run_id', runId, candidateId: id, environment: 'test' }],
        { ...baseEnv, GITHUB_RUN_ATTEMPT: '' },
        makeSameRunFetcher()
      ),
      /EVIDENCE_RUN_NOT_VERIFIED/
    );

    // 5. Same-run Production succeeds and retry returns ALREADY_APPLIED_VERIFIED
    installed = false;
    const prodContext = { ...baseEnv, TEST_CATALOGUE_RUN_ID: runId, WEB_STAGING_SHA: webSha };
    const prodReceipt = await releaseReusable({
      environment: 'FairSwapProd',
      candidateId: id,
      context: prodContext,
      runner,
      receiptDir: prodDir,
      fetcher: makeSameRunFetcher(),
    });
    assert.equal(prodReceipt.status, 'APPLIED_CLI_LEDGER_POSTFLIGHT_VERIFIED');
    assert.equal(prodReceipt.webStagingSha, webSha);
    assert.equal(pushes, 2);

    const retryReceipt = await releaseReusable({
      environment: 'FairSwapProd',
      candidateId: id,
      context: prodContext,
      runner,
      receiptDir: prodDir,
      fetcher: makeSameRunFetcher(),
    });
    assert.equal(retryReceipt.status, 'ALREADY_APPLIED_VERIFIED');
    assert.equal(pushes, 2);
  } finally {
    rmSync(testDir, { recursive: true, force: true });
    rmSync(prodDir, { recursive: true, force: true });
  }
});

test('normal release guards reject stale main and invalid workflow_run context, and workflow isolates environments', async () => {
  const commit = 'a'.repeat(40);
  const env = {
    GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_REPOSITORY: 'vivek2310sharma/FairSwap-Backend',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'vivek2310sharma/FairSwap-Backend/.github/workflows/reusable-supabase-release.yml@refs/heads/main',
    GITHUB_ACTOR: 'vivek2310sharma',
    GITHUB_TRIGGERING_ACTOR: 'vivek2310sharma',
    GITHUB_SHA: commit,
    GITHUB_TOKEN: 'tok',
  };
  await assert.rejects(
    requireCurrentMain(env, async () => ({ ok: true, json: async () => ({ object: { sha: 'b'.repeat(40) } }) })),
    /NORMAL_RELEASE_STALE_MAIN/
  );
  await assert.rejects(
    verifyNormalWorkflowRunContext(env, {
      event: 'push', head_branch: 'main', conclusion: 'failure',
      path: '.github/workflows/backend-ci.yml',
      head_repository: { full_name: env.GITHUB_REPOSITORY },
      head_sha: commit, actor: { login: 'vivek2310sharma' }, triggering_actor: { login: 'vivek2310sharma' },
    }),
    /NORMAL_RELEASE_WORKFLOW_CONTEXT_INVALID/
  );

  await assert.rejects(
    requireReviewedMainMerge(env, async () => ({ ok: true, json: async () => ([]) })),
    /NORMAL_RELEASE_REVIEWED_MERGE_REQUIRED/
  );

  const yaml = readFileSync('.github/workflows/reusable-supabase-release.yml', 'utf8');
  assert.ok(yaml.includes("needs.verify.outputs.has_release == 'true' && needs.verify.outputs.auto_promote == 'true' && needs.test.result == 'success' && needs.verify_test.result == 'success'"));
  assert.ok(yaml.includes('waitForCoordinatedWebStaging'));
  assert.ok(yaml.includes('verifyCatalogueTestReceiptForWorkflow'));
  assert.ok(yaml.includes('Verify current main before Test database writes'));
  assert.ok(yaml.includes('Verify current main before Production database writes'));
  assert.ok(yaml.includes('WEB_STAGING_PIN: ${{ needs.verify.outputs.web_staging_pin }}'));
  // The consolidated jobs perform the same private-repository PR read as the routine jobs.
  const jobs = yaml.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/);
  for (const id of ['verify', 'test', 'production']) {
    const job = jobs.find(block => block.startsWith(`  ${id}:\n`));
    assert.ok(job, `missing job ${id}`);
    assert.match(job, /^    permissions:\n      actions: read\n      contents: read\n      pull-requests: read$/m);
  }
  // Workflow-level concurrency is moved to writer jobs so unrelated CI runs never displace pending releases.
  assert.doesNotMatch(yaml.split('\njobs:\n')[0], /\nconcurrency:/);
  assert.equal((yaml.match(/group: backend-reusable-supabase-release/g) ?? []).length, 4);
});

test('future complex candidate without hardcoded feature name enforces derived Web staging pin in workflow and Production executor', async () => {
  const id = 'backend-cleanup-v1';
  const candidate = verifyCandidateSha(id).candidate;
  const commit = 'a'.repeat(40);
  const pin = { base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) };
  const webSha = 'd'.repeat(40);
  const testReceipt = {
    environment: 'FairSwapTest',
    projectRef: 'wpppxlnbzqynvhpeuavd',
    candidateId: id,
    reviewedCommit: commit,
    releaseWorkflowRun: '901',
    releaseWorkflowAttempt: '1',
    postflightVerified: true,
    timestamp: '2026-12-07T00:10:00Z',
  };

  // verifyWorkflowWeb rejects missing pin or missing WEB_STAGING_SHA when REQUIRES_WEB_STAGING === 'true'
  await assert.rejects(
    verifyWorkflowWeb({
      CANDIDATE: id, TARGET: 'test', GITHUB_EVENT_NAME: 'workflow_run',
      REQUIRES_WEB_STAGING: 'true', WEB_STAGING_PIN: '', WEB_STAGING_SHA: webSha,
    }),
    /COORDINATED_WEB_PIN_REQUIRED/
  );
  await assert.rejects(
    verifyWorkflowWeb({
      CANDIDATE: id, TARGET: 'test', GITHUB_EVENT_NAME: 'workflow_run',
      REQUIRES_WEB_STAGING: 'true', WEB_STAGING_PIN: JSON.stringify(pin), WEB_STAGING_SHA: '',
    }),
    /WEB_STAGING_DEPLOYMENT_NOT_READY/
  );
  await verifyWorkflowWeb({
    CANDIDATE: id, TARGET: 'test', GITHUB_EVENT_NAME: 'workflow_run',
    REQUIRES_WEB_STAGING: 'true', WEB_STAGING_PIN: JSON.stringify(pin), WEB_STAGING_SHA: webSha,
  });

  const validRootPem = rootCertificates.find(p => {
    const c = new X509Certificate(p);
    return c.ca && Date.parse(c.validFrom) <= Date.now() && Date.parse(c.validTo) > Date.now();
  });
  const prodContext = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'vivek2310sharma/FairSwap-Backend',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: 'vivek2310sharma/FairSwap-Backend/.github/workflows/reusable-supabase-release.yml@refs/heads/main',
    GITHUB_ACTOR: 'vivek2310sharma',
    GITHUB_TRIGGERING_ACTOR: 'vivek2310sharma',
    GITHUB_SHA: commit,
    GITHUB_RUN_ID: '901',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_TOKEN: 'tok',
    WEB_EVIDENCE_TOKEN: 'web-tok',
    APPROVED_SHA: commit,
    EXPECTED_SHA: candidate.sha256,
    TARGET: 'test',
    SQL_PROMOTION_TEST_LEDGER_SHA: candidate.statementsSha256,
    REQUIRES_WEB_STAGING: 'true',
    WEB_STAGING_PIN: JSON.stringify(pin),
    WEB_STAGING_SHA: webSha,
    TEST_RECEIPT_JSON: JSON.stringify(testReceipt),
    SUPABASE_ACCESS_TOKEN: 'sb-tok',
    CHAT_DATABASE_PASSWORD: 'pw',
    CHAT_DB_POOLER_HOST: 'aws-0-ap-south-1.pooler.supabase.com',
    CHAT_DB_SSL_ROOT_CERT_PEM: validRootPem,
  };

  // Mismatched Web staging commit fails before any CLI/DB runner executes
  let toolsCalled = 0;
  await assert.rejects(
    releaseReusable({
      environment: 'FairSwapProd',
      candidateId: id,
      context: prodContext,
      runner: () => { toolsCalled++; },
      fetcher: async url => {
        if (url.endsWith('/git/ref/heads/staging')) return { ok: true, json: async () => ({ object: { sha: webSha } }) };
        if (url.includes('/git/commits/')) return { ok: true, json: async () => ({ sha: webSha, tree: { sha: '9'.repeat(40) }, parents: [{ sha: pin.base }, { sha: pin.head }] }) };
        throw new Error(`unexpected url: ${url}`);
      },
    }),
    /ROUTINE_WEB_STAGING_SOURCE_MISMATCH/
  );
  assert.equal(toolsCalled, 0);

  // Valid coordinated Web staging evidence allows Production execution and records it in the receipt
  const prodDir = mkdtempSync(join(tmpdir(), 'future-complex-prod-'));
  let installed = false;
  try {
    const prodReceipt = await releaseReusable({
      environment: 'FairSwapProd',
      candidateId: id,
      context: prodContext,
      receiptDir: prodDir,
      runner: (cmd, args, _env, input) => {
        if (cmd === 'supabase' && args[0] === '--version') return '2.117.0';
        if (cmd === 'supabase' && args[0] === 'init') return '';
        if (cmd === 'supabase' && args[0] === 'link') {
          const workdir = args[args.indexOf('--workdir') + 1];
          const ref = args[args.indexOf('--project-ref') + 1];
          mkdirSync(join(workdir, 'supabase', '.temp'), { recursive: true });
          writeFileSync(join(workdir, 'supabase', '.temp', 'project-ref'), ref);
          return '';
        }
        if (cmd === 'supabase' && args[0] === 'migration' && args[1] === 'fetch') {
          const workdir = args[args.indexOf('--workdir') + 1];
          const migDir = join(workdir, 'supabase', 'migrations');
          mkdirSync(migDir, { recursive: true });
          for (let i = 0; i < 50; i++) writeFileSync(join(migDir, `202610010000${String(i).padStart(2, '0')}_b.sql`), '-- b\n');
          return '';
        }
        if (cmd === 'supabase' && args[0] === 'migration' && args[1] === 'list') {
          const rows = [
            ...candidate.requiredLedgerVersions.map(v => `${v} | ${v} | t`),
            ...(installed ? [`${candidate.version} | ${candidate.version} | t`] : []),
          ];
          return ['Local | Remote | Time (UTC)', ...rows].join('\n');
        }
        if (cmd === 'supabase' && args[0] === 'db' && args[1] === 'push' && args.includes('--dry-run')) {
          return `Would push these migrations:\n  • ${candidate.filename}\n`;
        }
        if (cmd === 'supabase' && args[0] === 'db' && args[1] === 'push') {
          installed = true;
          return '';
        }
        if (cmd === 'psql') {
          const sqlText = input ?? args.join(' ');
          if (sqlText.includes('current_database()')) return 'postgres|postgres';
          if (sqlText.includes('supabase_migrations.schema_migrations')) {
            const rows = [
              ...candidate.requiredLedgerVersions.map(v => {
                const prereq = Object.values(CANDIDATES).find(e => e.version === v);
                return {
                  version: v, name: prereq.filename.slice(15, -4), statementCount: 1, hasStatements: true,
                  statementsSha256: 'e'.repeat(64),
                };
              }),
              ...(installed ? [{ version: candidate.version, name: candidate.filename.slice(15, -4), statementCount: 1, hasStatements: true, statementsSha256: candidate.statementsSha256 }] : []),
            ];
            return JSON.stringify(rows);
          }
          return 'true';
        }
        throw new Error(`unexpected cmd: ${cmd} ${args.join(' ')}`);
      },
      fetcher: async url => {
        if (url.endsWith('/git/ref/heads/staging')) return { ok: true, json: async () => ({ object: { sha: webSha } }) };
        if (url.includes('/git/commits/')) return { ok: true, json: async () => ({ sha: webSha, tree: { sha: pin.tree }, parents: [{ sha: pin.base }, { sha: pin.head }] }) };
        if (url.includes('/actions/workflows/ci.yml/runs?')) return { ok: true, json: async () => ({ workflow_runs: [{ id: 501, workflow_id: 22, run_attempt: 1, head_sha: webSha, head_branch: 'staging', head_repository: { full_name: 'vivek2310sharma/FairSwap-Web' }, event: 'push', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }] }) };
        if (url.endsWith('/actions/runs/501')) return { ok: true, json: async () => ({ id: 501, run_attempt: 1, workflow_id: 22, repository: { full_name: 'vivek2310sharma/FairSwap-Web' }, path: '.github/workflows/ci.yml', head_sha: webSha, event: 'push', status: 'completed', conclusion: 'success' }) };
        if (url.includes('/attempts/1/jobs?')) return { ok: true, json: async () => ({ total_count: 1, jobs: [{ name: 'web-ci-success', run_id: 501, status: 'completed', conclusion: 'success' }] }) };
        if (url.includes('/deployments?sha=')) return { ok: true, json: async () => ([{ id: 701, sha: webSha, environment: 'Preview', created_at: '2026-12-07T00:11:00Z' }]) };
        if (url.includes('/deployments/701/statuses?')) return { ok: true, json: async () => ([{ state: 'success' }]) };
        throw new Error(`unexpected url: ${url}`);
      },
    });
    assert.equal(prodReceipt.status, 'APPLIED_CLI_LEDGER_POSTFLIGHT_VERIFIED');
    assert.equal(prodReceipt.webStagingSha, webSha);
    assert.deepEqual(prodReceipt.webStagingEvidence, { stagingDeploymentId: 701, stagingCiRunId: 501 });
  } finally {
    rmSync(prodDir, { recursive: true, force: true });
  }
});
