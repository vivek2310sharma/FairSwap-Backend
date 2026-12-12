import {FS01, FS01_BUDGET} from './fs01-delivery.mjs';
// Reusable Supabase candidate registry and validation
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';

export const MODERATION_WORKER_CANDIDATE = 'listing-moderation-worker-v1';
export const MODERATION_WORKER = 'process-listing-moderation';
export const MODERATION_ENTRY = `supabase/functions/${MODERATION_WORKER}/index.ts`;
export const MODERATION_IMPORT_MAP = `supabase/functions/${MODERATION_WORKER}/deno.json`;
export const MODERATION_FILES = Object.freeze([
  MODERATION_ENTRY, MODERATION_IMPORT_MAP,
  ...['azure-moderation-worker', 'listing-moderation-worker', 'moderation-mode-selector',
    'openai-moderation-adapter', 'supabase-keys'].map(name => `supabase/functions/_shared/${name}.ts`),
  ...['checker', 'contract', 'rules', 'india/checker', 'india/contract', 'india/rules']
    .map(name => `src/lib/moderation/${name}.ts`),
].sort());

export const EMAIL_WORKER_CANDIDATE = 'communication-gateway-worker-v1';
export const EMAIL_WORKER = 'process-email-outbox';
export const EMAIL_WORKER_ENTRY = `supabase/functions/${EMAIL_WORKER}/index.ts`;
export const EMAIL_WORKER_IMPORT_MAP = `supabase/functions/${EMAIL_WORKER}/deno.json`;
export const EMAIL_WORKER_FILES = Object.freeze([
  EMAIL_WORKER_ENTRY, EMAIL_WORKER_IMPORT_MAP,
  'supabase/functions/_shared/email-outbox-worker.ts',
  'supabase/functions/_shared/supabase-keys.ts',
  ...['account-usage', 'providers', 'routing'].map(name => `supabase/functions/_shared/email-gateway/${name}.ts`),
].sort());

export function edgeWorkerBundleSha(files, fileList) {
  const manifest = fileList.map(path => {
    const digest = createHash('sha256').update(files.get(path)).digest('hex');
    return `${digest}  ${path}\n`;
  }).join('');
  return createHash('sha256').update(manifest).digest('hex');
}

export function moderationBundleSha(files) {
  return edgeWorkerBundleSha(files, MODERATION_FILES);
}

export function emailWorkerBundleSha(files) {
  return edgeWorkerBundleSha(files, EMAIL_WORKER_FILES);
}

export const MOBILE_CATALOGUE_CANDIDATE = 'mobile-catalogue-india-v1';

export const LISTING_VALIDITY_CANDIDATE = 'listing-validity-365';

// These candidates prepare schema in Test. Production needs independently reviewed identity parity.
export const V3_PRODUCTION_BATCH = 'v3-production-disabled-batch';
export const V3_IDENTITY_PREREQUISITE = 'v3-production-identity-prerequisite';

export const V3_TEST_DIAGNOSTIC_LEDGER = Object.freeze({
  version: '20261119113557',
  name: '20261119120000_idv_digilocker_oidc_diag_test_only',
});

const v3Candidates = [
  ['20261119092042', 'ordinary_goods_v3', '9ed7c84d2f61ea8e10e0f20be50e9018a29fab734f06a2557da97a692d89bfd8', 35],
  ['20261119100640', 'bounded_goods_v3', 'd28c193776967d2932ea6ac2a50304597ae1656b99495b1427eb585fff42d0eb', 45],
  ['20261119102359', 'pedal_and_parts_v3', 'f032809af2c4a55f90f9d36188a4bdb3d28540d0ef377877342d5b9155e22f59', 48],
  ['20261119103516', 'property_intake_v3', '1a4066fa74be527eb29daa0e85d898b81437326c2058363bf3ea7e4f5c324e17', 54],
  ['20261119105021', 'regulated_vehicle_drafts_v3', 'c093718c2801c5f2a9627b3dd6e7ad541b424f48a29af9357d2b74f14ade0e7a', 56],
  ['20261119111559', 'specialist_vehicle_draft_binding_v3', 'af7e20061bc7931bcb3ab75a3fc6a3f0d6da52477531182caa6dacc7d5cd70e0', 58],
  ['20261119114512', 'v3_require_active_seller_identity', '7dfed56d46bb3941dad5b39a9725c64a5dda04cedd64e1908f918b96da90c77f', 58],
];
const unifiedPublishingV3 = Object.fromEntries(v3Candidates.map(([version, name, sha256, count], index) => {
  const id = name.replaceAll('_', '-');
  const filename = `${version}_${name}.sql`;
  return [id, Object.freeze({
    id, version, filename, sha256,
    path: `supabase/forward-migrations/unified-publishing-v3/supabase/migrations/${filename}`,
    description: 'Unified Publishing V3 disabled schema preparation',
    requiredLedgerVersions: Object.freeze(['20261118092010', ...v3Candidates.slice(0, index).map(row => row[0])]),
    unifiedPublishingV3: Object.freeze({count, previousCount: v3Candidates[index - 1]?.[3] ?? 0}),
    autoPromote: false,
    testOnly: true,
  })];
}));

export const V3_PRODUCTION_SEQUENCE = Object.freeze([V3_IDENTITY_PREREQUISITE, ...Object.keys(unifiedPublishingV3)]);

// Separate forward correction: never append to the historical eight-file release/receipt sequence.
export const V3_ACTIVATION_CORRECTION = Object.freeze({
  version: '20261122213157',
  path: 'supabase/forward-migrations/unified-publishing-v3/supabase/migrations/20261122213157_v3_provider_neutral_activation.sql',
  sha256: '3d1b351d20c943153b93330d206e64a1bdcbf11fa3b6d4bcd0ed5ce95f5c004e',
  functions: Object.freeze([
    ['app_security.ordinary_goods_available_v3(uuid)', 'bc2d6685b2e4ea1a379ea00b781bf9fa'],
    ['app_security.ordinary_goods_actor_v3()', '0485add4be8b2bd682f9bc8c99e02ab0'],
    ['app_security.ordinary_goods_listing_guard_v3()', '634f78d6652897358d8a0fc4d258da24'],
    ['app_security.impl_finalize_moderation_result_azure_v1(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)', 'eccfd5bbacac0b561da0f3bb59486773']
  ].map(Object.freeze))
});

// Explicit source-reviewed contracts; runtime metadata never expands this allowlist.
export const V3_GOODS = Object.freeze(JSON.parse(readFileSync(new URL('./v3-goods-allowlist.json', import.meta.url), 'utf8')));
export const V3_LEAF_OPERATIONS = Object.freeze(Object.fromEntries(V3_GOODS.flatMap(({slug}) =>
  ['activate', 'deactivate'].map(operation => {
    const id = `v3-${slug.slice(3)}-${operation}`;
    return [id, Object.freeze({id, slug, v3Operation: operation,
      path: `supabase/forward-migrations/unified-publishing-v3/${operation}-one.operator.sql`,
      sha256: operation === 'activate' ? '8554f479a57e5a442cdf3c6b5823b813032c94b2ceffc0589b7ac139c298d0e8'
        : 'b7671b9452cabc7a86c0d14f995b9c1078b5574eb2aaf22032fe0282975c572f', autoPromote: false})];
  }))));

// Small bounded batches: each leaf costs ~3 hosted psql sessions plus evidence lookups; a 43-leaf run is unproven
// against the job timeout, so larger activations are split across dispatches.
export const V3_BATCH_MAX_LEAVES = 5;

const V3_BATCHES = Object.freeze(Object.fromEntries(['activate','deactivate'].map(operation => {
  const id = `v3-goods-batch-${operation}`;
  return [id, Object.freeze({id, v3Batch: operation, autoPromote: false,
    path: 'scripts/release/v3-goods-allowlist.json', sha256: '7f2227760341ea41c3ef9176904162f0e691315e85c534b2955fd3cd91f8f643'})];
})));

const ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES = Object.freeze([
  ['20261119092042', 'ordinary_goods_v3'],
  ['20261122213157', 'v3_provider_neutral_activation'],
  ['20261123190000', 'remaining_categories_launch_v1'],
].map(Object.freeze));

const OPTIONAL_APPLIANCE_CAPACITY_PREREQUISITES = Object.freeze([
  ['20261119092042', 'ordinary_goods_v3'],
  ['20261122213157', 'v3_provider_neutral_activation'],
  ['20261123190000', 'remaining_categories_launch_v1'],
].map(Object.freeze));

const LISTING_REVIEW_OUTCOME_EMAIL_PREREQUISITES = Object.freeze([
  ['20260926000022', 'listing_email_notifications'],
  ['20261011000038', 'create_moderation_queue_and_results'],
].map(Object.freeze));

// The rotation and renewable-budget migrations are the functional prerequisites
// of the #444 follow-up. The FS-15 edit-session binding is probed at run time
// instead of being a hard prerequisite, so the correction is safe in an
// environment that never installed FS-15.
const UPLOAD_SESSION_ROTATION_PREREQUISITES = Object.freeze([
  ['20261204180114', 'automatic_upload_session_rotation'],
  ['20261204211000', 'renewable_upload_session_budget'],
].map(Object.freeze));

export const CANDIDATES = Object.freeze({
  'listing-review-outcome-email': Object.freeze({
    id: 'listing-review-outcome-email', version: '20261210004740',
    filename: '20261210004740_listing_review_outcome_email.sql',
    path: 'supabase/forward-migrations/listing-review-outcome-email/supabase/migrations/20261210004740_listing_review_outcome_email.sql',
    sha256: '466286131d41041420c28f9fb1e944ff84f4769c20273f47a53f78ca2a82748a',
    description: 'Enqueue staff emails after moderation routes or escalates a listing (#240)',
    stage: 'listing-review-outcome-email', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: LISTING_REVIEW_OUTCOME_EMAIL_PREREQUISITES,
      FairSwapProd: LISTING_REVIEW_OUTCOME_EMAIL_PREREQUISITES,
    }),
  }),
  'openai-moderation-budget': Object.freeze({
    id: 'openai-moderation-budget', version: '20261208180000',
    filename: '20261208180000_openai_moderation_budget.sql',
    path: 'supabase/forward-migrations/openai-moderation-budget/supabase/migrations/20261208180000_openai_moderation_budget.sql',
    sha256: '1d21a42b51b1d8458ee52a8a9d1cc72f1acdfa89679d538e781d4511a2ca07de',
    description: 'OpenAI moderation 5,000 TPM budget, resumable sub-check progress, and clean queue deferral (#229)',
    stage: 'openai-moderation-budget', autoPromote: true,
    orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: Object.freeze([
        ...ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES,
        Object.freeze(['20261208115402', 'ordinary_goods_manual_approval']),
      ]),
      // The owner approved the Production promotion of #229 only after the
      // reviewed Staging release succeeded. Every Production write is refused
      // unless these exact prerequisite ledger rows are present in FairSwapProd.
      FairSwapProd: Object.freeze([
        ...ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES,
        Object.freeze(['20261208115402', 'ordinary_goods_manual_approval']),
      ]),
    }),
  }),
  'ordinary-goods-manual-approval': Object.freeze({
    id: 'ordinary-goods-manual-approval', version: '20261208115402',
    filename: '20261208115402_ordinary_goods_manual_approval.sql',
    path: 'supabase/forward-migrations/ordinary-goods-manual-approval/supabase/migrations/20261208115402_ordinary_goods_manual_approval.sql',
    sha256: '3bd21adb78a2faa9fe4c03b89e3b518d2a2c71e9b0856f072211126e67e1e6b7',
    description: 'Allow reviewed Ordinary Goods approval after a verified OpenAI technical failure',
    stage: 'ordinary-goods-manual-approval', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES,
      FairSwapProd: ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES,
    }),
  }),
  'pets-only-manual-review': Object.freeze({
    id: 'pets-only-manual-review', version: '20261210120000',
    filename: '20261210120000_pets_only_manual_review.sql',
    path: 'supabase/forward-migrations/pets-only-manual-review/20261210120000_pets_only_manual_review.sql',
    sha256: 'ad61f199c95cbe927e6bf89a4065c87b26afc0e337724a87170573137bf0c9af',
    description: 'Auto-approve eligible non-pet listings with existing moderation checks (#246)',
    stage: 'pets-only-manual-review', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze(Object.fromEntries(
      ['FairSwapTest', 'FairSwapProd'].map(environment => [environment, Object.freeze([
        ...ORDINARY_GOODS_MANUAL_APPROVAL_PREREQUISITES,
        ...[
          ['20261104120000', 'posting_v2_wearables'],
          ['20261120000000', 'google_cloud_moderation_v1'],
          ['20261123123000', 'canonical_family_chooser_v1'],
          ['20261208115402', 'ordinary_goods_manual_approval'],
          ['20261210004740', 'listing_review_outcome_email'],
        ].map(Object.freeze),
      ])])
    )),
  }),
  'catalogue-fields-461': Object.freeze({
    id: 'catalogue-fields-461', version: '20261212151000',
    filename: '20261212151000_catalogue_fields_461.sql',
    path: 'supabase/forward-migrations/tablets-v2/supabase/migrations/20261212151000_catalogue_fields_461.sql',
    sha256: 'eab260e246b476f31aa13d546b92a81bbfae60cca8f1f929611b7b2a4fd42448',
    description: 'Add verified India tablet variants and optional ordinary goods fields (#461)',
    stage: 'catalogue-fields-461', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze(Object.fromEntries(['FairSwapTest', 'FairSwapProd'].map(environment => [environment, Object.freeze([
      Object.freeze(['20261104215253', 'tablets_v2_india_catalogue']),
      Object.freeze(['20261119092042', 'ordinary_goods_v3']),
      Object.freeze(['20261212120000', 'posting_validation']),
    ])]))),
  }),
  'posting-validation': Object.freeze({
    id: 'posting-validation', version: '20261212120000',
    filename: '20261212120000_posting_validation.sql',
    path: 'supabase/forward-migrations/posting-validation/supabase/migrations/20261212120000_posting_validation.sql',
    sha256: 'b55d8f45c05bea3091e9fe48f81895e9fcd8569b81469d368fa9232df826c73e',
    description: 'Validate model-specific phone storage and rental floor counts (#459)',
    stage: 'posting-validation', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: Object.freeze([
        Object.freeze(['20261010084523', 'property_rental_draft_v1']),
        Object.freeze(['20261025195136', 'posting_v2_mobiles_foundation_20261025131116']),
        Object.freeze(['20261105213015', 'posting_v2_mobile_catalogue_india']),
      ]),
      FairSwapProd: Object.freeze([
        Object.freeze(['20261017205805', 'category_foundation_06_property_rental_draft_v1']),
        Object.freeze(['20261025200401', 'posting_v2_mobiles_foundation_20261025131116']),
        Object.freeze(['20261105213015', 'posting_v2_mobile_catalogue_india']),
      ]),
    }),
  }),
  'optional-appliance-capacity': Object.freeze({
    id: 'optional-appliance-capacity', version: '20261209090000',
    filename: '20261209090000_optional_appliance_capacity.sql',
    path: 'supabase/forward-migrations/optional-appliance-capacity/supabase/migrations/20261209090000_optional_appliance_capacity.sql',
    sha256: '67f93c4b53fad1b28a9ffe9f4bad083ccea95db13859a60617c6cab722d3d906',
    description: 'Make capacity optional for refrigerators, washing machines and air conditioners (#446)',
    stage: 'optional-appliance-capacity', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: OPTIONAL_APPLIANCE_CAPACITY_PREREQUISITES,
      FairSwapProd: OPTIONAL_APPLIANCE_CAPACITY_PREREQUISITES,
    }),
  }),
  'upload-session-rotation-cleanup': Object.freeze({
    id: 'upload-session-rotation-cleanup', version: '20261210100000',
    filename: '20261210100000_upload_session_rotation_cleanup.sql',
    path: 'supabase/forward-migrations/upload-session-rotation-cleanup/supabase/migrations/20261210100000_upload_session_rotation_cleanup.sql',
    sha256: 'c5fb85f0e2b03e1a22de7750e81efac7986748934010deb1e9fc2f2ffc6f83f6',
    description: 'Rotate photo-bearing upload sessions past expired-media backlog, make rotated media immediately cleanup-eligible, protect existing-ad edits, and enforce 256 MiB cleanup-backlog safeguard (#444)',
    stage: 'upload-session-rotation-cleanup', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: UPLOAD_SESSION_ROTATION_PREREQUISITES,
      FairSwapProd: UPLOAD_SESSION_ROTATION_PREREQUISITES,
    }),
  }),
  'saved-searches-v1': Object.freeze({
    id: 'saved-searches-v1', version: '20261207120000',
    filename: '20261207120000_saved_searches_v1.sql',
    path: 'supabase/forward-migrations/saved-searches-v1/supabase/migrations/20261207120000_saved_searches_v1.sql',
    sha256: 'efe89579408fd84e59f25b5ce75191629b9d0780d79392c5d795d88b4d0b8d35',
    description: 'Saved Searches V1 private storage, quota, and privacy export/deletion (#438)',
    stage: 'saved-searches-v1', autoPromote: false, orderedSql: true,
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: Object.freeze([
        ['20261025132618', 'profile_onboarding_20261025100006_privacy_export_and_deletion'],
      ].map(Object.freeze)),
      FairSwapProd: Object.freeze([
        ['20261025134059', 'profile_onboarding_20261025100006_privacy_export_and_deletion'],
      ].map(Object.freeze)),
    }),
  }),
  'batch-photo-edits': Object.freeze({
    id: 'batch-photo-edits', version: '20261206120000',
    filename: '20261206120000_batch_photo_edits.sql',
    path: 'supabase/forward-migrations/batch-photo-edits/supabase/migrations/20261206120000_batch_photo_edits.sql',
    sha256: '771c02b834c43c9a1b9e0a4118dc4a78164f2a8e94147040439810addd1e05ce',
    description: 'FS-15 batch photo edits before moderation (#428)',
    coordinatedBatchPhotoEdits: true, stage: 'batch-photo-edits', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261204211000']),
  }),
  [FS01_BUDGET.id]: Object.freeze({
    id: FS01_BUDGET.id, version: '20261204211000', filename: FS01_BUDGET.path.split('/').at(-1),
    path: FS01_BUDGET.path, sha256: FS01_BUDGET.sha256, statementsSha256: FS01_BUDGET.statementsSha256,
    description: 'Replace lifetime session ceiling with renewable allocation budget and bounded replay retention',
    postAdQualityRelease: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze([FS01_BUDGET.prerequisite]),
  }),
  [FS01.id]: Object.freeze({
    id: FS01.id, version: '20261204180114', filename: FS01.path.split('/').at(-1),
    path: FS01.path, sha256: FS01.sha256, statementsSha256: FS01.statementsSha256,
    description: 'Rotate temporary photo sessions and preserve cleanup replay and submission evidence',
    postAdQualityRelease: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze([FS01.prerequisite]),
  }),
  'specialist-photo-first': Object.freeze({
    id: 'specialist-photo-first', version: '20261202120000',
    filename: '20261202120000_specialist_photo_first.sql',
    path: 'supabase/forward-migrations/specialist-photo-first/supabase/migrations/20261202120000_specialist_photo_first.sql',
    sha256: 'eb7b17b6e701cdaac460c6f636dbbc9aa8e369f131b6c2c86cbfc5301d5e59a7',
    // Pinned from the verified Test release 46984700706, attempt 2, and independently matched against its installed ledger.
    statementsSha256: '011aa950d5e7b3a3fcb8ca01fa84429553d357ed4546aa016edd8c96f7722577',
    description: 'Specialist photo-first posting with existing Test and Production submission lifecycles',
    postAdQualityRelease: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261123123000']),
  }),
  'canonical-family-chooser-v1': Object.freeze({
    id: 'canonical-family-chooser-v1', version: '20261123123000',
    filename: '20261123123000_canonical_family_chooser_v1.sql',
    path: 'supabase/forward-migrations/unified-publishing-v3/supabase/migrations/20261123123000_canonical_family_chooser_v1.sql',
    sha256: '9ad6ca559800728db9816f2361742a335bc2d6fbedde7f133184a1b21b7cdc45',
    statementsSha256: 'b82b92828af061aad9924795979c9e07fa0b0072f761660bf1f456d49702102e',
    description: 'Guarded canonical choosers for existing reviewed family contracts; no write activation',
    canonicalFamilyChooser: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261118092010', '20261119114512']),
  }),
  'remaining-categories-launch-v1': Object.freeze({
    id: 'remaining-categories-launch-v1', version: '20261123190000',
    filename: '20261123190000_remaining_categories_launch_v1.sql',
    path: 'supabase/forward-migrations/unified-publishing-v3/supabase/migrations/20261123190000_remaining_categories_launch_v1.sql',
    sha256: '58d9675cf41776cabe9c1aff63ce594e779cfc34a852d966539f52f64b7ca9cb',
    statementsSha256: '768c1e66cb3843365c93fbc033568c0df86f549184e3da7432c5bc074d1fb394',
    description: 'Launch remaining 12 categories: 10 disabled contracts, Dogs and Other Pets free rehoming, and reviewed publication path',
    remainingCategoriesLaunch: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261118092010', '20261119114512', '20261123123000']),
  }),
  [MODERATION_WORKER_CANDIDATE]: Object.freeze({
    id: MODERATION_WORKER_CANDIDATE,
    edgeWorker: true,
    autoPromote: true,
  }),
  [EMAIL_WORKER_CANDIDATE]: Object.freeze({
    id: EMAIL_WORKER_CANDIDATE,
    edgeWorker: true,
    emailWorker: true,
    autoPromote: true,
  }),
  'backend-cleanup-v1': Object.freeze({
    id: 'backend-cleanup-v1', version: '20261130100000',
    filename: '20261130100000_backend_cleanup_v1.sql',
    path: 'supabase/forward-migrations/backend-cleanup-v1/20261130100000_backend_cleanup_v1.sql',
    sha256: 'bea768d801c5072344a94c25e6ad36680d127a7318514c0658cfaab4d71f4364',
    statementsSha256: '3b42db62d8562b50e27b52d1ec112a2f55c867d0c25cdde328b07aa5523036d3',
    description: 'Clean up the support index, postal trigger and idle moderation dispatch',
    autoPromote: true, verifiedSqlPromotion: 'support-index-postal-trigger-and-retry-job',
    requiredLedgerVersions: Object.freeze(['20261129120000']),
  }),
  'backend-trigger-acl-v1': Object.freeze({
    id: 'backend-trigger-acl-v1', version: '20261130160000',
    filename: '20261130160000_backend_trigger_acl_v1.sql',
    path: 'supabase/forward-migrations/backend-trigger-acl-v1/20261130160000_backend_trigger_acl_v1.sql',
    sha256: '2f977d0da56a53d1f851fa48d26bd96a47d561412828e801259736499d831e51',
    statementsSha256: '345f4f2f74a411a4d2aff4a7eb6d1047643a4772a0da3c2e31b1a5a8b823a6d0',
    description: 'Revoke unnecessary PUBLIC, anon and authenticated EXECUTE grants on trigger functions',
    autoPromote: true, verifiedSqlPromotion: 'trigger-function-execute-acl-hardening',
    requiredLedgerVersions: Object.freeze(['20261130100000']),
  }),
  'idv-revocation-read-cleanup-v1': Object.freeze({
    id: 'idv-revocation-read-cleanup-v1', version: '20261201155000',
    filename: '20261201155000_drop_unused_idv_revocation_retries_read.sql',
    path: 'supabase/forward-migrations/idv/20261201155000_drop_unused_idv_revocation_retries_read.sql',
    sha256: '64dd9326a795bd44cb631bbbe49aa4894c758771fd70c834cb83640bcb36299d',
    statementsSha256: 'd902471eff8d9aa279b3fe5844b78a6f66545b4c3389f9b12bbb28dffbbb9b25',
    description: 'Drop unused IDV pending revocation read RPC; preserve atomic claim RPC and permissions',
    autoPromote: true, verifiedSqlPromotion: 'idv-revocation-read-cleanup',
    requiredLedgerVersions: Object.freeze(['20261117090000']),
  }),
  'moderation-v2-retirement-v1': Object.freeze({
    id: 'moderation-v2-retirement-v1', version: '20261201120000',
    filename: '20261201120000_retire_moderation_v2.sql',
    path: 'supabase/forward-migrations/moderation-v2-retirement/20261201120000_retire_moderation_v2.sql',
    sha256: '7ac36f31148a6f083daceb596e62725798dd2b3ea32ac3fa80b5dd9612c980c1',
    statementsSha256: 'eb2c6815a5080e7ff3535043c003229bbb5b733ee3d2f7ac66660a7ff8ee84a2',
    description: 'Retire Moderation V2 shared-table triggers and public wrappers while preserving evidence and V1 moderation',
    autoPromote: true, verifiedSqlPromotion: 'retire-moderation-v2',
    requiredLedgerVersions: Object.freeze([]),
    requiredLedgerVersionsByEnv: Object.freeze({
      FairSwapTest: Object.freeze([
        ['20261019213132', 'moderation_v2_c2a_private_foundation'],
        ['20261019213204', 'moderation_v2_c2a_input_validation'],
        ['20261019213317', 'moderation_v2_c2b_input_lease'],
      ]),
      FairSwapProd: Object.freeze([
        ['20261018172250', 'moderation_v2_private_foundation'],
        ['20261018182448', 'moderation_v2_input_validation'],
        ['20261019102255', 'moderation_v2_input_lease'],
      ]),
    }),
  }),
  'post-ad-quality-release': Object.freeze({
    id: 'post-ad-quality-release', version: '20261129120000',
    filename: '20261129120000_post_ad_quality_release.sql',
    path: 'supabase/forward-migrations/post-ad-quality-release/supabase/migrations/20261129120000_post_ad_quality_release.sql',
    sha256: '4847733d8eadcaa7b239fd956d6649b0a21635b0a6e577e23d028620e3fcbe94',
    description: 'Owner-only seller context, category safety and free rehoming quality fixes',
    postAdQualityRelease: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261118092010', '20261119114512', '20261123123000', '20261123190000']),
  }),
  'unified-auth-v1': Object.freeze({
    id: 'unified-auth-v1',
    version: '20261202000001',
    filename: '20261202000001_unified_auth_oauth_bootstrap.sql',
    path: 'supabase/forward-migrations/unified-auth-v1/20261202000001_unified_auth_oauth_bootstrap.sql',
    sha256: '3b36d7148c88e84c7a91ea47a560c6e8e975297b2382eeaba8e02a04bb96fc71',
    description: 'Google/Apple OAuth bootstrap with pending consent and self-scoped policy status',
    unifiedAuthV1: true,
    // Installed Test ledger digest independently verified; re-attest before Production.
    statementsSha256: '223de8971c5cbaa126b364b0d470df1ba014e082766bfa96c7f82061db2f1784',
    verifiedSqlPromotion: 'unified-auth-v1', autoPromote: true,
    requiredLedgerVersionsByEnv: Object.freeze({FairSwapTest: Object.freeze([
      ['20261025132538', 'profile_onboarding_20261025100001_user_private_details'],
      ['20261025132555', 'profile_onboarding_20261025100002_profile_text_validation'],
      ['20261025132608', 'profile_onboarding_20261025100004_handle_new_user_hardening']
    ].map(Object.freeze)), FairSwapProd: Object.freeze([
      ['20261025134027', 'profile_onboarding_20261025100001_user_private_details'],
      ['20261025134033', 'profile_onboarding_20261025100002_profile_text_validation'],
      ['20261025134047', 'profile_onboarding_20261025100004_handle_new_user_hardening']
    ].map(Object.freeze))}),
  }),
  'post-ad-family-photo-parity': Object.freeze({
    id: 'post-ad-family-photo-parity',
    version: '20261130110000',
    filename: '20261130110000_post_ad_family_photo_parity.sql',
    path: 'supabase/forward-migrations/post-ad-staging-parity/supabase/migrations/20261130110000_post_ad_family_photo_parity.sql',
    sha256: 'a28b84baa1f928743c3eb3782938dce713b712034ea7f338d6eef43aa11502f1',
    description: 'Staging parity: require all uploaded vehicle/property photos (1..8) to be ready before submission',
    postAdFamilyPhotoParity: true,
    allowedProjectRef: 'wpppxlnbzqynvhpeuavd', testOnly: true,
    stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261129120000']),
  }),
  'post-ad-database-parity-v1': Object.freeze({
    id: 'post-ad-database-parity-v1',
    version: '20261130120000',
    filename: '20261130120000_post_ad_database_parity_v1.sql',
    path: 'supabase/forward-migrations/post-ad-staging-parity/supabase/migrations/20261130120000_post_ad_database_parity_v1.sql',
    sha256: '6f3be42e08d50486f96dd9dfae7014aad639c99383da51731cf1096827f51a04',
    description: 'Photo worker, category availability, revision and internal permission parity',
    postAdDatabaseParity: true, stage: 'catalogue', autoPromote: true,
    requiredLedgerVersions: Object.freeze(['20261118092010', '20261119114512', '20261123123000', '20261123190000', '20261129120000', '20261130100000']),
  }),
  'communication-gateway-v1': Object.freeze({
    id: 'communication-gateway-v1', version: '20261130130000',
    filename: '20261130130000_communication_gateway_v1.sql',
    path: 'supabase/forward-migrations/communication-gateway-v1/20261130130000_communication_gateway_v1.sql',
    sha256: '346d33558e61942d8ee19ea7cb4745dd1663a71e0523deceb9abf1ed82c6f082',
    description: 'Install inactive Communication Gateway V1 schema; no Edge deploy or activation',
    communicationGateway: true, autoPromote: true,
    requiredLedgerVersions: Object.freeze(['20261122213000']),
  }),
  'communication-gateway-v2': Object.freeze({
    id: 'communication-gateway-v2', version: '20261130150000',
    filename: '20261130150000_communication_gateway_v2.sql',
    path: 'supabase/forward-migrations/communication-gateway-v2/20261130150000_communication_gateway_v2.sql',
    sha256: '7499c73b701349ff94e15d73a7b297123c1a24570f37f3dbb1ee0189a382a279',
    description: 'Remove internal daily/monthly provider quota enforcement and enable Loops eligibility',
    communicationGatewayV2: true, autoPromote: true,
    requiredLedgerVersions: Object.freeze(['20261122213000', '20261130130000']),
  }),
  'account-security-email-v2': Object.freeze({
    id: 'account-security-email-v2',
    version: '20261122213000',
    filename: '20261122213000_account_security_digilocker_email_outbox.sql',
    path: 'supabase/forward-migrations/account-security-email/20261122213000_account_security_digilocker_email_outbox.sql',
    sha256: 'fd22fbe3ee453b70dc99436a4cabe984705141001cfe927ece2e682a0e752bd6',
    description: 'One-time signup security email; RLS-only queue and confirmed-email trigger',
    accountSecurityEmail: true,
    autoPromote: true
  }),
  'v3-provider-neutral-activation': Object.freeze({
    id: 'v3-provider-neutral-activation', version: V3_ACTIVATION_CORRECTION.version,
    filename: '20261122213157_v3_provider_neutral_activation.sql',
    path: V3_ACTIVATION_CORRECTION.path, sha256: V3_ACTIVATION_CORRECTION.sha256,
    requiredLedgerVersions: Object.freeze(['20261118092010', ...v3Candidates.map(row=>row[0]), '20261120000000']),
    autoPromote: true
  }),
  [V3_IDENTITY_PREREQUISITE]: Object.freeze({
    id: V3_IDENTITY_PREREQUISITE, version: '20261119090000',
    filename: '20261119090000_v3_production_identity_prerequisite.sql',
    path: 'supabase/forward-migrations/unified-publishing-v3/supabase/migrations/20261119090000_v3_production_identity_prerequisite.sql',
    sha256: '46d60c13a156b8031650d1ee0a89b68a1c7c9fba9e68b515eea1eb1ae226ce0b',
    description: 'Production seller identity prerequisite with enforcement off',
    requiredLedgerVersions: Object.freeze(['20261118092010']),
    productionBatchOnly: true,
    autoPromote: false,
  }),
  ...unifiedPublishingV3,
  // Dark launch. The environment-specific foundation prerequisite and the reviewed out-of-order Taxonomy V2 tail are
  // enforced by idv-digilocker-v1-release.mjs before any dry run; identity_verification_required must stay 'false'.
  // FairSwapTest already records this version, so its Test stage is a read-only attestation whose ledger digest the
  // automatic Production install must reproduce. Bytes and version are unchanged.
  'idv-digilocker-v1': Object.freeze({
    id: 'idv-digilocker-v1', version: '20261117090000',
    filename: '20261117090000_idv_digilocker_direct_v1.sql',
    path: 'supabase/forward-migrations/idv/20261117090000_idv_digilocker_direct_v1.sql',
    sha256: 'c51fbc4f24d6085d3c1b022d2fea114e59b911c2aea772f125b4e798f304b62d',
    description: 'IDV DigiLocker V1 direct account linking; dark (identity gate OFF, no Edge deployment)',
    autoPromote: true
  }),
  // Signed DigiLocker OIDC badge provenance. Requires V1 in the same environment; Production fails closed until the V1
  // Production install is recorded. identity_verification_required is never changed.
  'idv-digilocker-oidc-v2': Object.freeze({
    id: 'idv-digilocker-oidc-v2', version: '20261119200000',
    filename: '20261119200000_idv_digilocker_oidc_v2_badge.sql',
    path: 'supabase/forward-migrations/idv/20261119200000_idv_digilocker_oidc_v2_badge.sql',
    sha256: '757643cc6c58d8d0064b2783505b5219d2ec6b8533d76d5ae7f25232b9147692',
    description: 'IDV DigiLocker OIDC v2 badge provenance; legacy unsigned linking disabled (identity gate OFF, no Edge deployment)',
    requiredLedgerVersions: Object.freeze(['20261117090000']),
    autoPromote: true
  }),
  // Mandatory-gate predicate: enforce_verified_actor requires the signed DigiLocker badge. FairSwapTest ONLY: testOnly, never
  // auto-promoted, bound to the FairSwapTest project ref, and identity_verification_required is never changed (stays OFF).
  // Exact V1 + V2 ledger prerequisites and the pre/post body states are enforced by idv-digilocker-v1-release.mjs.
  'idv-digilocker-required-gate': Object.freeze({
    id: 'idv-digilocker-required-gate', version: '20261122100000',
    filename: '20261122100000_idv_digilocker_required_gate.sql',
    path: 'supabase/forward-migrations/idv/20261122100000_idv_digilocker_required_gate.sql',
    sha256: '2fa2064dcf19317ab7347cd78db6362e4f7810d078c79ec3d0465b6e5d609961',
    description: 'IDV mandatory gate requires the signed DigiLocker badge; FairSwapTest only, identity gate stays OFF',
    requiredLedgerVersions: Object.freeze(['20261117090000', '20261119200000']),
    allowedProjectRef: 'wpppxlnbzqynvhpeuavd',
    testOnly: true,
    autoPromote: false
  }),
  // Aadhaar ACR evidence: has_digilocker_badge and impl_idv_dl_complete_v2 require signed acr=aadhaar provenance. FairSwapTest ONLY
  // (testOnly, bound to the FairSwapTest project ref, never auto-promoted). FairSwapTest already runs with the identity gate ON; the
  // runner requires 'true' before and after and never writes the setting. Production parity is a separate owner-authorized process.
  'idv-digilocker-aadhaar-acr': Object.freeze({
    id: 'idv-digilocker-aadhaar-acr', version: '20261123120000',
    filename: '20261123120000_idv_digilocker_aadhaar_acr.sql',
    path: 'supabase/forward-migrations/idv/20261123120000_idv_digilocker_aadhaar_acr.sql',
    sha256: '4e2b5ed60d4e799a69114e5ba445e27e7bb37ab9eace268608f414718649d79d',
    description: 'IDV DigiLocker badge requires signed Aadhaar ACR evidence; FairSwapTest only, identity gate stays ON',
    requiredLedgerVersions: Object.freeze(['20261117090000', '20261119200000', '20261122100000']),
    allowedProjectRef: 'wpppxlnbzqynvhpeuavd',
    testOnly: true,
    autoPromote: false
  }),
  // Owner-approved Test-only DigiLocker adjustment: keep acr=aadhaar in authorize, do not require it in signed ID token.
  // Evidence is signed DigiLocker identity plus the fixed provider ACR request, NOT signed Aadhaar assurance.
  'idv-digilocker-acr-request-only': Object.freeze({
    id: 'idv-digilocker-acr-request-only', version: '20261123150000',
    filename: '20261123150000_idv_digilocker_acr_request_only.sql',
    path: 'supabase/forward-migrations/idv/20261123150000_idv_digilocker_acr_request_only.sql',
    sha256: '6bc3877a9e6a6d9491960a3437390ab1672122682442326fa739e1d22589db3c',
    description: 'IDV DigiLocker signed identity + requested Aadhaar ACR, without signed response ACR; Test only, identity gate ON',
    requiredLedgerVersions: Object.freeze(['20261117090000', '20261119200000', '20261122100000', '20261123120000']),
    allowedProjectRef: 'wpppxlnbzqynvhpeuavd',
    testOnly: true,
    autoPromote: false
  }),
  // Production-safe signed DigiLocker parity; Test already contains effective prior rules.
  // The same reviewed SQL is applied and verified in Test, then promoted to Production.
  // Mandatory gate is activated atomically with final signed-identity rules; no historical SQL rewritten.
  'idv-digilocker-prod-parity': Object.freeze({
    id: 'idv-digilocker-prod-parity', version: '20261123180000',
    filename: '20261123180000_idv_digilocker_production_parity.sql',
    path: 'supabase/forward-migrations/idv/20261123180000_idv_digilocker_production_parity.sql',
    sha256: '9bdb4ef6ea71aee98b5009e4405f9566e60ef52fa3cb259dc0f152fb2bb7d941',
    description: 'DigiLocker signed identity plus requested Aadhaar ACR, mandatory identity gate ON, Test then Production',
    requiredLedgerVersions: Object.freeze(['20261117090000', '20261119200000']),
    autoPromote: true
  }),
  'taxonomy-v2-catalogue': Object.freeze({
    id: 'taxonomy-v2-catalogue', version: '20261118092010',
    filename: '20261118092010_taxonomy_v2_catalogue.sql',
    path: 'supabase/forward-migrations/taxonomy-v2/catalogue/supabase/migrations/20261118092010_taxonomy_v2_catalogue.sql',
    sha256: '51ffb9bac8ae16be8c531c60640ae93f96d4c49430750126f5efc68e2af6e42e',
    description: 'Taxonomy V2 78-node canonical catalogue; no new posting activation or imports',
    requiredLedgerVersions: Object.freeze(['20261117185218']),
    autoPromote: true
  }),
  'taxonomy-v2-foundation': Object.freeze({
    id: 'taxonomy-v2-foundation', version: '20261117185218',
    filename: '20261117185218_taxonomy_v2_foundation.sql',
    path: 'supabase/forward-migrations/taxonomy-v2/supabase/migrations/20261117185218_taxonomy_v2_foundation.sql',
    sha256: '85e6e501e009dc56bc7ba4e28fb72b8b827e35c031fff7f283d0a373b92bbc25',
    description: 'Taxonomy V2 additive foundation; no seed, activation or catalogue imports',
    autoPromote: true
  }),
  [LISTING_VALIDITY_CANDIDATE]: Object.freeze({
    id: LISTING_VALIDITY_CANDIDATE,
    version: '20261115120000',
    filename: '20261115120000_listing_validity_365.sql',
    path: 'supabase/forward-migrations/listing-validity-365/supabase/migrations/20261115120000_listing_validity_365.sql',
    sha256: 'e798f1c454644027363b31d75a34248a11c3f81eee0cdcb5bad6e2bdcfe20df0',
    description: '365-day classified listing validity',
    requiredLedgerVersions: Object.freeze(['20261111195641']),
    incompatibleLedgerVersions: Object.freeze(['20261111194340']),
    autoPromote: true
  }),
  [MOBILE_CATALOGUE_CANDIDATE]: Object.freeze({
    id: MOBILE_CATALOGUE_CANDIDATE,
    version: '20261105213015',
    filename: '20261105213015_posting_v2_mobile_catalogue_india.sql',
    path: 'supabase/forward-migrations/posting-v2/supabase/migrations/20261105213015_posting_v2_mobile_catalogue_india.sql',
    sha256: '4bb663e766876f34136620651308c41293cce1e9411c7247bd87801a7cd9f360',
    description: 'Posting V2 India Mobile Catalogue V1',
    autoPromote: true
  }),
  'moderation-analytics-v1': Object.freeze({
    id: 'moderation-analytics-v1',
    version: '20261102000000',
    filename: '20261102000000_admin_moderation_analytics_v1.sql',
    path: 'supabase/forward-migrations/moderation-analytics-v1/20261102000000_admin_moderation_analytics_v1.sql',
    sha256: '8c046431a4f37369626cafee75dd8eb27bca25db96dab9d70c2125f1a2bc46f8',
    description: 'Admin moderation analytics V1 authoritative RPC',
    autoPromote: true
  }),
  'moderation-azure-v1': Object.freeze({
    id: 'moderation-azure-v1',
    version: '20261104113705',
    filename: '20261104113705_azure_moderation_finalizer.sql',
    path: 'supabase/forward-migrations/moderation-azure-v1/20261104113705_azure_moderation_finalizer.sql',
    sha256: '8a87ad04f7516737d8248eb4cbd4dcf644428300e67d5dd1190b74ec25090fa8',
    description: 'Azure Moderation V1 Authoritative Publication Gate and Receipt Registry',
    autoPromote: true
  }),
  'moderation-switching-v1': Object.freeze({
    id: 'moderation-switching-v1',
    version: '20261104223000',
    filename: '20261104223000_moderation_provider_switching.sql',
    path: 'supabase/forward-migrations/moderation-switching-v1/20261104223000_moderation_provider_switching.sql',
    sha256: '1e75154d50333e94aa80894f0c59a507d0ab3ebad34e99f2e909506d64b94a7d',
    description: 'FairSwap Provider-Switchable Moderation Architecture V1',
    autoPromote: true
  }),
  'moderation-google-cloud-v1': Object.freeze({
    id: 'moderation-google-cloud-v1',
    version: '20261120000000',
    filename: '20261120000000_google_cloud_moderation_v1.sql',
    path: 'supabase/forward-migrations/moderation-google-cloud-v1/20261120000000_google_cloud_moderation_v1.sql',
    sha256: 'f4b8ea81c84c3f9addb2283a4d4757e517238698e8a1d407b7d3bacf2e6c09d1',
    description: 'FairSwap Google Cloud & Quad-Mode Moderation Architecture V1',
    requiredLedgerVersions: Object.freeze(['20261115120000']),
    autoPromote: true
  }),
  'accessories-v1-foundation': Object.freeze({
    id: 'accessories-v1-foundation',
    version: '20261102164135',
    filename: '20261102164135_accessories_v1.sql',
    path: 'supabase/forward-migrations/accessories-v1/foundation/supabase/migrations/20261102164135_accessories_v1.sql',
    sha256: '790f6e2e06fb049d84903b42fad9bf8efd359a248ac0ecfcdd69f1e897142e9a',
    description: 'Accessories V1 foundation (category installed disabled)',
    strict: true,
    stage: 'foundation',
    autoPromote: false,
    requiredLedgerVersions: Object.freeze([]),
    // Activation must follow, and Tablets (wraps impl_submit_mobile_v2) must come after this foundation.
    incompatibleLedgerVersions: Object.freeze(['20261102164137', '20261102165946'])
  }),
  'accessories-v1-activation': Object.freeze({
    id: 'accessories-v1-activation',
    version: '20261102164137',
    filename: '20261102164137_activate_accessories_v1.sql',
    path: 'supabase/forward-migrations/accessories-v1/activation/supabase/migrations/20261102164137_activate_accessories_v1.sql',
    sha256: '3fe0647b33ad914efca86b5a9aa91590be1d2d42ac20eb42cdc5d38ee3baabcd',
    description: 'Accessories V1 activation (enables typed category)',
    strict: true,
    stage: 'activation',
    autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261102164135']),
    incompatibleLedgerVersions: Object.freeze(['20261102165946'])
  }),
  'tablets-v1-foundation': Object.freeze({
    id: 'tablets-v1-foundation',
    version: '20261102165946',
    filename: '20261102165946_posting_v2_tablets.sql',
    path: 'supabase/forward-migrations/tablets-v1/supabase/migrations/20261102165946_posting_v2_tablets.sql',
    sha256: 'bf081edd9f89d1244de5a8735b1c1f25f71aa75d6a34df8e1b83115c2ea7860a',
    description: 'Tablets V1 foundation (category installed disabled)',
    strict: true,
    stage: 'foundation',
    autoPromote: false,
    // Accessories activation must also precede Tablets because its existing release gate
    // rejects the Tablet phone wrapper and its migration version sorts before Tablets.
    requiredLedgerVersions: Object.freeze(['20261102164135', '20261102164137']),
    incompatibleLedgerVersions: Object.freeze(['20261102170611'])
  }),
  'tablets-v1-activation': Object.freeze({
    id: 'tablets-v1-activation',
    version: '20261102170611',
    filename: '20261102170611_activate_tablets_v1.sql',
    path: 'supabase/forward-migrations/tablets-v1/activation/supabase/migrations/20261102170611_activate_tablets_v1.sql',
    sha256: '08b4c4e27e2df8782c4879b184d4bb57e7ed28d884cdc15999d36f296ed149b4',
    description: 'Tablets V1 activation',
    strict: true,
    stage: 'activation',
    autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261102164135', '20261102164137', '20261102165946']),
    incompatibleLedgerVersions: Object.freeze([])
  }),
  'tablets-v2-catalogue': Object.freeze({
    id: 'tablets-v2-catalogue',
    version: '20261104215253',
    filename: '20261104215253_tablets_v2_india_catalogue.sql',
    path: 'supabase/forward-migrations/tablets-v2/supabase/migrations/20261104215253_tablets_v2_india_catalogue.sql',
    sha256: '42bcab058e68e5cb4352a92212f4bbe836cf2ae28626950cf54574c57508ed95',
    description: 'Tablets V2 India catalogue and seller-declared specifications',
    strict: true,
    stage: 'catalogue',
    autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261102164135', '20261102164137', '20261102165946', '20261102170611']),
    incompatibleLedgerVersions: Object.freeze([])
  }),
  'wearables-v11-catalogue': Object.freeze({
    id: 'wearables-v11-catalogue', version: '20261111195641',
    filename: '20261111195641_wearables_v11_catalogue.sql',
    path: 'supabase/forward-migrations/wearables-v11/supabase/migrations/20261111195641_wearables_v11_catalogue.sql',
    sha256: 'de4a8581988ec53e51c34b28836e24228df49b83dade94ef09d025be19900cf3',
    description: 'Verified India wearables catalogue V1.1; preserves V1 IDs',
    strict: true, stage: 'catalogue', autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261104120000', '20261104230000']),
    incompatibleLedgerVersions: Object.freeze([])
  }),
  // Wearables V1: separate foundation (installed disabled) and activation. Only the Accessories foundation is a
  // fixed ledger prerequisite; the Mobile Phones history uses environment-specific hosted versions and is reconciled
  // by wearables-v1-release.mjs (MOBILE_PHONES_HISTORY). Tablets is a coexistence target in either order.
  'wearables-v1-foundation': Object.freeze({
    id: 'wearables-v1-foundation',
    version: '20261104120000',
    filename: '20261104120000_posting_v2_wearables.sql',
    path: 'supabase/forward-migrations/wearables-v1/supabase/migrations/20261104120000_posting_v2_wearables.sql',
    sha256: '41122396afe11952126eaf474d272e88e81444863e97d0b2e646ee4cbac48b06',
    description: 'Wearables V1 foundation (category installed disabled)',
    strict: true,
    stage: 'foundation',
    autoPromote: false,
    requiredLedgerVersions: Object.freeze(['20261102164135']),
    incompatibleLedgerVersions: Object.freeze(['20261104230000'])
  }),
  'wearables-v1-activation': Object.freeze({
    id: 'wearables-v1-activation',
    version: '20261104230000',
    filename: '20261104230000_activate_wearables_v1.sql',
    path: 'supabase/forward-migrations/wearables-v1/activation/supabase/migrations/20261104230000_activate_wearables_v1.sql',
    sha256: 'ec102db34e4414a713aed950b756ea617888209515031c5a615306d30e08ac54',
    description: 'Wearables V1 activation (enables typed category)',
    strict: true,
    stage: 'activation',
    autoPromote: false,
    // Provider-switching moderation 20261104223000 (which supersedes Azure 20261104113705) must be installed: activation wraps
    // its finalizer (W-AZ-1) and accepts only its body. Strict order: Azure -> Wearables foundation -> switching -> Wearables
    // activation. The switching row's exact name and hosted statements digest are pinned in wearables-v1-release.mjs.
    requiredLedgerVersions: Object.freeze(['20261102164135', '20261104113705', '20261104120000', '20261104223000']),
    incompatibleLedgerVersions: Object.freeze([])
  })
});

export const PROJECT_REFS = Object.freeze({
  FairSwapTest: 'wpppxlnbzqynvhpeuavd',
  FairSwapProd: 'kriuhwppxgxsyyrbjsau'
});

// Web commits each release family is pinned to (verified GitHub baselines). Tablets reuses the Accessories pins.
export const ACCESSORIES_WEB = Object.freeze({
  stagingSha: '1039873c2fa62845f19627d298cb9f3ba185d819',
  productionBaselineSha: 'd3e183dc204dcefc536494e73cf412a80e9836f0',
  repository: 'vivek2310sharma/FairSwap-Web',
  productionEnvironment: 'Production'
});

// The normal Wearables path requires tested staging ancestry. The one-release waiver pins a selective Web tree.
export const WEARABLES_WEB = Object.freeze({
  stagingSha: 'e37e28df1d387a02bcbea19487dfe0f82d198f74',
  productionBaselineSha: null,
  // Full SHA of the reviewed, deployed Web commit that contains the Wearables E2E runner. It must descend from
  // stagingSha with exactly the reviewed runner, CI and Tablets V2 changes (see WEARABLES_E2E.runnerPaths).
  // The pin alone does not satisfy the independent Test E2E evidence gate.
  e2eRunnerSha: 'c0f2d7fcdb9614a5d762df46b8121ce596267594',
  repository: ACCESSORIES_WEB.repository,
  productionEnvironment: ACCESSORIES_WEB.productionEnvironment
});

// Exact integration package for the owner's one-release exception. It is bound to the two
// registered migration candidates and the selective Web port from the approved staging source.
export const WEARABLES_E2E_WAIVER = Object.freeze({
  input: 'OWNER_APPROVED_WEARABLES_V1_E2E_WAIVER',
  owner: 'vivek2310sharma',
  ownerId: '59019804',
  webStagingSource: 'c0f2d7fcdb9614a5d762df46b8121ce596267594',
  webBaseSha: '9d70e6bcdf7be9d2dc85efe67a6f061dfb7387d8',
  webTreeSha: 'c1b447cc75fd2e4069af2870eaae543701fa68ac'
});

export const WEB_PINS = Object.freeze({
  'accessories-v1': ACCESSORIES_WEB,
  'tablets-v1': ACCESSORIES_WEB,
  // V2 staging SHA is supplied by the dispatch and verified against successful staging CI and deployment.
  'tablets-v2': Object.freeze({...ACCESSORIES_WEB, stagingSha: null}),
  'wearables-v11': Object.freeze({...ACCESSORIES_WEB, stagingSha: null}),
  'wearables-v1': WEARABLES_WEB
});

// Release family of a strict candidate, e.g. 'wearables-v1'.
export function candidateFamily(candidate) {
  return candidate.id.slice(0, -candidate.stage.length - 1);
}

export function webPin(candidate) {
  if (candidate.id === FS01.id || candidate.id === FS01_BUDGET.id || candidate.id === 'batch-photo-edits') {
    return { ...ACCESSORIES_WEB, stagingSha: null };
  }
  const pin = WEB_PINS[candidateFamily(candidate)];
  if (!pin) throw new Error(`REUSABLE_RELEASE_NO_WEB_PIN: ${candidate.id}`);
  return pin;
}

// Installations that already exist in a hosted environment but have no release-workflow receipt (they predate the
// pipeline). Adoption is a read-only attestation of the CURRENT, observed state: the ledger rows, their statement counts
// and JSON-statements digests (sha256 of to_jsonb(statements)::text, as read by readTabletsLedger), and the strict
// installed-state postflight. It never claims the workflow installed anything.
//
// Provenance of each row is independently verified:
//  * foundation: 58 stored statements; the JSON-statements digest equals the digest derived from the reviewed SQL (Supabase CLI split).
//  * activation: the hosted ledger stores ONE statement (not the 7 a CLI split of the file would yield). Its exact stored SQL text
//    (sha256 of statements[1], UTF-8) is pinned in storedSqlSha256 and, at run time, must equal both the pin AND the sha256 of the
//    reviewed source file. matchesReviewedSource in the receipt is computed from that run-time comparison, never a constant.
export const EXISTING_INSTALLATIONS = Object.freeze({
  'accessories-v1-foundation|FairSwapProd': Object.freeze({
    candidateId: 'accessories-v1-foundation',
    environment: 'FairSwapProd',
    observedState: 'activated',
    entries: Object.freeze([
      Object.freeze({
        role: 'foundation', candidateId: 'accessories-v1-foundation', ledgerVersion: '20261102164135', ledgerName: 'accessories_v1',
        statementCount: 58,
        statementsSha256: '70f752d5484a4e5a85680e4b2fd8ef5c257fef2f74979bd803fa4db1bf43f772',
        storedSqlSha256: null,
        reviewedSourceStatementsSha256: '70f752d5484a4e5a85680e4b2fd8ef5c257fef2f74979bd803fa4db1bf43f772'
      }),
      Object.freeze({
        role: 'activation', candidateId: 'accessories-v1-activation', ledgerVersion: '20261102164137', ledgerName: 'activate_accessories_v1',
        // Read-only comparison of both hosted databases: one stored statement, 533 characters, byte-identical to the reviewed source.
        statementCount: 1,
        statementsSha256: '389d6ee5fcfb047057c9243570661cf4b5096030a2ebb1cbcabb2e26ad11b3bd',
        storedSqlSha256: '3fe0647b33ad914efca86b5a9aa91590be1d2d42ac20eb42cdc5d38ee3baabcd',
        reviewedSourceStatementsSha256: null
      })
    ]),
    // Later chain stages must be absent: Wearables must never be recorded.
    forbiddenLedgerVersions: Object.freeze(['20261104120000', '20261104230000']),
    // Tablets foundation + activation may be recorded ONLY as a complete, verified pair (the known post-Tablets state). Either
    // one alone is rejected. In that state the obsolete Accessories wrapper assertions are exempt (see postTabletsExemptKeys).
    postTabletsLedger: Object.freeze([
      Object.freeze({candidateId: 'tablets-v1-foundation', ledgerVersion: '20261102165946', ledgerName: 'posting_v2_tablets'}),
      Object.freeze({candidateId: 'tablets-v1-activation', ledgerVersion: '20261102170611', ledgerName: 'activate_tablets_v1'})
    ]),
    postTabletsExemptKeys: Object.freeze(['mobile_wrappers_extended', 'tablets_not_wrapped'])
  })
});

export function getAdoption(candidateId, environment) {
  const adoption = EXISTING_INSTALLATIONS[`${candidateId}|${environment}`];
  if (!adoption) throw new Error(`REUSABLE_RELEASE_ADOPTION_NOT_REGISTERED: ${candidateId}|${environment}`);
  return adoption;
}

// The exact adoption block a receipt must carry. Shared by the writer and the Wearables validator so they cannot diverge.
// `observed` maps ledgerVersion -> sha256 of the stored SQL text read from the hosted ledger at run time (writer only); the
// validator passes nothing and so expects the pinned value. A receipt is therefore valid only if observed === pinned, and
// matchesReviewedSource is derived from comparing the observed text digest with the reviewed source file digest.
export function adoptionAttestation(adoption, observed = {}) {
  return {
    kind: 'existing-installation',
    installedByThisWorkflow: false,
    originalReleaseRun: null,
    observedState: adoption.observedState,
    entries: adoption.entries.map(entry => {
      const sourceSha256 = getCandidate(entry.candidateId).sha256;
      const storedSqlSha256 = entry.storedSqlSha256 === null ? null : (observed[entry.ledgerVersion] ?? entry.storedSqlSha256);
      return {
        role: entry.role,
        candidateId: entry.candidateId,
        ledgerVersion: entry.ledgerVersion,
        ledgerName: entry.ledgerName,
        statementCount: entry.statementCount,
        ledgerStatementsSha256: entry.statementsSha256,
        storedSqlSha256,
        sourceSha256,
        reviewedSourceStatementsSha256: entry.reviewedSourceStatementsSha256,
        matchesReviewedSource: storedSqlSha256 === null
          ? entry.statementsSha256 === entry.reviewedSourceStatementsSha256
          : storedSqlSha256 === sourceSha256
      };
    }),
    historyPreserved: true
  };
}

export function getCandidate(candidateId) {
  const candidate = CANDIDATES[candidateId] ?? V3_LEAF_OPERATIONS[candidateId] ?? V3_BATCHES[candidateId];
  if (!candidate) {
    throw new Error(`REUSABLE_RELEASE_UNKNOWN_CANDIDATE: ${candidateId}`);
  }
  return candidate;
}

export function verifyCandidateSha(candidateId, repoRoot = process.cwd()) {
  const candidate = getCandidate(candidateId);
  if (candidate.edgeWorker) {
    const fileList = candidate.emailWorker ? EMAIL_WORKER_FILES : MODERATION_FILES;
    const files = new Map(fileList.map(path => [path, readFileSync(resolve(repoRoot, path))]));
    return {candidate, files, sha256: edgeWorkerBundleSha(files, fileList)};
  }
  const fullPath = resolve(repoRoot, candidate.path);
  const content = readFileSync(fullPath);
  const digest = createHash('sha256').update(content).digest('hex');
  if (digest !== candidate.sha256) {
    throw new Error(`REUSABLE_RELEASE_CANDIDATE_HASH_MISMATCH: expected ${candidate.sha256}, got ${digest}`);
  }
  return {candidate, fullPath, sha256: digest};
}

const RUN_ID = /^[1-9][0-9]{0,15}$/;
const SHA40 = /^[0-9a-f]{40}$/;

function need(ok, code) {
  if (!ok) throw new Error(`REUSABLE_RELEASE_${code}`);
}

// Pure, offline plan of what a dispatch must prove before it may touch a hosted database.
// Accessories stages are separate dispatches (target=test | production); evidence of the earlier
// stage is a prior successful run of this workflow. Only Accessories foundation can use ancestor evidence.
export function planDispatch({candidateId, target = 'test', inputs = {}, context = {}}) {
  const candidate = getCandidate(candidateId);
  need(target === 'test' || target === 'production' || target === 'adopt', 'INVALID_TARGET');
  if (candidate.edgeWorker) {
    need(target === 'test', 'EDGE_WORKER_REQUIRES_TEST_DISPATCH');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.verifiedSqlPromotion) {
    need(target === 'test', 'SQL_PROMOTION_REQUIRES_TEST_DISPATCH');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.accountSecurityEmail) {
    need(target !== 'adopt', 'ACCOUNT_SECURITY_EMAIL_ADOPTION_FORBIDDEN');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.v3Batch) {
    need(target !== 'adopt', 'V3_INVALID_TARGET');
    let entries;
    try { entries = JSON.parse(inputs.v3_batch ?? ''); } catch { need(false, 'V3_BATCH_JSON_REQUIRED'); }
    need(Array.isArray(entries) && entries.length > 0 && entries.length <= V3_BATCH_MAX_LEAVES, 'V3_BATCH_SIZE_INVALID');
    const seen = new Set();
    const plans = entries.map(entry => {
      need(entry && typeof entry === 'object' && !Array.isArray(entry) &&
        Object.keys(entry).every(k => ['candidateId','testActivationRunId','testE2eRunId','booksAcceptanceRunId'].includes(k)), 'V3_BATCH_ENTRY_INVALID');
      const leaf = getCandidate(entry.candidateId);
      need(leaf.v3Operation === candidate.v3Batch && !seen.has(leaf.id), 'V3_BATCH_LEAF_INVALID');
      seen.add(leaf.id);
      const evidence = {...inputs, test_activation_run_id: entry.testActivationRunId ?? inputs.test_activation_run_id,
        test_e2e_run_id: entry.testE2eRunId ?? inputs.test_e2e_run_id,
        books_acceptance_run_id: entry.booksAcceptanceRunId ?? inputs.books_acceptance_run_id};
      if (target === 'production' && candidate.v3Batch === 'activate')
        need(RUN_ID.test(evidence.test_e2e_run_id ?? ''), 'V3_BATCH_E2E_REQUIRED');
      return {...planDispatch({candidateId: leaf.id, target, inputs: evidence, context}),
        testActivationRunId: evidence.test_activation_run_id, testE2eRunId: evidence.test_e2e_run_id,
        booksAcceptanceRunId: evidence.books_acceptance_run_id};
    });
    // Tables retains its existing independent Books acceptance gate; do Books in an earlier dispatch.
    need(!seen.has('v3-books-activate') || !seen.has('v3-tables-chairs-activate'), 'V3_BATCH_BOOKS_SEPARATE_DISPATCH_REQUIRED');
    return {candidate, target, plans, priorRuns: []};
  }
  if (candidate.v3Operation) {
    need(target !== 'adopt', 'V3_INVALID_TARGET');
    const webSha = inputs[target === 'test' ? 'web_staging_sha' : 'web_production_sha'];
    need(SHA40.test(webSha ?? ''), 'V3_WEB_COMMIT_REQUIRED');
    const priorRuns = [];
    if (candidate.v3Operation === 'activate') {
      if (target === 'production') {
        need(RUN_ID.test(inputs.test_activation_run_id ?? ''), 'V3_TEST_ACCEPTANCE_REQUIRED');
        priorRuns.push({key: 'test_activation_run_id', runId: inputs.test_activation_run_id, candidateId, environment: 'FairSwapTest'});
      }
      if (candidate.slug === 'v2-tables-chairs') {
        need(RUN_ID.test(inputs.books_acceptance_run_id ?? ''), 'V3_BOOKS_ACCEPTANCE_REQUIRED');
        priorRuns.push({key: 'books_acceptance_run_id', runId: inputs.books_acceptance_run_id, candidateId: 'v3-books-activate', environment: target === 'test' ? 'FairSwapTest' : 'FairSwapProd'});
      }
    }
    return {candidate, target, webSha, priorRuns};
  }
  need(!candidate.productionBatchOnly, 'V3_PRODUCTION_BATCH_REQUIRED');
  need(!candidate.testOnly || target === 'test', 'TEST_ONLY_CANDIDATE');
  const waiver = WEARABLES_E2E_WAIVER;
  const waiveE2e = inputs.test_e2e_run_id === waiver.input;
  if (waiveE2e) {
    need(target === 'production' && (candidate.id === 'wearables-v1-foundation' || candidate.id === 'wearables-v1-activation'),
      'E2E_WAIVER_SCOPE_INVALID');
    need(context.GITHUB_ACTIONS === 'true' && context.GITHUB_EVENT_NAME === 'workflow_dispatch'
      && context.GITHUB_REPOSITORY === `${waiver.owner}/FairSwap-Backend` && context.GITHUB_REF === 'refs/heads/main'
      && context.GITHUB_WORKFLOW_REF === `${context.GITHUB_REPOSITORY}/.github/workflows/reusable-supabase-release.yml@${context.GITHUB_REF}`
      && context.GITHUB_ACTOR === waiver.owner && context.GITHUB_TRIGGERING_ACTOR === waiver.owner
      && context.GITHUB_ACTOR_ID === waiver.ownerId && context.GITHUB_REPOSITORY_OWNER_ID === waiver.ownerId
      && SHA40.test(context.GITHUB_SHA ?? '') && RUN_ID.test(context.GITHUB_RUN_ID ?? ''), 'E2E_WAIVER_OWNER_DISPATCH_REQUIRED');
  }
  if (candidate.postAdFamilyPhotoParity) {
    need(target === 'test', 'POST_AD_FAMILY_PHOTO_PARITY_TEST_ONLY');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.communicationGateway || candidate.communicationGatewayV2) {
    need(target === 'test', 'COMMUNICATION_GATEWAY_REQUIRES_TEST_DISPATCH');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.postAdDatabaseParity) {
    need(target === 'test', 'POST_AD_DATABASE_PARITY_REQUIRES_TEST_DISPATCH');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (candidate.coordinatedBatchPhotoEdits) {
    need(target !== 'adopt', 'FS15_INVALID_TARGET');
    need(target !== 'production' || RUN_ID.test(inputs.test_catalogue_run_id ?? ''), 'FS15_TEST_EVIDENCE_REQUIRED');
    const priorRuns = target === 'production'
      ? [{key: 'test_catalogue_run_id', runId: inputs.test_catalogue_run_id, candidateId, environment: 'test'}] : [];
    const coordinated = target === 'production';
    need(!coordinated || /^[a-f0-9]{40}$/.test(inputs.web_staging_sha ?? ''), 'FS15_WEB_STAGING_SHA_REQUIRED');
    return {candidate, target, priorRuns,
      webStagingSha: coordinated ? inputs.web_staging_sha : null, webProductionSha: null};
  }
  if (candidate.postAdQualityRelease) {
    need(target !== 'adopt', 'POST_AD_QUALITY_INVALID_TARGET');
    need(target !== 'production' || RUN_ID.test(inputs.test_catalogue_run_id ?? ''), 'POST_AD_QUALITY_TEST_EVIDENCE_REQUIRED');
    const priorRuns = target === 'production'
      ? [{key: 'test_catalogue_run_id', runId: inputs.test_catalogue_run_id, candidateId, environment: 'test'}] : [];
    const coordinated = (candidateId === FS01.id || candidateId === FS01_BUDGET.id) && target === 'production';
    need(!coordinated || /^[a-f0-9]{40}$/.test(inputs.web_staging_sha ?? ''), 'FS01_WEB_STAGING_SHA_REQUIRED');
    return {candidate, target, priorRuns,
      webStagingSha: coordinated ? inputs.web_staging_sha : null, webProductionSha: null};
  }
  if (candidate.canonicalFamilyChooser || candidate.remainingCategoriesLaunch) {
    need(target !== 'adopt', candidate.canonicalFamilyChooser ? 'FAMILY_CHOOSER_INVALID_TARGET' : 'REMAINING_CATEGORIES_INVALID_TARGET');
    const priorRuns = target === 'production'
      ? [{key: 'test_catalogue_run_id', runId: inputs.test_catalogue_run_id, candidateId, environment: 'test'}] : [];
    need(target !== 'production' || RUN_ID.test(inputs.test_catalogue_run_id ?? ''), candidate.canonicalFamilyChooser ? 'FAMILY_CHOOSER_TEST_EVIDENCE_REQUIRED' : 'REMAINING_CATEGORIES_TEST_EVIDENCE_REQUIRED');
    return {candidate, target, priorRuns, webStagingSha: null, webProductionSha: null};
  }
  if (target === 'adopt') {
    // Read-only attestation of an existing Production installation; only registered installations qualify.
    need(candidate.strict && EXISTING_INSTALLATIONS[`${candidate.id}|FairSwapProd`], 'ADOPTION_NOT_REGISTERED');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null, adoption: getAdoption(candidate.id, 'FairSwapProd')};
  }
  if (candidate.id === 'idv-digilocker-prod-parity') {
    need(target === 'test' || target === 'production', 'IDV_PROD_PARITY_INVALID_TARGET');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  if (!candidate.strict) {
    need(target === 'test', 'TARGET_NOT_SUPPORTED');
    return {candidate, target, priorRuns: [], webStagingSha: null, webProductionSha: null};
  }
  const run = (key, candidateOfRun, environment) => {
    const id = String(inputs[key] ?? '');
    need(RUN_ID.test(id), `EVIDENCE_RUN_REQUIRED_${key.toUpperCase()}`);
    return {key, runId: id, candidateId: candidateOfRun, environment};
  };
  if (['tablets-v2-catalogue', 'wearables-v11-catalogue'].includes(candidate.id)) {
    const priorRuns = target === 'production' ? [run('test_catalogue_run_id', candidate.id, 'test')] : [];
    const webStagingSha = target === 'production' ? String(inputs.web_staging_sha ?? '') : null;
    need(target !== 'production' || SHA40.test(webStagingSha), 'WEB_STAGING_VERIFICATION_REQUIRED');
    return {candidate, target, priorRuns, webStagingSha, webProductionSha: null};
  }
  const pin = webPin(candidate);
  const stagingWeb = () => {
    const sha = String(inputs.web_staging_sha ?? '');
    need(sha === pin.stagingSha, 'WEB_STAGING_VERIFICATION_REQUIRED');
    return sha;
  };
  const family = candidate.id.slice(0, -candidate.stage.length);
  const foundationId = family + 'foundation';
  const activationId = family + 'activation';
  const priorRuns = [];
  let webStagingSha = null;
  let webProductionSha = null;
  if (candidate.stage === 'foundation' && target === 'production') {
    priorRuns.push(run('test_foundation_run_id', foundationId, 'test'));
    priorRuns.push(run('test_activation_run_id', activationId, 'test'));
    webStagingSha = stagingWeb();
  } else if (candidate.stage === 'activation' && target === 'test') {
    priorRuns.push(run('test_foundation_run_id', foundationId, 'test'));
    webStagingSha = stagingWeb();
  } else if (candidate.stage === 'activation' && target === 'production') {
    priorRuns.push(run('test_activation_run_id', activationId, 'test'));
    priorRuns.push(run('prod_foundation_run_id', foundationId, 'prod'));
    webStagingSha = stagingWeb();
    webProductionSha = String(inputs.web_production_sha ?? '');
    need(SHA40.test(webProductionSha) && webProductionSha !== pin.productionBaselineSha, 'WEB_PRODUCTION_VERIFICATION_REQUIRED');
  }
  // Wearables Production additionally needs (a) the Accessories Production foundation (a prior-commit receipt, verified
  // by wearables-v1-release.mjs) and (b) independent Test E2E evidence. Neither is a same-commit priorRun.
  const extra = {};
  if (candidateFamily(candidate) === 'wearables-v1' && target === 'production') {
    extra.crossCommitRuns = [run('accessories_prod_foundation_run_id', 'accessories-v1-foundation', 'prod')];
    if (waiveE2e) {
      extra.e2eWaiver = {
        status: 'WAIVED_BY_OWNER',
        scope: 'authenticated-wearables-v1-test-e2e',
        testExecuted: false,
        approvedBy: waiver.owner,
        approvedById: waiver.ownerId,
        dispatchRunId: context.GITHUB_RUN_ID,
        approvedWebStagingSource: waiver.webStagingSource,
        reviewedWebProductionBase: waiver.webBaseSha,
        reviewedWebProductionTree: waiver.webTreeSha
      };
    } else {
      extra.e2eRunId = run('test_e2e_run_id', candidate.id, 'test').runId;
    }
  }
  return {candidate, target, priorRuns, webStagingSha, webProductionSha, ...extra};
}
