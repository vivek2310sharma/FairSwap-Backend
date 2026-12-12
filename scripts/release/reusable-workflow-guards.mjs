import {createHash} from 'node:crypto';
import {FS01, FS01_BUDGET} from './fs01-delivery.mjs';
import {CANDIDATES, planDispatch, verifyCandidateSha} from './reusable-candidates.mjs';
import {validateReceipt, verifyWebDeployments} from './accessories-v1-release.mjs';
import {retrieveCiRun} from './migration-delivery.mjs';
import {inspectRoutineWebStaging, selectRoutineTest} from './routine-test-delivery.mjs';
import {verifyTabletsV2Web} from './tablets-v2-release.mjs';
import {verifyE2eEvidence} from './wearables-v1-release.mjs';

const OWNER = 'vivek2310sharma';
const BACKEND_REPO = `${OWNER}/FairSwap-Backend`;
const WEB_REPO = `${OWNER}/FairSwap-Web`;
const WORKFLOW_REF = `${BACKEND_REPO}/.github/workflows/reusable-supabase-release.yml@refs/heads/main`;
const SHA40 = /^[a-f0-9]{40}$/;
// Bounded scan of the authenticated pull request metadata of this repository.
const REVIEWED_MERGE_PULL_PAGES = 10;

function requireGuard(condition, code) {
  if (!condition) throw new Error(code);
}

const isNormalCandidate = candidate => Boolean(
  candidate &&
  candidate.path &&
  !candidate.strict &&
  !candidate.edgeWorker &&
  !candidate.v3Operation &&
  !candidate.v3Batch &&
  !candidate.productionBatchOnly &&
  !candidate.accountSecurityEmail &&
  candidate.stage !== 'activation' &&
  !candidate.id.endsWith('-activation') &&
  candidate.id !== 'v3-provider-neutral-activation' &&
  candidate.id !== 'idv-digilocker-prod-parity'
);

const requiresMandatoryCoordination = candidate => Boolean(
  candidate.coordinatedBatchPhotoEdits ||
  [FS01.id, FS01_BUDGET.id, 'tablets-v2-catalogue', 'wearables-v11-catalogue', 'saved-searches-v1', 'posting-validation', 'catalogue-fields-461'].includes(candidate.id)
);

const validWebPin = pin => Boolean(
  pin && typeof pin === 'object' && !Array.isArray(pin) &&
  Object.keys(pin).length === 3 &&
  [pin.base, pin.head, pin.tree].every(v => SHA40.test(v ?? '')) &&
  pin.base !== pin.head
);

function requireImmutableTreeEntry(readGit, commit, file) {
  const tree = readGit(['ls-tree', '-z', commit, '--', file]).toString('utf8');
  requireGuard(
    /^100644 blob [a-f0-9]{40}\t/.test(tree) && tree.split('\t')[1] === file + '\0',
    'NORMAL_RELEASE_TREE_ENTRY_INVALID'
  );
}

// The reviewed release must be exactly one merged pull request of this
// repository into main whose merge commit is the released commit.
const reviewedMergePulls = (pulls, sha) => (Array.isArray(pulls) ? pulls : []).filter(pr =>
  pr?.base?.ref === 'main' &&
  pr?.base?.repo?.full_name === BACKEND_REPO &&
  pr?.head?.repo?.full_name === BACKEND_REPO &&
  pr?.merge_commit_sha === sha &&
  pr?.merged_at);

export function deriveNormalReleasePlan({commit, readGit, repoRoot = process.cwd()}) {
  requireGuard(SHA40.test(commit ?? ''), 'NORMAL_RELEASE_BAD_COMMIT');
  const base = readGit(['rev-parse', `${commit}^1`]).toString().trim();
  requireGuard(SHA40.test(base), 'NORMAL_RELEASE_BAD_BASE');
  const changes = readGit(['diff', '--name-status', '--no-renames', '-z', base, commit]);
  const fields = changes.toString('utf8').split('\0');
  if (fields.length > 0 && fields[fields.length - 1] === '') fields.pop();
  requireGuard(fields.length % 2 === 0, 'NORMAL_RELEASE_BAD_DIFF');
  const files = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    files.set(fields[i + 1], fields[i]);
  }

  requireGuard(
    ![...files.keys()].some(path => path.startsWith('supabase/migrations/')),
    'NORMAL_RELEASE_HISTORICAL_MIGRATION_FORBIDDEN'
  );

  const intentPath = 'releases/routine-test.json';
  const allMatched = Object.values(CANDIDATES).filter(
    candidate => candidate.path && ['A', 'M'].includes(files.get(candidate.path))
  );
  requireGuard(allMatched.length <= 1, 'NORMAL_RELEASE_AMBIGUOUS_CANDIDATE');
  // One-time retry of reviewed #225: its Test release stopped at CLI link,
  // before migration fetch or apply. The corrected PR must be the immediate
  // successor, with no changed SQL, no changed scope/pins, and only the
  // reviewed release integration files. Do not generalize this to old releases.
  const recoveryBase = '21019269ffabde0d2a16da07a7f3c287db3d38e9';
  const recoveryFiles = [
    intentPath,
    'scripts/release/reusable-supabase-release.mjs',
    'scripts/release/reusable-workflow-guards.mjs',
    'tests/release/reusable-supabase-release.test.mjs',
  ];
  const retrySavedSearches = allMatched.length === 0 && base === recoveryBase &&
    files.size === recoveryFiles.length && recoveryFiles.every(path => files.get(path) === 'M');
  if (retrySavedSearches) {
    const prior = JSON.parse(readGit(['show', `${base}:${intentPath}`]).toString('utf8'));
    const {sourceCommit, ...retryIntent} = JSON.parse(readGit(['show', `${commit}:${intentPath}`]).toString('utf8'));
    requireGuard(sourceCommit === base && prior.candidate === 'saved-searches-v1' &&
      prior.scope === 'production' && validWebPin(prior.webStaging) &&
      JSON.stringify(retryIntent) === JSON.stringify(prior), 'NORMAL_RELEASE_SAVED_SEARCHES_RETRY_INTENT_MISMATCH');
    const candidate = CANDIDATES['saved-searches-v1'];
    requireImmutableTreeEntry(readGit, base, candidate.path);
    requireImmutableTreeEntry(readGit, base, intentPath);
    requireGuard(readGit(['show', `${base}:${candidate.path}`]).equals(
      readGit(['show', `${commit}:${candidate.path}`])), 'NORMAL_RELEASE_SAVED_SEARCHES_RETRY_BYTES_MISMATCH');
    allMatched.push(candidate);
  }
  // One-time owner-approved Production promotion of reviewed #229: the earlier
  // staging-only recovery was consumed by the successful Test release (run
  // 48377301224, receipt artifact 16321926717) and the owner approved the
  // Production deployment. Promote only from the exact approved baseline, with
  // the original migration, worker bundle and candidate unchanged, the
  // staging-only intent of that baseline, and only the reviewed release
  // integration files changed. The file allowlist keeps the tested moderation
  // worker bytes unchanged. Do not generalize this to old releases.
  const moderationBudgetProductionBase = '8ea1b042e3e610739fece572fe7517a782a3db8f';
  const moderationBudgetProductionFiles = [
    intentPath,
    'scripts/release/reusable-candidates.mjs',
    'scripts/release/reusable-supabase-release.mjs',
    'scripts/release/reusable-workflow-guards.mjs',
    '.github/workflows/reusable-supabase-release.yml',
    'tests/release/reusable-supabase-release.test.mjs',
  ];
  const promoteModerationBudget = allMatched.length === 0 && base === moderationBudgetProductionBase &&
    files.size === moderationBudgetProductionFiles.length &&
    moderationBudgetProductionFiles.every(path => files.get(path) === 'M');
  if (promoteModerationBudget) {
    const {sourceCommit: priorSourceCommit, ...prior} = JSON.parse(readGit(['show', `${base}:${intentPath}`]).toString('utf8'));
    const {sourceCommit, ...promotionIntent} = JSON.parse(readGit(['show', `${commit}:${intentPath}`]).toString('utf8'));
    requireGuard(sourceCommit === base && priorSourceCommit === '26f4ff4e9f1e4853edef77975f07a6f9745dc00e' &&
      prior.candidate === 'openai-moderation-budget' && prior.scope === 'staging-only' && prior.backendOnly === true &&
      JSON.stringify(promotionIntent) === JSON.stringify({candidate: 'openai-moderation-budget', scope: 'production', backendOnly: true}),
    'NORMAL_RELEASE_MODERATION_BUDGET_PROMOTION_INTENT_MISMATCH');
    const candidate = CANDIDATES['openai-moderation-budget'];
    requireImmutableTreeEntry(readGit, base, candidate.path);
    requireImmutableTreeEntry(readGit, base, intentPath);
    requireGuard(readGit(['show', `${base}:${candidate.path}`]).equals(
      readGit(['show', `${commit}:${candidate.path}`])), 'NORMAL_RELEASE_MODERATION_BUDGET_PROMOTION_BYTES_MISMATCH');
    allMatched.push(candidate);
  }
  if (allMatched.length === 1) {
    const candidate = allMatched[0];
    requireGuard(retrySavedSearches || promoteModerationBudget || files.get(candidate.path) === 'A', 'NORMAL_RELEASE_MODIFIED_CANDIDATE_FORBIDDEN');
    // #444 stopped before apply: re-version only the exact, never-installed
    // migration from the failed reviewed merge. No installed history changes
    // or general migration deletion/rename permission.
    const retiredRotationPath = 'supabase/forward-migrations/upload-session-rotation-cleanup/supabase/migrations/20261208210000_upload_session_rotation_cleanup.sql';
    const rotationReversion = base === 'c55b27b66d194cf89fa45c3aba2c3eaa5d95e7c2' &&
      candidate.id === 'upload-session-rotation-cleanup' &&
      candidate.version === '20261210100000' &&
      candidate.path === 'supabase/forward-migrations/upload-session-rotation-cleanup/supabase/migrations/20261210100000_upload_session_rotation_cleanup.sql' &&
      files.get(retiredRotationPath) === 'D' && files.get(candidate.path) === 'A';
    if (rotationReversion) {
      requireImmutableTreeEntry(readGit, base, retiredRotationPath);
      requireImmutableTreeEntry(readGit, commit, candidate.path);
      requireGuard(readGit(['show', `${base}:${retiredRotationPath}`]).equals(
        readGit(['show', `${commit}:${candidate.path}`])), 'NORMAL_RELEASE_ROTATION_REVERSION_BYTES_MISMATCH');
      requireGuard(files.get(intentPath) === 'M', 'NORMAL_RELEASE_ROTATION_REVERSION_INTENT_MISMATCH');
      const prior = JSON.parse(readGit(['show', `${base}:${intentPath}`]).toString('utf8'));
      const {sourceCommit, ...retryIntent} = JSON.parse(readGit(['show', `${commit}:${intentPath}`]).toString('utf8'));
      requireGuard(sourceCommit === base &&
        JSON.stringify(prior) === JSON.stringify({candidate: 'upload-session-rotation-cleanup', scope: 'production', backendOnly: true}) &&
        JSON.stringify(retryIntent) === JSON.stringify(prior), 'NORMAL_RELEASE_ROTATION_REVERSION_INTENT_MISMATCH');
    }
    requireGuard(
      ![...files.keys()].some(path => path !== candidate.path &&
        !(rotationReversion && path === retiredRotationPath) &&
        /^supabase\/forward-migrations\/.*\/\d{14}_[^/]+\.sql$/.test(path)),
      'NORMAL_RELEASE_UNPLANNED_MIGRATION'
    );
    requireGuard(isNormalCandidate(candidate), 'NORMAL_RELEASE_RESTRICTED_CANDIDATE');
    if (!['A', 'M'].includes(files.get(intentPath))) return null;
    requireImmutableTreeEntry(readGit, commit, candidate.path);
    requireImmutableTreeEntry(readGit, commit, intentPath);
    const {sha256} = verifyCandidateSha(candidate.id, repoRoot);
    const intent = JSON.parse(readGit(['show', `${commit}:${intentPath}`]).toString('utf8'));
    requireGuard(intent && typeof intent === 'object' && !Array.isArray(intent), 'NORMAL_RELEASE_INVALID_INTENT');
    requireGuard(intent.candidate === undefined || intent.candidate === candidate.id, 'NORMAL_RELEASE_CANDIDATE_MISMATCH');
    requireGuard(intent.scope === undefined || ['staging-only', 'production'].includes(intent.scope), 'NORMAL_RELEASE_INVALID_SCOPE');
    requireGuard(intent.backendOnly === undefined || typeof intent.backendOnly === 'boolean', 'NORMAL_RELEASE_INVALID_INTENT');
    requireGuard(!(intent.backendOnly === true && intent.webStaging !== undefined), 'NORMAL_RELEASE_CONTRADICTORY_INTENT');
    requireGuard(!(candidate.testOnly === true && intent.scope === 'production'), 'NORMAL_RELEASE_TEST_ONLY_CANNOT_PROMOTE');
    if (intent.webStaging !== undefined) {
      requireGuard(validWebPin(intent.webStaging), 'NORMAL_RELEASE_WEB_PIN_INVALID');
    }
    const scope = candidate.testOnly === true || intent.scope === 'staging-only' ? 'staging-only' : 'production';
    const mandatoryWeb = requiresMandatoryCoordination(candidate);
    if (mandatoryWeb) {
      requireGuard(intent.backendOnly !== true, 'NORMAL_RELEASE_COORDINATION_REQUIRED');
    }
    if (scope === 'production') {
      requireGuard(
        intent.backendOnly === true || validWebPin(intent.webStaging),
        mandatoryWeb ? 'NORMAL_RELEASE_WEB_PIN_REQUIRED' : 'NORMAL_RELEASE_DEPENDENCY_REQUIRED'
      );
    }
    const coordinatedWeb = Boolean(intent.webStaging);
    return {
      kind: 'candidate',
      candidateId: candidate.id,
      expectedSha: sha256,
      scope,
      autoPromote: scope === 'production',
      coordinatedWeb,
      backendOnly: intent.backendOnly === true,
      webStaging: intent.webStaging ?? null,
      candidate,
    };
  }

  const routinePlan = selectRoutineTest({commit, readGit});
  if (routinePlan) {
    return {
      kind: 'routine',
      candidateId: null,
      expectedSha: routinePlan.approvedSha,
      scope: routinePlan.scope,
      autoPromote: routinePlan.scope === 'production',
      coordinatedWeb: Boolean(routinePlan.webStaging),
      webStaging: routinePlan.webStaging ?? null,
      routinePlan,
    };
  }

  return null;
}

export async function requireReviewedMainMerge(env, fetcher = fetch) {
  requireGuard(typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.length > 0, 'NORMAL_RELEASE_TOKEN_MISSING');
  requireGuard(SHA40.test(env.GITHUB_SHA ?? ''), 'NORMAL_RELEASE_BAD_COMMIT');
  const request = async path => {
    const response = await fetcher(`https://api.github.com/repos/${BACKEND_REPO}${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json'},
    });
    requireGuard(response.ok, 'NORMAL_RELEASE_GITHUB_EVIDENCE_UNAVAILABLE');
    return response.json();
  };
  const associated = await request(`/commits/${env.GITHUB_SHA}/pulls?per_page=100`);
  requireGuard(Array.isArray(associated), 'NORMAL_RELEASE_REVIEWED_MERGE_REQUIRED');
  const associatedMatches = reviewedMergePulls(associated, env.GITHUB_SHA);
  if (associatedMatches.length === 1) return;
  // More than one associated pull request is ambiguous and fails closed.
  requireGuard(associatedMatches.length === 0, 'NORMAL_RELEASE_REVIEWED_MERGE_REQUIRED');
  // The GitHub commit -> pull request association can still be incomplete for a
  // freshly created merge commit. Resolve the same evidence from the
  // authenticated pull request metadata of this repository instead. The
  // accepted evidence is unchanged: one merged pull request of this repository
  // into main whose merge commit is exactly the released commit. Missing,
  // mismatched or ambiguous evidence still fails closed.
  const listed = [];
  for (let page = 1; page <= REVIEWED_MERGE_PULL_PAGES; page++) {
    const pulls = await request(`/pulls?state=closed&base=main&per_page=100&sort=updated&direction=desc&page=${page}`);
    requireGuard(Array.isArray(pulls), 'NORMAL_RELEASE_GITHUB_EVIDENCE_UNAVAILABLE');
    listed.push(...pulls);
    const matches = reviewedMergePulls(listed, env.GITHUB_SHA);
    if (matches.length > 0) {
      requireGuard(matches.length === 1, 'NORMAL_RELEASE_REVIEWED_MERGE_REQUIRED');
      return;
    }
    if (pulls.length < 100) break;
  }
  throw new Error('NORMAL_RELEASE_REVIEWED_MERGE_REQUIRED');
}

export async function verifyNormalWorkflowRunContext(env, event, fetcher = fetch) {
  requireGuard(
    env.GITHUB_EVENT_NAME === 'workflow_run' &&
    env.GITHUB_REPOSITORY === BACKEND_REPO &&
    env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_WORKFLOW_REF === WORKFLOW_REF &&
    env.GITHUB_ACTOR === OWNER &&
    env.GITHUB_TRIGGERING_ACTOR === OWNER &&
    event?.event === 'push' &&
    event.head_branch === 'main' &&
    event.conclusion === 'success' &&
    event.path === '.github/workflows/backend-ci.yml' &&
    event.head_repository?.full_name === BACKEND_REPO &&
    event.head_sha === env.GITHUB_SHA &&
    event.actor?.login === OWNER &&
    event.triggering_actor?.login === OWNER,
    'NORMAL_RELEASE_WORKFLOW_CONTEXT_INVALID'
  );
  await retrieveCiRun({
    repository: 'Backend',
    workflowId: event.workflow_id,
    runId: event.id,
    attempt: event.run_attempt,
    commit: env.GITHUB_SHA,
    event: 'push',
    token: env.GITHUB_TOKEN,
  }, fetcher);
  await requireReviewedMainMerge(env, fetcher);
}

export async function requireCurrentMain(env, fetcher = fetch) {
  requireGuard(typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.length > 0, 'NORMAL_RELEASE_TOKEN_MISSING');
  requireGuard(SHA40.test(env.GITHUB_SHA ?? ''), 'NORMAL_RELEASE_BAD_COMMIT');
  const response = await fetcher(`https://api.github.com/repos/${BACKEND_REPO}/git/ref/heads/main`, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json'},
  });
  requireGuard(response.ok, 'NORMAL_RELEASE_MAIN_LOOKUP_FAILED');
  const data = await response.json();
  requireGuard(data.object?.sha === env.GITHUB_SHA, 'NORMAL_RELEASE_STALE_MAIN');
}

export async function inspectCoordinatedWebStaging({pin, testReceipt, token}, fetcher = fetch) {
  requireGuard(validWebPin(pin), 'COORDINATED_WEB_PIN_REQUIRED');
  requireGuard(Number.isFinite(Date.parse(testReceipt?.timestamp)), 'COORDINATED_WEB_TEST_RECEIPT_INVALID');
  requireGuard(typeof token === 'string' && token.length > 0, 'COORDINATED_WEB_EVIDENCE_UNAVAILABLE');
  const proof = await inspectRoutineWebStaging(pin, testReceipt, token, fetcher);
  return proof ? {webStagingSha: proof.commit, stagingDeploymentId: proof.deploymentId, stagingCiRunId: proof.ciRun} : null;
}

export async function waitForCoordinatedWebStaging({pin, testReceipt, token}, fetcher = fetch,
  {attempts = 60, sleep = () => new Promise(resolve => setTimeout(resolve, 15000))} = {}) {
  requireGuard(validWebPin(pin), 'COORDINATED_WEB_PIN_REQUIRED');
  for (let i = 0; i < attempts; i++) {
    const proof = await inspectCoordinatedWebStaging({pin, testReceipt, token}, fetcher);
    if (proof) return proof;
    if (i + 1 < attempts) await sleep();
  }
  throw new Error('COORDINATED_WEB_STAGING_NOT_READY');
}

export function verifyCatalogueTestReceiptForWorkflow(candidateId, receiptBody, env) {
  const jsonName = `${candidateId}-fairswaptest.json`;
  const digest = createHash('sha256').update(receiptBody).digest('hex');
  const files = new Map([
    [jsonName, receiptBody],
    ['SHA256SUMS_fairswaptest', Buffer.from(`${digest}  ${jsonName}\n`)],
  ]);
  const validated = validateReceipt(
    {key: 'test_catalogue_run_id', candidateId, environment: 'test', runId: String(env.GITHUB_RUN_ID ?? '')},
    env,
    files
  );
  if (validated.releaseWorkflowAttempt !== undefined && String(validated.releaseWorkflowAttempt) !== String(env.GITHUB_RUN_ATTEMPT ?? '')) {
    throw new Error('RECEIPT_CONTENT_INVALID');
  }
  return validated.ledgerStatementsSha256;
}

export function planWorkflowDispatch(env) {
  return planDispatch({
    candidateId: env.CANDIDATE, target: env.TARGET, context: env,
    inputs: {
      web_staging_sha: env.WEB_STAGING_SHA,
      web_production_sha: env.WEB_PRODUCTION_SHA,
      test_catalogue_run_id: env.TEST_CATALOGUE_RUN_ID,
      test_foundation_run_id: env.TEST_FOUNDATION_RUN_ID,
      test_activation_run_id: env.TEST_ACTIVATION_RUN_ID,
      prod_foundation_run_id: env.PROD_FOUNDATION_RUN_ID,
      accessories_prod_foundation_run_id: env.ACCESSORIES_PROD_FOUNDATION_RUN_ID,
      test_e2e_run_id: env.TEST_E2E_RUN_ID,
      books_acceptance_run_id: env.BOOKS_ACCEPTANCE_RUN_ID,
      v3_batch: env.V3_BATCH_JSON,
    },
  });
}

export async function verifyCoordinatedWebForProduction({pin, webStagingSha, testReceipt, token}, fetcher = fetch) {
  requireGuard(validWebPin(pin), 'COORDINATED_WEB_PIN_REQUIRED');
  requireGuard(SHA40.test(webStagingSha ?? ''), 'WEB_STAGING_DEPLOYMENT_NOT_READY');
  const proof = await inspectCoordinatedWebStaging({pin, testReceipt, token}, fetcher);
  requireGuard(proof && proof.webStagingSha === webStagingSha, 'ROUTINE_WEB_STAGING_SOURCE_MISMATCH');
  return {
    webStagingSha: proof.webStagingSha,
    stagingDeploymentId: proof.stagingDeploymentId,
    stagingCiRunId: proof.stagingCiRunId,
  };
}

export async function verifyWorkflowWeb(env, {logWaiver = false} = {}) {
  const plan = planWorkflowDispatch(env);
  if (env.REQUIRES_WEB_STAGING === 'true' && (env.GITHUB_EVENT_NAME === 'workflow_run' || env.TARGET === 'production')) {
    let pin = null;
    try { pin = JSON.parse(env.WEB_STAGING_PIN || 'null'); } catch { pin = null; }
    requireGuard(validWebPin(pin), 'COORDINATED_WEB_PIN_REQUIRED');
    requireGuard(SHA40.test(env.WEB_STAGING_SHA ?? ''), 'WEB_STAGING_DEPLOYMENT_NOT_READY');
  }
  if (plan.candidate.v3Operation === 'activate' || plan.candidate.v3Batch === 'activate') {
    const {verifyLeafWeb} = await import('./v3-leaf-release.mjs');
    await verifyLeafWeb(plan, env);
  }
  await verifyWebDeployments(plan, env);
  const e2e = await verifyE2eEvidence(plan, env);
  if (logWaiver && plan.e2eWaiver) console.log(JSON.stringify({e2eWaiver: e2e}));
  await verifyTabletsV2Web(plan, env);
}
