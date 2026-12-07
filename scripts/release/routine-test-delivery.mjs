import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_REFS } from './reusable-candidates.mjs';
import { validateRootCertificate } from './fsw-sec-003-prelaunch.mjs';
import { FS01, FS01_BUDGET, fs01ProbeSql, fs01BudgetProbeSql, setupFs01Rehearsal, setupFs01BudgetRehearsal } from './fs01-delivery.mjs';
import { exactLedger, executePreparedMigration, retrieveCiRun, selectForwardSource } from './migration-delivery.mjs';

const intent = 'releases/routine-test.json';
const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
const hash = data => createHash('sha256').update(data).digest('hex');
const owner = 'vivek2310sharma';
const requireProof = (ok, code) => { if (!ok) throw Error(code); };
const webRepository = owner + '/FairSwap-Web';
const validWebPin = pin => pin && typeof pin === 'object' && !Array.isArray(pin) &&
  Object.keys(pin).length === 3 && [pin.base, pin.head, pin.tree].every(sha) && pin.base !== pin.head;
const canPromote = plan => plan.scope === 'production' && !plan.postflightScope &&
  ((plan.backendOnly === true && plan.webStaging === undefined) ||
    (plan.backendOnly !== true && validWebPin(plan.webStaging)));

export function selectRoutineTest({ commit, readGit }) {
  requireProof(sha(commit), 'ROUTINE_BAD_COMMIT');
  const base = readGit(['rev-parse', commit + '^1']).toString().trim();
  requireProof(sha(base), 'ROUTINE_BAD_BASE');
  const changes = readGit(['diff', '--name-status', '--no-renames', '-z', base, commit]);
  if (!changes.toString().split('\0').includes(intent)) return null;
  const { path: migration, filename, bytes, sha256: approvedSha, postflightScope } =
    selectForwardSource({ base, commit, changes, readGit, intent });
  const authorization = JSON.parse(readGit(['show', commit + ':' + intent]).toString());
  const scope = authorization.scope ?? 'production';
  requireProof((scope === 'staging-only' || canPromote({...authorization, scope, postflightScope})) &&
    (authorization.webStaging === undefined || (authorization.backendOnly !== true && validWebPin(authorization.webStaging))) &&
    (authorization.productionBaselineSha256 === undefined || (scope === 'production' && digest(authorization.productionBaselineSha256))) &&
    (authorization.migration === undefined || authorization.migration === migration) &&
    (Array.isArray(authorization.testLedger) || digest(authorization.baselineSha256)) &&
    (authorization.statementsSha256 === undefined || digest(authorization.statementsSha256)) &&
    /^(?:public|app_security)\.[a-z_][a-z0-9_]{0,62}$/.test(authorization.newRelation ?? ''),
  'ROUTINE_BAD_AUTHORIZATION');
  const fs01Meta = postflightScope === FS01_BUDGET.id ? FS01_BUDGET : postflightScope === FS01.id ? FS01 : null;
  requireProof(!postflightScope || (fs01Meta !== null && authorization.migration === fs01Meta.path && authorization.newRelation === fs01Meta.relation),
    'ROUTINE_BAD_AUTHORIZATION');
  return { ...authorization, scope, filename, bytes, approvedSha, postflightScope };
}

export function requireRoutineProductionReceipt(plan, receipt, context) {
  requireProof(canPromote(plan) && (!plan.webStaging || Number.isFinite(Date.parse(receipt?.timestamp))) &&
    receipt?.environment === 'FairSwapTest' && receipt.project === PROJECT_REFS.FairSwapTest &&
    receipt.commit === context.commit && receipt.releaseRun === context.run && receipt.releaseAttempt === context.attempt &&
    receipt.ciRun === context.ciRun && receipt.ciAttempt === context.ciAttempt &&
    receipt.migrationFile === plan.filename && receipt.candidateSha256 === plan.approvedSha &&
    digest(receipt.statementsSha256) && (plan.statementsSha256 === undefined || receipt.statementsSha256 === plan.statementsSha256) &&
    receipt.postflightVerified === true && ['apply-pending', 'verify-installed'].includes(receipt.cliDecision),
  'ROUTINE_PRODUCTION_TEST_RECEIPT_INVALID');
  return receipt.statementsSha256;
}

// Production follows the same reviewed Test release; coordinated migrations also
// require the pinned Web staging CI and deployment before the first database write.
// Read-only evidence using the existing Web Actions/Contents/Deployments credential.
// The pin is part of the reviewed Backend intent. ChatGPT merges the reviewed
// Web staging PR after Test; no Web write permission or dispatch credential.
export async function inspectRoutineWebStaging(pin, receipt, token, fetcher = fetch) {
  requireProof(validWebPin(pin) && Number.isFinite(Date.parse(receipt?.timestamp)), 'ROUTINE_WEB_PIN_INVALID');
  requireProof(typeof token === 'string' && token.length > 0, 'ROUTINE_WEB_EVIDENCE_UNAVAILABLE');
  const guardedFetch = (url, options) => fetcher(url, {...options, redirect:'error', signal:AbortSignal.timeout(8000)});
  const get = async path => {
    const response = await guardedFetch('https://api.github.com/repos/' + webRepository + path, {
      headers: {authorization:'Bearer ' + token, accept:'application/vnd.github+json'},
    });
    requireProof(response.ok, 'ROUTINE_WEB_EVIDENCE_UNAVAILABLE');
    return response.json();
  };
  const branch = await get('/git/ref/heads/staging');
  const merged = branch.object?.sha;
  requireProof(sha(merged), 'ROUTINE_WEB_STAGING_REF_INVALID');
  if (merged === pin.base) return null; // The intended staging PR has not merged yet.
  const source = await get('/git/commits/' + merged);
  requireProof(source.sha === merged && source.tree?.sha === pin.tree && source.parents?.length === 2 &&
    source.parents[0].sha === pin.base && source.parents[1].sha === pin.head, 'ROUTINE_WEB_STAGING_SOURCE_MISMATCH');
  const data = await get('/actions/workflows/ci.yml/runs?branch=staging&head_sha=' + merged + '&event=push&per_page=100');
  requireProof(Array.isArray(data.workflow_runs), 'ROUTINE_WEB_CI_EVIDENCE_INVALID');
  const run = data.workflow_runs.find(r => r.head_sha === merged && r.head_branch === 'staging' &&
    r.head_repository?.full_name === webRepository && r.event === 'push' && r.path === '.github/workflows/ci.yml');
  if (!run || run.status !== 'completed') return null;
  requireProof(run.conclusion === 'success', 'ROUTINE_WEB_STAGING_CI_FAILED');
  const deployments = await get('/deployments?sha=' + merged + '&per_page=100');
  requireProof(Array.isArray(deployments), 'ROUTINE_WEB_DEPLOYMENT_EVIDENCE_INVALID');
  const deployed = deployments.find(d => d.sha === merged && typeof d.environment === 'string' &&
    d.environment.length > 0 && d.environment !== 'Production');
  if (!deployed) return null;
  requireProof(Number.isSafeInteger(deployed.id) && deployed.id > 0 && Number.isFinite(Date.parse(deployed.created_at)),
    'ROUTINE_WEB_DEPLOYMENT_EVIDENCE_INVALID');
  requireProof(Date.parse(deployed.created_at) >= Date.parse(receipt.timestamp), 'ROUTINE_WEB_STAGING_BEFORE_TEST');
  const statuses = await get('/deployments/' + deployed.id + '/statuses?per_page=1');
  requireProof(Array.isArray(statuses), 'ROUTINE_WEB_DEPLOYMENT_EVIDENCE_INVALID');
  const status = statuses[0]?.state;
  requireProof(!['error','failure','inactive'].includes(status), 'ROUTINE_WEB_STAGING_DEPLOYMENT_FAILED');
  if (status !== 'success') return null;
  await retrieveCiRun({repository:'Web',workflowId:run.workflow_id,runId:run.id,attempt:run.run_attempt,
    commit:merged,event:'push',token}, guardedFetch);
  return {commit:merged, deploymentId:deployed.id, ciRun:run.id};
}

export async function waitForRoutineWebStaging(pin, receipt, token, fetcher = fetch,
  {attempts = 60, sleep = () => new Promise(resolve => setTimeout(resolve, 15000))} = {}) {
  for (let i = 0; i < attempts; i++) {
    const proof = await inspectRoutineWebStaging(pin, receipt, token, fetcher);
    if (proof) return proof;
    if (i + 1 < attempts) await sleep();
  }
  throw Error('ROUTINE_WEB_STAGING_NOT_READY');
}

export async function executeRoutineTest(plan, adapter, { environment = 'FairSwapTest', receipt, context } = {}) {
  requireProof(environment === 'FairSwapTest' || environment === 'FairSwapProd', 'ROUTINE_TARGET_INVALID');
  if (environment === 'FairSwapProd') {
    requireProof(requireRoutineProductionReceipt(plan, receipt, context) === plan.statementsSha256,
      'ROUTINE_PRODUCTION_STATEMENTS_MISMATCH');
  }
  const project = PROJECT_REFS[environment];
  return adapter.withWriter(project, async () => {
    if (environment === 'FairSwapProd' && plan.webStaging) {
      requireProof(typeof adapter.verifyWebStaging === 'function', 'ROUTINE_WEB_EVIDENCE_UNAVAILABLE');
      const proof = await adapter.verifyWebStaging(plan.webStaging, receipt);
      requireProof(sha(proof?.commit) && Number.isSafeInteger(proof.deploymentId) && proof.deploymentId > 0 &&
        Number.isSafeInteger(proof.ciRun) && proof.ciRun > 0, 'ROUTINE_WEB_STAGING_NOT_READY');
    }
    const ledger = await adapter.readLedger();
    const version = plan.filename.slice(0, 14);
    const baseline = ledger.filter(row => row.version !== version);
    const productionBaseline = environment === 'FairSwapProd' ? plan.productionBaselineSha256 : undefined;
    const expectedLedger = productionBaseline === undefined ? plan.testLedger : undefined;
    const expectedBaselineSha = productionBaseline ?? plan.baselineSha256;
    const approvedBaseline = expectedLedger ?? baseline;
    if (plan.postflightScope === FS01.id) {
      requireProof(baseline.some(row =>
        row.version === FS01.prerequisite && row.name === 'specialist_photo_first' &&
        row.statementsSha256 === FS01.prerequisiteStatementsSha256), 'ROUTINE_FS01_PREREQUISITE_MISSING');
    } else if (plan.postflightScope === FS01_BUDGET.id) {
      requireProof(baseline.some(row =>
        row.version === FS01_BUDGET.prerequisite && row.name === 'automatic_upload_session_rotation' &&
        row.statementsSha256 === FS01_BUDGET.prerequisiteStatementsSha256), 'ROUTINE_FS01_PREREQUISITE_MISSING');
    }
    requireProof(Array.isArray(approvedBaseline) && exactLedger(approvedBaseline, baseline) &&
      (expectedLedger !== undefined || hash(JSON.stringify(baseline)) === expectedBaselineSha),
    'ROUTINE_BASELINE_MISMATCH');
    return executePreparedMigration({
      environment, project, baseline, filename: plan.filename, bytes: plan.bytes,
      approvedSha: plan.approvedSha, statementsSha256: plan.statementsSha256,
    }, {
      // The workflow holds the same release concurrency group as manual writers.
      withWriter: (_project, task) => task(),
      observe: async () => {
        const observed = await adapter.readLedger();
        const installed = observed.some(row => row.version === version);
        const passed = await adapter.probe(plan.newRelation, plan.postflightScope) === installed;
        return { project, ledger: observed, schemaState: passed ? (installed ? 'installed' : 'baseline') : 'unknown',
          dryRun: !installed && passed ? await adapter.dryRun(plan) : undefined };
      },
      push: adapter.push,
      postflight: () => adapter.probe(plan.newRelation, plan.postflightScope),
    });
  });
}

const ledgerSql = `
  SELECT jsonb_agg(jsonb_build_object('version',version,'name',name,'statementsSha256',
    encode(sha256(convert_to(coalesce(to_jsonb(statements)::text,'null'),'UTF8')),'hex'))
    ORDER BY version) FROM supabase_migrations.schema_migrations;`;

export function routineProbeSql(relation) {
  requireProof(/^(?:public|app_security)\.[a-z_][a-z0-9_]{0,62}$/.test(relation), 'ROUTINE_INVALID_RELATION');
  return `SELECT coalesce((SELECT CASE WHEN c.relkind = 'r' AND c.relrowsecurity
    AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) AS r(role)
      WHERE has_table_privilege(r.role,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(r.role,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
    THEN 'secure' ELSE 'unsafe' END
    FROM pg_catalog.pg_class c WHERE c.oid = to_regclass('${relation}')), 'absent');`;
}

export function routineDefaultAclSql(relation, kind = 'r') {
  requireProof(['r', 'f'].includes(kind), 'ROUTINE_UNSUPPORTED_ACL_KIND');
  routineProbeSql(relation); // Validate the schema before interpolating it.
  const schema = relation.split('.')[0];
  return `SELECT coalesce(jsonb_agg(jsonb_build_object(
      'scope', defaults.scope, 'role', CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END,
      'grantor', pg_get_userbyid(acl.grantor), 'privilege', acl.privilege_type, 'grantable', acl.is_grantable
    ) ORDER BY defaults.scope, acl.grantee, acl.privilege_type, acl.grantor), '[]'::jsonb)
    FROM (SELECT 'global' AS scope, coalesce(
      (SELECT d.defaclacl FROM pg_catalog.pg_default_acl d
       WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0 AND d.defaclobjtype = '${kind}'),
      acldefault('${kind}', 'postgres'::regrole)) AS acl
      UNION ALL
      SELECT '${schema}', d.defaclacl FROM pg_catalog.pg_default_acl d
      WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = '${schema}'::regnamespace
        AND d.defaclobjtype = '${kind}') defaults
    CROSS JOIN LATERAL aclexplode(defaults.acl) acl;`;
}

export function routineDefaultGrantsSql(relation, defaults, kind = 'r') {
  requireProof(['r', 'f'].includes(kind), 'ROUTINE_UNSUPPORTED_ACL_KIND');
  routineProbeSql(relation);
  const schema = relation.split('.')[0];
  const object = kind === 'f' ? 'FUNCTIONS' : 'TABLES';
  const privileges = kind === 'f' ? ['EXECUTE'] : ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
  const roles = ['postgres', 'PUBLIC', 'anon', 'authenticated', 'service_role'];
  requireProof(Array.isArray(defaults) && defaults.every(row =>
    row && ['global', schema].includes(row.scope) && roles.includes(row.role) &&
    row.grantor === 'postgres' && privileges.includes(row.privilege) &&
    typeof row.grantable === 'boolean' && !(row.role === 'PUBLIC' && row.grantable)),
  'ROUTINE_UNSUPPORTED_DEFAULT_PRIVILEGES');
  return [`ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE ALL ON ${object} FROM postgres${kind === 'f' ? ', PUBLIC' : ''};`,
    ...defaults.map(({ scope, role, privilege, grantable }) =>
      `ALTER DEFAULT PRIVILEGES FOR ROLE postgres${scope === 'global' ? '' : ` IN SCHEMA ${schema}`}` +
      ` GRANT ${privilege} ON ${object} TO ${role}${grantable ? ' WITH GRANT OPTION' : ''};`),
  ].join('\n');
}

export function verifyRoutineRehearsal(plan, rows, relationStatus) {
  requireProof(rows?.length === 1 && rows[0].version === plan.filename.slice(0, 14) &&
    digest(rows[0].statementsSha256) && relationStatus === 'secure', 'ROUTINE_REHEARSAL_FAILED');
  return rows[0].statementsSha256;
}

export async function rehearse(plan, env, defaults, functionDefaults) {
  const temp = mkdtempSync('/tmp/fairswap-pg-');
  const data = join(temp, 'db');
  const pg = env.ROUTINE_PG_BIN;
  const cli = env.ROUTINE_SUPABASE_CLI;
  requireProof(pg?.startsWith('/') && cli?.startsWith('/'), 'ROUTINE_PINNED_TOOLS_REQUIRED');
  const run = (binary, args, input) => execFileSync(binary, args, {
    env: { PATH: env.PATH, HOME: temp, NO_COLOR: '1' }, input,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 90000,
  }).trim();
  const postgres = (tool, args, input) => run(join(pg, tool), args, input);
  let started = false;
  try {
    requireProof(postgres('postgres', ['--version']).includes('17.6') &&
      run(cli, ['--version']) === '2.117.0', 'ROUTINE_PINNED_TOOL_VERSION_MISMATCH');
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject).listen(0, '127.0.0.1', () => {
        const selected = probe.address().port;
        probe.close(() => resolve(selected));
      });
    });
    postgres('initdb', ['-D', data, '-U', 'postgres', '--auth=trust']);
    postgres('pg_ctl', ['-D', data, '-l', join(temp, 'pg.log'), '-o',
      `-k ${temp} -p ${port} -c listen_addresses=127.0.0.1`, '-w', 'start']);
    started = true;
    const url = `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
    const query = sql => postgres('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', url], sql);
    if (plan.postflightScope === FS01_BUDGET.id) await setupFs01BudgetRehearsal(query);
    else if (plan.postflightScope === FS01.id) await setupFs01Rehearsal(query);
    else query('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_security;');
    if (defaults !== undefined) query(routineDefaultGrantsSql(plan.newRelation, defaults));
    if (functionDefaults !== undefined) query(routineDefaultGrantsSql(plan.newRelation, functionDefaults, 'f'));
    const probeSql = plan.postflightScope === FS01_BUDGET.id
      ? fs01BudgetProbeSql()
      : plan.postflightScope === FS01.id ? fs01ProbeSql() : routineProbeSql(plan.newRelation);
    requireProof(query(probeSql) === 'absent', 'ROUTINE_REHEARSAL_BASELINE_MISMATCH');
    run(cli, ['init', '--workdir', temp]);
    const migrations = join(temp, 'supabase/migrations');
    mkdirSync(migrations, { recursive: true });
    writeFileSync(join(migrations, plan.filename), plan.bytes, { flag: 'wx' });
    run(cli, ['migration', 'up', '--db-url', url, '--workdir', temp]);
    return verifyRoutineRehearsal(plan, JSON.parse(query(ledgerSql)), query(probeSql));
  } finally {
    try { if (started) postgres('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']); }
    finally { rmSync(temp, { recursive: true, force: true }); }
  }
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
    (env.ROUTINE_CONSOLIDATED === 'true' || /^FairSwap-Routine-Test: yes$/m.test(event.head_commit?.message ?? '')) &&
    event.triggering_actor?.login === owner && event.head_repository?.full_name === env.GITHUB_REPOSITORY &&
    event.head_sha === env.GITHUB_SHA && git(['rev-parse', 'HEAD']).toString().trim() === env.GITHUB_SHA,
  'ROUTINE_WORKFLOW_CONTEXT_INVALID');
  const plan = selectRoutineTest({ commit: env.GITHUB_SHA, readGit: git });
  if (!plan) return;
  const environment = env.ROUTINE_ENVIRONMENT ?? 'FairSwapTest';
  requireProof(['FairSwapTest', 'FairSwapProd'].includes(environment), 'ROUTINE_TARGET_INVALID');
  const receiptContext = { commit: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    ciRun: event.id, ciAttempt: event.run_attempt };
  const priorTest = environment === 'FairSwapProd' ? JSON.parse(readFileSync('routine-test-receipt.json', 'utf8')) : undefined;
  if (environment === 'FairSwapProd') requireRoutineProductionReceipt(plan, priorTest, receiptContext);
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
    'ROUTINE_TARGET_CREDENTIALS_MISSING');
    const cert = join(temp, 'ca.pem');
    writeFileSync(cert, validateRootCertificate(env.CHAT_DB_SSL_ROOT_CERT_PEM), { mode: 0o600 });
    const target = PROJECT_REFS[environment];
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
    const defaultAclSql = routineDefaultAclSql(plan.newRelation);
    const defaults = psql(defaultAclSql);
    const functionAclSql = plan.postflightScope === FS01.id ? routineDefaultAclSql(plan.newRelation, 'f') : null;
    const functionDefaults = functionAclSql ? psql(functionAclSql) : null;
    const statementsSha256 = await rehearse(plan, env, JSON.parse(defaults),
      functionDefaults === null ? undefined : JSON.parse(functionDefaults));
    requireProof(!plan.postflightScope || statementsSha256 === (plan.postflightScope === FS01_BUDGET.id ? FS01_BUDGET.statementsSha256 : FS01.statementsSha256), 'ROUTINE_FS01_STATEMENTS_MISMATCH');
    requireProof(plan.statementsSha256 === undefined || plan.statementsSha256 === statementsSha256,
      'ROUTINE_REHEARSAL_STATEMENTS_MISMATCH');
    if (environment === 'FairSwapProd') requireProof(priorTest.statementsSha256 === statementsSha256,
      'ROUTINE_PRODUCTION_STATEMENTS_MISMATCH');
    const args = ['--db-url', url, '--workdir', temp];
    const migrations = join(temp, 'supabase/migrations');
    run('supabase', ['init', '--workdir', temp]);
    mkdirSync(migrations, { recursive: true });
    let webStagingEvidence;
    const result = await executeRoutineTest({ ...plan, statementsSha256 }, {
      withWriter: (_project, task) => task(),
      verifyWebStaging: async (pin, receipt) => {
        webStagingEvidence = await waitForRoutineWebStaging(pin, receipt, env.WEB_EVIDENCE_TOKEN);
        return webStagingEvidence;
      },
      readLedger: () => JSON.parse(psql(ledgerSql))
        .map(row => ({ version: row.version, name: row.name, statementsSha256: row.statementsSha256 })),
      probe: (relation, scope) => {
        const answer = psql(scope === FS01_BUDGET.id ? fs01BudgetProbeSql() : scope === FS01.id ? fs01ProbeSql() : routineProbeSql(relation));
        requireProof(['secure', 'absent'].includes(answer), 'ROUTINE_RELATION_SECURITY_MISMATCH');
        return answer === 'secure';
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
        if (environment === 'FairSwapProd' && plan.webStaging) {
          webStagingEvidence = await inspectRoutineWebStaging(plan.webStaging, priorTest, env.WEB_EVIDENCE_TOKEN);
          requireProof(webStagingEvidence, 'ROUTINE_WEB_STAGING_NOT_READY');
        }
        requireProof(psql(defaultAclSql) === defaults && (!functionAclSql || psql(functionAclSql) === functionDefaults),
          'ROUTINE_DEFAULT_PRIVILEGES_CHANGED');
        run('supabase', ['db', 'push', '--yes', ...args]);
        return 0;
      },
    }, { environment, receipt: priorTest, context: receiptContext });
    writeFileSync(environment === 'FairSwapTest' ? 'routine-test-receipt.json' : 'routine-prod-receipt.json', JSON.stringify({
      environment, project: target, commit: env.GITHUB_SHA, cliDecision: result,
      candidateSha256: plan.approvedSha, statementsSha256, ciRun: event.id, ciAttempt: event.run_attempt,
      postflightVerified: true, migrationFile: plan.filename, releaseRun: env.GITHUB_RUN_ID,
      releaseAttempt: env.GITHUB_RUN_ATTEMPT, timestamp: new Date().toISOString(),
      ...(plan.postflightScope ? { postflightScope: plan.postflightScope } : {}),
      ...(webStagingEvidence ? { webStagingEvidence } : {}),
    }));
    if (environment === 'FairSwapTest' && env.GITHUB_OUTPUT) {
      writeFileSync(env.GITHUB_OUTPUT, `promote=${canPromote(plan)}\nweb_required=${Boolean(plan.webStaging)}\n`, { flag: 'a' });
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.env); } catch (error) {
    // Only fixed, sanitized contract error codes are safe for release logs.
    const code = /^(?:ROUTINE|MIGRATION|CI)_[A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'ROUTINE_EXECUTION_FAILED';
    console.error(code); process.exitCode = 1;
  }
}
