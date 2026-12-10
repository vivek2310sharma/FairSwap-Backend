import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {test} from 'node:test';

const workflow = name => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
// Retired workflows are preserved outside the active directory so GitHub cannot run them.
const archived = name => readFileSync(new URL(`../../docs/operations/archived-workflows/${name}.yml`, import.meta.url), 'utf8');

test('at most five workflows are active and every retired workflow is archived, not active', () => {
  const active = readdirSync(new URL('../../.github/workflows/', import.meta.url)).sort();
  assert.deepEqual(active, ['backend-ci.yml', 'backend-maintenance.yml', 'backend-scoped-token-check.yml', 'reusable-supabase-release.yml']);
  assert.ok(active.length <= 5);
  for (const name of ['azure-moderation-ci', 'chat-v2-inbox-release', 'deploy-azure-moderation', 'deploy-google-moderation',
    'fsw-sec-003-evidence-audit', 'fsw-sec-003-prelaunch', 'fsw-sec-003-protected-release']) {
    assert.ok(existsSync(new URL(`../../docs/operations/archived-workflows/${name}.yml`, import.meta.url)), name);
    assert.ok(!existsSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url)), name);
  }
});

test('the visibility-independent reusable release gates credentials by reviewed owner dispatch and target', () => {
  const yaml = workflow('reusable-supabase-release');
  assert.match(yaml, /github\.repository == 'vivek2310sharma\/FairSwap-Backend'/);
  assert.doesNotMatch(yaml, /github\.event\.repository\.(?:private|visibility)\b/);
  assert.match(yaml, /github\.ref == 'refs\/heads\/main'/);
  assert.match(yaml, /github\.actor == 'vivek2310sharma'/);
  assert.match(yaml, /github\.triggering_actor == 'vivek2310sharma'/);
  assert.match(yaml, /inputs\.approved_sha == github\.sha/);
  assert.doesNotMatch(yaml, /^ {4}environment:|secrets\.CHAT_RELEASE_AUDIT_TOKEN|SERVICE_ROLE_KEY/m);
  const jobs = yaml.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/);
  const getJob = id => {
    const block = jobs.find(block => block.startsWith(`  ${id}:\n`));
    assert.ok(block, `missing job: ${id}`);
    return block;
  };
  const routineTest = getJob('routine-test');
  const routineProd = getJob('routine-prod');
  for (const [job, target, other] of [[getJob('test'), 'TEST', 'PROD'], [getJob('production'), 'PROD', 'TEST'],
    [routineTest, 'TEST', 'PROD'], [routineProd, 'PROD', 'TEST']]) {
    for (const [context, suffix] of [['secrets', 'DB_PASSWORD'], ['secrets', 'DB_SSL_ROOT_CERT_PEM'], ['secrets', 'SUPABASE_ACCESS_TOKEN'], ['vars', 'DB_POOLER_HOST']]) {
      assert.ok(job.includes(`${context}.FAIRSWAP_${target}_${suffix}`));
      assert.ok(!job.includes(`${context}.FAIRSWAP_${other}_${suffix}`));
    }
  }
  const routineSecrets = [...new Set([...routineTest.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(match => match[1]))].sort();
  assert.deepEqual(routineSecrets, [
    'FAIRSWAP_TEST_DB_PASSWORD', 'FAIRSWAP_TEST_DB_SSL_ROOT_CERT_PEM', 'FAIRSWAP_TEST_SUPABASE_ACCESS_TOKEN',
  ]);
  const prodSecrets = [...new Set([...routineProd.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(match => match[1]))].sort();
  assert.deepEqual(prodSecrets, ['FAIRSWAP_PROD_DB_PASSWORD', 'FAIRSWAP_PROD_DB_SSL_ROOT_CERT_PEM', 'FAIRSWAP_PROD_SUPABASE_ACCESS_TOKEN', 'FAIRSWAP_WEB_EVIDENCE_TOKEN']);
  assert.ok(routineProd.includes("needs.routine-test.outputs.web_required == 'true' && secrets.FAIRSWAP_WEB_EVIDENCE_TOKEN || ''"));
  assert.doesNotMatch(routineTest, /FAIRSWAP_WEB_EVIDENCE_TOKEN/);
  assert.match(routineProd, /^    needs: routine-test$/m);
  const routineCondition = routineTest.match(/^    if: >-\n([\s\S]*?)^    runs-on:/m)?.[1];
  assert.ok(routineCondition);
  assert.deepEqual(routineCondition.trim().split(/\s+&&\s+/), [
    "github.event_name == 'workflow_run'",
    "github.repository == 'vivek2310sharma/FairSwap-Backend'",
    "github.actor == 'vivek2310sharma'",
    "github.triggering_actor == 'vivek2310sharma'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.conclusion == 'success'",
    "contains(github.event.workflow_run.head_commit.message || '', 'FairSwap-Routine-Test: yes')",
    "github.event.workflow_run.head_branch == 'main'",
    "github.event.workflow_run.head_sha == github.sha",
    "github.event.workflow_run.head_repository.full_name == github.repository",
  ]);
  const prodCondition = routineProd.match(/^    if: >-\n([\s\S]*?)^    runs-on:/m)?.[1];
  assert.deepEqual(prodCondition.trim().split(/\s+&&\s+/), ["needs.routine-test.result == 'success'", "needs.routine-test.outputs.promote == 'true'", ...routineCondition.trim().split(/\s+&&\s+/)]);
  assert.match(routineTest, /- name: Apply exact reviewed forward SQL to Test and verify\n        id: apply_test\n        if: steps\.intent\.outputs\.present == 'true'\n        env:/);
});

test('retired Chat and FSW workflows have only disabled roots and success-gated descendants', () => {
  for (const [name, roots] of [
    ['chat-v2-inbox-release', ['verify', 'audit_verify']],
    ['fsw-sec-003-protected-release', ['verify']],
    ['fsw-sec-003-prelaunch', ['verify']],
    ['fsw-sec-003-evidence-audit', ['audit']]
  ]) {
    const jobs = archived(name).split('\njobs:\n')[1].split(/\n(?=  [a-z_]+:\n)/);
    const blocked = new Set();
    const disabledRoots = [];
    for (const job of jobs) {
      const id = job.match(/^  ([a-z_]+):/)[1];
      const needs = job.match(/^    needs: (.+)$/m)?.[1];
      const condition = job.match(/^    if: [^\n]+(?:\n {6}[^\n]+)*/m)?.[0] ?? '';
      if (needs) {
        const dependencies = needs.replace(/[\[\]]/g, '').split(/,\s*/);
        assert.ok(dependencies.every(dependency => blocked.has(dependency)), `${name}/${id} needs a runnable job`);
        assert.doesNotMatch(condition, /(?:always|failure|cancelled)\s*\(/);
      } else {
        assert.match(condition, /^    if: >-\n      false &&/, `${name}/${id} must be disabled`);
        assert.doesNotMatch(condition, /\|\|/);
        disabledRoots.push(id);
      }
      blocked.add(id);
    }
    assert.deepEqual(disabledRoots, roots);
  }
});

test('cloud build and publish entry jobs are disabled and OIDC subjects stay environment-bound', () => {
  for (const [provider, entry] of [['azure', 'build-ci-and-publish'], ['google', 'build-and-verify']]) {
    const yaml = archived('deploy-' + provider + '-moderation');
    assert.ok(yaml.includes(`  ${entry}:\n    # Provider deployment is inactive. Keep the downstream environment-bound OIDC subjects.\n    if: \${{ false }}`));
    assert.match(yaml, /^    environment: FairSwapTest$/m);
    assert.match(yaml, /^    environment: FairSwapProd$/m);
    assert.doesNotMatch(yaml, /secrets\.(?:SUPABASE_(?:TEST_|PROD_)?SERVICE_ROLE_KEY|SUPABASE_SERVICE_KEY)\b/);
  }
});

test('posting maintenance is trusted-main only, separated by project, and preserves cleanup retry safety', () => {
  const yaml = workflow('backend-maintenance');
  assert.match(yaml, /schedule:\n    - cron: '17 \* \* \* \*'/);
  assert.match(yaml, /workflows: \[Reusable Supabase CLI release\]/);
  assert.doesNotMatch(yaml, /^  (?:pull_request(?:_target)?|push|workflow_dispatch):/m);
  assert.match(yaml, /^permissions:\n  contents: read$/m);
  assert.match(yaml, /cancel-in-progress: false/);
  const jobs = yaml.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/).filter(Boolean);
  assert.equal(jobs.length, 2);
  for (const [id, target, ref] of [
    ['cleanup-test', 'TEST', 'wpppxlnbzqynvhpeuavd'],
    ['cleanup-prod', 'PROD', 'kriuhwppxgxsyyrbjsau'],
  ]) {
    const job = jobs.find(block => block.startsWith(`  ${id}:\n`));
    assert.ok(job, id);
    assert.ok(job.includes("github.repository == 'vivek2310sharma/FairSwap-Backend'"));
    assert.ok(job.includes("github.ref == 'refs/heads/main'"));
    assert.ok(job.includes("github.event_name == 'schedule'"));
    assert.ok(job.includes("github.event.workflow_run.conclusion == 'success'"));
    assert.ok(job.includes('github.event.workflow_run.head_sha == github.sha'));
    assert.ok(job.includes('github.event.workflow_run.head_repository.full_name == github.repository'));
    assert.ok(job.includes('persist-credentials: false'));
    assert.ok(job.includes(`PROJECT_REF: ${ref}`));
    assert.deepEqual([...job.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(m => m[1]), [`FAIRSWAP_${target}_SUPABASE_ACCESS_TOKEN`]);
    assert.ok(job.includes('api-keys?reveal=true'));
    assert.ok(job.includes('select(.type == "secret" and .name == "default")'));
    assert.ok(job.includes('test("^sb_secret_[A-Za-z0-9_-]+$")'));
    assert.ok(job.includes('if length == 1 then .[0] else empty end'));
    assert.ok(!job.includes('select(.name == "service_role")'));
    assert.ok(job.includes('::add-mask::$key'));
    assert.ok(job.indexOf('unset SUPABASE_ACCESS_TOKEN') < job.indexOf('node scripts/cleanup-posting-v2.mjs --execute'));
    assert.ok(job.includes('node scripts/cleanup-posting-v2.mjs --execute --project-ref="$PROJECT_REF"'));
  }
  assert.match(jobs[1], /^    needs: cleanup-test$/m);
});
