#!/usr/bin/env node
// Isolated gate for supabase/forward-migrations/saved-searches-v1.
// Does NOT touch the 58 pinned baseline migrations.
//
//   node scripts/ci/run-saved-searches-v1-tests.mjs --self-test
//   node scripts/ci/run-saved-searches-v1-tests.mjs --static
//   SAVED_SEARCHES_V1_DB_URL=postgres://... node scripts/ci/run-saved-searches-v1-tests.mjs --execute
import { readdirSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = join(root, 'supabase', 'forward-migrations', 'saved-searches-v1');
const migDir = join(dir, 'supabase', 'migrations');
const prereqDir = join(root, 'supabase', 'forward-migrations', 'profile-onboarding');
const migrations = readdirSync(migDir).filter((f) => /^\d{14}_.+\.sql$/.test(f)).sort();
const prereqMigrations = readdirSync(prereqDir).filter((f) => /^\d{14}_.+\.sql$/.test(f)).sort();
const failures = [];
const fail = (m) => failures.push(m);

function staticScan() {
  const EXPECTED = ['20261207120000_saved_searches_v1.sql'];
  if (migrations.length !== EXPECTED.length || migrations.some((f, i) => f !== EXPECTED[i])) {
    fail(`forward migrations must be exactly ${EXPECTED.join(', ')}; found: ${migrations.join(', ')}`);
  }
  if (prereqMigrations.length !== 7) {
    fail(`profile-onboarding prerequisites must be 7 files; found: ${prereqMigrations.length}`);
  }
  const m1 = readFileSync(join(migDir, EXPECTED[0]), 'utf8');
  if ((m1.match(/\$\$/g) || []).length % 2 !== 0) fail(`${EXPECTED[0]}: unbalanced $$ dollar quoting`);
  if (!/^begin;/m.test(m1) || !/^commit;/m.test(m1)) fail(`${EXPECTED[0]}: missing begin/commit`);
  if (!/set local lock_timeout = '5s'/.test(m1) || !/set local statement_timeout = '30s'/.test(m1)) {
    fail(`${EXPECTED[0]}: missing timeouts`);
  }
  if (!/FORCE ROW LEVEL SECURITY/.test(m1)) fail(`${EXPECTED[0]}: missing FORCE ROW LEVEL SECURITY`);
  if (!/app_security\.normalize_saved_search_filters/.test(m1)) {
    fail(`${EXPECTED[0]}: missing normalize_saved_search_filters`);
  }
  if (!/FOR UPDATE/.test(m1) || !/v_account_status IS DISTINCT FROM 'active'/.test(m1)) {
    fail(`${EXPECTED[0]}: missing lock-time active-account check`);
  }
  if (!/app_security\.impl_save_search/.test(m1) || !/SECURITY DEFINER/i.test(m1)) {
    fail(`${EXPECTED[0]}: missing SECURITY DEFINER impl_save_search`);
  }
  if (!/public\.save_search/.test(m1)) fail(`${EXPECTED[0]}: missing public.save_search wrapper`);
  if (/https?:\/\/[a-z0-9-]+\.supabase\.co/i.test(m1)) fail(`${EXPECTED[0]}: hardcoded Supabase host`);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const HOSTED_ENV = [
  'SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY',
  'SUPABASE_PROJECT_REF', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_JWT_SECRET',
  'DATABASE_URL', 'POSTGRES_URL', 'PGHOST', 'PGHOSTADDR', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE',
];

export function checkTarget(rawUrl, env = {}) {
  if (!rawUrl) return 'SAVED_SEARCHES_V1_DB_URL is required';
  let u;
  try { u = new URL(rawUrl); } catch { return 'DB URL is not a parseable URL'; }
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') return 'DB URL must use postgres(ql)://';
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return `DB host "${u.hostname}" is not loopback`;
  if (!u.port || !/^\d+$/.test(u.port) || Number(u.port) < 1024 || Number(u.port) > 65535) {
    return 'DB URL needs an explicit unprivileged numeric port';
  }
  if (u.search || u.hash) return 'DB URL must not carry query parameters';
  if (u.pathname !== '/postgres') return 'DB name must be "postgres" on the disposable stack';
  for (const k of HOSTED_ENV) if (env[k]) return `${k} must not be set`;
  if (env.NEXT_PUBLIC_SUPABASE_URL) return 'NEXT_PUBLIC_SUPABASE_URL must not be set';
  return null;
}

function selfTest() {
  const ok = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
  const cases = [
    [ok, {}, true],
    ['postgresql://postgres:pw@db.wpppxlnbzqynvhpeuavd.supabase.co:5432/postgres', {}, false],
    ['postgresql://postgres:postgres@127.0.0.1:54322/postgres?host=db.example.com', {}, false],
    [ok, { SUPABASE_ACCESS_TOKEN: 'x' }, false],
    ['', {}, false],
  ];
  cases.forEach(([url, env, expectOk], i) => {
    const err = checkTarget(url, env);
    if (expectOk !== (err === null)) fail(`self-test case ${i}: expected ${expectOk ? 'accept' : 'reject'}`);
  });
  if (!failures.length) console.log(`self-test OK (${cases.length} allowlist cases)`);
}

function spawnPsql(url, env, sql) {
  return new Promise((resolvePromise) => {
    const child = spawn('psql', [url, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-t', '-A', '-c', sql], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolvePromise({ status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function execute() {
  const url = process.env.SAVED_SEARCHES_V1_DB_URL;
  const err = checkTarget(url, process.env);
  if (err) { console.error(`Refusing to run: ${err}`); process.exit(2); }
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PGCONNECT_TIMEOUT: '15' };
  const psql = (args) => spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-X', ...args], { encoding: 'utf8', env });

  const ext = psql(['-q', '-c', 'CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions']);
  if (ext.status !== 0) { fail(`pgtap extension unavailable: ${ext.stderr}`); return; }

  for (const f of prereqMigrations) {
    const r = psql(['-q', '-f', join(prereqDir, f)]);
    if (r.status !== 0) { fail(`apply prerequisite ${f}: ${r.stderr || r.stdout}`); return; }
  }

  for (const f of migrations) {
    const r = psql(['-q', '-f', join(migDir, f)]);
    if (r.status !== 0) { fail(`apply ${f}: ${r.stderr || r.stdout}`); return; }
  }

  const r = psql(['-q', '-t', '-A', '-f', join(dir, 'tests', 'saved_searches_v1.test.sql')]);
  const out = `${r.stdout}\n${r.stderr}`;
  process.stdout.write(out);
  if (r.status !== 0) fail('pgTAP run exited non-zero');
  if (/^not ok /m.test(out)) fail('pgTAP reported failing assertions');
  const planned = out.match(/^1\.\.(\d+)$/m);
  const ok = (out.match(/^ok /gm) || []).length;
  if (!planned || Number(planned[1]) !== ok || ok < 32) {
    fail(`pgTAP plan mismatch: planned=${planned?.[1] ?? 'none'} ok=${ok}`);
  }

  // Concurrency tests: distinct 50th-slot race, duplicate race, overflow, and deletion/save contention.
  const concUser = '55555555-5555-4555-8555-555555555e05';
  const raceUser = '66666666-6666-4666-8666-666666666f06';
  const setup = psql([
    '-q',
    '-c',
    `INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
     VALUES
     ('${concUser}', 'ss-conc@example.com', '{"provider":"email","providers":["email"]}'::jsonb,
      '{"display_name":"Conc Tester","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb, now(), now()),
     ('${raceUser}', 'ss-race@example.com', '{"provider":"email","providers":["email"]}'::jsonb,
      '{"display_name":"Race Tester","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb, now(), now());
     DO $$ DECLARE i integer; BEGIN FOR i IN 1..49 LOOP
       INSERT INTO public.saved_searches (user_id, canonical_query, filters)
       VALUES ('${concUser}', 'q=seed' || i::text, jsonb_build_object('q', 'seed' || i::text));
     END LOOP; END $$;`,
  ]);
  if (setup.status !== 0) { fail(`concurrency setup: ${setup.stderr}`); return; }

  const runAs = (uid, q) => spawnPsql(
    url,
    env,
    `SET LOCAL ROLE authenticated;
     SELECT set_config('request.jwt.claims', '{"sub":"${uid}","role":"authenticated"}', true);
     SELECT (public.save_search('${q}', jsonb_build_object('q', '${q.slice(2)}')))->>'status';`,
  );

  // 1) Distinct parallel boundary at 49/50: exactly 1 succeeds, 1 fails with SAVED_SEARCH_LIMIT_REACHED
  const distinctRace = await Promise.all([runAs(concUser, 'q=slot50a'), runAs(concUser, 'q=slot50b')]);
  const distinctOk = distinctRace.filter((x) => x.status === 0 && x.stdout.includes('saved')).length;
  const distinctLimit = distinctRace.filter((x) => x.status !== 0 && x.stderr.includes('SAVED_SEARCH_LIMIT_REACHED')).length;
  if (distinctOk !== 1 || distinctLimit !== 1) {
    fail(`distinct parallel boundary expected 1 saved + 1 limit, got: ${JSON.stringify(distinctRace)}`);
  }

  // 2) Concurrent duplicate saves of an existing query when at 50/50: all return duplicate, total remains 50
  const dupResults = await Promise.all(Array.from({ length: 4 }, () => runAs(concUser, 'q=seed1')));
  const dupCount = dupResults.filter((x) => x.status === 0 && x.stdout.includes('duplicate')).length;
  if (dupCount !== 4) {
    fail(`concurrent duplicate race expected 4 duplicate, got: ${JSON.stringify(dupResults)}`);
  }

  // 3) Concurrent distinct saves when already at 50: all 3 must fail with SAVED_SEARCH_LIMIT_REACHED
  const overResults = await Promise.all([
    runAs(concUser, 'q=over1'),
    runAs(concUser, 'q=over2'),
    runAs(concUser, 'q=over3'),
  ]);
  if (!overResults.every((x) => x.status !== 0 && x.stderr.includes('SAVED_SEARCH_LIMIT_REACHED'))) {
    fail(`concurrent quota overflow expected SAVED_SEARCH_LIMIT_REACHED, got: ${JSON.stringify(overResults)}`);
  }

  // 4) Deletion/save contention: concurrent deletion_pending + save_search leaves 0 saved searches
  const delRace = await Promise.all([
    spawnPsql(url, env, `UPDATE public.user_accounts SET account_status = 'deletion_pending' WHERE user_id = '${raceUser}';`),
    runAs(raceUser, 'q=duringdel1'),
    runAs(raceUser, 'q=duringdel2'),
  ]);
  if (delRace[0].status !== 0) {
    fail(`deletion contention update failed: ${delRace[0].stderr}`);
  }
  const remaining = psql(['-t', '-A', '-c', `SELECT count(*)::integer FROM public.saved_searches WHERE user_id = '${raceUser}';`]);
  if (remaining.status !== 0 || remaining.stdout.trim() !== '0') {
    fail(`deletion/save contention left rows behind: ${remaining.stdout} ${remaining.stderr}`);
  }

  // Verify postflight readonly SQL returns all true
  const pf = psql(['-q', '-t', '-A', '-f', join(dir, 'postflight.readonly.sql')]);
  if (pf.status !== 0) {
    fail(`postflight failed: ${pf.stderr}`);
  } else {
    try {
      const jsonLine = pf.stdout.trim();
      const obj = JSON.parse(jsonLine);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).length !== 4 || !['table_rls_forced', 'minimal_grants', 'save_search_rpc_acl', 'export_wrapper_acl'].every((k) => obj[k] === true)) {
        fail(`postflight had false values: ${jsonLine}`);
      }
    } catch (e) {
      fail(`postflight parse error: ${e.message}`);
    }
  }

  psql(['-q', '-c', `DELETE FROM auth.users WHERE id IN ('${concUser}', '${raceUser}');`]);
}

const mode = process.argv[2];
if (mode === '--self-test') selfTest();
else if (mode === '--static') staticScan();
else if (mode === '--execute') await execute();
else {
  console.error('Usage: run-saved-searches-v1-tests.mjs <--self-test|--static|--execute>');
  process.exit(2);
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`saved-searches-v1 (${mode}) OK`);
