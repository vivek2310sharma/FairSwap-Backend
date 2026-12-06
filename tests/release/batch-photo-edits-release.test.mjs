import test from 'node:test';
import assert from 'node:assert/strict';
import { CANDIDATES, planDispatch, verifyCandidateSha, webPin } from '../../scripts/release/reusable-candidates.mjs';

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
