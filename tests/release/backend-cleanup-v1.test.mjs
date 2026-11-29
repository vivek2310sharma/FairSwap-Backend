import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {PGlite} from '../ratings/node_modules/@electric-sql/pglite/dist/index.js';
import {planDispatch, PROJECT_REFS, verifyCandidateSha} from '../../scripts/release/reusable-candidates.mjs';
import {verifyRemotePostflight, verifySqlPromotionReceipt} from '../../scripts/release/reusable-supabase-release.mjs';

const id = 'backend-cleanup-v1';
const {candidate, fullPath} = verifyCandidateSha(id);
const sql = readFileSync(fullPath, 'utf8');
const postalSource = readFileSync('supabase/migrations/20260930000028_harden_official_postal_snapshot.sql', 'utf8');
const postalTrigger = postalSource.slice(postalSource.indexOf('CREATE OR REPLACE FUNCTION public.generate_postal_source_record_key()'),
  postalSource.indexOf('EXECUTE FUNCTION public.generate_postal_source_record_key();') +
    'EXECUTE FUNCTION public.generate_postal_source_record_key();'.length);

test('cleanup is pinned and requires same-run verified Test evidence for promotion', () => {
  assert.equal(planDispatch({candidateId: id}).candidate.autoPromote, true);
  for (const target of ['production', 'adopt']) {
    assert.throws(() => planDispatch({candidateId: id, target}), /SQL_PROMOTION_REQUIRES_TEST_DISPATCH/);
  }
  const context = {GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1'};
  const receipt = {
    candidateId: id, migrationVersion: candidate.version, migrationFile: candidate.filename,
    migrationSha256: candidate.sha256, environment: 'FairSwapTest', projectRef: PROJECT_REFS.FairSwapTest,
    reviewedCommit: context.GITHUB_SHA, releaseWorkflowRun: context.GITHUB_RUN_ID,
    releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT, dryRunPending: [candidate.filename],
    status: 'APPLIED_CLI_LEDGER_POSTFLIGHT_VERIFIED', postflightVerified: true,
    postflightScope: candidate.verifiedSqlPromotion, ledgerStatementsSha256: candidate.statementsSha256,
  };
  assert.equal(verifySqlPromotionReceipt(receipt, context, candidate), receipt.ledgerStatementsSha256);
  const resumed = {...receipt, status: 'ALREADY_APPLIED_VERIFIED', dryRunPending: []};
  assert.equal(verifySqlPromotionReceipt(resumed, context, candidate), candidate.statementsSha256);
  for (const change of [{ledgerStatementsSha256: 'b'.repeat(64)}, {releaseWorkflowAttempt: '2'}, {projectRef: PROJECT_REFS.FairSwapProd},
    {postflightVerified: false}, {migrationSha256: 'c'.repeat(64)}, {dryRunPending: []}]) {
    assert.throws(() => verifySqlPromotionReceipt({...receipt, ...change}, context, candidate), /TEST_RECEIPT_INVALID/);
  }
});

test('migration rolls back on index drift, preserves trigger output and skips idle retry invocations', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table support_tickets(user_id uuid, created_at timestamptz);
      create index idx_support_tickets_user on support_tickets(user_id, created_at desc);
      create index idx_support_tickets_quota on support_tickets(user_id, created_at asc);
      create table india_postal_data (source_record_key text, pincode text, office_name text,
        office_type text, delivery_status text, division text, region text, circle text,
        taluk text, district text, state text);
      create table listing_moderation_requests(status text, next_attempt_at timestamptz, claim_expires_at timestamptz);
      create schema cron;
      create table cron.job(jobid bigint, jobname text, command text);
      insert into cron.job values (1, 'process-moderation-queue-retries',
        'SELECT app_security.invoke_moderation_retry_batch();');
      create function cron.alter_job(job_id bigint, command text) returns void
      language sql as 'update cron.job set command = $2 where jobid = $1';
      create schema app_security;
      create table invocations (id integer);
      create function app_security.invoke_moderation_retry_batch() returns void
      language sql as 'insert into invocations values (1)';
      ${postalTrigger}
    `);
    const postal = "insert into india_postal_data(pincode, office_name) values ('123456', '  Central   Office ') returning source_record_key";
    const before = (await db.query(postal)).rows;
    await assert.rejects(db.exec(sql), /indexes differ/);
    await db.exec('rollback; drop index idx_support_tickets_quota; create index idx_support_tickets_quota on support_tickets(user_id, created_at desc);');
    await db.exec(sql);
    assert.deepEqual((await db.query(postal)).rows, before);
    const updated = await db.query("update india_postal_data set office_name = 'Other Office' returning source_record_key");
    assert.notEqual(updated.rows[0].source_record_key, before[0].source_record_key);

    let query;
    await verifyRemotePostflight('FairSwapTest', id, 'unused', {}, (_cmd, args) => {
      query = args.at(-1);
      return 'true';
    });
    const result = await db.exec(query);
    assert.deepEqual(result.flatMap(part => part.rows).map(Object.values), [['true']]);
    const [{command}] = (await db.query('select command from cron.job')).rows;
    await db.exec(command);
    await db.exec("insert into listing_moderation_requests values ('retry', now() + interval '1 day', null), ('claimed', null, now() + interval '1 day')");
    await db.exec(command);
    assert.equal((await db.query('select * from invocations')).rows.length, 0);
    await db.exec("update listing_moderation_requests set claim_expires_at = now() - interval '1 day' where status = 'claimed'");
    await db.exec(command);
    await db.exec("delete from listing_moderation_requests; insert into listing_moderation_requests values ('pending', now(), null)");
    await db.exec(command);
    assert.equal((await db.query('select * from invocations')).rows.length, 2);
  } finally {
    await db.close();
  }
});
