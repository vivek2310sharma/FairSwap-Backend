import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { proveReuse } from './reuse-pr.mjs';

const oid = letter => letter.repeat(40);
const repo = 'vivek2310sharma/FairSwap-Backend';
const base = oid('a'), head = oid('b'), commit = oid('c'), tree = oid('d'), checkout = oid('e');
const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: commit,
  GITHUB_EVENT_NAME: 'push', GITHUB_ACTOR: 'vivek2310sharma', GITHUB_TRIGGERING_ACTOR: 'vivek2310sharma', GITHUB_TOKEN: 'fixture' };
const push = { before: base, after: commit, ref: env.GITHUB_REF };
const hash = data => createHash('sha256').update(data).digest('hex');
const now = Date.parse('2026-12-03T12:00:00Z');
const proof = { repository: repo, branch: 'main', base, head, checkout, tree, runId: 7, attempt: 2,
  inputs: hash(JSON.stringify([repo, 'main', base, tree])) };
const workflow = '.github/workflows/backend-ci.yml';
const names = ['backend-ci-success', 'unit-integrity', 'database-pg15', 'forward-db-pg15',
  'ratings-native-pg17', 'ratings-hosted-readiness-pg17', 'chat-inbox-native-pg17', 'reviewed-checkout-evidence'];

function fixture(change = {}) {
  const bytes = Buffer.from(JSON.stringify({ ...proof, ...change.proof }));
  let signedDownload = false;
  return { now, decode: buffer => JSON.parse(buffer), request: async (target, options) => {
    const url = new URL(target);
    if (url.hostname === 'storage.example') {
      assert.equal(options.headers, undefined);
      signedDownload = true;
      return new Response(bytes);
    }
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.headers.authorization, 'Bearer fixture');
    const path = url.pathname.replace('/repos/' + repo, '');
    if (path === '/actions/artifacts/3/zip') return Response.redirect('https://storage.example/archive', 302);
    let response;
    if (path === '/git/commits/' + commit) response = { sha: commit, parents: [{ sha: base }], tree: { sha: tree } };
    else if (path === '/git/commits/' + checkout) {
      assert.ok(signedDownload);
      response = { sha: checkout, parents: [{ sha: base }, { sha: head }], tree: { sha: change.tree ?? tree } };
    } else if (path.endsWith('/pulls')) response = [{ merged_at: '2026-12-03T11:00:00Z', merge_commit_sha: commit,
      base: { ref: 'main', repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } }];
    else if (path === '/actions/workflows/backend-ci.yml') response = { id: 8, path: workflow };
    else if (path.endsWith('/runs')) response = { workflow_runs: [{ id: 7, run_attempt: 2, workflow_id: 8,
      path: workflow, head_sha: head, event: 'pull_request', repository: { full_name: repo },
      head_repository: { full_name: repo }, pull_requests: [], status: 'completed',
      conclusion: change.conclusion ?? 'success', updated_at: change.updated ?? '2026-12-03T11:00:00Z' }] };
    else if (path.endsWith('/jobs')) response = { total_count: names.length, jobs: names.map(name => ({
      name, run_id: 7, status: 'completed', conclusion: name === change.job ? 'skipped' : 'success',
    })) };
    else if (path.endsWith('/artifacts')) response = { total_count: 1, artifacts: [{
      id: 3, name: 'reviewed-checkout-7-2', expired: false, size_in_bytes: bytes.length, digest: 'sha256:' + (change.digest ?? hash(bytes)),
    }] };
    else if (path.startsWith('/contents/')) response = { type: 'file', sha: change.workflow && url.searchParams.get('ref') === commit ? head : base };
    else assert.fail(path);
    return Response.json(response);
  } };
}

test('push verifies GitHub checkout evidence when GitHub only returns the PR head', async () => {
  assert.deepEqual(await proveReuse(env, push, fixture()), { runId: 7, attempt: 2, tree });
});
test('failed, incomplete, stale or mismatched evidence cannot reuse CI', async () => {
  for (const change of [{ conclusion: 'failure' }, { job: 'database-pg15' }, { updated: '2026-11-30T00:00:00Z' },
    { proof: { attempt: 1 } }, { tree: head }, { digest: '0'.repeat(64) }, { workflow: true }]) {
    await assert.rejects(proveReuse(env, push, fixture(change)), /PR_EVIDENCE_UNPROVEN/);
  }
  await assert.rejects(proveReuse({ ...env, GITHUB_TRIGGERING_ACTOR: 'other' }, push, fixture()), /PR_EVIDENCE_UNPROVEN/);
});

const workflowYaml = readFileSync(new URL('../../.github/workflows/backend-ci.yml', import.meta.url), 'utf8');

test('checkout evidence requires a successful aggregate on a non-cancelled target PR', () => {
  const job = workflowYaml.split('\n  reviewed-checkout-evidence:\n')[1];
  assert.deepEqual(job.split('\n').slice(0, 2), [
    '    needs: backend-ci-success',
    "    if: ${{ !cancelled() && needs.backend-ci-success.result == 'success' && github.event_name == 'pull_request' && (github.base_ref == 'main' || github.base_ref == 'staging') }}",
  ]);
});
