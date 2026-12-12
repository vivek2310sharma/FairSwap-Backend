import {FS01, FS01_BUDGET, fs01ProbeSql, fs01BudgetProbeSql} from './fs01-delivery.mjs';
import {DATABASE_PARITY_SCOPE, DATABASE_PARITY_POSTFLIGHT_KEYS, databaseParityPostflightSql} from './post-ad-database-parity.mjs';
import {releaseV3Leaf, releaseV3GoodsBatch} from './v3-leaf-release.mjs';
// Reusable Supabase CLI release and postflight verification script.
// Does not deploy automatically unless executed in deployment phase.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, chmodSync, readdirSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {validateRootCertificate} from './fsw-sec-003-prelaunch.mjs';
import {V3_ACTIVATION_CORRECTION, CANDIDATES, adoptionAttestation, getAdoption, getCandidate, planDispatch, verifyCandidateSha, PROJECT_REFS, MOBILE_CATALOGUE_CANDIDATE, V3_TEST_DIAGNOSTIC_LEDGER, V3_PRODUCTION_BATCH, V3_PRODUCTION_SEQUENCE, V3_IDENTITY_PREREQUISITE} from './reusable-candidates.mjs';
import {verifyCoordinatedWebForProduction} from './reusable-workflow-guards.mjs';
import {
  assertLedgerOrdering, parseLedgerVersions, assertStageInputs, requireStageEvidence, postflightQuery, runAccessoriesPostflight, runLivePreflight, verifyHistoryPreserved, verifyAccessoriesLedger
} from './accessories-v1-release.mjs';

import {runWearablesV11Preflight, runWearablesV11Postflight} from './wearables-v11-release.mjs';
import {runTabletsV2Preflight, runTabletsV2Postflight, verifyTabletsV2Web} from './tablets-v2-release.mjs';
import {readTabletsLedger, runTabletsPostflight, runTabletsPreflight, verifyTabletsLedger} from './tablets-v1-release.mjs';
import {ADOPTED_STATUS, assertCliSupportsIncludeAll, assertLedgerTail, assertMobilePhonesProvenance, assertSwitchingPrerequisite, runWearablesPostflight, runWearablesPreflight} from './wearables-v1-release.mjs';

import {CATALOGUE_CANDIDATE,CATALOGUE_SCOPE,runCataloguePreflight,runCataloguePostflight} from './taxonomy-v2-catalogue-release.mjs';
import {TAXONOMY_CANDIDATE,TAXONOMY_SCOPE,runTaxonomyPreflight,runTaxonomyPostflight} from './taxonomy-v2-release.mjs';
import {readValiditySnapshot, verifyValidityPostflight, VALIDITY_SCOPE} from './listing-validity-365-release.mjs';
import {
  IDV_DIGILOCKER_CANDIDATE, IDV_DIGILOCKER_INSTALLED_SCOPE, IDV_DIGILOCKER_SCOPE, IDV_DIGILOCKER_V2_CANDIDATE, IDV_DIGILOCKER_V2_SCOPE,
  assertIdvDigilockerLedger, assertIdvDigilockerTestInstalled, idvDigilockerReceiptFields, runIdvDigilockerInstalledCheck,
  runIdvDigilockerPostflight, runIdvDigilockerPreflight, runIdvDigilockerV2Postflight, runIdvDigilockerV2Preflight,
  ENFORCE_VERIFIED_ACTOR_STATES, IDV_DIGILOCKER_REQUIRED_CANDIDATE, IDV_DIGILOCKER_REQUIRED_SCOPE, assertIdvDigilockerRequiredLedger, enforceVerifiedActorState,
  idvDigilockerEvolvedVariant, idvDigilockerRequiredReceiptFields, runIdvDigilockerRequiredPostflight, runIdvDigilockerRequiredPreflight,
  IDV_DIGILOCKER_ACR_CANDIDATE, IDV_DIGILOCKER_ACR_SCOPE, IDV_DIGILOCKER_ACR_LEDGER, assertIdvDigilockerAcrLedger, idvAcrLedgerState,
  idvDigilockerAcrReceiptFields, runIdvDigilockerAcrPostflight, runIdvDigilockerAcrPreflight,
  IDV_DIGILOCKER_REQUEST_CANDIDATE, IDV_DIGILOCKER_REQUEST_SCOPE, assertIdvDigilockerRequestLedger,
  idvDigilockerRequestReceiptFields, runIdvDigilockerRequestPostflight, runIdvDigilockerRequestPreflight
} from './idv-digilocker-v1-release.mjs';

import {verifyV3ProductionEvidence, v3ProductionState} from './v3-production-evidence.mjs';
import {IDV_PROD_CANDIDATE, IDV_PROD_SCOPE, runIdvProdPreflight, runIdvProdPostflight} from './idv-digilocker-production-release.mjs';

import {
  MODERATION_WORKER, MODERATION_ENTRY, MODERATION_IMPORT_MAP,
  MODERATION_WORKER_CANDIDATE, moderationBundleSha,
  EMAIL_WORKER, EMAIL_WORKER_ENTRY, EMAIL_WORKER_IMPORT_MAP,
  EMAIL_WORKER_CANDIDATE, emailWorkerBundleSha,
} from './reusable-candidates.mjs';

const productionBatch = Symbol('V3 Production batch');

export async function releaseV3ProductionBatch(options = {}) {
  const context = options.context ?? process.env;
  if (options.environment !== 'FairSwapProd' || options.candidateId !== V3_PRODUCTION_BATCH ||
      context.TARGET !== 'production' || context.GITHUB_ACTIONS !== 'true' ||
      context.GITHUB_EVENT_NAME !== 'workflow_dispatch' || context.GITHUB_REF !== 'refs/heads/main' ||
      context.GITHUB_REPOSITORY !== 'vivek2310sharma/FairSwap-Backend' ||
      context.GITHUB_WORKFLOW_REF !== 'vivek2310sharma/FairSwap-Backend/.github/workflows/reusable-supabase-release.yml@refs/heads/main' ||
      context.GITHUB_ACTOR !== 'vivek2310sharma' || context.GITHUB_TRIGGERING_ACTOR !== 'vivek2310sharma') {
    throw new Error('V3_PRODUCTION_BATCH_CONTEXT_REQUIRED');
  }
  const evidence = verifyV3ProductionEvidence(root, context.EXPECTED_SHA);
  const receiptDir = options.receiptDir ?? resolve('release-receipts');
  const manifest = [];
  for (const candidateId of V3_PRODUCTION_SEQUENCE) {
    await releaseReusable({...options, context, candidateId, receiptDir, [productionBatch]: evidence});
    const filename = `${candidateId}-fairswapprod.json`;
    manifest.push(`${sha(readFileSync(join(receiptDir, filename)))}  ${filename}\n`);
    writeFileSync(join(receiptDir, 'SHA256SUMS_fairswapprod'), manifest.join(''), {mode: 0o600});
  }
}

export const REFS = PROJECT_REFS;

const root = fileURLToPath(new URL('../../', import.meta.url));

function sha(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function subprocessFailure(result, phase) {
  const raw = String(result.stderr ?? '') + '\n' + String(result.stdout ?? '');
  const state = raw.match(/(?:ERROR|FATAL):\s+([0-9A-Z]{5})\b|\bSQLSTATE\s+([0-9A-Z]{5})\b/);
  const sqlState = state?.[1] ?? state?.[2];
  const states = {
    '42601': 'SQL_SYNTAX',
    '42703': 'SQL_COLUMN',
    '42883': 'SQL_FUNCTION',
    '42P01': 'SQL_RELATION',
    '42501': 'SQL_PERMISSION',
    '25006': 'READ_ONLY',
    '57014': 'TIMEOUT',
    '28P01': 'AUTHENTICATION',
    '28000': 'AUTHENTICATION'
  };
  const kind = states[sqlState] ?? (
    /password authentication failed|invalid password|tenant or user not found/i.test(raw) ? 'AUTHENTICATION' :
    /certificate|SSL|TLS/i.test(raw) ? 'TLS' :
    /could not translate host|Name or service not known|no such host/i.test(raw) ? 'DNS' :
    phase === 'link' && /\b(?:HTTP(?: status)?\s*[:=]?\s*|status(?: code)?\s*[:=]?\s*|unexpected (?:login )?status\s*[:=]?\s*)(401|403)\b|\b(?:unauthorized|forbidden)\b/i.test(raw) ? 'API_AUTHORIZATION' :
    /connection.*(?:failed|refused|timed out)/i.test(raw) ? 'CONNECTION' :
    result.error?.code === 'ENOENT' ? 'TOOL_MISSING' :
    result.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'EXIT'
  );
  return new Error(`REUSABLE_SUBPROCESS_${phase.toUpperCase()}_${kind}_FAILED`);
}

export function parsePendingDryRun(dryRunCombinedOutput, expectedFilename) {
  // Capture all potential migration filename tokens from stdout and stderr combined
  const pending = [...new Set(dryRunCombinedOutput.match(/\b\d{14}_[A-Za-z0-9_-]+\.sql\b/g) ?? [])];
  if (pending.length !== 1 || pending[0] !== expectedFilename) {
    throw new Error(`REUSABLE_RELEASE_DRY_RUN_MISMATCH: expected exactly [${expectedFilename}], found [${pending.join(', ')}]`);
  }
  return pending;
}

function unwrapBackticks(str) {
  if (str.startsWith('`') && str.endsWith('`') && str.length >= 2) {
    // Balanced backticks only
    return str.slice(1, -1);
  }
  return str;
}

export function verifyLedgerVersion(ledgerOutput, expectedVersion) {
  // Require a recognized Supabase CLI table header: LOCAL | REMOTE | TIME (UTC)
  // Accepts optional balanced backticks on header tokens or cell tokens
  const lines = ledgerOutput.split('\n');
  const headerIdx = lines.findIndex(line => {
    const parts = line.split('|').map(s => unwrapBackticks(s.trim()).toUpperCase());
    return parts.length >= 3 && parts[0] === 'LOCAL' && parts[1] === 'REMOTE' && parts[2].startsWith('TIME');
  });

  if (headerIdx === -1) {
    throw new Error('REUSABLE_RELEASE_LEDGER_HEADER_MISSING: expected LOCAL | REMOTE | TIME (UTC) table');
  }

  // Scan rows following the header and divider
  let candidateMatches = 0;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine || rawLine.startsWith('---') || rawLine.startsWith('===') || rawLine.startsWith('Connecting')) {
      continue;
    }
    const cols = rawLine.split('|').map(s => s.trim());
    if (cols.length < 3) {
      continue;
    }
    const rawLocal = cols[0];
    const rawRemote = cols[1];

    // Check for unbalanced backticks (e.g. `20261102000000 or 20261102000000`)
    const localHasUnbalanced = (rawLocal.startsWith('`') !== rawLocal.endsWith('`')) || (rawLocal.match(/`/g)?.length !== 2 && rawLocal.includes('`'));
    const remoteHasUnbalanced = (rawRemote.startsWith('`') !== rawRemote.endsWith('`')) || (rawRemote.match(/`/g)?.length !== 2 && rawRemote.includes('`'));
    if (localHasUnbalanced || remoteHasUnbalanced) {
      throw new Error(`REUSABLE_RELEASE_LEDGER_MALFORMED_ROW: unbalanced backticks in row "${rawLine}"`);
    }

    const localCol = unwrapBackticks(rawLocal);
    const remoteCol = unwrapBackticks(rawRemote);

    const localIsCandidate = (localCol === expectedVersion);
    const remoteIsCandidate = (remoteCol === expectedVersion);

    // Fail closed on partial matches (e.g. version prefix/suffix)
    if (!localIsCandidate && localCol.includes(expectedVersion)) {
      throw new Error(`REUSABLE_RELEASE_LEDGER_PARTIAL_MATCH: ${localCol}`);
    }
    if (!remoteIsCandidate && remoteCol.includes(expectedVersion)) {
      throw new Error(`REUSABLE_RELEASE_LEDGER_PARTIAL_MATCH: ${remoteCol}`);
    }

    if (localIsCandidate || remoteIsCandidate) {
      // Must be present in both LOCAL and REMOTE
      if (!localIsCandidate || !remoteIsCandidate) {
        throw new Error(`REUSABLE_RELEASE_LEDGER_UNSYNCHRONIZED: LOCAL=${localCol}, REMOTE=${remoteCol}`);
      }
      candidateMatches++;
    }
  }

  // Exactly one candidate row where both LOCAL and REMOTE equal expectedVersion
  if (candidateMatches === 0) {
    throw new Error(`REUSABLE_RELEASE_EXACT_LEDGER_ENTRY_MISSING: version ${expectedVersion}`);
  }
  if (candidateMatches > 1) {
    throw new Error(`REUSABLE_RELEASE_LEDGER_DUPLICATE_ROW: found ${candidateMatches} rows for ${expectedVersion}`);
  }
}

const MOBILE_CATALOGUE_COUNTS = {before: [21, 100], after: [27, 1473]};
const SHA256 = /^[a-f0-9]{64}$/;
const MOBILE_CATALOGUE_SCOPE = 'mobile-catalogue-v1-integrity';

export function verifyCorrectionTestReceipt(receipt, context) {
  return verifyMobileCatalogueTestReceipt(receipt, context, 'v3-provider-neutral-activation');
}
export function verifyMobileCatalogueTestReceipt(receipt, context, candidateId = MOBILE_CATALOGUE_CANDIDATE) {
  const scope = candidateId === 'v3-provider-neutral-activation' ? 'v3-correction-integrity' : MOBILE_CATALOGUE_SCOPE;
  return verifySqlPromotionReceipt(receipt, context, getCandidate(candidateId), scope,
    'REUSABLE_RELEASE_MOBILE_CATALOGUE_TEST_RECEIPT_INVALID');
}

export function verifySqlPromotionReceipt(receipt, context, candidate, scope = candidate.verifiedSqlPromotion,
  error = 'REUSABLE_RELEASE_SQL_PROMOTION_TEST_RECEIPT_INVALID') {
  const digest = receipt?.ledgerStatementsSha256;
  const resumed = (Boolean(candidate.verifiedSqlPromotion) || candidate.orderedSql) && receipt?.status === 'ALREADY_APPLIED_VERIFIED';
  const pending = resumed ? [] : [candidate.filename];
  if (!scope || !/^[a-f0-9]{40}$/.test(context.GITHUB_SHA ?? '') ||
      !/^[1-9]\d*$/.test(context.GITHUB_RUN_ID ?? '') ||
      !/^[1-9]\d*$/.test(context.GITHUB_RUN_ATTEMPT ?? '') ||
      receipt?.environment !== 'FairSwapTest' || receipt.projectRef !== REFS.FairSwapTest ||
      receipt.candidateId !== candidate.id || receipt.migrationVersion !== candidate.version ||
      receipt.migrationFile !== candidate.filename || receipt.migrationSha256 !== candidate.sha256 ||
      receipt.reviewedCommit !== context.GITHUB_SHA || receipt.releaseWorkflowRun !== context.GITHUB_RUN_ID ||
      receipt.releaseWorkflowAttempt !== context.GITHUB_RUN_ATTEMPT ||
      (!resumed && receipt.status !== 'APPLIED_CLI_LEDGER_POSTFLIGHT_VERIFIED') ||
      receipt.postflightVerified !== true || receipt.postflightScope !== scope ||
      !Array.isArray(receipt.dryRunPending) || receipt.dryRunPending.length !== pending.length ||
      pending.some((file, index) => receipt.dryRunPending[index] !== file) ||
      !SHA256.test(digest ?? '') ||
      (candidate.verifiedSqlPromotion && digest !== candidate.statementsSha256)) {
    throw new Error(error);
  }
  return digest;
}

// Keep fingerprints in process memory. Release receipts and errors contain no listing identities or row contents.
export function readMobileCatalogueSnapshot(exec, stage) {
  const output = exec(`-- mobile-catalogue-integrity
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL TIME ZONE 'UTC';
WITH protected_tables AS (
  SELECT oid, relname, relowner, relacl, relrowsecurity, relforcerowsecurity
  FROM pg_catalog.pg_class
  WHERE oid IN ('public.phone_brands'::regclass, 'public.phone_models'::regclass, 'public.listing_mobile_contexts'::regclass)
), protected_functions AS (
  SELECT oid, proname, proowner, proacl, pg_get_functiondef(oid) AS definition
  FROM pg_catalog.pg_proc
  WHERE oid IN ('public.posting_v2_catalogue()'::regprocedure,
                'public.submit_mobile_v2(jsonb)'::regprocedure,
                'public.admin_phone_catalogue(text,jsonb)'::regprocedure)
)
SELECT jsonb_build_object(
  'brands', (SELECT coalesce(jsonb_agg(encode(sha256(convert_to(to_jsonb(b)::text, 'UTF8')), 'hex')), '[]')
    FROM public.phone_brands b),
  'models', (SELECT coalesce(jsonb_agg(encode(sha256(convert_to(to_jsonb(m)::text, 'UTF8')), 'hex')), '[]')
    FROM public.phone_models m),
  'listingReferences', (SELECT coalesce(jsonb_agg(encode(sha256(convert_to(
    jsonb_build_array(c.listing_id, c.brand_id, c.model_id)::text, 'UTF8')), 'hex')), '[]')
    FROM public.listing_mobile_contexts c),
  'fallbacks', NOT EXISTS (
    SELECT 1 FROM public.phone_brands b LEFT JOIN public.phone_models m ON m.brand_id = b.id AND m.other
    GROUP BY b.id HAVING count(m.id) <> 1 OR (b.enabled AND NOT coalesce(bool_or(m.enabled), false))),
  'referencesValid', NOT EXISTS (
    SELECT 1 FROM public.listing_mobile_contexts c
    LEFT JOIN public.phone_models m ON (m.id, m.brand_id) = (c.model_id, c.brand_id)
    LEFT JOIN public.listings l ON l.id = c.listing_id
    WHERE m.id IS NULL OR l.id IS NULL),
  'visibleBrands', (SELECT count(*) FROM public.phone_brands WHERE enabled),
  'visibleModels', (SELECT count(*) FROM public.phone_models m
    JOIN public.phone_brands b ON b.id = m.brand_id WHERE m.enabled AND b.enabled),
  'sellerPermissions', (
    (SELECT count(*) = 3 AND bool_and(relrowsecurity AND relforcerowsecurity) FROM protected_tables)
    AND NOT EXISTS (
      SELECT 1 FROM protected_tables t CROSS JOIN (VALUES ('anon'), ('authenticated')) AS roles(role)
      WHERE has_table_privilege(role::name, t.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
        OR has_any_column_privilege(role::name, t.oid, 'INSERT,UPDATE'))
    AND NOT has_any_column_privilege('anon', 'public.phone_brands', 'SELECT')
    AND NOT has_any_column_privilege('anon', 'public.phone_models', 'SELECT')
    AND has_function_privilege('authenticated', 'public.submit_mobile_v2(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.submit_mobile_v2(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.posting_v2_catalogue()', 'EXECUTE')),
  'security', encode(sha256(convert_to(jsonb_build_object(
    'tables', (SELECT jsonb_agg(to_jsonb(t) ORDER BY relname) FROM protected_tables t),
    'columns', (SELECT jsonb_agg(jsonb_build_array(attrelid, attnum, attacl) ORDER BY attrelid, attnum)
      FROM pg_catalog.pg_attribute WHERE attrelid IN (SELECT oid FROM protected_tables) AND attnum > 0),
    'policies', (SELECT jsonb_agg(to_jsonb(p) ORDER BY tablename, policyname) FROM pg_catalog.pg_policies p
      WHERE schemaname = 'public' AND tablename IN (SELECT relname FROM protected_tables)),
    'functions', (SELECT jsonb_agg(to_jsonb(f) ORDER BY proname) FROM protected_functions f)
  )::text, 'UTF8')), 'hex')
);
SET LOCAL ROLE authenticated;
SELECT jsonb_build_object('enabled', catalogue->'enabled', 'version', catalogue->'version',
  'selection', catalogue->'selection', 'brands', jsonb_array_length(catalogue->'brands'),
  'models', jsonb_array_length(catalogue->'models'))
FROM (SELECT public.posting_v2_catalogue() AS catalogue) seller;
COMMIT;`);
  try {
    const lines = output.trim().split('\n');
    if (lines.length !== 2) throw new Error();
    const [snapshot, seller] = lines.map(line => JSON.parse(line));
    const [brands, models] = MOBILE_CATALOGUE_COUNTS[stage];
    const fingerprintSet = rows => Array.isArray(rows) && rows.every(row => SHA256.test(row)) &&
      new Set(rows).size === rows.length;
    if (!fingerprintSet(snapshot.brands) || snapshot.brands.length !== brands ||
        !fingerprintSet(snapshot.models) || snapshot.models.length !== models ||
        !fingerprintSet(snapshot.listingReferences) || !SHA256.test(snapshot.security) ||
        snapshot.fallbacks !== true || snapshot.referencesValid !== true || snapshot.sellerPermissions !== true ||
        seller.enabled !== true || seller.version !== 2 ||
        seller.selection?.category !== 'mobiles' || seller.selection?.subcategory !== 'mobile-phones' ||
        seller.selection?.version !== 2 || seller.brands !== snapshot.visibleBrands ||
        seller.models !== snapshot.visibleModels) throw new Error();
    return snapshot;
  } catch {
    throw new Error(`REUSABLE_RELEASE_MOBILE_CATALOGUE_${stage.toUpperCase()}_INVALID`);
  }
}

export function verifyMobileCataloguePostflight(before, exec) {
  if (!before) throw new Error('REUSABLE_RELEASE_MOBILE_CATALOGUE_BASELINE_REQUIRED');
  const after = readMobileCatalogueSnapshot(exec, 'after');
  for (const key of ['brands', 'models', 'listingReferences']) {
    const retained = new Set(after[key]);
    if (!before[key].every(fingerprint => retained.has(fingerprint))) {
      throw new Error(`REUSABLE_RELEASE_MOBILE_CATALOGUE_EXISTING_ROWS_CHANGED: ${key}`);
    }
  }
  if (before.security !== after.security) throw new Error('REUSABLE_RELEASE_MOBILE_CATALOGUE_PERMISSIONS_CHANGED');
  return {verified: true};
}

function verifyDisabledV3(count, exec, production = false) {
  const raw = exec(`
    BEGIN READ ONLY;
    SET LOCAL statement_timeout = '15s';
    SELECT jsonb_build_object(
      'contracts', count(*)::integer,
      'disabled', count(*) FILTER (
        WHERE NOT g.enabled AND c.slug=g.slug AND p.slug=g.parent_slug
          AND c.macro_category=coalesce(to_jsonb(g)->>'macro_category','goods') AND c.posting_flow=coalesce(to_jsonb(g)->>'posting_flow','generic')
          AND NOT c.is_active AND NOT c.new_listing_enabled AND c.status='coming_soon'
      )::integer
      ${production ? `, 'security', (
        select count(*)=2 and coalesce(bool_and(c.relrowsecurity and c.relforcerowsecurity
          and not has_table_privilege('anon',c.oid,'SELECT, INSERT, UPDATE, DELETE')
          and not has_table_privilege('authenticated',c.oid,'SELECT, INSERT, UPDATE, DELETE')
          and not has_table_privilege('service_role',c.oid,'SELECT, INSERT, UPDATE, DELETE')),false)
        from pg_class c where c.oid in ('app_security.ordinary_goods_contracts_v3'::regclass,
          'app_security.ordinary_goods_sessions_v3'::regclass)
      ) and exists (
        select 1 from pg_trigger t where t.tgrelid='public.listings'::regclass and t.tgenabled='O'
          and t.tgfoid='app_security.ordinary_goods_listing_guard_v3()'::regprocedure
          and t.tgtype=21 and not t.tgisinternal
      )` : ''}
    )::text
    FROM app_security.ordinary_goods_contracts_v3 g
    LEFT JOIN public.categories c ON c.id=g.category_id
    LEFT JOIN public.categories p ON p.id=c.parent_id;
    COMMIT;
  `);
  const result = JSON.parse(raw.trim());
  if (result?.contracts !== count || result?.disabled !== count || (production && result.security !== true)) {
    throw new Error('REUSABLE_RELEASE_V3_DISABLED_CONTRACT_MISMATCH');
  }
  return {contracts: result.contracts, disabled: result.disabled};
}

export async function verifyRemotePostflight(environment, candidateId, psqlUrl, env, runner, catalogueBefore) {
  const candidate = getCandidate(candidateId);
  if (candidate.unifiedAuthV1) {
    if (!['FairSwapTest', 'FairSwapProd'].includes(environment)) throw new Error('UNIFIED_AUTH_INVALID_ENVIRONMENT');
    const verified = psqlQuery(`BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT (
        (SELECT count(*) = 3 AND bool_and(is_nullable = 'YES')
          FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_accounts'
          AND column_name IN ('terms_accepted_at', 'terms_version', 'privacy_policy_version'))
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
          WHERE conrelid = 'public.user_accounts'::regclass
            AND conname = 'chk_user_accounts_consent_completeness' AND convalidated)
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_trigger t ON t.tgfoid = p.oid
          WHERE p.oid = 'public.handle_new_user()'::regprocedure
            AND md5(p.prosrc) = '216e263aea185b194712f361fbf3fccf'
            AND p.prosecdef AND 'search_path=""' = ANY(p.proconfig)
            AND t.tgrelid = 'auth.users'::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O')
        AND NOT has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE')
        AND NOT has_function_privilege('authenticated', 'public.handle_new_user()', 'EXECUTE')
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc
          WHERE oid = 'app_security.impl_get_my_policy_acceptance_status()'::regprocedure
            AND md5(prosrc) = '7bd16c2f2874fef06127a0ba81448047'
            AND prosecdef AND provolatile = 's' AND 'search_path=""' = ANY(proconfig))
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc
          WHERE oid = 'public.get_my_policy_acceptance_status()'::regprocedure
            AND md5(prosrc) = 'e38be63feb4945c96cdd5251e80b75c1'
            AND NOT prosecdef AND provolatile = 's' AND 'search_path=""' = ANY(proconfig))
        AND has_function_privilege('authenticated', 'public.get_my_policy_acceptance_status()', 'EXECUTE')
        AND has_function_privilege('authenticated', 'app_security.impl_get_my_policy_acceptance_status()', 'EXECUTE')
        AND NOT has_function_privilege('anon', 'public.get_my_policy_acceptance_status()', 'EXECUTE')
        AND NOT has_function_privilege('anon', 'app_security.impl_get_my_policy_acceptance_status()', 'EXECUTE')
        AND NOT has_table_privilege('authenticated', 'public.policy_acceptance_records', 'SELECT')
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_policy
          WHERE polrelid = 'public.listings'::regclass AND polname = 'listings_insert_policy'
            AND position('has_current_policy_acceptance' in pg_catalog.pg_get_expr(polwithcheck, polrelid)) > 0)
      )::text;
      COMMIT;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('UNIFIED_AUTH_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === FS01.id || candidate.id === FS01_BUDGET.id) {
    const probe = candidate.id === FS01_BUDGET.id ? fs01BudgetProbeSql() : fs01ProbeSql();
    const status = psqlQuery(`BEGIN READ ONLY; SET LOCAL statement_timeout = '15s';
${probe}
COMMIT;`,
      psqlUrl, env, runner, 'postflight_sql').trim();
    if (status !== 'secure') throw new Error('FS01_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'listing-review-outcome-email') {
    const verified = psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select (
        exists (
          select 1 from pg_catalog.pg_trigger t
          join pg_catalog.pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = 'public.listing_status_transitions'::regclass
            and t.tgname = 'trg_email_outbox_listing_transition' and t.tgenabled = 'O'
            and pg_catalog.md5(p.prosrc) = 'e2cbb0d26aa8af33ab46f96cd545db33'
        ) and exists (
          select 1 from pg_catalog.pg_trigger t
          join pg_catalog.pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = 'public.listing_moderation_results'::regclass
            and t.tgname = 'trg_email_outbox_listing_review_outcome' and t.tgenabled = 'O'
            and pg_catalog.md5(p.prosrc) = '4694187193da8586664f601770153dfe'
            and p.prosecdef and 'search_path=""' = any(p.proconfig)
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
        )
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('LISTING_REVIEW_OUTCOME_EMAIL_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'ordinary-goods-manual-approval') {
    const verified = psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select exists (
        select 1 from pg_catalog.pg_class c
        where c.oid = pg_catalog.to_regclass('app_security.ordinary_goods_manual_approvals')
          and c.relrowsecurity and c.relforcerowsecurity
          and pg_catalog.strpos(pg_catalog.pg_get_functiondef(
            'app_security.impl_moderate_listing_reviewed(uuid,text,text,integer,public.listing_status_enum)'::regprocedure
          ), 'INSERT INTO app_security.ordinary_goods_manual_approvals') > 0
          and pg_catalog.strpos(pg_catalog.pg_get_functiondef(
            'app_security.ordinary_goods_listing_guard_v3()'::regprocedure
          ), 'receipt_id = manual_receipt') > 0
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('ORDINARY_GOODS_MANUAL_APPROVAL_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'pets-only-manual-review') {
    const verified = psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select (
        (select count(*) = 2 from app_security.ordinary_goods_contracts_v3
          where slug in ('v2-dogs','v2-other-pets') and moderation_mode = 'staff_intake')
        and not exists (select 1 from app_security.ordinary_goods_contracts_v3
          where slug not in ('v2-dogs','v2-other-pets') and moderation_mode is distinct from 'five_check')
        and exists (select 1 from pg_catalog.pg_constraint
          where conrelid = 'app_security.ordinary_goods_contracts_v3'::regclass
            and conname = 'goods_v3_macro_check' and convalidated)
        and exists (
          select 1 from pg_catalog.pg_proc p
          where p.oid = 'app_security.impl_finalize_moderation_result_azure_v1(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)'::regprocedure
            and p.prosecdef and 'search_path=""' = any(p.proconfig)
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
            and pg_catalog.strpos(p.prosrc, 'RESTRICTED_CATEGORY_MANUAL_REVIEW') = 0
            and pg_catalog.strpos(p.prosrc, 'family_review_permits') > 0
            and pg_catalog.strpos(p.prosrc, $needle$v_category_record.slug in ('v2-dogs', 'v2-other-pets')$needle$) > 0
        )
        and exists (
          select 1 from pg_catalog.pg_proc p
          where p.oid = 'app_security.ordinary_goods_listing_guard_v3()'::regprocedure
            and p.prosecdef and 'search_path=""' = any(p.proconfig)
            and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
            and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
            and pg_catalog.strpos(p.prosrc, $needle$r.decision='routed_to_admin'$needle$) > 0
            and pg_catalog.strpos(p.prosrc, 'not g.draft_only') > 0
            and pg_catalog.strpos(p.prosrc, $needle$g.macro_category = 'goods' and g.moderation_mode = 'five_check'$needle$) > 0
        )
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('PETS_ONLY_MANUAL_REVIEW_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'optional-appliance-capacity') {
    const result = JSON.parse(psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select jsonb_build_object(
        'capacity_optional',(select count(*) = 3 and bool_and(f->>'kind' = 'number' and f->'required' = 'false'::jsonb
            and f->>'label' = e.label and (f->>'min')::numeric = e.min and (f->>'max')::numeric = e.max)
          from app_security.ordinary_goods_contracts_v3 g
          join (values ('v2-refrigerators','Capacity (litres)',1.0::numeric,2000.0::numeric),
                      ('v2-washing-machines','Load capacity (kg)',1.0::numeric,100.0::numeric),
                      ('v2-air-conditioners','Cooling capacity (tonnes)',0.1::numeric,25.0::numeric)) as e(slug,label,min,max) on e.slug = g.slug
          cross join lateral jsonb_array_elements(g.fields) f
          where f->>'key' = 'capacity'),
        'fields_exact',(select count(*) = 3 and bool_and(g.fields = e.fields)
          from app_security.ordinary_goods_contracts_v3 g
          join (values ('v2-refrigerators','[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Capacity (litres)","required":false,"kind":"number","min":1.0,"max":2000.0},{"key":"door_type","label":"Door type","required":false,"kind":"text"}]'::jsonb),
                      ('v2-washing-machines','[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Load capacity (kg)","required":false,"kind":"number","min":1.0,"max":100.0},{"key":"load_type","label":"Load type","required":false,"kind":"text"}]'::jsonb),
                      ('v2-air-conditioners','[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Cooling capacity (tonnes)","required":false,"kind":"number","min":0.1,"max":25.0},{"key":"unit_type","label":"Unit type","required":false,"kind":"text"}]'::jsonb)) as e(slug,fields) on e.slug = g.slug),
        'tv_screen_required',exists(select 1 from app_security.ordinary_goods_contracts_v3 g, jsonb_array_elements(g.fields) f
          where g.slug = 'v2-tvs' and f->>'key' = 'screen' and f->'required' = 'true'::jsonb),
        'flags_preserved',(select count(*) = 3 and bool_and(g.revision = 1 and g.posting_flow = 'generic'
            and g.moderation_mode = 'five_check' and not g.draft_only)
          from app_security.ordinary_goods_contracts_v3 g
          where g.slug in ('v2-refrigerators','v2-washing-machines','v2-air-conditioners'))
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!result || !['capacity_optional', 'fields_exact', 'tv_screen_required', 'flags_preserved'].every(key => result[key] === true))
      throw new Error('OPTIONAL_APPLIANCE_CAPACITY_POSTFLIGHT_FAILED');
    return {status: 'PASS'};
  }
  if (candidate.id === 'openai-moderation-budget') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/openai-moderation-budget/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 4 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_OPENAI_MODERATION_BUDGET_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'catalogue-fields-461') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/tablets-v2/catalogue-fields-461.postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 2 || checks.tablet_catalogue !== true || checks.ordinary_goods_fields !== true)
      throw new Error('REUSABLE_RELEASE_CATALOGUE_FIELDS_461_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'posting-validation') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/posting-validation/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 4 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_POSTING_VALIDATION_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'upload-session-rotation-cleanup') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/upload-session-rotation-cleanup/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 10 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_UPLOAD_SESSION_ROTATION_CLEANUP_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'saved-searches-v1') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/saved-searches-v1/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 4 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_SAVED_SEARCHES_V1_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'batch-photo-edits') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/batch-photo-edits/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 4 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_BATCH_PHOTO_EDITS_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'specialist-photo-first') {
    const sql = readFileSync(new URL('../../supabase/forward-migrations/specialist-photo-first/postflight.readonly.sql', import.meta.url), 'utf8');
    const checks = JSON.parse(psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql').trim());
    if (!checks || Object.keys(checks).length !== 5 || !Object.values(checks).every(value => value === true))
      throw new Error('REUSABLE_RELEASE_SPECIALIST_PHOTO_FIRST_POSTFLIGHT_FAILED');
    return checks;
  }
  if (candidate.id === 'backend-cleanup-v1') {
    const verified = psqlQuery(`BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT (
        pg_catalog.to_regclass('public.idx_support_tickets_user') IS NULL
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_index
          WHERE indexrelid = pg_catalog.to_regclass('public.idx_support_tickets_quota')
            AND indrelid = 'public.support_tickets'::regclass AND indisvalid AND indisready
        )
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_trigger t ON t.tgfoid = p.oid
          WHERE p.oid = 'public.generate_postal_source_record_key()'::regprocedure
            AND 'search_path=""' = ANY(p.proconfig)
            AND t.tgrelid = 'public.india_postal_data'::regclass
            AND t.tgname = 'trg_india_postal_data_source_record_key' AND t.tgenabled = 'O'
        )
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_index
          WHERE indexrelid = pg_catalog.to_regclass('public.idx_moderation_requests_claim_expiry')
            AND indrelid = 'public.listing_moderation_requests'::regclass AND indisvalid AND indisready
        )
        AND EXISTS (
          SELECT 1 FROM cron.job WHERE jobname = 'process-moderation-queue-retries'
            AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(command, 'UTF8')), 'hex')
                = '6fdca1fd46cf6b47e32764e234fbbb63b88bc07b79df98b76237843644cbc89a'
        )
      )::text;
      COMMIT;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('BACKEND_CLEANUP_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'backend-trigger-acl-v1') {
    const requireTestOnly = environment === 'FairSwapTest';
    const verified = psqlQuery(`BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      WITH specs(signature, required_in_env) AS (
        VALUES
          ('public.handle_listing_before_insert()', true),
          ('public.handle_listing_before_update()', true),
          ('public.handle_listing_media_after_insert()', true),
          ('public.handle_listing_media_after_processing_update()', true),
          ('public.handle_listing_media_before_delete()', true),
          ('public.handle_listing_media_before_insert()', true),
          ('public.handle_listing_media_reorder_statement()', true),
          ('public.handle_listing_moderation_enqueue()', true),
          ('public.handle_listing_slug_change()', true),
          ('public.handle_listing_status_transition()', true),
          ('public.rls_auto_enable()', true),
          ('public.trg_fn_listing_transition_notification()', true),
          ('public.validate_listing_cover_photo()', true),
          ('public.handle_support_message_before_insert()', ${requireTestOnly}),
          ('public.handle_support_ticket_before_insert()', ${requireTestOnly})
      ), resolved AS (
        SELECT s.signature, s.required_in_env, pg_catalog.to_regprocedure(s.signature) AS oid
        FROM specs s
      )
      SELECT (
        EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
        AND count(*) = 15
        AND bool_and(
          CASE
            WHEN r.oid IS NULL THEN NOT r.required_in_env
            ELSE EXISTS (
              SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = r.oid
                AND p.prorettype = ANY (ARRAY[
                  'pg_catalog.trigger'::regtype,
                  'pg_catalog.event_trigger'::regtype
                ])
            )
            AND NOT pg_catalog.has_function_privilege('public', r.oid, 'EXECUTE')
            AND NOT pg_catalog.has_function_privilege('anon', r.oid, 'EXECUTE')
            AND NOT pg_catalog.has_function_privilege('authenticated', r.oid, 'EXECUTE')
            AND CASE
              WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
                THEN pg_catalog.has_function_privilege('service_role', r.oid, 'EXECUTE')
              ELSE false
            END
          END
        )
      )::text
      FROM resolved r;
      COMMIT;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('TRIGGER_ACL_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'idv-revocation-read-cleanup-v1') {
    const verified = psqlQuery(`BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      WITH claim_proc AS (
        SELECT pg_catalog.to_regprocedure('public.server_idv_claim_revocation_retries(integer,integer)') AS oid
      )
      SELECT (
        pg_catalog.to_regprocedure('public.server_idv_get_pending_revocation_retries(integer)') IS NULL
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
        AND EXISTS (
          SELECT 1
          FROM claim_proc c
          JOIN pg_catalog.pg_proc p ON p.oid = c.oid
          WHERE c.oid IS NOT NULL
            AND p.prosecdef
            AND 'search_path=""' = ANY(p.proconfig)
            AND NOT pg_catalog.has_function_privilege('public', c.oid, 'EXECUTE')
            AND NOT pg_catalog.has_function_privilege('anon', c.oid, 'EXECUTE')
            AND NOT pg_catalog.has_function_privilege('authenticated', c.oid, 'EXECUTE')
            AND pg_catalog.has_function_privilege('service_role', c.oid, 'EXECUTE')
        )
      )::text;
      COMMIT;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('IDV_REVOCATION_READ_CLEANUP_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.id === 'moderation-v2-retirement-v1') {
    const verified = psqlQuery(`BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT (
        (SELECT setting_value FROM public.app_system_settings WHERE setting_key = 'moderation_v2_enabled') = 'false'
        AND (SELECT setting_value FROM public.app_system_settings WHERE setting_key = 'moderation_v2_mode') = 'disabled'
        AND (SELECT setting_value FROM public.app_system_settings WHERE setting_key = 'moderation_automation_enabled') IN ('true', 'false')
        AND NOT EXISTS (SELECT 1 FROM app_moderation_v2.policy_registry WHERE is_approved = true)
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_trigger t
          JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
          JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE NOT t.tgisinternal
            AND t.tgenabled <> 'D'
            AND c.relnamespace <> n.oid
            AND n.nspname = 'app_moderation_v2'
        )
        AND pg_catalog.to_regprocedure('public.claim_moderation_v2_input(text,text,integer)') IS NULL
        AND pg_catalog.to_regprocedure('public.heartbeat_moderation_v2_input(text,uuid,uuid,text,integer)') IS NULL
        AND pg_catalog.to_regprocedure('public.finalize_moderation_v2_input(text,uuid,uuid,text,jsonb)') IS NULL
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid = 'public.listings'::regclass
            AND tgname = 'trg_listing_moderation_enqueue'
            AND NOT tgisinternal AND tgenabled = 'O'
        )
        AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid = 'public.listing_moderation_requests'::regclass
            AND tgname = 'trg_moderation_request_immediate_dispatch'
            AND NOT tgisinternal AND tgenabled = 'O'
        )
        AND (
          SELECT count(*) = 3 AND bool_and(rowsecurity)
          FROM pg_catalog.pg_tables
          WHERE schemaname = 'app_moderation_v2'
            AND tablename IN ('requests', 'input_claims', 'input_results')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.listings l
          WHERE l.status = 'pending_review'::public.listing_status_enum
            AND EXISTS (SELECT 1 FROM app_moderation_v2.requests v2r WHERE v2r.listing_id = l.id)
            AND NOT EXISTS (
              SELECT 1 FROM public.listing_moderation_requests r
              WHERE r.listing_id = l.id
                AND r.listing_revision = l.revision
                AND r.status IN ('pending', 'claimed', 'retry', 'completed', 'failed')
            )
        )
      )::text;
      COMMIT;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('MODERATION_V2_RETIREMENT_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.accountSecurityEmail) {
    const query = [
      'BEGIN READ ONLY;',
      "SET LOCAL statement_timeout = '15s';",
      "SELECT jsonb_build_object(",
      "  'queue_rls', EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass('public.security_email_outbox') AND c.relrowsecurity AND c.relforcerowsecurity),",
      "  'clients_denied', NOT has_table_privilege('anon','public.security_email_outbox','SELECT') AND NOT has_table_privilege('anon','public.security_email_outbox','INSERT') AND NOT has_table_privilege('authenticated','public.security_email_outbox','SELECT') AND NOT has_table_privilege('authenticated','public.security_email_outbox','INSERT'),",
      "  'service_can_claim', has_table_privilege('service_role','public.security_email_outbox','SELECT') AND has_table_privilege('service_role','public.security_email_outbox','UPDATE'),",
      "  'confirmation_trigger', EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'trg_auth_user_signup_security_email' AND t.tgenabled IN ('O','A') AND t.tgfoid = to_regprocedure('app_security.trg_fn_enqueue_signup_security_email()')),",
      "  'rpc_permissions', (SELECT count(*) = 4 AND bool_and(to_regprocedure(v.signature) IS NOT NULL AND NOT has_function_privilege('anon',to_regprocedure(v.signature),'EXECUTE') AND NOT has_function_privilege('authenticated',to_regprocedure(v.signature),'EXECUTE') AND has_function_privilege('service_role',to_regprocedure(v.signature),'EXECUTE')) FROM (VALUES ('public.claim_security_email_outbox_batch(integer,uuid,integer)'),('public.claim_security_email_outbox_job_by_id(uuid,uuid,integer)'),('public.complete_security_email_outbox_job(uuid,uuid,text)'),('public.fail_security_email_outbox_job(uuid,uuid,text,integer,text,boolean,integer,integer)')) AS v(signature)),",
      "  'legacy_queue', to_regclass('public.email_outbox') IS NOT NULL AND to_regprocedure('public.claim_email_outbox_batch(integer,uuid,integer)') IS NOT NULL,",
      "  'scheduler', EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'process-email-outbox-retries' AND active),",
      "  'migration_record', EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261122213000' AND name = 'account_security_digilocker_email_outbox'),",
      "  'event_integrity', NOT EXISTS (SELECT 1 FROM public.security_email_outbox WHERE event_type <> 'account_security_digilocker')",
      ")::text;",
      'COMMIT;'
    ].join('\n');
    let state;
    try { state = JSON.parse(psqlQuery(query, psqlUrl, env, runner, 'postflight_sql').trim()); }
    catch { throw new Error('ACCOUNT_SECURITY_EMAIL_POSTFLIGHT_UNREADABLE'); }
    if (!state || Object.keys(state).length !== 9 || Object.values(state).some(value => value !== true))
      throw new Error('ACCOUNT_SECURITY_EMAIL_POSTFLIGHT_FAILED');
    return {status:'PASS', scope:'confirmed-signup-security-email-rls-and-queue'};
  }
  if (candidateId === 'v3-provider-neutral-activation') {
    const checks = V3_ACTIVATION_CORRECTION.functions.map(([sig,digest]) =>
      `EXISTS(SELECT FROM pg_proc WHERE oid=to_regprocedure('${sig}') AND md5(prosrc)='${digest}' AND prosecdef AND proconfig @> ARRAY['search_path=""']::text[])`).join(' AND ');
    const result = psqlQuery(`BEGIN READ ONLY; SET LOCAL statement_timeout='15s'; SELECT (${checks})::text; COMMIT;`, psqlUrl, env, runner, 'postflight_sql');
    if (result.trim() !== 'true') throw Error('V3_CORRECTION_POSTFLIGHT_FAILED');
    return {status:'PASS'};
  }
  if (candidateId === V3_IDENTITY_PREREQUISITE) {
    return v3ProductionState(sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'), {beforeProperty: true});
  }
  if (candidate.canonicalFamilyChooser) {
    const result = JSON.parse(psqlQuery(`begin read only;
      select jsonb_build_object(
        'environment_lifecycle',to_regclass('app_security.${environment === 'FairSwapTest' ? 'test' : 'production'}_submission_policies') is not null
          and to_regprocedure('${environment === 'FairSwapTest' ? 'public.seller_submit_listing(uuid,integer)' : 'public.seller_submit_family_listing(uuid,integer)'}') is not null
          and to_regclass('app_security.${environment === 'FairSwapTest' ? 'production' : 'test'}_submission_policies') is null,
        'private_helper',not has_function_privilege('anon','app_security.canonical_family_chooser_v1(text)','EXECUTE')
          and not has_function_privilege('authenticated','app_security.canonical_family_chooser_v1(text)','EXECUTE'),
        'no_direct_writes',(select count(*)=5 and bool_and(not c.new_listing_enabled and not app_security.ordinary_goods_available_v3(c.id))
          from public.categories c where c.slug in ('v2-cars','v2-motorcycles-scooters','v2-houses-apartments','v2-pg-hostels-guest-houses','v2-flatmates-shared-rooms')),
        'positive_readiness',(select count(*)=5 and bool_and(app_security.canonical_family_chooser_v1(n->>'slug') and (n->>'posting_enabled')::boolean and n->>'status'='live')
          from jsonb_array_elements(public.get_category_catalogue_v2()->'nodes') n
          where n->>'slug' in ('v2-cars','v2-motorcycles-scooters','v2-houses-apartments','v2-pg-hostels-guest-houses','v2-flatmates-shared-rooms')));
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim());
    if (result.environment_lifecycle !== true || result.private_helper !== true || result.no_direct_writes !== true || result.positive_readiness !== true)
      throw new Error('REUSABLE_RELEASE_FAMILY_CHOOSER_POSTFLIGHT_FAILED');
    return result;
  }
  if (candidate.postAdFamilyPhotoParity) {
    if (environment !== 'FairSwapTest') throw new Error('REUSABLE_RELEASE_TEST_ONLY_CANDIDATE');
    const result = JSON.parse(psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select jsonb_build_object(
        'family_photo_parity', exists(
          select 1 from pg_catalog.pg_proc
          where oid = pg_catalog.to_regprocedure('app_security.impl_submit_test_family(uuid,integer)')
            and position('total not between 1 and 8 or total<>ready' in prosrc) > 0
        )
      );
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim());
    if (result.family_photo_parity !== true) {
      throw new Error('REUSABLE_RELEASE_FAMILY_PHOTO_PARITY_POSTFLIGHT_FAILED');
    }
    return result;
  }
  if (candidate.communicationGatewayV2) {
    const verified = psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select (
        to_regclass('public.email_outbox') is not null
        and to_regclass('public.security_email_outbox') is not null
        and (select count(*) = 4 and bool_and(c.relrowsecurity
          and not has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          and not has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname in ('email_providers', 'email_provider_usage',
            'email_delivery_attempts', 'email_suppressions'))
        and (select count(*) = 4 and bool_and(
          daily_budget = 0 and period_budget = 0
          and (provider = 'resend' or gateway_activated_at is null)
          and (provider <> 'resend' or not enabled)
          and (provider <> 'loops' or enabled or suspended_reason is not null))
          from public.email_providers)
        and not exists (
          select 1 from pg_catalog.pg_constraint
          where conrelid = 'public.email_providers'::regclass
            and contype = 'c'
            and pg_catalog.pg_get_constraintdef(oid) ~ '\\m(?:20|40|120|240|500|3300)\\M'
        )
        and (select bool_and(to_regprocedure(s) is not null
          and has_function_privilege('service_role', to_regprocedure(s), 'EXECUTE')
          and not has_function_privilege('anon', to_regprocedure(s), 'EXECUTE')
          and not has_function_privilege('authenticated', to_regprocedure(s), 'EXECUTE'))
          from (values ('public.email_gateway_activated(boolean,text,text[])'),
           ('public.reserve_email_gateway_attempt(text,uuid,uuid,text[],text)'),
           ('public.finish_email_gateway_attempt(text,uuid,uuid,uuid,text,text,integer,integer)'),
           ('public.record_email_gateway_event(text,uuid,text,text)')) as signatures(s))
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('COMMUNICATION_GATEWAY_V2_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.communicationGateway) {
    const verified = psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select (
        to_regclass('public.email_outbox') is not null
        and to_regclass('public.security_email_outbox') is not null
        and (select count(*) = 4 and bool_and(c.relrowsecurity
          and not has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          and not has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname in ('email_providers', 'email_provider_usage',
            'email_delivery_attempts', 'email_suppressions'))
        and (select count(*) = 4 and bool_and(environment = 'test' and gateway_activated_at is null
          and enabled = (provider in ('mailtrap', 'brevo'))
          and daily_budget = case provider when 'mailtrap' then 20 when 'brevo' then 40 else 0 end
          and period_budget = case when provider in ('mailtrap', 'loops') then 500 else 0 end)
          from public.email_providers)
        and (select bool_and(to_regprocedure(s) is not null
          and has_function_privilege('service_role', to_regprocedure(s), 'EXECUTE')
          and not has_function_privilege('anon', to_regprocedure(s), 'EXECUTE')
          and not has_function_privilege('authenticated', to_regprocedure(s), 'EXECUTE'))
          from (values ('public.email_gateway_activated(boolean,text,text[])'),
           ('public.reserve_email_gateway_attempt(text,uuid,uuid,text[],text)'),
           ('public.finish_email_gateway_attempt(text,uuid,uuid,uuid,text,text,integer,integer)'),
           ('public.record_email_gateway_event(text,uuid,text,text)')) as signatures(s))
      )::text;
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim();
    if (verified !== 'true') throw new Error('COMMUNICATION_GATEWAY_POSTFLIGHT_FAILED');
    return {status: 'verified'};
  }
  if (candidate.postAdDatabaseParity) {
    const result = JSON.parse(psqlQuery(databaseParityPostflightSql(environment), psqlUrl, env, runner, 'postflight_sql').trim());
    if (!DATABASE_PARITY_POSTFLIGHT_KEYS.every(key => result[key] === true))
      throw new Error('REUSABLE_RELEASE_DATABASE_PARITY_POSTFLIGHT_FAILED');
    return result;
  }
  if (candidate.postAdQualityRelease) {
    const result = JSON.parse(psqlQuery(`begin read only;
      set local statement_timeout = '15s';
      select jsonb_build_object(
        'catalogue_leaf_count',(select count(*) from jsonb_array_elements(public.get_category_catalogue_v2()->'nodes') n where (n->>'posting_enabled')::boolean),
        'owner_context',exists(select 1 from pg_proc where oid=to_regprocedure('app_security.impl_get_seller_ordinary_goods_context(uuid)')
          and prosecdef and provolatile='s' and proconfig @> ARRAY['search_path=""']::text[]
          and position('v_seller_id is distinct from v_caller' in prosrc)>0 and position('auth.uid()' in prosrc)>0)
          and exists(select 1 from pg_proc where oid=to_regprocedure('public.get_seller_ordinary_goods_context(uuid)')
            and not prosecdef and provolatile='s' and proconfig @> ARRAY['search_path=""']::text[]),
        'owner_acl',has_function_privilege('authenticated','public.get_seller_ordinary_goods_context(uuid)','EXECUTE')
          and has_function_privilege('authenticated','app_security.impl_get_seller_ordinary_goods_context(uuid)','EXECUTE')
          and not has_function_privilege('anon','public.get_seller_ordinary_goods_context(uuid)','EXECUTE')
          and not has_function_privilege('anon','app_security.impl_get_seller_ordinary_goods_context(uuid)','EXECUTE')
          and not has_function_privilege('service_role','public.get_seller_ordinary_goods_context(uuid)','EXECUTE')
          and not has_function_privilege('service_role','app_security.impl_get_seller_ordinary_goods_context(uuid)','EXECUTE'),
        'conditional_safety',exists(select 1 from pg_proc where oid=to_regprocedure('app_security.validate_ordinary_goods_v3(uuid,text,text,text,text,integer,jsonb)')
          and position('v2-aquariums-fish-supplies' in prosrc)>0 and position('Not applicable (non-folding)' in prosrc)>0
          and position('no adoption fee' in prosrc)>0),
        'rehoming',exists(select 1 from pg_proc where oid=to_regprocedure('app_security.impl_seller_submit_listing(uuid)')
          and position('adoption_rehoming' in prosrc)>0)
          and (select count(*)=2 and bool_and(enabled and not draft_only and posting_flow='adoption_rehoming')
            from app_security.ordinary_goods_contracts_v3 where slug in ('v2-dogs','v2-other-pets')),
        'staff_intake_guard',exists(select 1 from pg_proc where proname='bounded_goods_staff_intake_guard_v3' and prosecdef),
        'folding_contract',exists(select 1 from app_security.ordinary_goods_contracts_v3 g, jsonb_array_elements(g.fields) f
          where g.slug='v2-strollers-prams' and f->>'key'='folding' and f->'required'='true'::jsonb and f->'choices' ? 'Not applicable (non-folding)'));
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim());
    if (result.catalogue_leaf_count !== 63 || !['owner_context','owner_acl','conditional_safety','rehoming','staff_intake_guard','folding_contract'].every(key => result[key] === true))
      throw new Error('POST_AD_QUALITY_POSTFLIGHT_FAILED');
    return {status: 'PASS', catalogue_leaf_count: result.catalogue_leaf_count};
  }
  if (candidate.remainingCategoriesLaunch) {
    const result = JSON.parse(psqlQuery(`begin read only;
      select jsonb_build_object(
        'catalogue_leaf_count',(select count(*) from jsonb_array_elements(public.get_category_catalogue_v2()->'nodes') n where (n->>'posting_enabled')::boolean),
        'dogs_rehoming',exists(select 1 from app_security.ordinary_goods_contracts_v3 where slug='v2-dogs' and posting_flow='adoption_rehoming' and enabled and not draft_only),
        'other_pets_rehoming',exists(select 1 from app_security.ordinary_goods_contracts_v3 where slug='v2-other-pets' and posting_flow='adoption_rehoming' and enabled and not draft_only),
        'staff_intake_guard',exists(select 1 from pg_proc where proname='bounded_goods_staff_intake_guard_v3' and prosecdef)
      );
      commit;`, psqlUrl, env, runner, 'postflight_sql').trim());
    if (result.catalogue_leaf_count !== 63 || !result.dogs_rehoming || !result.other_pets_rehoming || !result.staff_intake_guard) {
      throw new Error('REUSABLE_RELEASE_REMAINING_CATEGORIES_POSTFLIGHT_FAILED');
    }
    return {status: 'PASS', catalogue_leaf_count: result.catalogue_leaf_count};
  }
  if (candidate.unifiedPublishingV3) {
    return verifyDisabledV3(candidate.unifiedPublishingV3.count,
      sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'), environment === 'FairSwapProd');
  }
  if (candidate.id === 'moderation-analytics-v1') {
    // Read-only SQL query to verify exact function attributes, empty search_path, volatility, definer/invoker, and permissions.
    // Uses standard PostgreSQL array containment: p.proconfig @> ARRAY['search_path=""']::text[]
    const query = `
      BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT jsonb_build_object(
        'public_signature_exact', (
          SELECT count(*) = 1 FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_type t ON t.oid = p.prorettype
          WHERE n.nspname = 'public'
            AND p.proname = 'get_admin_moderation_analytics'
            AND NOT p.prosecdef
            AND p.provolatile = 's'
            AND t.typname = 'jsonb'
            AND p.pronargs = 1
            AND pg_get_function_identity_arguments(p.oid) = 'filter_range text'
            AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'app_security_signature_exact', (
          SELECT count(*) = 1 FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_type t ON t.oid = p.prorettype
          WHERE n.nspname = 'app_security'
            AND p.proname = 'get_admin_moderation_analytics'
            AND p.prosecdef
            AND p.provolatile = 's'
            AND t.typname = 'jsonb'
            AND p.pronargs = 1
            AND pg_get_function_identity_arguments(p.oid) = 'p_filter_range text'
            AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'no_public_execute', (
          SELECT has_function_privilege('public', 'public.get_admin_moderation_analytics(text)', 'EXECUTE') = false
            AND has_function_privilege('public', 'app_security.get_admin_moderation_analytics(text)', 'EXECUTE') = false
        ),
        'no_anon_execute', (
          SELECT has_function_privilege('anon', 'public.get_admin_moderation_analytics(text)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'app_security.get_admin_moderation_analytics(text)', 'EXECUTE') = false
        ),
        'auth_can_execute', (
          SELECT has_function_privilege('authenticated', 'public.get_admin_moderation_analytics(text)', 'EXECUTE') = true
            AND has_function_privilege('authenticated', 'app_security.get_admin_moderation_analytics(text)', 'EXECUTE') = true
        )
      )::text;
      COMMIT;
    `;
    let rawOutput;
    if (runner) {
      rawOutput = runner('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], env);
    } else {
      const res = spawnSync('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], {env, encoding: 'utf8'});
      if (res.status !== 0) {
        throw subprocessFailure(res, 'postflight_sql');
      }
      rawOutput = res.stdout;
    }

    let check;
    try {
      check = JSON.parse(rawOutput.trim());
    } catch {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_INVALID_RESPONSE');
    }
    if (!check.public_signature_exact || !check.app_security_signature_exact || !check.no_public_execute || !check.no_anon_execute || !check.auth_can_execute) {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
    }
    return check;
  }
  if (candidate.id === 'moderation-azure-v1') {
    // Read-only SQL query to verify Azure Moderation V1 authoritative gate & tables:
    // 1. app_security.listing_media_verified_hashes (RLS, exact privileges SELECT, INSERT, UPDATE, DELETE)
    // 2. app_security.listing_moderation_scan_receipts (RLS, exact privileges SELECT, INSERT, UPDATE, DELETE)
    // 3. Exact RPC signatures, search_path='', and EXECUTE permissions
    const query = `
      BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT jsonb_build_object(
        'verified_hashes_table_rls', (
          SELECT c.relrowsecurity AND c.relforcerowsecurity
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app_security' AND c.relname = 'listing_media_verified_hashes'
        ),
        'scan_receipts_table_rls', (
          SELECT c.relrowsecurity AND c.relforcerowsecurity
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app_security' AND c.relname = 'listing_moderation_scan_receipts'
        ),
        'tables_no_anon', (
          SELECT has_table_privilege('anon', 'app_security.listing_media_verified_hashes', 'SELECT') = false
            AND has_table_privilege('anon', 'app_security.listing_media_verified_hashes', 'INSERT') = false
            AND has_table_privilege('anon', 'app_security.listing_media_verified_hashes', 'UPDATE') = false
            AND has_table_privilege('anon', 'app_security.listing_media_verified_hashes', 'DELETE') = false
            AND has_table_privilege('anon', 'app_security.listing_moderation_scan_receipts', 'SELECT') = false
            AND has_table_privilege('anon', 'app_security.listing_moderation_scan_receipts', 'INSERT') = false
            AND has_table_privilege('anon', 'app_security.listing_moderation_scan_receipts', 'UPDATE') = false
            AND has_table_privilege('anon', 'app_security.listing_moderation_scan_receipts', 'DELETE') = false
        ),
        'tables_no_auth', (
          SELECT has_table_privilege('authenticated', 'app_security.listing_media_verified_hashes', 'SELECT') = false
            AND has_table_privilege('authenticated', 'app_security.listing_media_verified_hashes', 'INSERT') = false
            AND has_table_privilege('authenticated', 'app_security.listing_media_verified_hashes', 'UPDATE') = false
            AND has_table_privilege('authenticated', 'app_security.listing_media_verified_hashes', 'DELETE') = false
            AND has_table_privilege('authenticated', 'app_security.listing_moderation_scan_receipts', 'SELECT') = false
            AND has_table_privilege('authenticated', 'app_security.listing_moderation_scan_receipts', 'INSERT') = false
            AND has_table_privilege('authenticated', 'app_security.listing_moderation_scan_receipts', 'UPDATE') = false
            AND has_table_privilege('authenticated', 'app_security.listing_moderation_scan_receipts', 'DELETE') = false
        ),
        'tables_service_role_all_ops', (
          SELECT has_table_privilege('service_role', 'app_security.listing_media_verified_hashes', 'SELECT') = true
            AND has_table_privilege('service_role', 'app_security.listing_media_verified_hashes', 'INSERT') = true
            AND has_table_privilege('service_role', 'app_security.listing_media_verified_hashes', 'UPDATE') = true
            AND has_table_privilege('service_role', 'app_security.listing_media_verified_hashes', 'DELETE') = true
            AND has_table_privilege('service_role', 'app_security.listing_moderation_scan_receipts', 'SELECT') = true
            AND has_table_privilege('service_role', 'app_security.listing_moderation_scan_receipts', 'INSERT') = true
            AND has_table_privilege('service_role', 'app_security.listing_moderation_scan_receipts', 'UPDATE') = true
            AND has_table_privilege('service_role', 'app_security.listing_moderation_scan_receipts', 'DELETE') = true
        ),
        'registrar_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'register_moderation_scan_receipt'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'finalizer_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'impl_finalize_moderation_result'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'rpc_exact_signatures', (
          SELECT to_regprocedure('app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)') IS NOT NULL
            AND to_regprocedure('public.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)') IS NOT NULL
            AND to_regprocedure('app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)') IS NOT NULL
            AND to_regprocedure('public.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)') IS NOT NULL
        ),
        'registrar_no_public', (
          SELECT has_function_privilege('public', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('public', 'public.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'public.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'public.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
        ),
        'registrar_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = true
            AND has_function_privilege('service_role', 'public.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = true
        ),
        'finalizer_no_public', (
          SELECT has_function_privilege('public', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('public', 'public.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'public.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'public.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
        ),
        'finalizer_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = true
            AND has_function_privilege('service_role', 'public.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = true
        )
      )::text;
      COMMIT;
    `;
    let rawOutput;
    if (runner) {
      rawOutput = runner('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], env);
    } else {
      const res = spawnSync('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], {env, encoding: 'utf8'});
      if (res.status !== 0) {
        throw subprocessFailure(res, 'postflight_sql');
      }
      rawOutput = res.stdout;
    }

    let check;
    try {
      check = JSON.parse(rawOutput.trim());
    } catch {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_INVALID_RESPONSE');
    }
    if (
      !check.verified_hashes_table_rls ||
      !check.scan_receipts_table_rls ||
      !check.tables_no_anon ||
      !check.tables_no_auth ||
      !check.tables_service_role_all_ops ||
      !check.registrar_search_path ||
      !check.finalizer_search_path ||
      !check.rpc_exact_signatures ||
      !check.registrar_no_public ||
      !check.registrar_service_role ||
      !check.finalizer_no_public ||
      !check.finalizer_service_role
    ) {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
    }
    return check;
  }
  if (candidate.id === 'moderation-switching-v1') {
    const query = `
      BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT jsonb_build_object(
        'system_settings_azure_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_azure_enabled' AND setting_value = 'false'
        ),
        'system_settings_google_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_google_cloud_enabled' AND setting_value = 'false'
        ),
        'system_settings_automation_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_automation_enabled'
        ),
        'registrar_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'register_moderation_scan_receipt'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'finalizer_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'impl_finalize_moderation_result'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'registrar_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = true
            AND has_function_privilege('public', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
        ),
        'finalizer_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = true
            AND has_function_privilege('public', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
        ),
        'finalizer_contains_baseline_logic', (
          SELECT count(*) >= 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname IN ('impl_finalize_moderation_result', 'impl_finalize_moderation_result_azure_v1')
            AND p.prosrc LIKE '%baseline_two_check%' AND p.prosrc LIKE '%india_baseline_v1.0.0%'
        )
      )::text;
      COMMIT;
    `;
    let rawOutput;
    if (runner) {
      rawOutput = runner('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], env);
    } else {
      const res = spawnSync('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], {env, encoding: 'utf8'});
      if (res.status !== 0) {
        throw subprocessFailure(res, 'postflight_sql');
      }
      rawOutput = res.stdout;
    }

    let check;
    try {
      check = JSON.parse(rawOutput.trim());
    } catch {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_INVALID_RESPONSE');
    }

    if (
      !check.system_settings_azure_exists ||
      !check.system_settings_google_exists ||
      !check.system_settings_automation_exists ||
      !check.registrar_search_path ||
      !check.finalizer_search_path ||
      !check.registrar_service_role ||
      !check.finalizer_service_role ||
      !check.finalizer_contains_baseline_logic
    ) {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
    }
    return check;
  }
  if (candidate.id === 'moderation-google-cloud-v1') {
    const query = `
      BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT jsonb_build_object(
        'system_settings_google_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_google_cloud_enabled' AND setting_value = 'false'
        ),
        'system_settings_azure_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_azure_enabled'
        ),
        'system_settings_automation_exists', (
          SELECT count(*) = 1 FROM public.app_system_settings
          WHERE setting_key = 'moderation_automation_enabled'
        ),
        'registrar_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'register_moderation_scan_receipt'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'finalizer_search_path', (
          SELECT count(*) = 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname = 'impl_finalize_moderation_result'
            AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']::text[]
        ),
        'registrar_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = true
            AND has_function_privilege('public', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'app_security.register_moderation_scan_receipt(uuid,uuid,uuid,integer,uuid,text,text,text,text,text[],text[],jsonb,jsonb,jsonb,integer)', 'EXECUTE') = false
        ),
        'finalizer_service_role', (
          SELECT has_function_privilege('service_role', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = true
            AND has_function_privilege('public', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('anon', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
            AND has_function_privilege('authenticated', 'app_security.impl_finalize_moderation_result(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'EXECUTE') = false
        ),
        'finalizer_contains_google_cloud_logic', (
          SELECT count(*) >= 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_security' AND p.proname IN ('impl_finalize_moderation_result', 'impl_finalize_moderation_result_azure_v1')
            AND p.prosrc LIKE '%india_google_v1.0.0%'
            AND p.prosrc LIKE '%india_dual_cloud_v1.0.0%'
            AND p.prosrc LIKE '%FOR SHARE%'
            AND p.prosrc LIKE '%365 days%'
        ),
        'scan_receipts_table_rls', (
          SELECT c.relrowsecurity AND c.relforcerowsecurity
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app_security' AND c.relname = 'listing_moderation_scan_receipts'
        ),
        'verified_hashes_table_rls', (
          SELECT c.relrowsecurity AND c.relforcerowsecurity
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app_security' AND c.relname = 'listing_media_verified_hashes'
        ),
        'migration_version_applied', (
          SELECT CASE
            WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL
            THEN (SELECT count(*) = 1 FROM supabase_migrations.schema_migrations WHERE version = '20261120000000')
            ELSE true
          END
        )
      )::text;
      COMMIT;
    `;
    let rawOutput;
    if (runner) {
      rawOutput = runner('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], env);
    } else {
      const res = spawnSync('psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query], {env, encoding: 'utf8'});
      if (res.status !== 0) {
        throw subprocessFailure(res, 'postflight_sql');
      }
      rawOutput = res.stdout;
    }

    let check;
    try {
      check = JSON.parse(rawOutput.trim());
    } catch {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_INVALID_RESPONSE');
    }

    if (
      !check.system_settings_google_exists ||
      !check.system_settings_azure_exists ||
      !check.system_settings_automation_exists ||
      !check.registrar_search_path ||
      !check.finalizer_search_path ||
      !check.registrar_service_role ||
      !check.finalizer_service_role ||
      !check.finalizer_contains_google_cloud_logic ||
      !check.scan_receipts_table_rls ||
      !check.verified_hashes_table_rls ||
      !check.migration_version_applied
    ) {
      throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
    }
    return check;
  }
  if (candidate.id === CATALOGUE_CANDIDATE) {
    return runCataloguePostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === TAXONOMY_CANDIDATE) {
    return runTaxonomyPostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === IDV_PROD_CANDIDATE) {
    return runIdvProdPostflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === IDV_DIGILOCKER_CANDIDATE) {
    return runIdvDigilockerPostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'), environment);
  }
  if (candidate.id === IDV_DIGILOCKER_V2_CANDIDATE) {
    return runIdvDigilockerV2Postflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === IDV_DIGILOCKER_REQUIRED_CANDIDATE) {
    if (environment !== 'FairSwapTest') throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_REQUIRED_TEST_ONLY');
    return runIdvDigilockerRequiredPostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === IDV_DIGILOCKER_ACR_CANDIDATE) {
    if (environment !== 'FairSwapTest') throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_ACR_TEST_ONLY');
    return runIdvDigilockerAcrPostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === IDV_DIGILOCKER_REQUEST_CANDIDATE) {
    if (environment !== 'FairSwapTest') throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_REQUEST_TEST_ONLY');
    return runIdvDigilockerRequestPostflight(catalogueBefore, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === 'listing-validity-365') {
    return verifyValidityPostflight(catalogueBefore, readValiditySnapshot(sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql')));
  }
  if (candidate.id === MOBILE_CATALOGUE_CANDIDATE) {
    return verifyMobileCataloguePostflight(catalogueBefore,
      sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id === 'tablets-v2-catalogue') {
    return runTabletsV2Postflight(catalogueBefore,
      sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id.startsWith('tablets-v1-')) {
    return runTabletsPostflight(candidate.stage === 'activation',
      sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.id.startsWith('wearables-v1-')) {
    return runWearablesPostflight(candidate, sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'));
  }
  if (candidate.strict) {
    const rawOutput = psqlQuery(postflightQuery(candidate.stage), psqlUrl, env, runner, 'postflight_sql');
    return runAccessoriesPostflight(candidate, rawOutput);
  }
  // Fail closed: an unrecognized candidate must never be accepted without a real postflight.
  throw new Error(`REUSABLE_RELEASE_NO_POSTFLIGHT_IMPLEMENTED: ${candidateId}`);
}

function psqlQuery(query, psqlUrl, env, runner, phase) {
  const args = ['-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', psqlUrl, '-c', query];
  if (runner) return runner('psql', args, env);
  const res = spawnSync('psql', args, {env, encoding: 'utf8', timeout: 60000});
  if (res.error || res.status !== 0) throw subprocessFailure(res, phase);
  return res.stdout;
}

// The email migration predates the already-applied V3 provider-neutral correction in both hosted projects.
// Permit precisely this independently observed, hash-pinned tail; never reorder or repair migration history.
const ACCOUNT_SECURITY_EMAIL_AHEAD = Object.freeze({
  version: '20261122213157',
  name: 'v3_provider_neutral_activation',
  statementCount: 9,
  statementsSha256: '0d9b556c102a7a5ce57c72d7009a73bfa3fb510c3185d40a3a2b18dcea2a8853'
});
export function assertAccountSecurityEmailTail(candidate, ledger, remoteVersions) {
  const ahead = ledger.filter(row => row.version >= candidate.version);
  const [row] = ahead;
  if (ledger.length !== remoteVersions.size || ledger.some(item => !remoteVersions.has(item.version)) ||
      ahead.length !== 1 || row.version !== ACCOUNT_SECURITY_EMAIL_AHEAD.version ||
      row.name !== ACCOUNT_SECURITY_EMAIL_AHEAD.name || !row.hasStatements ||
      row.statementCount !== ACCOUNT_SECURITY_EMAIL_AHEAD.statementCount ||
      row.statementsSha256 !== ACCOUNT_SECURITY_EMAIL_AHEAD.statementsSha256) {
    throw new Error('ACCOUNT_SECURITY_EMAIL_UNEXPECTED_LEDGER_TAIL');
  }
  return {includeAll: true, ahead: [row.version]};
}

// The canonical-family-chooser migration predates the already-applied Test DigiLocker request-only migration.
// Permit --include-all only for this exact, independently verified Test ledger row.
const FAMILY_CHOOSER_AHEAD = Object.freeze({
  version: '20261123150000',
  name: 'idv_digilocker_acr_request_only',
  statementCount: 15,
  statementsSha256: 'b0f20fde43e46690707cf18a1d706fb6a4518d159da8f94a71774bf8758bbc87'
});
export function assertFamilyChooserLedger(environment, candidate, ledger) {
  const ahead = ledger.filter(row => row.version >= candidate.version);
  if (ahead.length === 0) return {includeAll: false, ahead: []};
  const [row] = ahead;
  if (environment !== 'FairSwapTest' || ahead.length !== 1 || row.version !== FAMILY_CHOOSER_AHEAD.version ||
      row.name !== FAMILY_CHOOSER_AHEAD.name || !row.hasStatements ||
      row.statementCount !== FAMILY_CHOOSER_AHEAD.statementCount ||
      row.statementsSha256 !== FAMILY_CHOOSER_AHEAD.statementsSha256) {
    throw new Error('FAMILY_CHOOSER_UNEXPECTED_LEDGER_TAIL');
  }
  return {includeAll: true, ahead: [row.version]};
}

// The original, tested auth migration predates the already-installed specialist-photo-first row.
export function assertUnifiedAuthLedger(environment, candidate, ledger) {
  if (!['FairSwapTest', 'FairSwapProd'].includes(environment)) throw new Error('UNIFIED_AUTH_INVALID_ENVIRONMENT');
  const ahead = ledger.filter(row => row.version >= candidate.version);
  if (ahead.length === 0) return {includeAll: false, ahead: []};
  const [row] = ahead;
  if (ahead.length !== 1 || row.version !== '20261202120000' ||
      row.name !== 'specialist_photo_first' || !row.hasStatements || row.statementCount !== 22 ||
      row.statementsSha256 !== '011aa950d5e7b3a3fcb8ca01fa84429553d357ed4546aa016edd8c96f7722577') {
    throw new Error('UNIFIED_AUTH_UNEXPECTED_LEDGER_TAIL');
  }
  return {includeAll: true, ahead: [row.version]};
}

export function assertRemainingCategoriesLedger(environment, candidate, ledger) {
  const ahead = ledger.filter(row => row.version >= candidate.version);
  if (ahead.length === 0) return {includeAll: false, ahead: []};
  throw new Error('REMAINING_CATEGORIES_UNEXPECTED_LEDGER_TAIL');
}

const moderationWorkflow = 'vivek2310sharma/FairSwap-Backend/.github/workflows/reusable-supabase-release.yml@refs/heads/main';
const previousModerationBundles = Object.freeze({
  // FairSwapTest v55 and FairSwapProd v40: the same 13 hosted source files,
  // matching the reviewed pre-#229 commit 216acbe5b0bd3dfc4928222e399933a95350cdbf.
  FairSwapTest: '7bb3cbfda7a62abd4ddfdd8a63a51b862cc4af83bac4b790580a01606a54e016',
  FairSwapProd: '7bb3cbfda7a62abd4ddfdd8a63a51b862cc4af83bac4b790580a01606a54e016',
});
const previousEmailBundles = Object.freeze({
  FairSwapTest: 'a8e2bb50f1d572fe931660646bfd07d925a35ba0679a5661bfc127961b55923a',
  FairSwapProd: 'a8e2bb50f1d572fe931660646bfd07d925a35ba0679a5661bfc127961b55923a',
});

const EDGE_WORKER_SPECS = Object.freeze({
  [MODERATION_WORKER_CANDIDATE]: {
    candidateId: MODERATION_WORKER_CANDIDATE,
    worker: MODERATION_WORKER,
    entry: MODERATION_ENTRY,
    importMap: MODERATION_IMPORT_MAP,
    bundleShaFn: moderationBundleSha,
    prefix: 'MODERATION_WORKER',
    testBundleEnvKey: 'MODERATION_TEST_BUNDLE_SHA',
    previousBundle: environment => previousModerationBundles[environment],
    dbCheckName: 'moderation_cloud_flags',
    dbError: 'MODERATION_WORKER_CLOUD_FLAGS_NOT_DISABLED',
    dbSql: `BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT current_database() = 'postgres' AND current_user = 'postgres'
        AND (
          SELECT count(*) = 2 AND bool_and(setting_value IS NOT DISTINCT FROM 'false')
          FROM public.app_system_settings
          WHERE setting_key IN ('moderation_azure_enabled', 'moderation_google_cloud_enabled')
        )
        AND (
          SELECT count(*) = 4
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'listing_moderation_requests'
            AND column_name IN ('budget_defer_count', 'last_moderation_error_code', 'last_moderation_diagnostics', 'openai_progress')
        )
        AND (
          SELECT count(*) = 1 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity)
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app_security'
            AND c.relname = 'openai_moderation_budget_state'
        )
        AND (
          SELECT bool_and(to_regprocedure(s) IS NOT NULL AND has_function_privilege('service_role', to_regprocedure(s), 'EXECUTE'))
          FROM (VALUES
            ('public.acquire_openai_moderation_budget(uuid,uuid,integer,integer,integer,integer,integer)'),
            ('public.complete_openai_moderation_budget(uuid,text,integer,text,integer,integer)'),
            ('public.load_openai_moderation_progress(uuid,uuid,integer,uuid,text)'),
            ('public.save_openai_moderation_subcheck(uuid,uuid,integer,uuid,text,text,text,text,text,boolean,boolean,jsonb,jsonb)'),
            ('public.defer_moderation_request_for_budget(uuid,uuid,timestamptz,text,jsonb,boolean)')
          ) AS rpcs(s)
        );
      ROLLBACK;`,
    receiptFields: Object.freeze({cloudFlagsDisabled: true}),
  },
  [EMAIL_WORKER_CANDIDATE]: {
    candidateId: EMAIL_WORKER_CANDIDATE,
    worker: EMAIL_WORKER,
    entry: EMAIL_WORKER_ENTRY,
    importMap: EMAIL_WORKER_IMPORT_MAP,
    bundleShaFn: emailWorkerBundleSha,
    prefix: 'EMAIL_WORKER',
    testBundleEnvKey: 'EMAIL_WORKER_TEST_BUNDLE_SHA',
    previousBundle: environment => previousEmailBundles[environment],
    dbCheckName: 'email_gateway_prerequisites',
    dbError: 'EMAIL_WORKER_PREREQUISITES_NOT_MET',
    dbSql: `BEGIN READ ONLY;
      SET LOCAL statement_timeout = '15s';
      SELECT current_database() = 'postgres' AND current_user = 'postgres'
        AND EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261130130000')
        AND EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261130150000')
        AND to_regclass('public.email_outbox') IS NOT NULL
        AND to_regclass('public.security_email_outbox') IS NOT NULL
        AND EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'process-email-outbox-retries' AND active)
        AND (SELECT count(*) = 4 AND bool_and(c.relrowsecurity
          AND NOT has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname IN ('email_providers', 'email_provider_usage',
            'email_delivery_attempts', 'email_suppressions'))
        AND (SELECT count(*) = 4
          AND bool_and(provider <> 'resend' OR NOT enabled)
          AND bool_and(provider = 'resend' OR gateway_activated_at IS NULL)
          FROM public.email_providers)
        AND (SELECT bool_and(to_regprocedure(s) IS NOT NULL
          AND has_function_privilege('service_role', to_regprocedure(s), 'EXECUTE')
          AND NOT has_function_privilege('anon', to_regprocedure(s), 'EXECUTE')
          AND NOT has_function_privilege('authenticated', to_regprocedure(s), 'EXECUTE'))
          FROM (VALUES ('public.email_gateway_activated(boolean,text,text[])'),
            ('public.reserve_email_gateway_attempt(text,uuid,uuid,text[],text)'),
            ('public.finish_email_gateway_attempt(text,uuid,uuid,uuid,text,text,integer,integer)'),
            ('public.record_email_gateway_event(text,uuid,text,text)')) AS signatures(s));
      ROLLBACK;`,
    legacyLayouts: Object.freeze({
      FairSwapTest: Object.freeze({
        entry: `${EMAIL_WORKER}/index.ts`,
        importMap: `${EMAIL_WORKER}/deno.json`,
        files: new Set([
          `${EMAIL_WORKER}/index.ts`,
          `${EMAIL_WORKER}/deno.json`,
          '_shared/email-outbox-worker.ts',
          '_shared/supabase-keys.ts',
        ]),
      }),
      FairSwapProd: Object.freeze({
        entry: `functions/${EMAIL_WORKER}/index.ts`,
        importMap: `functions/${EMAIL_WORKER}/deno.json`,
        files: new Set([
          `functions/${EMAIL_WORKER}/index.ts`,
          `functions/${EMAIL_WORKER}/deno.json`,
          'functions/_shared/email-outbox-worker.ts',
        ]),
      }),
    }),
    verifyViaCli: true,
    receiptFields: Object.freeze({migrationVerified: true}),
  },
});

function verifyEdgeWorkerTestReceipt(spec, receipt, context) {
  const {sha256} = verifyCandidateSha(spec.candidateId, root);
  const fieldsMatch = Object.entries(spec.receiptFields).every(([k, v]) => receipt?.[k] === v);
  if (receipt?.environment !== 'FairSwapTest' || receipt.projectRef !== REFS.FairSwapTest ||
      receipt.candidateId !== spec.candidateId || receipt.worker !== spec.worker ||
      receipt.status !== 'EDGE_BUNDLE_VERIFIED' || receipt.verifyJwt !== false ||
      !fieldsMatch || receipt.runtimeUnauthorized !== true || receipt.bundleSha256 !== sha256 ||
      context.EXPECTED_SHA !== sha256 || !/^[0-9a-f]{40}$/.test(context.GITHUB_SHA ?? '') ||
      !/^[1-9]\d*$/.test(context.GITHUB_RUN_ID ?? '') ||
      !/^[1-9]\d*$/.test(context.GITHUB_RUN_ATTEMPT ?? '') ||
      receipt.reviewedCommit !== context.GITHUB_SHA || receipt.releaseWorkflowRun !== context.GITHUB_RUN_ID ||
      receipt.releaseWorkflowAttempt !== context.GITHUB_RUN_ATTEMPT ||
      !Number.isSafeInteger(receipt.version) || receipt.version < 1) {
    throw new Error(`${spec.prefix}_TEST_RECEIPT_INVALID`);
  }
  return sha256;
}

export function verifyModerationTestReceipt(receipt, context) {
  return verifyEdgeWorkerTestReceipt(EDGE_WORKER_SPECS[MODERATION_WORKER_CANDIDATE], receipt, context);
}

export function verifyEmailWorkerTestReceipt(receipt, context) {
  return verifyEdgeWorkerTestReceipt(EDGE_WORKER_SPECS[EMAIL_WORKER_CANDIDATE], receipt, context);
}

async function releaseEdgeWorker({candidateId, environment, context, runner, fetcher, receiptDir}) {
  const spec = EDGE_WORKER_SPECS[candidateId];
  if (!spec) throw new Error(`REUSABLE_RELEASE_UNKNOWN_EDGE_WORKER: ${candidateId}`);
  const {candidate, files, sha256} = verifyCandidateSha(spec.candidateId, root);
  const projectRef = REFS[environment];
  if (candidate.testOnly && environment !== 'FairSwapTest') {
    throw new Error(`${spec.prefix}_TEST_ONLY_CANNOT_DEPLOY_TO_PRODUCTION`);
  }
  if (candidate.allowedProjectRef !== undefined &&
      (projectRef !== candidate.allowedProjectRef || candidate.testOnly !== true || candidate.autoPromote !== false)) {
    throw new Error('REUSABLE_RELEASE_PROJECT_REF_NOT_ALLOWED');
  }
  const allowedEvent =
    context.GITHUB_EVENT_NAME === 'workflow_dispatch' ||
    // The moderation worker follows the automatic reviewed-merge release: to
    // FairSwapTest and, after the owner approved #229, to FairSwapProd. Every
    // other edge worker stays dispatch-only.
    (context.GITHUB_EVENT_NAME === 'workflow_run' &&
      candidateId === MODERATION_WORKER_CANDIDATE &&
      (environment === 'FairSwapTest' || environment === 'FairSwapProd'));
  if (context.GITHUB_ACTIONS !== 'true' || !allowedEvent ||
      context.GITHUB_WORKFLOW_REF !== moderationWorkflow || context.GITHUB_REF !== 'refs/heads/main' ||
      context.GITHUB_REPOSITORY !== 'vivek2310sharma/FairSwap-Backend' ||
      context.GITHUB_ACTOR !== 'vivek2310sharma' || context.GITHUB_TRIGGERING_ACTOR !== 'vivek2310sharma' ||
      context.GITHUB_SHA !== context.APPROVED_SHA || !/^[0-9a-f]{40}$/.test(context.GITHUB_SHA ?? '') ||
      !/^[1-9]\d*$/.test(context.GITHUB_RUN_ID ?? '') || !/^[1-9]\d*$/.test(context.GITHUB_RUN_ATTEMPT ?? '') ||
      context.TARGET !== 'test' || context.EXPECTED_SHA !== sha256 ||
      (environment === 'FairSwapProd' && context[spec.testBundleEnvKey] !== sha256)) {
    throw new Error(`${spec.prefix}_RELEASE_CONTEXT_INVALID`);
  }
  const {SUPABASE_ACCESS_TOKEN: token, CHAT_DATABASE_PASSWORD: password,
    CHAT_DB_SSL_ROOT_CERT_PEM: ca, CHAT_DB_POOLER_HOST: pooler} = context;
  if (!token || !password || !ca || !/^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(pooler ?? '')) {
    throw new Error(`${spec.prefix}_RELEASE_CONFIGURATION_INVALID`);
  }

  const api = `https://api.supabase.com/v1/projects/${projectRef}/functions`;
  const request = async (path, {method = 'GET', accept = 'application/json', body} = {}) => {
    const response = await fetcher(api + path, {
      method, body, redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: {Authorization: `Bearer ${token}`, Accept: accept},
    });
    if (!response.ok) throw new Error(`${spec.prefix}_MANAGEMENT_${method}_${response.status}`);
    return response;
  };

  const matchesLayout = (metadata, entry, importMap) =>
    typeof metadata.entrypoint_path === 'string' && typeof metadata.import_map_path === 'string' &&
    (metadata.entrypoint_path === entry || metadata.entrypoint_path.endsWith('/' + entry)) &&
    metadata.import_map_path === metadata.entrypoint_path.slice(0, -entry.length) + importMap;

  const legacyLayout = spec.legacyLayouts?.[environment];
  const readMetadata = async ({allowLegacy = false} = {}) => {
    const metadata = await (await request('/' + spec.worker)).json();
    if (metadata.slug !== spec.worker || metadata.status !== 'ACTIVE' ||
        metadata.verify_jwt !== false || metadata.import_map !== true ||
        !Number.isSafeInteger(metadata.version) || metadata.version < 1 ||
        !SHA256.test(metadata.ezbr_sha256 ?? '')) {
      throw new Error(`${spec.prefix}_METADATA_INVALID`);
    }
    if (matchesLayout(metadata, spec.entry, spec.importMap)) {
      return {metadata, layout: {entry: spec.entry, importMap: spec.importMap, files, isLegacy: false}};
    }
    if (allowLegacy && legacyLayout && matchesLayout(metadata, legacyLayout.entry, legacyLayout.importMap)) {
      return {metadata, layout: {...legacyLayout, isLegacy: true}};
    }
    throw new Error(`${spec.prefix}_METADATA_INVALID`);
  };

  const stripPrefix = (rawPath, prefix) => {
    if (typeof rawPath !== 'string' || !rawPath) return '';
    if (prefix && rawPath.startsWith(prefix)) return rawPath.slice(prefix.length);
    const normPrefix = prefix.replace(/^file:\/\//, '');
    const normPath = rawPath.replace(/^file:\/\//, '');
    if (normPrefix && normPath.startsWith(normPrefix)) return normPath.slice(normPrefix.length);
    // Supabase's Deno 2 download contract also returns deployment-relative
    // source/ paths. Strip exactly this root, never arbitrary path segments.
    // The caller still requires the exact reviewed path and rejects duplicates.
    if (normPrefix.endsWith('/source/')) {
      if (normPath.startsWith('source/')) return normPath.slice('source/'.length);
      if (normPath.startsWith('./source/')) return normPath.slice('./source/'.length);
    }
    return normPath;
  };

  // Match the pinned Supabase CLI v2.117.0 download contract: preserve the
  // raw Content-Disposition filename, preferring the Supabase-Path header.
  // Never write downloaded paths to disk. Only exact reviewed paths are accepted.
  const parseMultipartBundle = async (response, prefix, expectedFiles) => {
    const invalid = () => new Error(`${spec.prefix}_BUNDLE_READ_INVALID`);
    const contentType = response.headers.get('content-type') ?? '';
    const boundaryMatch = contentType.match(/^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;\s]+))\s*$/i);
    const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
    if (!boundary || !/^[0-9A-Za-z'()+_,.\/:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) throw invalid();

    const reader = response.body?.getReader();
    if (!reader) throw invalid();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8 * 1024 * 1024) throw invalid();
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks, size);
    const delimiter = Buffer.from('--' + boundary);
    const sources = new Map();
    const lineBreak = index => raw[index] === 0x0d && raw[index + 1] === 0x0a ? 2 : raw[index] === 0x0a ? 1 : 0;
    const isClosing = index => raw[index] === 0x2d && raw[index + 1] === 0x2d;
    let metadataSeen = false;
    let offset = raw.indexOf(delimiter);
    if (offset !== 0) throw invalid();

    for (;;) {
      let start = offset + delimiter.length;
      if (isClosing(start)) {
        if (!/^(?:\r?\n)?$/.test(raw.subarray(start + 2).toString('latin1'))) throw invalid();
        return sources;
      }
      const openingBreak = lineBreak(start);
      if (!openingBreak) throw invalid();
      start += openingBreak;
      let next = raw.indexOf(delimiter, start);
      while (next !== -1 && (raw[next - 1] !== 0x0a ||
          (!lineBreak(next + delimiter.length) && !isClosing(next + delimiter.length)))) {
        next = raw.indexOf(delimiter, next + delimiter.length);
      }
      if (next === -1) throw invalid();
      const end = next - (raw[next - 2] === 0x0d ? 2 : 1);
      const part = raw.subarray(start, end);
      let headerEnd = part.indexOf('\r\n\r\n');
      let sepLen = 4;
      const lfEnd = part.indexOf('\n\n');
      if (headerEnd === -1 || (lfEnd !== -1 && lfEnd < headerEnd)) {
        headerEnd = lfEnd;
        sepLen = 2;
      }
      if (headerEnd < 0 || headerEnd > 16384) throw invalid();
      const headers = new Map();
      for (const line of part.subarray(0, headerEnd).toString('utf8').split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z0-9-]+):[ \t]*([^\r\n]*)$/);
        if (!match || headers.has(match[1].toLowerCase())) throw invalid();
        headers.set(match[1].toLowerCase(), match[2].trim());
      }
      const disposition = headers.get('content-disposition') ?? '';
      if (!/^form-data\s*;/i.test(disposition)) throw invalid();
      const field = disposition.match(/;\s*name="([^"]*)"/i)?.[1] ?? disposition.match(/;\s*name=([^;\s]+)/i)?.[1];
      const filename = disposition.match(/;\s*filename="([^"]*)"/i)?.[1] ?? disposition.match(/;\s*filename=([^;\s]+)/i)?.[1];
      const pathHeader = headers.get('supabase-path');
      const body = part.subarray(headerEnd + sepLen);
      if (!field) throw invalid();
      if (field === 'metadata') {
        if (metadataSeen || pathHeader || (filename && !['metadata', 'metadata.json'].includes(filename))) throw invalid();
        let metadata;
        try { metadata = JSON.parse(body.toString('utf8')); } catch { throw invalid(); }
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw invalid();
        metadataSeen = true;
      } else {
        const path = stripPrefix(pathHeader || filename || field, prefix);
        if (!expectedFiles.has(path) || sources.has(path)) throw new Error(`${spec.prefix}_BUNDLE_FILES_INVALID`);
        sources.set(path, Buffer.from(body));
      }
      offset = next;
    }
  };

  const readBundle = async (metadata, layout, {allowLegacy = false} = {}) => {
    const prefix = metadata.entrypoint_path.slice(0, -layout.entry.length);
    const response = await request('/' + spec.worker + '/body', {accept: 'multipart/form-data'});
    const sources = await parseMultipartBundle(response, prefix, layout.files);
    const {metadata: afterRead} = await readMetadata({allowLegacy});
    if (sources.size !== layout.files.size || afterRead.version !== metadata.version ||
        afterRead.ezbr_sha256 !== metadata.ezbr_sha256) {
      throw new Error(`${spec.prefix}_BUNDLE_READ_INVALID`);
    }
    return layout.isLegacy ? null : spec.bundleShaFn(sources);
  };

  const tempDir = mkdtempSync(join(tmpdir(), 'fs-worker-release-'));
  try {
    const cert = join(tempDir, 'ca.pem');
    writeFileSync(cert, validateRootCertificate(ca), {flag: 'wx', mode: 0o600});
    const dbUrl = `postgresql://postgres.${projectRef}@${pooler}:5432/postgres?sslmode=verify-full&sslrootcert=${encodeURIComponent(cert)}&connect_timeout=10`;
    const checkDb = () => {
      const output = psqlQuery(spec.dbSql, dbUrl, {PATH: process.env.PATH, PGPASSWORD: password}, runner, spec.dbCheckName);
      if (output.trim() !== 't') throw new Error(spec.dbError);
    };

    const runCli = (args, env, phase) => {
      if (runner) return runner('supabase', args, env);
      const res = spawnSync('supabase', args, {env, encoding: 'utf8', timeout: 120_000});
      if (res.error || res.status !== 0) throw subprocessFailure(res, phase);
      return res.stdout;
    };

    const collectFiles = (dir, baseDir, out) => {
      for (const entry of readdirSync(dir, {withFileTypes: true})) {
        if (entry.isSymbolicLink()) throw new Error(`${spec.prefix}_POSTFLIGHT_BUNDLE_MISMATCH`);
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          collectFiles(full, baseDir, out);
        } else if (entry.isFile()) {
          const rel = relative(baseDir, full).split('\\').join('/');
          if (out.has(rel)) throw new Error(`${spec.prefix}_POSTFLIGHT_BUNDLE_MISMATCH`);
          out.set(rel, readFileSync(full));
        }
      }
    };

    const verifyCliBundle = () => {
      const cliVer = runCli(['--version'], {PATH: process.env.PATH}, 'cli_version')
        .trim().split('\n')[0].replace(/^supabase\s*/, '');
      if (!cliVer.includes('2.117.0')) {
        throw new Error(`${spec.prefix}_CLI_VERSION_MISMATCH: expected 2.117.0, got ${cliVer}`);
      }
      const downloadDir = mkdtempSync(join(tempDir, 'cli-download-'));
      chmodSync(downloadDir, 0o700);
      runCli(['init', '--workdir', downloadDir], {PATH: process.env.PATH}, 'cli_init');
      runCli(
        ['functions', 'download', spec.worker, '--project-ref', projectRef, '--use-api', '--workdir', downloadDir],
        {PATH: process.env.PATH, SUPABASE_ACCESS_TOKEN: token},
        'cli_download',
      );
      const functionsRoot = join(downloadDir, 'supabase', 'functions');
      const sources = new Map();
      collectFiles(functionsRoot, downloadDir, sources);
      if (sources.size !== files.size) return false;
      for (const [path, expectedBytes] of files) {
        const actualBytes = sources.get(path);
        if (!actualBytes || Buffer.compare(actualBytes, expectedBytes) !== 0) return false;
      }
      return spec.bundleShaFn(sources) === sha256;
    };

    checkDb();
    let {metadata, layout} = await readMetadata({allowLegacy: true});
    const before = metadata.version;
    const bundleMatched = spec.verifyViaCli
      ? (!layout.isLegacy && verifyCliBundle())
      : (!layout.isLegacy && (await readBundle(metadata, layout, {allowLegacy: true})) === sha256);
    if (!bundleMatched) {
      if (metadata.ezbr_sha256 !== spec.previousBundle(environment)) throw new Error(`${spec.prefix}_UNREVIEWED_HOSTED_BUNDLE`);
      const form = new FormData();
      form.append('metadata', JSON.stringify({
        name: spec.worker, verify_jwt: false,
        entrypoint_path: spec.entry, import_map_path: spec.importMap,
      }));
      for (const [path, bytes] of files) form.append('file', new Blob([bytes]), path);
      const deployed = await request('/deploy?slug=' + spec.worker, {method: 'POST', body: form});
      await deployed.body?.cancel();
      ({metadata, layout} = await readMetadata());
      const postflightMatched = spec.verifyViaCli
        ? verifyCliBundle()
        : (await readBundle(metadata, layout)) === sha256;
      if (metadata.version <= before || !postflightMatched) {
        throw new Error(`${spec.prefix}_POSTFLIGHT_BUNDLE_MISMATCH`);
      }
    }
    // Exercise only the worker's early missing-secret rejection. No credentials,
    // job payload, or provider call may be sent by this postflight.
    try {
      const probe = await fetcher(`https://${projectRef}.supabase.co/functions/v1/${spec.worker}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: {Accept: 'application/json'},
      });
      if (probe.status !== 401 || !/^application\/json(?:\s*;|$)/i.test(probe.headers.get('content-type') ?? '')) {
        await probe.body?.cancel();
        throw new Error(`${spec.prefix}_RUNTIME_POSTFLIGHT_INVALID`);
      }
      const reader = probe.body?.getReader();
      if (!reader) throw new Error(`${spec.prefix}_RUNTIME_POSTFLIGHT_INVALID`);
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 256) throw new Error(`${spec.prefix}_RUNTIME_POSTFLIGHT_INVALID`);
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }
      const denied = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (denied?.error !== 'Unauthorized' || Object.keys(denied).length !== 1) {
        throw new Error(`${spec.prefix}_RUNTIME_POSTFLIGHT_INVALID`);
      }
    } catch {
      throw new Error(`${spec.prefix}_RUNTIME_POSTFLIGHT_FAILED`);
    }
    const {metadata: afterProbe} = await readMetadata();
    if (afterProbe.version !== metadata.version || afterProbe.ezbr_sha256 !== metadata.ezbr_sha256) {
      throw new Error(`${spec.prefix}_RUNTIME_VERSION_CHANGED`);
    }
    checkDb();

    const receipt = {
      environment, projectRef, candidateId: spec.candidateId, worker: spec.worker,
      status: 'EDGE_BUNDLE_VERIFIED', bundleSha256: sha256, version: metadata.version,
      previousVersion: before, verifyJwt: false, ...spec.receiptFields, runtimeUnauthorized: true,
      reviewedCommit: context.GITHUB_SHA, releaseWorkflowRun: context.GITHUB_RUN_ID,
      releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
    };
    const filename = `${receipt.candidateId}-${environment.toLowerCase()}.json`;
    const bytes = JSON.stringify(receipt, null, 2) + '\n';
    mkdirSync(receiptDir, {recursive: true, mode: 0o700});
    writeFileSync(join(receiptDir, filename), bytes, {mode: 0o600});
    writeFileSync(join(receiptDir, `SHA256SUMS_${environment.toLowerCase()}`),
      `${sha(bytes)}  ${filename}\n`, {mode: 0o600});
    return receipt;
  } finally {
    rmSync(tempDir, {recursive: true, force: true});
  }
}

export async function releaseReusable({
  environment,
  candidateId,
  context = process.env,
  runner,
  fetcher = fetch,
  receiptDir = resolve('release-receipts'),
  [productionBatch]: v3ProductionEvidence,
}) {
  if (!REFS[environment]) {
    throw new Error(`REUSABLE_RELEASE_INVALID_ENVIRONMENT: ${environment}`);
  }
  const candidate = getCandidate(candidateId);
  if (candidate.edgeWorker) return releaseEdgeWorker({candidateId, environment, context, runner, fetcher, receiptDir});
  if (candidate.v3Batch) return releaseV3GoodsBatch({environment, candidateId, context, runner, fetcher, receiptDir});
  if (candidate.v3Operation) return releaseV3Leaf({environment, candidateId, context, runner, fetcher, receiptDir});
  // Test-only candidates can never reach Production, whatever the workflow inputs or job conditions.
  const v3Production = environment === 'FairSwapProd' && v3ProductionEvidence !== undefined;
  const v3IdentityPrerequisite = candidateId === V3_IDENTITY_PREREQUISITE;
  if (v3IdentityPrerequisite && !v3Production) throw new Error('V3_PRODUCTION_BATCH_REQUIRED');
  if (candidate.testOnly && environment !== 'FairSwapTest' && !v3Production) {
    throw new Error('REUSABLE_RELEASE_TEST_ONLY_CANDIDATE');
  }
  // #229 reaches Production only as the automatic promotion of its verified Test release.
  if (candidateId === 'openai-moderation-budget' && environment === 'FairSwapProd' && context.TARGET !== 'test') {
    throw new Error('OPENAI_MODERATION_BUDGET_PRODUCTION_REQUIRES_TEST_DISPATCH');
  }
  if (candidate.postAdFamilyPhotoParity && (environment !== 'FairSwapTest' || context.TARGET !== 'test')) {
    throw new Error('REUSABLE_RELEASE_POST_AD_FAMILY_PHOTO_PARITY_TEST_ONLY');
  }
  const unifiedAuth = candidate.unifiedAuthV1 === true;
  if (unifiedAuth && context.TARGET !== 'test') throw new Error('UNIFIED_AUTH_REQUIRES_TEST_DISPATCH');
  const databaseParity = candidate.postAdDatabaseParity === true;
  const gateway = candidate.communicationGateway === true || candidate.communicationGatewayV2 === true;
  if (gateway && (context.TARGET !== 'test' ||
      (environment === 'FairSwapProd' && !SHA256.test(context.SQL_PROMOTION_TEST_LEDGER_SHA ?? ''))))
    throw new Error('COMMUNICATION_GATEWAY_TEST_EVIDENCE_REQUIRED');
  if (databaseParity && (context.TARGET !== 'test' ||
      (environment === 'FairSwapProd' && !SHA256.test(context.SQL_PROMOTION_TEST_LEDGER_SHA ?? ''))))
    throw new Error('POST_AD_DATABASE_PARITY_TEST_EVIDENCE_REQUIRED');
  const projectRef = REFS[environment];
  // A candidate bound to one project ref (FairSwapTest) is refused for any other ref before credentials or tools are used.
  if (candidate.allowedProjectRef !== undefined &&
      (projectRef !== candidate.allowedProjectRef || candidate.testOnly !== true || candidate.autoPromote !== false)) {
    throw new Error('REUSABLE_RELEASE_PROJECT_REF_NOT_ALLOWED');
  }
  const idvRequired = candidateId === IDV_DIGILOCKER_REQUIRED_CANDIDATE;
  const accountSecurityEmail = candidate.accountSecurityEmail === true;
  const fs01 = candidate.id === FS01.id;
  const fs01Budget = candidate.id === FS01_BUDGET.id;
  const fs01Any = fs01 || fs01Budget;
  const coordinatedBatchPhotoEdits = candidate.coordinatedBatchPhotoEdits === true;
  const specialistPhotoFirst = candidate.id === 'specialist-photo-first';
  // Production only runs as automatic promotion of a successful Test dispatch.
  if (accountSecurityEmail && environment === 'FairSwapProd' && context.TARGET !== 'test')
    throw new Error('ACCOUNT_SECURITY_EMAIL_PRODUCTION_REQUIRES_TEST_DISPATCH');
  if (idvRequired && (environment !== 'FairSwapTest' || context.TARGET !== 'test')) {
    throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_REQUIRED_TEST_ONLY');
  }
  const idvAcr = candidateId === IDV_DIGILOCKER_ACR_CANDIDATE;
  if (idvAcr && (environment !== 'FairSwapTest' || context.TARGET !== 'test')) {
    throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_ACR_TEST_ONLY');
  }
  const idvRequest = candidateId === IDV_DIGILOCKER_REQUEST_CANDIDATE;
  const idvProd = candidateId === IDV_PROD_CANDIDATE;
  if (idvRequest && (environment !== 'FairSwapTest' || context.TARGET !== 'test')) {
    throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_REQUEST_TEST_ONLY');
  }
  const taxonomyCatalogue = candidateId === CATALOGUE_CANDIDATE;
  const taxonomy = taxonomyCatalogue || candidateId === TAXONOMY_CANDIDATE;
  const taxonomyTestLedger = context.TAXONOMY_TEST_LEDGER_SHA;
  if (taxonomy && environment === 'FairSwapProd' && (context.TARGET !== 'test' || !SHA256.test(taxonomyTestLedger ?? ''))) {
    throw new Error('REUSABLE_RELEASE_TAXONOMY_TEST_EVIDENCE_REQUIRED');
  }
  const sqlPromotion = candidate.verifiedSqlPromotion;
  const sqlTestLedger = context.SQL_PROMOTION_TEST_LEDGER_SHA;
  if (sqlPromotion && (context.TARGET !== 'test' || !SHA256.test(candidate.statementsSha256 ?? '') ||
      (environment === 'FairSwapProd' && sqlTestLedger !== candidate.statementsSha256))) {
    throw new Error('REUSABLE_RELEASE_SQL_PROMOTION_TEST_EVIDENCE_REQUIRED');
  }
  const listingValidity = candidateId === 'listing-validity-365';
  const validityTestLedger = context.LISTING_VALIDITY_TEST_LEDGER_SHA;
  if (listingValidity && environment === 'FairSwapProd' && (context.TARGET !== 'test' || !SHA256.test(validityTestLedger ?? ''))) {
    throw new Error('REUSABLE_RELEASE_LISTING_VALIDITY_TEST_EVIDENCE_REQUIRED');
  }
  const idvDigilocker = candidateId === IDV_DIGILOCKER_CANDIDATE;
  const idvDigilockerV2 = candidateId === IDV_DIGILOCKER_V2_CANDIDATE;
  const idvTestLedger = context.IDV_DIGILOCKER_TEST_LEDGER_SHA;
  // All signed IDV candidates reach Production only after a verified Test receipt in the same run.
  if ((idvDigilocker || idvDigilockerV2 || idvProd) && environment === 'FairSwapProd' && (context.TARGET !== 'test' || !SHA256.test(idvTestLedger ?? ''))) {
    throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_TEST_EVIDENCE_REQUIRED');
  }
  const correction = candidateId === 'v3-provider-neutral-activation';
  const mobileCatalogue = candidateId === MOBILE_CATALOGUE_CANDIDATE || correction;
  const mobileTestLedger = correction ? context.V3_CORRECTION_TEST_LEDGER_SHA : context.MOBILE_CATALOGUE_TEST_LEDGER_SHA;
  if (mobileCatalogue && environment === 'FairSwapProd' &&
      (context.TARGET !== 'test' || !SHA256.test(mobileTestLedger ?? ''))) {
    throw new Error('REUSABLE_RELEASE_MOBILE_CATALOGUE_TEST_EVIDENCE_REQUIRED');
  }
  // Accessories evidence (Web SHAs, earlier stages) is re-derived here; no-op for non-strict candidates.
  const stagePlan = (databaseParity || gateway) ? planDispatch({candidateId, target: 'test', context})
    : (candidate.canonicalFamilyChooser || candidate.remainingCategoriesLaunch || candidate.postAdQualityRelease || candidate.postAdFamilyPhotoParity || coordinatedBatchPhotoEdits) ? planDispatch({candidateId,
    target: environment === 'FairSwapProd' ? 'production' : 'test',
    inputs: {test_catalogue_run_id: context.TEST_CATALOGUE_RUN_ID, web_staging_sha: context.WEB_STAGING_SHA, test_e2e_run_id: context.TEST_EVIDENCE_RUN_ID ?? context.TEST_E2E_RUN_ID}, context,
  }) : assertStageInputs(candidate, environment, context);
  let familyTestLedger;
  let catalogueWebEvidence;
  let coordinatedTestReceipt;
  if ((candidate.canonicalFamilyChooser || candidate.remainingCategoriesLaunch || candidate.postAdQualityRelease || coordinatedBatchPhotoEdits) && environment === 'FairSwapProd') {
    const receipts = await requireStageEvidence(stagePlan.priorRuns, context, fetcher);
    coordinatedTestReceipt = receipts.test_catalogue_run_id;
    familyTestLedger = receipts.test_catalogue_run_id?.ledgerStatementsSha256;
    if (fs01Any || coordinatedBatchPhotoEdits) catalogueWebEvidence = await verifyTabletsV2Web(stagePlan, context, fetcher, receipts.test_catalogue_run_id);
    if (!SHA256.test(familyTestLedger ?? '')) throw new Error(
      coordinatedBatchPhotoEdits ? 'FS15_TEST_LEDGER_EVIDENCE_REQUIRED' :
      candidate.canonicalFamilyChooser ? 'FAMILY_CHOOSER_TEST_LEDGER_EVIDENCE_REQUIRED' : 'REMAINING_CATEGORIES_TEST_LEDGER_EVIDENCE_REQUIRED'
    );
  }

  if (['tablets-v2-catalogue','wearables-v11-catalogue'].includes(candidate.id) && environment === 'FairSwapProd') {
    const receipts = await requireStageEvidence(stagePlan.priorRuns, context, fetcher);
    coordinatedTestReceipt = receipts.test_catalogue_run_id;
    if (receipts.test_catalogue_run_id.ledgerStatementsSha256 !== context.TABLETS_CANDIDATE_LEDGER_SHA) {
      throw new Error('REUSABLE_RELEASE_TABLETS_TEST_LEDGER_EVIDENCE_REQUIRED');
    }
    catalogueWebEvidence = await verifyTabletsV2Web(stagePlan, context, fetcher, receipts.test_catalogue_run_id);
  }

  let coordinatedWebEvidence = null;
  if (environment === 'FairSwapProd' && context.REQUIRES_WEB_STAGING === 'true') {
    let pin = null;
    try { pin = JSON.parse(context.WEB_STAGING_PIN || 'null'); } catch { pin = null; }
    let testReceipt = coordinatedTestReceipt;
    if (!testReceipt) {
      const receiptPath = context.TEST_RECEIPT_PATH || join('test-evidence', `${candidateId}-fairswaptest.json`);
      const raw = context.TEST_RECEIPT_JSON ?? readFileSync(receiptPath, 'utf8');
      testReceipt = JSON.parse(raw);
      if (testReceipt?.environment !== 'FairSwapTest' || testReceipt.candidateId !== candidateId ||
          testReceipt.reviewedCommit !== context.GITHUB_SHA ||
          String(testReceipt.releaseWorkflowRun) !== String(context.GITHUB_RUN_ID ?? '') ||
          testReceipt.postflightVerified !== true || !Number.isFinite(Date.parse(testReceipt.timestamp))) {
        throw new Error('COORDINATED_WEB_TEST_RECEIPT_INVALID');
      }
    }
    coordinatedWebEvidence = await verifyCoordinatedWebForProduction({
      pin,
      webStagingSha: context.WEB_STAGING_SHA,
      testReceipt,
      token: context.WEB_EVIDENCE_TOKEN,
    }, fetcher);
  }

  const recoveredCommit = context.ACCESSORIES_RECOVERED_FOUNDATION_SHA || '';
  const recovering = recoveredCommit !== '';
  const recheckProductionFoundation = context.ACCESSORIES_RECHECK_PROD_FOUNDATION === 'true';
  const accessoriesActivation = candidateId === 'accessories-v1-activation';
  const recoveryProductionFoundation = candidateId === 'accessories-v1-foundation' && environment === 'FairSwapProd';
  if (recovering && (!/^[a-f0-9]{40}$/.test(recoveredCommit) || recoveredCommit === context.GITHUB_SHA
      || !(accessoriesActivation || recoveryProductionFoundation))) {
    throw new Error('REUSABLE_RELEASE_INVALID_ACCESSORIES_RECOVERY');
  }

  if (recheckProductionFoundation && (!accessoriesActivation || environment !== 'FairSwapProd')) {
    throw new Error('REUSABLE_RELEASE_INVALID_ACCESSORIES_RECOVERY');
  }

  // Validate candidate file and SHA-256
  const {fullPath, sha256: candidateSha} = verifyCandidateSha(candidateId, root);

  // Validate environment variables and tokens
  const token = context.SUPABASE_ACCESS_TOKEN;
  const dbPassword = context.CHAT_DATABASE_PASSWORD;
  const poolerHost = context.CHAT_DB_POOLER_HOST;
  const sslCert = context.CHAT_DB_SSL_ROOT_CERT_PEM;

  if (!token || !dbPassword || !sslCert || !poolerHost) {
    throw new Error('REUSABLE_RELEASE_MISSING_CREDENTIALS');
  }
  if (!/^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(poolerHost)) {
    throw new Error('REUSABLE_RELEASE_INVALID_POOLER_HOST');
  }

  let phase = 'init';
  const run = (cmd, args, env, input, returnCombined = false) => {
    if (runner) return runner(cmd, args, env, input, returnCombined);
    const res = spawnSync(cmd, args, {env, input, encoding: 'utf8', timeout: 120000});
    if (res.error || res.status !== 0) {
      throw subprocessFailure(res, phase);
    }
    return returnCombined ? (res.stdout + '\n' + res.stderr) : res.stdout;
  };

  // Check Supabase CLI version (stdout only)
  phase = 'cli_version';
  const cliVer = run('supabase', ['--version'], process.env).trim().split('\n')[0].replace(/^supabase\s*/, '');
  if (!cliVer.includes('2.117.0')) {
    throw new Error(`REUSABLE_RELEASE_CLI_VERSION_MISMATCH: expected 2.117.0, got ${cliVer}`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), `fs-release-${candidateId}-${environment}-`));
  chmodSync(tempDir, 0o700);

  let status = 'FAIL';
  let dryRunPending = [];

  try {
    const certPath = join(tempDir, 'ca.pem');
    writeFileSync(certPath, validateRootCertificate(sslCert), {flag: 'wx', mode: 0o600});

    const env = {
      ...process.env,
      HOME: tempDir,
      PGSSLMODE: 'verify-full',
      PGCONNECT_TIMEOUT: '10',
      PGPASSWORD: dbPassword,
      SUPABASE_DB_PASSWORD: dbPassword,
      SUPABASE_ACCESS_TOKEN: token,
      PGSSLROOTCERT: certPath
    };

    const psqlUrl = `postgresql://postgres.${projectRef}@${poolerHost}:5432/postgres?sslmode=verify-full&sslrootcert=${encodeURIComponent(certPath)}&connect_timeout=10`;
    const workspace = join(tempDir, 'workspace');
    mkdirSync(workspace, {mode: 0o700});

    // 1. Initialize isolated Supabase project
    phase = 'init';
    run('supabase', ['init', '--workdir', workspace], env);

    // 2. Post Ad uses one project-bound, verify-full Session pooler URL for
    // history, dry run, apply and postflight. No unrelated Management API
    // link permissions are needed. New SQL-only candidates reuse the same path.
    const directDatabase = candidate.postAdQualityRelease || candidate.postAdFamilyPhotoParity || databaseParity || gateway || sqlPromotion || unifiedAuth || candidate.orderedSql;
    const historyTarget = directDatabase ? ['--db-url', psqlUrl] : ['--linked'];
    if (directDatabase) {
      phase = 'connection_preflight';
      const identity = psqlQuery('BEGIN READ ONLY; SELECT current_database(), current_user; ROLLBACK;',
        psqlUrl, env, runner, phase).trim();
      if (identity !== 'postgres|postgres') throw new Error('REUSABLE_RELEASE_DATABASE_IDENTITY_MISMATCH');
    } else {
      phase = 'link';
      run('supabase', ['link', '--project-ref', projectRef, '--workdir', workspace], env);
      const linkedRef = readFileSync(join(workspace, 'supabase/.temp/project-ref'), 'utf8').trim();
      if (linkedRef !== projectRef) {
        throw new Error(`REUSABLE_RELEASE_LINKED_REF_MISMATCH: expected ${projectRef}, got ${linkedRef}`);
      }
    }

    // 3. Fetch migration history independently
    phase = 'fetch';
    run('supabase', ['migration', 'fetch', ...historyTarget, '--workdir', workspace], env);
    const fetchedFiles = readdirSync(join(workspace, 'supabase/migrations'));
    if (fetchedFiles.length < 50) {
      throw new Error(`REUSABLE_RELEASE_UNEXPECTED_HISTORY_COUNT: ${fetchedFiles.length}`);
    }

    // Check if candidate migration is already recorded in remote ledger
    phase = 'initial_ledger_check';
    const initialLedger = run('supabase', ['migration', 'list', ...historyTarget, '--workdir', workspace], env);
    let isAlreadyApplied = false;
    let beforeRemote = null;
    const catalogueUpdate = candidate.id === 'wearables-v11-catalogue';
    const catalogue = candidate.id === 'tablets-v2-catalogue';
    const tablets = catalogue || candidate.id.startsWith('tablets-v1-');
    const wearables = candidate.id.startsWith('wearables-v1-');
    // Tablets, Wearables and Mobile Catalogue pin the ledger: history is read before apply, must not change, and the installed
    // statements hash is carried Test -> Production through the receipts.
    const v3 = Boolean(candidate.unifiedPublishingV3) || v3IdentityPrerequisite || candidate.canonicalFamilyChooser === true || candidate.remainingCategoriesLaunch === true || candidate.postAdQualityRelease === true || candidate.postAdFamilyPhotoParity === true || coordinatedBatchPhotoEdits || databaseParity;
    const idv = idvDigilocker || idvDigilockerV2 || idvRequired || idvAcr || idvRequest || idvProd;
    const orderedSql = candidate.orderedSql;
    const pinned = sqlPromotion || gateway || v3 || tablets || wearables || mobileCatalogue || listingValidity || taxonomy || catalogueUpdate || idv || unifiedAuth || orderedSql;
    const ordered = sqlPromotion || gateway || v3 || candidate.strict || mobileCatalogue || listingValidity || taxonomy || idv || accountSecurityEmail || unifiedAuth || orderedSql;
    const label = unifiedAuth ? 'UNIFIED_AUTH' : orderedSql ? candidate.id.toUpperCase().replaceAll('-', '_') : sqlPromotion ? 'SQL_PROMOTION' : gateway ? 'COMMUNICATION_GATEWAY' : v3 ? 'V3' : idvProd ? 'IDV_DIGILOCKER_PROD' : idvRequest ? 'IDV_DIGILOCKER_REQUEST' : idvAcr ? 'IDV_DIGILOCKER_ACR' : idvRequired ? 'IDV_DIGILOCKER_REQUIRED' : idvDigilockerV2 ? 'IDV_DIGILOCKER_V2' : idvDigilocker ? 'IDV_DIGILOCKER' : taxonomy ? 'TAXONOMY' : listingValidity ? 'LISTING_VALIDITY' : mobileCatalogue ? 'MOBILE_CATALOGUE' : wearables ? 'WEARABLES' : 'TABLETS';
    const foundationVersion = wearables ? '20261104120000' : '20261102165946';
    const readLedger = () => readTabletsLedger(sql => psqlQuery(sql, psqlUrl, env, runner, 'ledger_sql'));
    let catalogueBefore;
    let ledgerBefore;
    let ledgerStatementsSha256;
    let outOfOrder = {includeAll: false, ahead: []};
    let idvInstalledAttestation = false;
    let idvEnforceState;
    let idvAcrState = 'absent';
    if (ordered) {
      // Prerequisites, ordering and partial state fail closed; resumption of a verified release is allowed in both environments.
      const ordering = assertLedgerOrdering(candidate, initialLedger);
      isAlreadyApplied = ordering.state === 'applied';
      beforeRemote = ordering.remote;
      if (v3) {
        const {local} = parseLedgerVersions(initialLedger);
        if (local.size !== beforeRemote.size || [...local].some(version => !beforeRemote.has(version))) {
          throw new Error('REUSABLE_RELEASE_V3_LEDGER_MISMATCH');
        }
      }
    } else {
      try {
        verifyLedgerVersion(initialLedger, candidate.version);
        isAlreadyApplied = true;
      } catch {
        isAlreadyApplied = false;
      }
    }

    const readV3ProductionState = options =>
      v3ProductionState(sql => psqlQuery(sql, psqlUrl, env, runner, 'v3_production_state'), options);
    let productionStateBefore;
    const testV3Ledger = v3ProductionEvidence?.get(candidateId);
    if (pinned && idvDigilocker && environment === 'FairSwapTest' && isAlreadyApplied) {
      // FairSwapTest recorded V1 before Production was eligible: attest that installation read-only (ledger row and
      // installed-state integrity). Nothing is applied; the attested digest is the evidence Production must reproduce.
      ledgerBefore = readLedger();
      ledgerStatementsSha256 = assertIdvDigilockerTestInstalled(environment, ledgerBefore);
      // Explicit, ledger-bound state of enforce_verified_actor: historical V1, or evolved by 20261122100000.
      idvEnforceState = enforceVerifiedActorState(environment, ledgerBefore);
      phase = 'postflight';
      // The ACR state is accepted only when the exact pinned ledger row exists; it then expects the live gate ON and the pinned bodies.
      idvAcrState = idvAcrLedgerState(environment, ledgerBefore);
      runIdvDigilockerInstalledCheck(sql => psqlQuery(sql, psqlUrl, env, runner, 'postflight_sql'), idvEnforceState, idvAcrState);
      idvInstalledAttestation = true;
    } else if (pinned) {
      // Receipt recovery requires independently pinned CLI statements.
      if (isAlreadyApplied && !sqlPromotion && !candidate.canonicalFamilyChooser && !candidate.remainingCategoriesLaunch && !specialistPhotoFirst && !fs01Any && !coordinatedBatchPhotoEdits && !orderedSql)
        throw new Error(`REUSABLE_RELEASE_${label}_ALREADY_RECORDED`);
      ledgerBefore = readLedger();
      if (fs01Any) {
        const meta = fs01Budget ? FS01_BUDGET : FS01;
        const probe = fs01Budget ? fs01BudgetProbeSql() : fs01ProbeSql();
        const prerequisite = ledgerBefore.find(row => row.version === meta.prerequisite);
        if (prerequisite?.statementsSha256 !== meta.prerequisiteStatementsSha256)
          throw new Error('FS01_PREREQUISITE_LEDGER_MISMATCH');
        const status = psqlQuery(`BEGIN READ ONLY; SET LOCAL statement_timeout = '15s';
${probe}
COMMIT;`,
          psqlUrl, env, runner, 'postflight_sql').trim();
        if (status !== (isAlreadyApplied ? 'secure' : 'absent'))
          throw new Error('FS01_SCHEMA_STATE_MISMATCH');
      }
      if (isAlreadyApplied) {
        // Receipt recovery is read-only: insist on the pinned CLI ledger row and
        // independently verified Test-to-Production statements digest.
        const installed = ledgerBefore.find(row => row.version === candidate.version);
        if (!installed?.hasStatements || installed.name !== candidate.filename.slice(15, -4) ||
            (candidate.statementsSha256 && installed.statementsSha256 !== candidate.statementsSha256) || ledgerBefore.length !== beforeRemote.size ||
            ledgerBefore.some(row => !beforeRemote.has(row.version)))
          throw new Error(sqlPromotion ? 'REUSABLE_RELEASE_SQL_PROMOTION_RECORDED_LEDGER_MISMATCH' :
            orderedSql ? `REUSABLE_RELEASE_${label}_RECORDED_LEDGER_MISMATCH` :
            coordinatedBatchPhotoEdits ? 'FS15_RECORDED_LEDGER_MISMATCH' :
            specialistPhotoFirst ? 'SPECIALIST_PHOTO_FIRST_RECORDED_LEDGER_MISMATCH' : candidate.remainingCategoriesLaunch ? 'REMAINING_CATEGORIES_RECORDED_LEDGER_MISMATCH' : 'FAMILY_CHOOSER_RECORDED_LEDGER_MISMATCH');
        if (orderedSql) {
          for (const [version, expectedName] of candidate.requiredLedgerVersionsByEnv?.[environment] ?? []) {
            const row = ledgerBefore.find(entry => entry.version === version);
            if (!row?.hasStatements || row.name !== expectedName)
              throw new Error(`REUSABLE_RELEASE_${label}_PREREQUISITE_LEDGER_MISMATCH`);
          }
        }
        ledgerStatementsSha256 = installed.statementsSha256;
        if (environment === 'FairSwapProd' && ledgerStatementsSha256 !== (sqlPromotion ? sqlTestLedger : orderedSql ? context.TABLETS_CANDIDATE_LEDGER_SHA : familyTestLedger))
          throw new Error(sqlPromotion ? 'REUSABLE_RELEASE_SQL_PROMOTION_TEST_LEDGER_MISMATCH' :
            orderedSql ? `REUSABLE_RELEASE_${label}_TEST_LEDGER_MISMATCH` :
            coordinatedBatchPhotoEdits ? 'FS15_TEST_LEDGER_MISMATCH' :
            specialistPhotoFirst ? 'SPECIALIST_PHOTO_FIRST_TEST_LEDGER_MISMATCH' : candidate.remainingCategoriesLaunch ? 'REMAINING_CATEGORIES_TEST_LEDGER_MISMATCH' : 'FAMILY_CHOOSER_TEST_LEDGER_MISMATCH');
      } else {
      if (wearables || mobileCatalogue) assertMobilePhonesProvenance(environment, ledgerBefore);
      if (wearables) {
        outOfOrder = assertLedgerTail(candidate, ledgerBefore, environment);
        assertSwitchingPrerequisite(candidate, ledgerBefore);
      }
      // Environment-specific hosted foundation row and the exact reviewed newer tail; never repaired or rewritten.
      if (idvDigilocker) outOfOrder = assertIdvDigilockerLedger(environment, ledgerBefore);
      if (idvRequired) outOfOrder = assertIdvDigilockerRequiredLedger(environment, ledgerBefore);
      if (idvAcr) outOfOrder = assertIdvDigilockerAcrLedger(environment, ledgerBefore);
      if (idvRequest) outOfOrder = assertIdvDigilockerRequestLedger(environment, ledgerBefore);
      if (v3Production) {
        if (ledgerBefore.some(row => /digilocker.*(?:diag|inspect)|(?:diag|inspect).*digilocker/i.test(row.name))) {
          throw new Error('V3_PRODUCTION_TEST_DIAGNOSTIC_PRESENT');
        }
        const prior = V3_PRODUCTION_SEQUENCE.slice(0, V3_PRODUCTION_SEQUENCE.indexOf(candidateId));
        for (const id of prior) {
          const entry = getCandidate(id);
          const row = ledgerBefore.find(item => item.version === entry.version);
          if (!row?.hasStatements || row.name !== entry.filename.slice(15, -4) ||
              (v3ProductionEvidence.has(id) && row.statementsSha256 !== v3ProductionEvidence.get(id))) {
            throw new Error('V3_PRODUCTION_BATCH_PREFIX_MISMATCH');
          }
        }
      }
      if (v3) {
        const diagnostic = ledgerBefore.find(row => row.version === V3_TEST_DIAGNOSTIC_LEDGER.version);
        if (diagnostic && (environment !== 'FairSwapTest' || diagnostic.name !== V3_TEST_DIAGNOSTIC_LEDGER.name ||
            !diagnostic.hasStatements || diagnostic.statementCount < 1)) {
          throw new Error('REUSABLE_RELEASE_V3_DIAGNOSTIC_LEDGER_MISMATCH');
        }
        if (diagnostic && diagnostic.version > candidate.version) {
          outOfOrder = {includeAll: true, ahead: [diagnostic.version]};
        }
      }
      if (candidate.canonicalFamilyChooser) outOfOrder = assertFamilyChooserLedger(environment, candidate, ledgerBefore);
      if (candidate.remainingCategoriesLaunch) outOfOrder = assertRemainingCategoriesLedger(environment, candidate, ledgerBefore);
      if (unifiedAuth) outOfOrder = assertUnifiedAuthLedger(environment, candidate, ledgerBefore);
      for (const version of [...(candidate.requiredLedgerVersions ?? []),
        ...(databaseParity && environment === 'FairSwapTest' ? ['20261130110000'] : [])]) {
        const prerequisite = Object.values(CANDIDATES).find(entry => entry.version === version);
        const row = ledgerBefore.find(entry => entry.version === version);
        if (!row?.hasStatements || row.name !== prerequisite.filename.slice(15, -4)) {
          throw new Error(`REUSABLE_RELEASE_${label}_PREREQUISITE_LEDGER_MISMATCH`);
        }

      }
      for (const [version, expectedName] of candidate.requiredLedgerVersionsByEnv?.[environment] ?? []) {
        const row = ledgerBefore.find(entry => entry.version === version);
        if (!row?.hasStatements || row.name !== expectedName) {
          throw new Error(`REUSABLE_RELEASE_${label}_PREREQUISITE_LEDGER_MISMATCH`);
        }
      }
      if (wearables && environment === 'FairSwapProd') {
        // Production Accessories predates the pipeline: both installed rows (foundation and activation) must be exactly the
        // adopted, observed installation (names, statements, pinned digests).
        for (const entry of getAdoption('accessories-v1-foundation', 'FairSwapProd').entries) {
          const row = ledgerBefore.find(item => item.version === entry.ledgerVersion);
          if (!row?.hasStatements || row.name !== entry.ledgerName || row.statementsSha256 !== entry.statementsSha256) {
            throw new Error('REUSABLE_RELEASE_WEARABLES_ACCESSORIES_ADOPTION_LEDGER_MISMATCH');
          }
        }
      }
      if (candidate.stage === 'activation' &&
          ledgerBefore.find(row => row.version === foundationVersion)?.statementsSha256 !== context.TABLETS_FOUNDATION_LEDGER_SHA) {
        throw new Error(`REUSABLE_RELEASE_${label}_FOUNDATION_EVIDENCE_MISMATCH`);
      }
      if (!sqlPromotion && !v3Production && !mobileCatalogue && !listingValidity && !taxonomy && !idv && !accountSecurityEmail && !candidate.canonicalFamilyChooser && !candidate.remainingCategoriesLaunch && !candidate.postAdQualityRelease && !coordinatedBatchPhotoEdits && !databaseParity && !gateway && environment === 'FairSwapProd' && !/^[a-f0-9]{64}$/.test(context.TABLETS_CANDIDATE_LEDGER_SHA ?? '')) {
        throw new Error(`REUSABLE_RELEASE_${label}_TEST_LEDGER_EVIDENCE_REQUIRED`);
      }
      if (ledgerBefore.length !== beforeRemote.size || ledgerBefore.some(row =>
        !beforeRemote.has(row.version) || (row.version >= candidate.version && !outOfOrder.ahead.includes(row.version)))) {
        throw new Error(`REUSABLE_RELEASE_${label}_LEDGER_MISMATCH`);
      }
      }
    }

    if (accountSecurityEmail && !isAlreadyApplied) {
      // `supabase db push --include-all` is allowed only for the exact reviewed newer
      // migration row already present in BOTH Test and Production.
      ledgerBefore = readLedger();
      outOfOrder = assertAccountSecurityEmailTail(candidate, ledgerBefore, beforeRemote);
    }

    if (v3Production) {
      productionStateBefore = readV3ProductionState({
        beforePrerequisite: v3IdentityPrerequisite,
        beforeProperty: candidate.version <= getCandidate('property-intake-v3').version,
      });
    }

    if (recovering || recheckProductionFoundation) {
      const test = environment === 'FairSwapTest';
      if (isAlreadyApplied !== (test || recoveryProductionFoundation)) {
        throw new Error('REUSABLE_RELEASE_ACCESSORIES_RECOVERY_STATE_MISMATCH');
      }
      const exec = sql => psqlQuery(sql, psqlUrl, env, runner, 'ledger_sql');
      verifyAccessoriesLedger(test, exec);
      if (accessoriesActivation && !test) {
        // Confirm the disabled foundation before considering the pending activation.
        await verifyRemotePostflight(environment, 'accessories-v1-foundation', psqlUrl, env, runner);
      }
    }

    if (idvInstalledAttestation) {
      status = 'ALREADY_INSTALLED_VERIFIED';
      dryRunPending = [];
    } else if ((environment === 'FairSwapTest' || sqlPromotion || candidate.strict || accountSecurityEmail || candidate.canonicalFamilyChooser || candidate.remainingCategoriesLaunch || specialistPhotoFirst || fs01Any || coordinatedBatchPhotoEdits || orderedSql) && isAlreadyApplied) {
      // Support resumption for FairSwapTest if already applied: verify ledger, exact SQL hash, and postflight
      phase = 'postflight';
      const postflightResult = await verifyRemotePostflight(environment, candidateId, psqlUrl, env, runner, catalogueBefore);
      if (!postflightResult || typeof postflightResult !== 'object' || postflightResult.status === 'NO_SPECIFIC_POSTFLIGHT') {
        throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
      }

      status = 'ALREADY_APPLIED_VERIFIED';
      dryRunPending = [];
    } else {
      if (candidate.unifiedPublishingV3?.previousCount) {
        phase = 'preflight';
        verifyDisabledV3(candidate.unifiedPublishingV3.previousCount,
          sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'), v3Production);
      }
      if (candidate.postAdFamilyPhotoParity) {
        phase = 'preflight';
        const found = psqlQuery(`begin read only;
          set local statement_timeout = '15s';
          select exists (select 1 from pg_catalog.pg_proc where oid = pg_catalog.to_regprocedure('app_security.impl_submit_test_family(uuid,integer)'))::text;
          commit;`, psqlUrl, env, runner, 'preflight_sql').trim();
        if (found !== 'true') throw new Error('POST_AD_FAMILY_PHOTO_PARITY_TEST_FUNCTION_MISSING');
      }
      if (unifiedAuth) {
        phase = 'preflight';
        const verified = psqlQuery(`BEGIN READ ONLY;
          SET LOCAL statement_timeout = '15s';
          SELECT (
            to_regclass('public.user_private_details') IS NOT NULL
            AND to_regprocedure('app_security.validate_public_text(text,text)') IS NOT NULL
            AND to_regprocedure('public.get_my_policy_acceptance_status()') IS NULL
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'public.handle_new_user()'::regprocedure
              AND md5(prosrc) = 'c538edcea7f522f23dadd2f2ccc1544e')
            AND (SELECT count(*) = 3 AND bool_and(is_nullable = 'NO')
              FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_accounts'
                AND column_name IN ('terms_accepted_at', 'terms_version', 'privacy_policy_version'))
            AND NOT has_table_privilege('authenticated', 'public.policy_acceptance_records', 'SELECT')
          )::text;
          COMMIT;`, psqlUrl, env, runner, 'preflight_sql').trim();
        if (verified !== 'true') throw new Error('UNIFIED_AUTH_PREFLIGHT_FAILED');
      }
      // Standard path: candidate-only dry run, migration apply, ledger verification and postflight
      if (taxonomy) {
        phase = 'preflight';
        catalogueBefore = (taxonomyCatalogue ? runCataloguePreflight : runTaxonomyPreflight)(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (listingValidity) {
        phase = 'preflight';
        catalogueBefore = readValiditySnapshot(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (idvDigilocker) {
        phase = 'preflight';
        catalogueBefore = runIdvDigilockerPreflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'), environment);
      }
      if (idvDigilockerV2) {
        phase = 'preflight';
        catalogueBefore = runIdvDigilockerV2Preflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (idvRequired) {
        phase = 'preflight';
        catalogueBefore = runIdvDigilockerRequiredPreflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (idvAcr) {
        phase = 'preflight';
        catalogueBefore = runIdvDigilockerAcrPreflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (idvRequest) {
        phase = 'preflight';
        catalogueBefore = runIdvDigilockerRequestPreflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
      if (idvProd) {
        phase = 'preflight';
        catalogueBefore = runIdvProdPreflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'), environment);
      }
      if (mobileCatalogue && !correction) {
        phase = 'preflight';
        catalogueBefore = readMobileCatalogueSnapshot(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'), 'before');
      }
      if (candidate.strict) {
        phase = 'preflight';
        if (catalogueUpdate) catalogueBefore = runWearablesV11Preflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
        if (catalogue) catalogueBefore = runTabletsV2Preflight(sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
        const preflight = catalogue || catalogueUpdate ? null : tablets ? runTabletsPreflight : wearables ? runWearablesPreflight : runLivePreflight;
        if (preflight) preflight(candidate, sql => psqlQuery(sql, psqlUrl, env, runner, 'preflight_sql'));
      }
        // 4. Copy candidate migration into workspace
      const destMigration = join(workspace, 'supabase/migrations', candidate.filename);
      copyFileSync(fullPath, destMigration);
      const destSha = sha(readFileSync(destMigration));
      if (destSha !== candidateSha) {
        throw new Error('REUSABLE_RELEASE_DEST_SHA_MISMATCH');
      }

      // 5. Dry run push to verify EXACTLY only this candidate is pending (capturing stdout + stderr)
      phase = 'dry_run';
      // Allow the flag only for a reviewed ledger exception after the pinned CLI advertises support.
      if (outOfOrder.includeAll) {
        assertCliSupportsIncludeAll(run('supabase', ['db', 'push', '--help'], env, undefined, true));
      }
      const pushFlags = outOfOrder.includeAll ? ['--include-all'] : [];
      const dryRunOutput = run('supabase', ['db', 'push', '--db-url', psqlUrl, '--dry-run', ...pushFlags, '--workdir', workspace], env, undefined, true);
      dryRunPending = parsePendingDryRun(dryRunOutput, candidate.filename);

      // 6. Apply candidate migration
      if (pinned && JSON.stringify(readLedger()) !== JSON.stringify(ledgerBefore)) {
        throw new Error(`REUSABLE_RELEASE_${label}_LEDGER_CHANGED`);
      }
      phase = 'apply';
      run('supabase', ['db', 'push', '--db-url', psqlUrl, '--yes', ...pushFlags, '--workdir', workspace], env);

      // 7. Re-check migration ledger with exact match
      phase = 'ledger';
      const ledgerOutput = run('supabase', ['migration', 'list', ...historyTarget, '--workdir', workspace], env);
      verifyLedgerVersion(ledgerOutput, candidate.version);
      if (ordered) verifyHistoryPreserved(beforeRemote, ledgerOutput, candidate.version);
      if (pinned) {
        ledgerStatementsSha256 = verifyTabletsLedger(ledgerBefore, readLedger(), candidate);
        if (sqlPromotion && ledgerStatementsSha256 !== candidate.statementsSha256)
          throw new Error('REUSABLE_RELEASE_SQL_PROMOTION_SOURCE_LEDGER_MISMATCH');
        if (fs01Any && ledgerStatementsSha256 !== candidate.statementsSha256)
          throw new Error('FS01_SOURCE_LEDGER_MISMATCH');
        if (specialistPhotoFirst && ledgerStatementsSha256 !== candidate.statementsSha256)
          throw new Error('SPECIALIST_PHOTO_FIRST_SOURCE_LEDGER_MISMATCH');
        if (candidate.canonicalFamilyChooser && ledgerStatementsSha256 !== candidate.statementsSha256)
          throw new Error('FAMILY_CHOOSER_SOURCE_LEDGER_MISMATCH');
        if ((candidate.remainingCategoriesLaunch || coordinatedBatchPhotoEdits) && candidate.statementsSha256 && ledgerStatementsSha256 !== candidate.statementsSha256)
          throw new Error(coordinatedBatchPhotoEdits ? 'FS15_SOURCE_LEDGER_MISMATCH' : 'REMAINING_CATEGORIES_SOURCE_LEDGER_MISMATCH');
        // The recorded row must be exactly the pinned CLI split, i.e. the ledger-bound requiredGate state.
        if (idvRequired && ledgerStatementsSha256 !== ENFORCE_VERIFIED_ACTOR_STATES.requiredGate.ledger.statementsSha256) {
          throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_REQUIRED_LEDGER_MISMATCH');
        }
        if (idvAcr && ledgerStatementsSha256 !== IDV_DIGILOCKER_ACR_LEDGER.statementsSha256) {
          throw new Error('REUSABLE_RELEASE_IDV_DIGILOCKER_ACR_LEDGER_MISMATCH');
        }
        const testLedger = (sqlPromotion || databaseParity || gateway) ? sqlTestLedger : candidate.canonicalFamilyChooser ? familyTestLedger : (candidate.remainingCategoriesLaunch || candidate.postAdQualityRelease || coordinatedBatchPhotoEdits) ? familyTestLedger : idv ? idvTestLedger : taxonomy ? taxonomyTestLedger : listingValidity ? validityTestLedger : mobileCatalogue ? mobileTestLedger : context.TABLETS_CANDIDATE_LEDGER_SHA;
        if (environment === 'FairSwapProd' && !v3IdentityPrerequisite && ledgerStatementsSha256 !== (v3Production ? testV3Ledger : testLedger)) {
          throw new Error(coordinatedBatchPhotoEdits ? 'FS15_TEST_LEDGER_MISMATCH' : candidate.remainingCategoriesLaunch ? 'REMAINING_CATEGORIES_TEST_LEDGER_MISMATCH' : `REUSABLE_RELEASE_${label}_TEST_LEDGER_MISMATCH`);
        }
      }

      // 8. Automated Read-only Postflight Verification (awaited and validated before receipt)
      phase = 'postflight';
      const postflightResult = await verifyRemotePostflight(environment, candidateId, psqlUrl, env, runner, catalogueBefore);
      if (v3Production) {
        assert.deepEqual(readV3ProductionState(), productionStateBefore, 'V3_PRODUCTION_LEGACY_STATE_CHANGED');
      }
      if (!postflightResult || typeof postflightResult !== 'object' || postflightResult.status === 'NO_SPECIFIC_POSTFLIGHT') {
        throw new Error('REUSABLE_RELEASE_POSTFLIGHT_VERIFICATION_FAILED');
      }

      if (recovering || recheckProductionFoundation) verifyAccessoriesLedger(true, sql => psqlQuery(sql, psqlUrl, env, runner, 'ledger_sql'));
      status = 'APPLIED_CLI_LEDGER_POSTFLIGHT_VERIFIED';
    }

    const receipt = {
      environment,
      projectRef,
      candidateId: candidate.id,
      migrationVersion: candidate.version,
      migrationFile: candidate.filename,
      migrationSha256: candidateSha,
      reviewedCommit: context.GITHUB_SHA || 'unknown',
      releaseWorkflowRun: context.GITHUB_RUN_ID || 'local',
      status,
      dryRunPending,
      postflightVerified: true,
      ...((fs01Any || coordinatedBatchPhotoEdits) ? {postflightScope: candidate.id, releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT} : {}),
      ...(accountSecurityEmail ? {postflightScope:'confirmed-signup-security-email-rls-and-queue'} : {}),
      ...(orderedSql ? {
        postflightScope: candidate.id,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: context.TABLETS_CANDIDATE_LEDGER_SHA} : {})
      } : {}),
      ...(sqlPromotion ? {
        postflightScope: sqlPromotion,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: sqlTestLedger} : {})
      } : {}),
      ...((databaseParity || gateway) ? {
        postflightScope: databaseParity ? DATABASE_PARITY_SCOPE : candidate.id,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: sqlTestLedger} : {})
      } : {}),
      ...(pinned ? {ledgerStatementsSha256} : {}),
      ...(v3Production ? {
        releaseManifestSha256: context.EXPECTED_SHA,
        identityEnforcement: 'off',
        disabledContractCount: candidate.unifiedPublishingV3?.count ?? 0,
        ...(testV3Ledger ? {testLedgerStatementsSha256: testV3Ledger} : {})
      } : {}),
      ...(catalogue || catalogueUpdate ? {webStagingEvidence: catalogueWebEvidence ?? null} : {}),
      ...(coordinatedBatchPhotoEdits && environment === 'FairSwapProd' ? {webStagingSha: stagePlan.webStagingSha, webStagingEvidence: catalogueWebEvidence ?? null} : {}),
      ...(coordinatedWebEvidence ? {
        webStagingSha: coordinatedWebEvidence.webStagingSha,
        webStagingEvidence: {
          stagingDeploymentId: coordinatedWebEvidence.stagingDeploymentId,
          stagingCiRunId: coordinatedWebEvidence.stagingCiRunId,
        },
      } : {}),
      ...(taxonomy ? {
        postflightScope: taxonomyCatalogue ? CATALOGUE_SCOPE : TAXONOMY_SCOPE,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: taxonomyTestLedger} : {})
      } : {}),
      ...(idv ? {
        postflightScope: idvProd ? IDV_PROD_SCOPE : idvRequest ? IDV_DIGILOCKER_REQUEST_SCOPE : idvAcr ? IDV_DIGILOCKER_ACR_SCOPE : idvRequired ? IDV_DIGILOCKER_REQUIRED_SCOPE : idvDigilockerV2 ? IDV_DIGILOCKER_V2_SCOPE : idvInstalledAttestation ? IDV_DIGILOCKER_INSTALLED_SCOPE : IDV_DIGILOCKER_SCOPE,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...idvDigilockerReceiptFields(environment),
        ...(idvInstalledAttestation ? {installedBeforeThisWorkflow: true} : {}),
        ...(idvInstalledAttestation && idvEnforceState === 'requiredGate' ? {installedStateVariant: idvDigilockerEvolvedVariant(idvAcrState),
          ...(idvAcrState === 'applied' ? {identityVerificationRequired: true} : {})} : {}),
        ...(idvRequired ? idvDigilockerRequiredReceiptFields() : {}),
        ...(idvAcr ? idvDigilockerAcrReceiptFields() : {}),
        ...(idvRequest ? idvDigilockerRequestReceiptFields() : {}),
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: idvTestLedger} : {})
      } : {}),
      ...(listingValidity ? {
        postflightScope: VALIDITY_SCOPE,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: validityTestLedger} : {})
      } : {}),
      ...(mobileCatalogue ? {
        postflightScope: correction ? 'v3-correction-integrity' : MOBILE_CATALOGUE_SCOPE,
        releaseWorkflowAttempt: context.GITHUB_RUN_ATTEMPT,
        ...(environment === 'FairSwapProd' ? {testLedgerStatementsSha256: mobileTestLedger} : {})
      } : {}),
      ...(recovering ? {recoveredFoundationCommit: recoveredCommit} : {}),
      ...(outOfOrder.includeAll ? {outOfOrderInstall: {includeAll: true, aheadVersions: outOfOrder.ahead}} : {}),
      ...(wearables ? {
        // SQL postflight is a catalogue/ACL/ownership/moderation integrity check, never E2E evidence.
        postflightScope: 'sql-integrity-smoke-not-e2e',
        ...(stagePlan.crossCommitRuns ? {
          accessoriesProdFoundationRunId: stagePlan.crossCommitRuns[0].runId
        } : {}),
        ...(stagePlan.e2eRunId ? {e2eRunId: stagePlan.e2eRunId} : {}),
        ...(stagePlan.e2eWaiver ? {e2eWaiver: stagePlan.e2eWaiver} : {})
      } : {}),
      ...(candidate.strict || candidate.canonicalFamilyChooser || candidate.remainingCategoriesLaunch || candidate.postAdQualityRelease || candidate.postAdFamilyPhotoParity || coordinatedBatchPhotoEdits || databaseParity ? {
        stage: candidate.stage,
        webStagingSha: stagePlan.webStagingSha,
        webProductionSha: stagePlan.webProductionSha,
        priorRuns: stagePlan.priorRuns.map(r => ({key: r.key, runId: r.runId}))
      } : {}),
      timestamp: new Date().toISOString()
    };

    mkdirSync(receiptDir, {recursive: true, mode: 0o700});
    const receiptFile = join(receiptDir, `${candidateId}-${environment.toLowerCase()}.json`);
    const receiptBytes = JSON.stringify(receipt, null, 2) + '\n';
    writeFileSync(receiptFile, receiptBytes, {mode: 0o600});
    writeFileSync(join(receiptDir, `SHA256SUMS_${environment.toLowerCase()}`), `${sha(receiptBytes)}  ${candidateId}-${environment.toLowerCase()}.json\n`, {mode: 0o600});

    return receipt;
  } finally {
    rmSync(tempDir, {recursive: true, force: true});
  }
}

// Read-only adoption of an existing Production installation that has no release-workflow receipt (it predates the
// pipeline). It attests the CURRENT ledger row (version, name, statement count, JSON-statements digest), the reviewed
// source bytes and the strict installed-state postflight. It applies nothing, never touches the Supabase CLI or the
// migration workspace, and its receipt states that the installation was not performed by this workflow. No historical
// run ID or receipt is fabricated.
export async function adoptExistingInstallation({
  environment,
  candidateId,
  context = process.env,
  runner,
  receiptDir = resolve('release-receipts')
}) {
  if (environment !== 'FairSwapProd') throw new Error(`REUSABLE_RELEASE_ADOPTION_ENVIRONMENT_NOT_ALLOWED: ${environment}`);
  const candidate = getCandidate(candidateId);
  const adoption = getAdoption(candidateId, environment);
  planDispatch({candidateId, target: 'adopt'});
  const {sha256: candidateSha} = verifyCandidateSha(candidateId, root);
  const dbPassword = context.CHAT_DATABASE_PASSWORD;
  const poolerHost = context.CHAT_DB_POOLER_HOST;
  const sslCert = context.CHAT_DB_SSL_ROOT_CERT_PEM;
  if (!dbPassword || !sslCert || !poolerHost) throw new Error('REUSABLE_RELEASE_MISSING_CREDENTIALS');
  if (!/^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(poolerHost)) throw new Error('REUSABLE_RELEASE_INVALID_POOLER_HOST');
  const projectRef = REFS[environment];
  const tempDir = mkdtempSync(join(tmpdir(), `fs-adopt-${candidateId}-`));
  chmodSync(tempDir, 0o700);
  try {
    const certPath = join(tempDir, 'ca.pem');
    writeFileSync(certPath, validateRootCertificate(sslCert), {flag: 'wx', mode: 0o600});
    const env = {
      ...process.env, HOME: tempDir, PGSSLMODE: 'verify-full', PGCONNECT_TIMEOUT: '10', PGPASSWORD: dbPassword, PGSSLROOTCERT: certPath
    };
    const psqlUrl = `postgresql://postgres.${projectRef}@${poolerHost}:5432/postgres?sslmode=verify-full&sslrootcert=${encodeURIComponent(certPath)}&connect_timeout=10`;
    const q = (sql, phase) => psqlQuery(sql, psqlUrl, env, runner, phase);
    const fail = code => { throw new Error(`REUSABLE_RELEASE_ADOPTION_${code}`); };

    const ledger = readTabletsLedger(sql => q(sql, 'ledger_sql'));
    if (ledger.length < 50) fail('UNEXPECTED_HISTORY_COUNT');
    const observed = {};
    for (const entry of adoption.entries) {
      // Reviewed source bytes for every attested migration must still be the registered ones.
      const reviewed = verifyCandidateSha(entry.candidateId, root);
      const row = ledger.find(item => item.version === entry.ledgerVersion);
      if (!row) fail('LEDGER_ENTRY_MISSING');
      if (row.name !== entry.ledgerName || row.hasStatements !== true) fail('LEDGER_ENTRY_MISMATCH');
      if (row.statementsSha256 !== entry.statementsSha256) fail('STATEMENTS_HASH_MISMATCH');
      const count = Number(String(q(`BEGIN READ ONLY; SET LOCAL statement_timeout = '15s'; SELECT cardinality(statements) FROM supabase_migrations.schema_migrations WHERE version = '${entry.ledgerVersion}'; COMMIT;`, 'ledger_sql')).trim());
      if (!Number.isInteger(count) || count !== entry.statementCount) fail('STATEMENT_COUNT_MISMATCH');
      if (entry.storedSqlSha256 !== null) {
        // Stored SQL text provenance: the single hosted statement must be byte-identical to the pinned digest AND to the reviewed
        // source file read just above (verifyCandidateSha). The digest is computed in the database over the stored text.
        const stored = String(q(`BEGIN READ ONLY; SET LOCAL statement_timeout = '15s'; SELECT encode(sha256(convert_to(statements[1], 'UTF8')), 'hex') FROM supabase_migrations.schema_migrations WHERE version = '${entry.ledgerVersion}'; COMMIT;`, 'ledger_sql')).trim();
        if (!/^[a-f0-9]{64}$/.test(stored) || stored !== entry.storedSqlSha256) fail('STORED_SQL_HASH_MISMATCH');
        if (stored !== reviewed.sha256) fail('STORED_SQL_SOURCE_MISMATCH');
        observed[entry.ledgerVersion] = stored;
      }
    }
    // Wearables (and any other forbidden later stage) must not be recorded.
    if (adoption.forbiddenLedgerVersions.some(version => ledger.some(item => item.version === version))) fail('LATER_STAGE_RECORDED');
    // Tablets is allowed only as a complete verified foundation+activation pair; a partial pair is a different, rejected state.
    const tabletRows = adoption.postTabletsLedger.map(entry => ledger.find(item => item.version === entry.ledgerVersion));
    const postTablets = tabletRows.some(Boolean);
    if (postTablets) {
      adoption.postTabletsLedger.forEach((entry, index) => {
        verifyCandidateSha(entry.candidateId, root);
        const row = tabletRows[index];
        if (!row || row.name !== entry.ledgerName || row.hasStatements !== true) fail('TABLETS_LEDGER_MISMATCH');
      });
    }
    // The observed installation is ACTIVATED: validate the active-state postflight (release enabled, category active, RLS,
    // ACL, guards). A disabled or foundation-only installation is a different state and is rejected here.
    const activation = getCandidate(adoption.entries.find(entry => entry.role === 'activation').candidateId);
    if (postTablets) {
      // Existing active Tablets security postflight; throws REUSABLE_RELEASE_TABLETS_POSTFLIGHT_FAILED on any drift.
      runTabletsPostflight(true, sql => q(sql, 'postflight_sql'));
    }
    const postflight = runAccessoriesPostflight(activation, q(postflightQuery(activation.stage), 'postflight_sql'),
      {exemptKeys: postTablets ? adoption.postTabletsExemptKeys : []});
    if (!postflight || typeof postflight !== 'object') fail('POSTFLIGHT_VERIFICATION_FAILED');
    // The ledger must be unchanged by the read-only checks above (guards against concurrent change during attestation).
    if (JSON.stringify(readTabletsLedger(sql => q(sql, 'ledger_sql'))) !== JSON.stringify(ledger)) fail('LEDGER_CHANGED');

    const receipt = {
      environment,
      projectRef,
      candidateId: candidate.id,
      migrationVersion: candidate.version,
      migrationFile: candidate.filename,
      migrationSha256: candidateSha,
      reviewedCommit: context.GITHUB_SHA || 'unknown',
      releaseWorkflowRun: context.GITHUB_RUN_ID || 'local',
      status: ADOPTED_STATUS,
      dryRunPending: [],
      postflightVerified: true,
      stage: candidate.stage,
      webStagingSha: null,
      webProductionSha: null,
      priorRuns: [],
      adoption: adoptionAttestation(adoption, observed),
      timestamp: new Date().toISOString()
    };
    mkdirSync(receiptDir, {recursive: true, mode: 0o700});
    const receiptBytes = JSON.stringify(receipt, null, 2) + '\n';
    const lower = environment.toLowerCase();
    writeFileSync(join(receiptDir, `${candidateId}-${lower}.json`), receiptBytes, {mode: 0o600});
    writeFileSync(join(receiptDir, `SHA256SUMS_${lower}`), `${sha(receiptBytes)}  ${candidateId}-${lower}.json\n`, {mode: 0o600});
    return receipt;
  } finally {
    rmSync(tempDir, {recursive: true, force: true});
  }
}
