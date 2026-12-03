import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const hash = data => createHash('sha256').update(data).digest('hex');
const owner = 'vivek2310sharma';
const suites = {
  Web: ['web-ci-success', 'Web quality', 'Web unit and source contracts', 'Web build and browser journeys',
    'Web isolated browser fixtures (post-ad)', 'Web isolated browser fixtures (tablets)', 'Web isolated browser fixtures (goods)',
    'Supabase Local DB & Security Tests', 'Isolated PostgreSQL 17 Release Rehearsal', 'Chat V2 Web isolated contracts (flag off)'],
  Backend: ['backend-ci-success', 'unit-integrity', 'database-pg15', 'forward-db-pg15', 'ratings-native-pg17',
    'ratings-hosted-readiness-pg17', 'chat-inbox-native-pg17'],
};
const check = value => { if (!value) throw Error('PR_EVIDENCE_UNPROVEN'); };

function unzip(bytes) {
  const temp = mkdtempSync(join(tmpdir(), 'fairswap-ci-'));
  try {
    const file = join(temp, 'evidence.zip');
    writeFileSync(file, bytes);
    const entries = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8', maxBuffer: 4096 });
    check(entries.trim() === 'checkout-evidence.json');
    return JSON.parse(execFileSync('unzip', ['-p', file, 'checkout-evidence.json'], { encoding: 'utf8', maxBuffer: 4096 }));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export async function proveReuse(env, push, { request = fetch, decode = unzip, now = Date.now() } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const kind = repo === owner + '/FairSwap-Web' ? 'Web' : repo === owner + '/FairSwap-Backend' ? 'Backend' : null;
  const branch = env.GITHUB_REF?.replace('refs/heads/', '');
  const commit = env.GITHUB_SHA;
  const base = push.before;
  check(kind && env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_ACTOR === owner &&
    env.GITHUB_TRIGGERING_ACTOR === owner && ['main', 'staging'].includes(branch) &&
    sha(commit) && sha(base) && push.after === commit && push.ref === env.GITHUB_REF &&
    !push.forced && !push.created && !push.deleted && env.GITHUB_TOKEN);
  const api = 'https://api.github.com/repos/' + repo;
  const workflow = kind === 'Web' ? 'ci.yml' : 'backend-ci.yml';
  const options = { redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + env.GITHUB_TOKEN, accept: 'application/vnd.github+json' } };
  async function get(path) {
    const response = await request(api + path, { ...options, signal: AbortSignal.timeout(8000) });
    check(response.ok);
    return response.json();
  }
  const [merged, pulls, config] = await Promise.all([
    get('/git/commits/' + commit), get('/commits/' + commit + '/pulls?per_page=100'),
    get('/actions/workflows/' + workflow),
  ]);
  check(merged.sha === commit && merged.parents?.[0]?.sha === base && sha(merged.tree?.sha) &&
    config.path === '.github/workflows/' + workflow && Number.isSafeInteger(config.id));
  const matches = pulls.filter(pr => pr.merge_commit_sha === commit && pr.merged_at && pr.base?.ref === branch &&
    pr.base.repo?.full_name === repo && pr.head?.repo?.full_name === repo && sha(pr.head.sha));
  check(matches.length === 1);
  const head = matches[0].head.sha;
  const { workflow_runs: runs } = await get('/actions/workflows/' + config.id + '/runs?event=pull_request&head_sha=' + head + '&per_page=100');
  const run = runs[0];
  const age = now - Date.parse(run?.updated_at);
  check(run?.workflow_id === config.id && run.path === config.path && run.event === 'pull_request' &&
    run.head_sha === head && run.repository?.full_name === repo && run.head_repository?.full_name === repo &&
    run.status === 'completed' && run.conclusion === 'success' && age >= 0 && age < 86400000 &&
    [run.id, run.run_attempt].every(id => Number.isSafeInteger(id) && id > 0));
  const prefix = '/actions/runs/' + run.id;
  const artifactName = `reviewed-checkout-${run.id}-${run.run_attempt}`;
  const [jobData, artifacts] = await Promise.all([
    get(prefix + '/attempts/' + run.run_attempt + '/jobs?per_page=100'),
    get(prefix + '/artifacts?name=' + artifactName + '&per_page=100'),
  ]);
  const required = [...suites[kind], 'reviewed-checkout-evidence'];
  if (kind === 'Web' && branch === 'main') required.push('Lint, Typecheck, Regression, Build and Browser Checks');
  check(jobData.jobs?.length === jobData.total_count && required.every(name => {
    const jobs = jobData.jobs.filter(job => job.name === name);
    return jobs.length === 1 && jobs[0].run_id === run.id && jobs[0].status === 'completed' && jobs[0].conclusion === 'success';
  }));
  const artifact = artifacts.artifacts?.[0];
  check(artifacts.total_count === 1 && artifacts.artifacts?.length === 1 && artifact.name === artifactName &&
    !artifact.expired && Number.isSafeInteger(artifact.id) && artifact.id > 0 &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 16384);
  const redirect = await request(api + '/actions/artifacts/' + artifact.id + '/zip', { ...options, redirect: 'manual' });
  const url = new URL(redirect.headers.get('location'));
  check(redirect.status === 302 && url.protocol === 'https:' && !url.username && !url.password);
  const archive = await request(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  check(archive.ok);
  const bytes = Buffer.from(await archive.arrayBuffer());
  check(bytes.length === artifact.size_in_bytes && 'sha256:' + hash(bytes) === artifact.digest);
  const proof = decode(bytes);
  const tree = merged.tree.sha;
  check(proof.repository === repo && proof.branch === branch && proof.runId === run.id &&
    proof.attempt === run.run_attempt && proof.base === base && proof.head === head && proof.tree === tree &&
    proof.inputs === hash(JSON.stringify([repo, branch, base, tree])) && sha(proof.checkout));
  const tested = await get('/git/commits/' + proof.checkout);
  check(tested.sha === proof.checkout && tested.tree?.sha === tree && tested.parents?.length === 2 &&
    tested.parents[0].sha === base && tested.parents[1].sha === head);
  // A modified workflow or verifier requires fresh execution at the pushed SHA.
  for (const path of [config.path, 'scripts/ci/reuse-pr.mjs']) {
    const [before, after] = await Promise.all([get('/contents/' + path + '?ref=' + base), get('/contents/' + path + '?ref=' + commit)]);
    check(before.type === 'file' && after.type === 'file' && sha(before.sha) && before.sha === after.sha);
  }
  return { runId: run.id, attempt: run.run_attempt, tree };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let reuse = false;
  try {
    const evidence = await proveReuse(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')));
    console.log('Verified PR checkout evidence', evidence);
    reuse = true;
  } catch {
    console.log('Exact PR equivalence unavailable; running applicable CI.');
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `reuse=${reuse}\n`);
}
