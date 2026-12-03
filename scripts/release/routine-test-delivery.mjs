import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_REFS } from './reusable-candidates.mjs';
import { validateRootCertificate } from './fsw-sec-003-prelaunch.mjs';
import { executePreparedMigration, retrieveCiRun } from './migration-delivery.mjs';

const intent = 'releases/routine-test.json';
const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
const hash = data => createHash('sha256').update(data).digest('hex');
const owner = 'vivek2310sharma';
const requireProof = (ok, code) => { if (!ok) throw Error(code); };

export function selectRoutineTest({ commit, readGit }) {
  requireProof(sha(commit), 'ROUTINE_BAD_COMMIT');
  const base = readGit(['rev-parse', commit + '^1']).toString().trim();
  requireProof(sha(base), 'ROUTINE_BAD_BASE');
  const changed = readGit(['diff', '--name-status', '--no-renames', '-z', base, commit]).toString().split('\0');
  if (!changed.includes(intent)) return null;
  requireProof(changed.length === 5 && changed[4] === '', 'ROUTINE_UNSUPPORTED_DIFF');
  const files = new Map([[changed[1], changed[0]], [changed[3], changed[2]]]);
  const migration = [...files.keys()].find(path => /^supabase\/forward-migrations\/[a-z0-9-]+\/\d{14}_[\w-]+\.sql$/.test(path));
  requireProof(files.get(migration) === 'A' && ['A', 'M'].includes(files.get(intent)), 'ROUTINE_UNSUPPORTED_DIFF');
  for (const path of [intent, migration]) {
    const entry = readGit(['ls-tree', '-z', commit, '--', path]).toString();
    requireProof(/^100644 blob [a-f0-9]{40}\t/.test(entry) && entry.split('\t')[1] === path + '\0', 'ROUTINE_BAD_SOURCE');
  }
  const authorization = JSON.parse(readGit(['show', commit + ':' + intent]).toString());
  requireProof(authorization.scope === 'staging-only' && authorization.migration === migration &&
    digest(authorization.baselineSha256) && digest(authorization.statementsSha256) &&
    /^(?:public|app_security)\.[a-z_][a-z0-9_]{0,62}$/.test(authorization.newRelation ?? ''),
  'ROUTINE_BAD_AUTHORIZATION');
  const bytes = readGit(['show', commit + ':' + migration]);
  return { ...authorization, filename: migration.split('/').at(-1), bytes, approvedSha: hash(bytes) };
}

export async function executeRoutineTest(plan, adapter) {
  const environment = 'FairSwapTest';
  const project = PROJECT_REFS[environment];
  return adapter.withWriter(project, async () => {
    const ledger = await adapter.readLedger();
    const version = plan.filename.slice(0, 14);
    const baseline = ledger.filter(row => row.version !== version);
    requireProof(hash(JSON.stringify(baseline)) === plan.baselineSha256, 'ROUTINE_BASELINE_MISMATCH');
    return executePreparedMigration({
      environment, project, baseline, filename: plan.filename, bytes: plan.bytes,
      approvedSha: plan.approvedSha, statementsSha256: plan.statementsSha256,
    }, {
      // The workflow holds the same release concurrency group as manual writers.
      withWriter: (_project, task) => task(),
      observe: async () => {
        const observed = await adapter.readLedger();
        const installed = observed.some(row => row.version === version);
        const passed = await adapter.probe(plan.newRelation) === installed;
        return { project, ledger: observed, schemaState: passed ? (installed ? 'installed' : 'baseline') : 'unknown',
          dryRun: !installed && passed ? await adapter.dryRun(plan) : undefined };
      },
      push: adapter.push,
      postflight: () => adapter.probe(plan.newRelation),
    });
  });
}

async function main(env) {
  const git = args => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).workflow_run;
  requireProof(env.GITHUB_EVENT_NAME === 'workflow_run' && env.GITHUB_REPOSITORY === owner + '/FairSwap-Backend' &&
    env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_WORKFLOW_REF === env.GITHUB_REPOSITORY +
    '/.github/workflows/reusable-supabase-release.yml@refs/heads/main' &&
    env.GITHUB_ACTOR === owner && env.GITHUB_TRIGGERING_ACTOR === owner &&
    event?.event === 'push' && event.head_branch === 'main' && event.conclusion === 'success' &&
    event.path === '.github/workflows/backend-ci.yml' && event.actor?.login === owner &&
    /^FairSwap-Routine-Test: yes$/m.test(event.head_commit?.message ?? '') &&
    event.triggering_actor?.login === owner && event.head_repository?.full_name === env.GITHUB_REPOSITORY &&
    event.head_sha === env.GITHUB_SHA && git(['rev-parse', 'HEAD']).toString().trim() === env.GITHUB_SHA,
  'ROUTINE_WORKFLOW_CONTEXT_INVALID');
  const plan = selectRoutineTest({ commit: env.GITHUB_SHA, readGit: git });
  if (!plan) return;
  await retrieveCiRun({
    repository: 'Backend', workflowId: event.workflow_id, runId: event.id, attempt: event.run_attempt,
    commit: env.GITHUB_SHA, event: 'push', token: env.GITHUB_TOKEN,
  });
  const github = async path => {
    const response = await fetch('https://api.github.com/repos/vivek2310sharma/FairSwap-Backend' + path, {
      redirect: 'error', signal: AbortSignal.timeout(8000), headers: { authorization: 'Bearer ' + env.GITHUB_TOKEN },
    });
    requireProof(response.ok, 'ROUTINE_GITHUB_EVIDENCE_UNAVAILABLE');
    return response.json();
  };
  const pulls = await github('/commits/' + env.GITHUB_SHA + '/pulls?per_page=100');
  requireProof(Array.isArray(pulls) && pulls.filter(pr => pr.base?.ref === 'main' &&
    pr.base?.repo?.full_name === env.GITHUB_REPOSITORY && pr.head?.repo?.full_name === env.GITHUB_REPOSITORY &&
    pr.merge_commit_sha === env.GITHUB_SHA && pr.merged_at).length === 1, 'ROUTINE_REVIEWED_MERGE_REQUIRED');
  const requireCurrentMain = async () => {
    const head = await github('/git/ref/heads/main');
    requireProof(head.object?.sha === env.GITHUB_SHA, 'ROUTINE_STALE_MAIN');
  };
  await requireCurrentMain();
  const temp = mkdtempSync(join(tmpdir(), 'fairswap-routine-test-'));
  try {
    requireProof(env.SUPABASE_ACCESS_TOKEN && env.CHAT_DATABASE_PASSWORD &&
      /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(env.CHAT_DB_POOLER_HOST ?? ''),
    'ROUTINE_TEST_CREDENTIALS_MISSING');
    const cert = join(temp, 'ca.pem');
    writeFileSync(cert, validateRootCertificate(env.CHAT_DB_SSL_ROOT_CERT_PEM), { mode: 0o600 });
    const target = PROJECT_REFS.FairSwapTest;
    const url = `postgresql://postgres.${target}@${env.CHAT_DB_POOLER_HOST}:5432/postgres?sslmode=verify-full&sslrootcert=${encodeURIComponent(cert)}&connect_timeout=10`;
    const commandEnv = { PATH: env.PATH, HOME: temp, PGPASSWORD: env.CHAT_DATABASE_PASSWORD,
      SUPABASE_DB_PASSWORD: env.CHAT_DATABASE_PASSWORD, SUPABASE_ACCESS_TOKEN: env.SUPABASE_ACCESS_TOKEN };
    const run = (tool, args, input) => execFileSync(tool, args, {
      env: commandEnv, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 90000,
    }).trim();
    const psql = sql => run('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', url],
      'BEGIN READ ONLY; SET LOCAL statement_timeout = \'10s\';\n' + sql + '\nROLLBACK;');
    requireProof(run('supabase', ['--version']) === '2.117.0' &&
      psql('SELECT current_database() || chr(124) || current_user;') === 'postgres|postgres', 'ROUTINE_TARGET_INVALID');
    const args = ['--db-url', url, '--workdir', temp];
    const migrations = join(temp, 'supabase/migrations');
    run('supabase', ['init', '--workdir', temp]);
    mkdirSync(migrations, { recursive: true });
    const result = await executeRoutineTest(plan, {
      withWriter: (_project, task) => task(),
      readLedger: () => JSON.parse(psql(`
        SELECT jsonb_agg(jsonb_build_object('version',version,'name',name,'statementsSha256',
          encode(sha256(convert_to(coalesce(to_jsonb(statements)::text,'null'),'UTF8')),'hex'))
          ORDER BY version) FROM supabase_migrations.schema_migrations;`))
        .map(row => ({ version: row.version, name: row.name, statementsSha256: row.statementsSha256 })),
      probe: relation => {
        const answer = psql(`SELECT to_regclass('${relation}') IS NOT NULL;`);
        requireProof(['t', 'f'].includes(answer), 'ROUTINE_PROBE_INVALID');
        return answer === 't';
      },
      dryRun: candidate => {
        run('supabase', ['migration', 'fetch', ...args]);
        requireProof(readdirSync(migrations).every(file => /^\d{14}_[\w-]+\.sql$/.test(file)), 'ROUTINE_BAD_HISTORY_FILES');
        writeFileSync(join(migrations, candidate.filename), candidate.bytes, { flag: 'wx' });
        const dry = spawnSync('supabase', ['db', 'push', '--dry-run', ...args], {
          env: commandEnv, encoding: 'utf8', timeout: 90000,
        });
        return { exitCode: dry.status, output: dry.stdout + '\n' + dry.stderr };
      },
      push: async () => {
        await requireCurrentMain();
        run('supabase', ['db', 'push', ...args]);
        return 0;
      },
    });
    writeFileSync('routine-test-receipt.json', JSON.stringify({
      environment: 'FairSwapTest', project: target, commit: env.GITHUB_SHA, cliDecision: result,
      candidateSha256: plan.approvedSha, ciRun: event.id, ciAttempt: event.run_attempt,
    }));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.env); } catch { console.error('Routine Test release failed closed.'); process.exitCode = 1; }
}
