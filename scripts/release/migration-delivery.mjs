import { createHash } from 'node:crypto';
import { deploymentReady } from './accessories-v1-release.mjs';
import { PROJECT_REFS } from './reusable-candidates.mjs';
import { FS01, FS01_POSTFLIGHT, FS01_BUDGET, FS01_BUDGET_POSTFLIGHT } from './fs01-delivery.mjs';
import { parsePendingDryRun } from './reusable-supabase-release.mjs';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');

function requireProof(condition, reason) {
  if (!condition) throw new Error(reason);
}

// Run and artifact identity must first be authenticated by the coordinator. This
// checks reuse eligibility only and grants no release or GitHub permissions.
export function equivalentCi(expected, evidence) {
  return ['Web', 'Backend'].includes(expected.repository) &&
    ['main', 'staging'].includes(expected.branch) &&
    Number.isSafeInteger(expected.workflowId) && expected.workflowId > 0 &&
    oid(expected.base) && oid(expected.tree) && digest(expected.inputs) &&
    evidence?.event === 'pull_request' && evidence.conclusion === 'success' &&
    evidence.aggregate === 'success' && evidence.coverage === 'full' &&
    ['repository', 'branch', 'workflowId', 'base', 'tree', 'inputs']
      .every(key => evidence[key] === expected[key]);
}

// Each receipt comes from the same authorized delivery run. Environment-specific
// app builds can share source but must produce distinct deployment identities.
export function nextDeliveryStep(approval, receipts) {
  const { runId, scope, web, backend, migration } = approval;
  requireProof(typeof runId === 'string' && /^[1-9][0-9]*$/.test(runId) &&
    ['staging-only', 'production'].includes(scope) &&
    (web || backend) && (!web || (oid(web.staging) && (scope === 'staging-only' || oid(web.production)))) &&
    (!backend || oid(backend)) && (!migration || (backend && digest(migration))) &&
    (approval.postflightScope === undefined ||
      (migration === FS01.sha256 && approval.postflightScope === FS01.id) ||
      (migration === FS01_BUDGET.sha256 && approval.postflightScope === FS01_BUDGET.id)),
  'DELIVERY_APPROVAL_INVALID');

  const stages = [];
  if (backend) stages.push({ name: 'backend-ci', commit: backend });
  if (web) stages.push({ name: 'web-staging-ci', commit: web.staging });
  if (web && scope === 'production') {
    stages.push({ name: 'web-production-ci', commit: web.production });
  }
  for (const [environment, commit] of [
    ['FairSwapTest', web?.staging], ['FairSwapProd', web?.production],
  ]) {
    if (environment === 'FairSwapProd' && scope === 'staging-only') break;
    if (migration) stages.push({
      name: 'migration', environment, commit: backend, migration, project: PROJECT_REFS[environment],
      ...(migration === FS01.sha256 ? { postflightScope: FS01.id } : {}),
      ...(migration === FS01_BUDGET.sha256 ? { postflightScope: FS01_BUDGET.id } : {}),
    });
    if (web) stages.push({ name: 'web-deploy', environment, commit });
    stages.push({ name: 'verify', environment, commit: commit ?? backend });
  }

  requireProof(Array.isArray(receipts) && receipts.length <= stages.length, 'DELIVERY_RECEIPTS_INVALID');
  const deployments = new Set();
  for (const [i, receipt] of receipts.entries()) {
    const expected = stages[i];
    requireProof(receipt?.runId === runId && receipt.status === 'success' &&
      Object.entries(expected).every(([key, value]) => receipt[key] === value),
    'DELIVERY_RECEIPT_MISMATCH');
    if (expected.postflightScope === FS01.id || expected.postflightScope === FS01_BUDGET.id) {
      const expectedStatements = expected.postflightScope === FS01_BUDGET.id ? FS01_BUDGET.statementsSha256 : FS01.statementsSha256;
      requireProof(receipt.postflightVerified === true && receipt.statementsSha256 === expectedStatements &&
        (expected.environment !== 'FairSwapProd' || receipt.statementsSha256 ===
          receipts.find(previous => previous.name === 'migration' && previous.environment === 'FairSwapTest')?.statementsSha256),
      'DELIVERY_MIGRATION_POSTFLIGHT_MISMATCH');
    }
    if (expected.name === 'web-deploy') {
      requireProof(typeof receipt.deploymentId === 'string' && receipt.deploymentId !== '' &&
        !deployments.has(receipt.deploymentId), 'DELIVERY_DEPLOYMENT_REUSED');
      deployments.add(receipt.deploymentId);
    }
    if (expected.name === 'verify' && web) {
      requireProof(receipt.deploymentId === receipts[i - 1].deploymentId, 'DELIVERY_VERIFIED_WRONG_DEPLOYMENT');
    }
  }
  return stages[receipts.length] ?? null;
}

export function exactLedger(expected, observed) {
  return Array.isArray(observed) && expected.length === observed.length &&
    expected.every((row, i) => row.version === observed[i]?.version &&
      row.name === observed[i]?.name && row.statementsSha256 === observed[i]?.statementsSha256);
}

// readGit runs in the isolated checkout after the caller verifies exact base and
// candidate SHA against the trusted run. Unsupported packages stay on the
// protected release workflow.
export function deriveForwardMigration({ base, commit, readGit }) {
  requireProof(oid(base) && oid(commit) && base !== commit, 'MIGRATION_GIT_BOUNDARY_INVALID');
  readGit(['merge-base', '--is-ancestor', base, commit]);
  const changes = readGit(['diff', '--no-renames', '--name-status', '-z', base, commit, '--',
    'supabase', 'releases', 'docs/extraction', '.github', 'scripts/release', FS01.companion]);
  if (changes.length === 0) return null;
  const { path, ...candidate } = selectForwardSource({ base, commit, changes, readGit });
  return candidate.postflightScope ? { path, ...candidate } : candidate;
}

export function selectForwardSource({ base, commit, changes, readGit, intent }) {
  const fields = changes.toString('utf8').split('\0');
  requireProof(fields.pop() === '' && fields.length % 2 === 0, 'MIGRATION_PACKAGE_REQUIRES_PROTECTED_PATH');
  const files = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    requireProof(!files.has(fields[i + 1]), 'MIGRATION_PACKAGE_REQUIRES_PROTECTED_PATH');
    files.set(fields[i + 1], fields[i]);
  }
  const sources = [...files.keys()].filter(path => path === FS01.path || path === FS01_BUDGET.path ||
    /^supabase\/forward-migrations\/[a-z0-9-]+\/\d{14}_[A-Za-z0-9_-]+\.sql$/.test(path));
  // The protected tooling can land together with FS-01. A later owner-reviewed
  // Test-only intent may authorize that exact, already-reviewed source tree.
  const routineIntent = 'releases/routine-test.json';
  let existingFs01 = null;
  if (sources.length === 0 && files.size === 1 && files.has(routineIntent)) {
    const approval = JSON.parse(readGit(['show', `${commit}:${routineIntent}`]).toString('utf8'));
    if (oid(base) && approval.sourceCommit === base && approval.scope === 'staging-only') {
      if (approval.migration === FS01.path && approval.newRelation === FS01.relation) existingFs01 = FS01;
      else if (approval.migration === FS01_BUDGET.path && approval.newRelation === FS01_BUDGET.relation) existingFs01 = FS01_BUDGET;
    }
  }
  const path = existingFs01 ? existingFs01.path : sources[0];
  const fs01Meta = path === FS01.path ? FS01 : path === FS01_BUDGET.path ? FS01_BUDGET : null;
  const fs01Postflight = path === FS01_BUDGET.path ? FS01_BUDGET_POSTFLIGHT : FS01_POSTFLIGHT;
  const allowed = new Set([path, ...(intent ? [intent] : []),
    ...(fs01Meta ? [fs01Postflight, fs01Meta.companion, 'releases/routine-test.json'] : [])]);
  requireProof((existingFs01 !== null || (sources.length === 1 && files.get(path) === 'A')) &&
    [...files].every(([file, status]) => allowed.has(file) && ['A', 'M'].includes(status)),
  'MIGRATION_PACKAGE_REQUIRES_PROTECTED_PATH');
  for (const file of new Set([...files.keys(), ...(fs01Meta ? [fs01Meta.path, fs01Postflight, fs01Meta.companion] : [])])) {
    const tree = readGit(['ls-tree', '-z', commit, '--', file]).toString('utf8');
    requireProof(/^100644 blob [a-f0-9]{40}\t/.test(tree) && tree.split('\t')[1] === file + '\0',
      'MIGRATION_TREE_ENTRY_INVALID');
  }
  const bytes = readGit(['show', `${commit}:${path}`]);
  if (existingFs01) requireProof(readGit(['show', `${base}:${path}`]).equals(bytes), 'MIGRATION_BYTES_MISMATCH');
  requireProof(Buffer.isBuffer(bytes) && bytes.length > 0, 'MIGRATION_BYTES_MISSING');
  const digest = sha256(bytes);
  requireProof(!fs01Meta || digest === fs01Meta.sha256, 'MIGRATION_BYTES_MISMATCH');
  return { path, filename: path.split('/').at(-1), bytes, sha256: digest,
    ...(fs01Meta ? { postflightScope: fs01Meta.id } : {}) };
}

// The caller reads the reviewed bytes from immutable Git and supplies the
// independently reconciled ledger for the specific project. A clean pending
// migration needs an exact CLI dry-run. A completed retry needs postflight.
export function planMigration({ environment, project, baseline, ledger, filename, bytes,
  approvedSha, statementsSha256, schemaState, dryRun }) {
  const match = /^(\d{14})_([A-Za-z0-9_-]+)\.sql$/.exec(filename);
  requireProof(Object.hasOwn(PROJECT_REFS, environment) && PROJECT_REFS[environment] === project,
    'MIGRATION_PROJECT_MISMATCH');
  requireProof(match && Buffer.isBuffer(bytes) && bytes.length > 0 &&
    digest(approvedSha) && sha256(bytes) === approvedSha && digest(statementsSha256),
  'MIGRATION_BYTES_MISMATCH');
  requireProof(Array.isArray(baseline) && baseline.length > 0 && baseline.every((row, i) =>
    typeof row?.version === 'string' && /^\d{14}$/.test(row.version) &&
    row.version < match[1] && (i === 0 || baseline[i - 1].version < row.version) &&
    typeof row.name === 'string' && row.name !== '' && digest(row.statementsSha256)),
  'MIGRATION_BASELINE_INVALID');

  const installed = [...baseline, { version: match[1], name: match[2], statementsSha256 }];
  if (exactLedger(installed, ledger)) {
    requireProof(schemaState === 'installed', 'MIGRATION_PARTIAL_STATE');
    return 'verify-installed';
  }
  requireProof(exactLedger(baseline, ledger), 'MIGRATION_LEDGER_MISMATCH');
  requireProof(schemaState === 'baseline', 'MIGRATION_PARTIAL_STATE');
  requireProof(dryRun?.exitCode === 0 && typeof dryRun.output === 'string', 'MIGRATION_DRY_RUN_FAILED');
  parsePendingDryRun(dryRun.output, filename);
  return 'apply-pending';
}

// Dependency-injected for parity testing before a trusted coordinator is enabled.
// The adapter supplies a serialized writer, an isolated and verified CLI project,
// a pinned CLI and authenticated observations of that same project.
export async function executePreparedMigration(candidate, { withWriter, observe, push, postflight }) {
  requireProof(Object.hasOwn(PROJECT_REFS, candidate.environment) &&
    PROJECT_REFS[candidate.environment] === candidate.project, 'MIGRATION_PROJECT_MISMATCH');
  return withWriter(candidate.project, async () => {
    const before = await observe();
    const plan = planMigration({ ...candidate, project: before.project,
      ledger: before.ledger, schemaState: before.schemaState, dryRun: before.dryRun });
    if (plan === 'apply-pending') {
      requireProof(await push() === 0, 'MIGRATION_APPLY_FAILED');
      const after = await observe();
      requireProof(planMigration({ ...candidate, project: after.project,
        ledger: after.ledger, schemaState: after.schemaState }) === 'verify-installed',
        'MIGRATION_POST_APPLY_LEDGER_MISMATCH');
    }
    requireProof(await postflight() === true, 'MIGRATION_POSTFLIGHT_FAILED');
    return plan;
  });
}

const ciWorkflows = {
  Web: { filename: 'ci.yml', gate: 'web-ci-success' },
  Backend: { filename: 'backend-ci.yml', gate: 'backend-ci-success' },
};

const fullCiJobs = {
  Backend: ['unit-integrity', 'database-pg15', 'forward-db-pg15', 'ratings-native-pg17',
    'ratings-hosted-readiness-pg17', 'chat-inbox-native-pg17'],
  Web: ['Web quality', 'Web unit and source contracts', 'Web build and browser journeys',
    'Web isolated browser fixtures (post-ad)', 'Web isolated browser fixtures (tablets)',
    'Web isolated browser fixtures (goods)', 'Supabase Local DB & Security Tests',
    'Isolated PostgreSQL 17 Release Rehearsal', 'Chat V2 Web isolated contracts (flag off)'],
};

// Get run and job data from GitHub, independently of any uploaded receipt. The
// caller supplies the approved workflow ID and reviewed source/input identities.
export async function retrieveCiRun({ repository, workflowId, runId, attempt, commit, event, token, fullCoverageBranch }, fetcher = fetch) {
  const workflow = ciWorkflows[repository];
  requireProof(Object.hasOwn(ciWorkflows, repository) && oid(commit) &&
    ['pull_request', 'push'].includes(event) &&
    [workflowId, runId, attempt].every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof token === 'string' && token.length > 0, 'CI_QUERY_INVALID');
  const repo = `vivek2310sharma/FairSwap-${repository}`;
  const base = `https://api.github.com/repos/${repo}/actions/runs/${runId}`;
  async function get(url) {
    const response = await fetcher(url, {
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
    });
    requireProof(response.ok, 'CI_LOOKUP_FAILED');
    return response.json();
  }
  const run = await get(base);
  requireProof(run.id === runId && run.run_attempt === attempt && run.workflow_id === workflowId &&
    run.repository?.full_name === repo && run.path === `.github/workflows/${workflow.filename}` &&
    run.head_sha === commit && run.event === event && run.status === 'completed' &&
    run.conclusion === 'success', 'CI_RUN_MISMATCH');
  const result = await get(`${base}/attempts/${attempt}/jobs?per_page=100`);
  requireProof(Array.isArray(result.jobs) && result.jobs.length === result.total_count &&
    result.jobs.filter(job => job.name === workflow.gate).length === 1 &&
    result.jobs.some(job => job.name === workflow.gate && job.run_id === runId &&
      job.status === 'completed' && job.conclusion === 'success'), 'CI_GATE_MISMATCH');
  if (fullCoverageBranch !== undefined) {
    const required = [...fullCiJobs[repository]];
    if (repository === 'Web' && fullCoverageBranch === 'main') {
      required.push('Lint, Typecheck, Regression, Build and Browser Checks');
    }
    requireProof(required.every(name => result.jobs.filter(job => job.name === name).length === 1 &&
      result.jobs.some(job => job.name === name && job.run_id === runId &&
        job.status === 'completed' && job.conclusion === 'success')), 'CI_FULL_COVERAGE_REQUIRED');
  }
  return run;
}

// The verified adapter owns immutable evidence lookup, deployments and durable
// per-run receipts. Each step is rechecked on resume before moving forward.
export async function coordinateDelivery(approval, adapter) {
  return adapter.withReleaseLock(approval, async () => {
    const receipts = [...await adapter.readReceipts(approval)];
    nextDeliveryStep(approval, receipts);
    for (const receipt of receipts) {
      requireProof(await adapter.verifyReceipt(approval, receipt) === true, 'DELIVERY_UNAUTHENTICATED_RECEIPT');
    }
    let stage;
    while ((stage = nextDeliveryStep(approval, receipts))) {
      if (stage.environment === 'FairSwapProd') {
        requireProof(await adapter.authorizeProduction(approval, receipts) === true, 'DELIVERY_PRODUCTION_UNAUTHORIZED');
      }
      const result = await adapter.execute(stage, approval, receipts.at(-1));
      const receipt = { ...result, runId: approval.runId };
      nextDeliveryStep(approval, [...receipts, receipt]);
      await adapter.recordReceipt(approval, receipt);
      receipts.push(receipt);
    }
    return receipts;
  });
}

// Binds the Vercel integration's deployment to the reviewed SHA, exact target
// and previously recorded ID. Project mapping and the targeted probe are
// supplied by the independently authorized adapter.
export async function verifyWebDelivery({ stage, deploymentId, target, token, probe }, fetcher = fetch) {
  requireProof(oid(stage.commit) && Number.isSafeInteger(deploymentId) && deploymentId > 0 &&
    Object.hasOwn(PROJECT_REFS, stage.environment) && target?.environment === stage.environment &&
    typeof target.vercelEnvironment === 'string' && target.vercelEnvironment !== '' &&
    (target.vercelEnvironment === 'Production') === (stage.environment === 'FairSwapProd') &&
    typeof token === 'string' && token.length > 0, 'WEB_DELIVERY_TARGET_INVALID');
  const deployment = await deploymentReady({
    repository: 'vivek2310sharma/FairSwap-Web',
    productionEnvironment: 'Production',
  }, token, (url, options) => fetcher(url, { ...options, redirect: 'error' }),
  stage.commit, stage.environment === 'FairSwapProd');
  requireProof(deployment?.id === deploymentId && deployment.environment === target.vercelEnvironment &&
    deployment.creator?.login === 'vercel[bot]', 'WEB_DEPLOYMENT_MISMATCH');
  requireProof(await probe({ deploymentId, commit: stage.commit, target }) === true, 'WEB_POSTFLIGHT_FAILED');
  return { ...stage, deploymentId: String(deploymentId), status: 'success' };
}

// Compare actual Git commit objects, fetched from the canonical repository,
// against the reviewed PR merge and the trusted target input fingerprint.
// An unavailable or ambiguous PR merge run leaves exact push CI required.
export async function verifyEquivalentCiRun({ run, expected, mergedCommit, checkoutEvidence }, fetcher = fetch) {
  requireProof(run.event === 'pull_request' && oid(mergedCommit) &&
    ['main', 'staging'].includes(expected.branch) && run.repository === expected.repository &&
    run.workflowId === expected.workflowId, 'CI_EQUIVALENCE_CONTEXT_INVALID');
  const metadata = await retrieveCiRun({ ...run, fullCoverageBranch: expected.branch }, fetcher);
  const repo = `vivek2310sharma/FairSwap-${run.repository}`;
  // The trusted artifact reader authenticates the run and attempt before
  // supplying evidence. The run API may report the PR head and no PR array.
  const proof = checkoutEvidence;
  requireProof(proof?.repository === repo && proof.runId === metadata.id &&
    proof.attempt === metadata.run_attempt && proof.branch === expected.branch &&
    proof.base === expected.base && proof.tree === expected.tree && oid(proof.checkout) &&
    oid(proof.head) && [proof.checkout, proof.head].includes(metadata.head_sha) &&
    proof.inputs === sha256(JSON.stringify([repo, proof.branch, proof.base, proof.tree])),
  'CI_CHECKOUT_BINDING_MISMATCH');
  async function commit(sha) {
    const response = await fetcher(`https://api.github.com/repos/${repo}/git/commits/${sha}`, {
      redirect: 'error',
      headers: { authorization: `Bearer ${run.token}`, accept: 'application/vnd.github+json' },
    });
    requireProof(response.ok, 'CI_COMMIT_LOOKUP_FAILED');
    const record = await response.json();
    requireProof(record.sha === sha && oid(record.tree?.sha) && Array.isArray(record.parents), 'CI_COMMIT_INVALID');
    return record;
  }
  const [tested, merged] = await Promise.all([commit(proof.checkout), commit(mergedCommit)]);
  requireProof(tested.parents.length === 2 && tested.parents[1]?.sha === proof.head && merged.parents[0]?.sha === expected.base &&
    merged.tree.sha === expected.tree && equivalentCi(expected, {
      repository: run.repository, branch: expected.branch, workflowId: run.workflowId,
      base: tested.parents[0]?.sha, tree: tested.tree.sha, inputs: proof.inputs,
      event: 'pull_request', conclusion: 'success', aggregate: 'success', coverage: 'full',
    }), 'CI_SOURCE_OR_INPUT_MISMATCH');
  return true;
}

// Inspect a single added forward migration from the reviewed checkout. Observed
// target history comes from the existing read-only release tooling. The length
// of either environment's history is never treated as proof of its contents.
export function prepareForwardDelivery({ source, environment, project, baseline, ledger, schemaState,
  statementsSha256, dryRun }) {
  const candidate = deriveForwardMigration(source);
  if (!candidate) return null;
  const decision = planMigration({
    ...candidate, approvedSha: candidate.sha256, environment, project, baseline,
    ledger, schemaState, statementsSha256, dryRun,
  });
  return { filename: candidate.filename, sha256: candidate.sha256, decision,
    ...(candidate.postflightScope ? { postflightScope: candidate.postflightScope } : {}) };
}

// Fetch metadata through the run-scoped API and verify the downloaded archive
// before interpreting it. The adapter handles GitHub's signed download and ZIP
// decoding without forwarding the GitHub token to the storage host.
export async function readCheckoutEvidence(run, { download, decode }, fetcher = fetch) {
  requireProof(Object.hasOwn(ciWorkflows, run.repository) &&
    [run.runId, run.attempt].every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof run.token === 'string' && run.token.length > 0, 'CI_ARTIFACT_QUERY_INVALID');
  const repo = `vivek2310sharma/FairSwap-${run.repository}`;
  const api = `https://api.github.com/repos/${repo}/actions`;
  const name = `reviewed-checkout-${run.runId}-${run.attempt}`;
  const response = await fetcher(`${api}/runs/${run.runId}/artifacts?name=${name}&per_page=100`, {
    redirect: 'error',
    headers: { authorization: `Bearer ${run.token}`, accept: 'application/vnd.github+json' },
  });
  requireProof(response.ok, 'CI_ARTIFACT_LOOKUP_FAILED');
  const result = await response.json();
  const artifact = result.artifacts?.[0];
  requireProof(result.total_count === 1 && result.artifacts?.length === 1 && artifact?.name === name &&
    artifact.expired === false && Number.isSafeInteger(artifact.id) && artifact.id > 0 &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 16384 &&
    /^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? ''), 'CI_ARTIFACT_METADATA_INVALID');
  const bytes = await download(`${api}/artifacts/${artifact.id}/zip`, run.token, artifact.size_in_bytes);
  requireProof(Buffer.isBuffer(bytes) && bytes.length === artifact.size_in_bytes &&
    `sha256:${sha256(bytes)}` === artifact.digest, 'CI_ARTIFACT_DIGEST_MISMATCH');
  return decode(bytes, 'checkout-evidence.json');
}

// Resolve the protected Test upload through the canonical run, then let the
// existing download step verify the receipt bytes and candidate postflight.
export async function authenticateProtectedTestArtifact({ repository, commit, runId, attempt, artifactId, candidate, token }, fetcher = fetch) {
  requireProof(typeof candidate === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(candidate), 'TEST_ARTIFACT_CONTEXT_INVALID');
  return authenticateTestArtifact({repository, commit, runId, attempt, artifactId, token, name: `reusable-test-${candidate}-${runId}-${attempt}`}, fetcher);
}

export async function authenticateRoutineTestArtifact({repository, commit, runId, attempt, artifactId, token}, fetcher = fetch) {
  return authenticateTestArtifact({repository, commit, runId, attempt, artifactId, token, name: `routine-test-${runId}-${attempt}`}, fetcher);
}

async function authenticateTestArtifact({repository, commit, runId, attempt, artifactId, token, name}, fetcher) {
  requireProof(repository === 'vivek2310sharma/FairSwap-Backend' && oid(commit) &&
    [runId, attempt, artifactId].every(value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) &&
    typeof token === 'string' && token.length > 0, 'TEST_ARTIFACT_CONTEXT_INVALID');
  const api = `https://api.github.com/repos/${repository}/actions/runs/${runId}/artifacts`;
  const response = await fetcher(`${api}?name=${encodeURIComponent(name)}&per_page=100`, {
    redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
  });
  requireProof(response.ok, 'TEST_ARTIFACT_LOOKUP_FAILED');
  const data = await response.json();
  const artifact = data.artifacts?.[0];
  requireProof(data.total_count === 1 && data.artifacts?.length === 1 &&
    String(artifact.id) === artifactId && artifact.name === name && artifact.expired === false &&
    /^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') &&
    String(artifact.workflow_run?.id) === runId && artifact.workflow_run?.head_sha === commit,
  'TEST_ARTIFACT_IDENTITY_MISMATCH');
  return artifactId;
}
