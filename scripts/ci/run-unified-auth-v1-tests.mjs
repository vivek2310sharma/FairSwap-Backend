#!/usr/bin/env node
// Isolated gate for supabase/forward-migrations/unified-auth-v1.
// Does NOT touch the 58 pinned baseline migrations.
//
//   node scripts/ci/run-unified-auth-v1-tests.mjs --self-test
//   node scripts/ci/run-unified-auth-v1-tests.mjs --static
//   UNIFIED_AUTH_V1_DB_URL=postgres://... node scripts/ci/run-unified-auth-v1-tests.mjs --execute
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = join(root, 'supabase', 'forward-migrations', 'unified-auth-v1');
const prereqDir = join(root, 'supabase', 'forward-migrations', 'profile-onboarding');
const migrations = readdirSync(dir).filter((f) => /^\d{14}_.+\.sql$/.test(f)).sort();
const prereqMigrations = readdirSync(prereqDir).filter((f) => /^\d{14}_.+\.sql$/.test(f)).sort();
const failures = [];
const fail = (m) => failures.push(m);

function staticScan() {
  const EXPECTED = ['20261202000001_unified_auth_oauth_bootstrap.sql'];
  if (migrations.length !== EXPECTED.length || migrations.some((f, i) => f !== EXPECTED[i])) {
    fail(`forward migrations must be exactly ${EXPECTED.join(', ')}; found: ${migrations.join(', ')}`);
  }
  if (prereqMigrations.length !== 7) {
    fail(`profile-onboarding prerequisites must be 7 files; found: ${prereqMigrations.length}`);
  }
  const m1 = readFileSync(join(dir, EXPECTED[0]), 'utf8');
  if ((m1.match(/\$\$/g) || []).length % 2 !== 0) fail(`${EXPECTED[0]}: unbalanced $$ dollar quoting`);
  if (!/^begin;/m.test(m1) || !/^commit;/m.test(m1)) fail(`${EXPECTED[0]}: missing begin/commit`);
  if (!/set local lock_timeout = '5s'/.test(m1) || !/set local statement_timeout = '30s'/.test(m1)) {
    fail(`${EXPECTED[0]}: missing timeouts`);
  }
  if (!/v_provider IN \('google', 'apple'\)/.test(m1)) {
    fail(`${EXPECTED[0]}: must allow only google and apple via authoritative provider`);
  }
  if (!/ALTER COLUMN terms_accepted_at DROP NOT NULL/.test(m1)) {
    fail(`${EXPECTED[0]}: must drop NOT NULL on terms_accepted_at for pending OAuth`);
  }
  if (!/impl_get_my_policy_acceptance_status/.test(m1) || !/SECURITY DEFINER/i.test(m1)) {
    fail(`${EXPECTED[0]}: missing SECURITY DEFINER get_my_policy_acceptance_status RPC`);
  }
  if (/https?:\/\/[a-z0-9-]+\.supabase\.co/i.test(m1)) fail(`${EXPECTED[0]}: hardcoded Supabase host`);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const HOSTED_ENV = [
  'SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY',
  'SUPABASE_PROJECT_REF', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_JWT_SECRET',
  'DATABASE_URL', 'POSTGRES_URL', 'PGHOST', 'PGHOSTADDR', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE',
];

export function checkTarget(rawUrl, env = {}) {
  if (!rawUrl) return 'UNIFIED_AUTH_V1_DB_URL is required';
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

function execute() {
  const url = process.env.UNIFIED_AUTH_V1_DB_URL;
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
    const r = psql(['-q', '-f', join(dir, f)]);
    if (r.status !== 0) { fail(`apply ${f}: ${r.stderr || r.stdout}`); return; }
  }

  const r = psql(['-q', '-t', '-A', '-f', join(dir, 'tests', 'unified_auth_oauth_bootstrap.test.sql')]);
  const out = `${r.stdout}\n${r.stderr}`;
  process.stdout.write(out);
  if (r.status !== 0) fail('pgTAP run exited non-zero');
  if (/^not ok /m.test(out)) fail('pgTAP reported failing assertions');
  const planned = out.match(/^1\.\.(\d+)$/m);
  const ok = (out.match(/^ok /gm) || []).length;
  if (!planned || Number(planned[1]) !== ok || ok < 14) {
    fail(`pgTAP plan mismatch: planned=${planned?.[1] ?? 'none'} ok=${ok}`);
  }

  // Verify rollback compatibility with existing pending and accepted OAuth rows
  const setupRollback = psql([
    '-q',
    '-c',
    `INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
     VALUES ('99999999-9999-4999-8999-999999999999', 'rollback-oauth@example.com', '{"provider":"google"}'::jsonb, '{}'::jsonb, now(), now());`,
  ]);
  if (setupRollback.status !== 0) { fail(`rollback fixture setup failed: ${setupRollback.stderr}`); return; }

  const rb = psql(['-q', '-f', join(dir, 'rollback.sql')]);
  if (rb.status !== 0) { fail(`rollback.sql failed with existing pending OAuth row: ${rb.stderr}`); return; }

  const verifyRb = psql([
    '-q', '-t', '-A',
    '-c', "SELECT count(*) FROM public.user_accounts WHERE user_id = '99999999-9999-4999-8999-999999999999' AND terms_accepted_at IS NULL;",
  ]);
  if (verifyRb.status !== 0 || verifyRb.stdout.trim() !== '1') {
    fail(`rollback verification failed: ${verifyRb.stderr || verifyRb.stdout}`);
  }
}

const mode = process.argv[2];
if (mode === '--self-test') selfTest();
else if (mode === '--static') staticScan();
else if (mode === '--execute') { staticScan(); execute(); }
else { console.error('usage: --self-test | --static | --execute'); process.exit(2); }

if (failures.length) { console.error('FAIL:\n- ' + failures.join('\n- ')); process.exit(1); }
if (mode === '--static') console.log('static scan OK');
else if (mode === '--execute') console.log('unified-auth-v1 pgTAP + rollback OK');
