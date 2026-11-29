import {planDispatch} from './reusable-candidates.mjs';
import {verifyWebDeployments} from './accessories-v1-release.mjs';
import {verifyTabletsV2Web} from './tablets-v2-release.mjs';
import {verifyE2eEvidence} from './wearables-v1-release.mjs';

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

export async function verifyWorkflowWeb(env, {logWaiver = false} = {}) {
  const plan = planWorkflowDispatch(env);
  if (plan.candidate.v3Operation === 'activate' || plan.candidate.v3Batch === 'activate') {
    const {verifyLeafWeb} = await import('./v3-leaf-release.mjs');
    await verifyLeafWeb(plan, env);
  }
  await verifyWebDeployments(plan, env);
  const e2e = await verifyE2eEvidence(plan, env);
  if (logWaiver && plan.e2eWaiver) console.log(JSON.stringify({e2eWaiver: e2e}));
  await verifyTabletsV2Web(plan, env);
}
