import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setupOrdinaryGoodsFixture, setupReviewedApprovalFixture } from "./fixture.mjs";

const base = "supabase/forward-migrations/";
const MIGRATION_PATH = base + "pets-only-manual-review/20261210120000_pets_only_manual_review.sql";

const PROVIDERS = [
  {
    mode: "baseline",
    azure: false,
    google: false,
    policy: "india_baseline_v1.0.0",
    scope: "baseline_two_check",
    checks: ["check_india_fraud_rules", "check_openai_moderation"],
  },
  {
    mode: "azure",
    azure: true,
    google: false,
    policy: "india_azure_v1.0.0",
    scope: "multimodal_five_check",
    checks: [
      "check_india_fraud_rules",
      "check_openai_moderation",
      "check_azure_vision_nsfw",
      "check_azure_vision_category",
      "check_azure_ocr_qr",
    ],
  },
  {
    mode: "google_cloud",
    azure: false,
    google: true,
    policy: "india_google_v1.0.0",
    scope: "multimodal_five_check",
    checks: [
      "check_india_fraud_rules",
      "check_openai_moderation",
      "check_google_vision_nsfw",
      "check_google_vision_category",
      "check_google_ocr_qr",
    ],
  },
  {
    mode: "dual_cloud",
    azure: true,
    google: true,
    policy: "india_dual_cloud_v1.0.0",
    scope: "multimodal_eight_check",
    checks: [
      "check_india_fraud_rules",
      "check_openai_moderation",
      "check_azure_vision_nsfw",
      "check_azure_vision_category",
      "check_azure_ocr_qr",
      "check_google_vision_nsfw",
      "check_google_vision_category",
      "check_google_ocr_qr",
    ],
  },
];

async function installEmailTriggers(db) {
  await db.exec(`
    alter table public.listings add column if not exists removal_reason text;
    alter table public.user_accounts add column if not exists notification_preferences jsonb default '{}'::jsonb;
  `);

  const listingsSource = readFileSync("supabase/migrations/20260914000005_create_listings.sql", "utf8");
  const enumExists = await db.query("select 1 from pg_type where typname='transition_actor_kind_enum'");
  if (enumExists.rows.length === 0) {
    await db.exec("create type public.transition_actor_kind_enum as enum ('seller', 'moderator', 'system');");
  }
  const tableStart = listingsSource.indexOf("CREATE TABLE public.listing_status_transitions");
  const tableEnd = listingsSource.indexOf(");", tableStart) + 2;
  assert(tableStart >= 0 && tableEnd > tableStart);
  await db.exec(listingsSource.slice(tableStart, tableEnd));

  const fnStart = listingsSource.indexOf("CREATE OR REPLACE FUNCTION public.handle_listing_status_transition()");
  const trigEnd = listingsSource.indexOf("EXECUTE FUNCTION public.handle_listing_status_transition();", fnStart);
  const fullTrigEnd = trigEnd + "EXECUTE FUNCTION public.handle_listing_status_transition();".length;
  assert(fnStart >= 0 && trigEnd > fnStart);
  await db.exec(listingsSource.slice(fnStart, fullTrigEnd));

  const emailSource = readFileSync("supabase/migrations/20260926000022_listing_email_notifications.sql", "utf8");
  const emailCut = emailSource.indexOf("-- 6a. Private implementation");
  assert(emailCut > 0);
  await db.exec(emailSource.slice(0, emailCut));
  await db.exec(readFileSync(base + "listing-review-outcome-email/supabase/migrations/20261210004740_listing_review_outcome_email.sql", "utf8"));
}

async function createScanEvidence(db, listing, media, path, provider, { verdict = "APPROVE", flags = "[]", failedChecks = [] } = {}) {
  const request = (await db.query(
    "select * from public.listing_moderation_requests where listing_id=$1 and status='pending' order by created_at desc limit 1",
    [listing],
  )).rows[0];
  assert.ok(request, "pending moderation request expected for " + listing);
  const token = randomUUID();
  await db.query(
    "update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=clock_timestamp()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",
    [request.id, token],
  );
  const contentHash = "c".repeat(64);
  const digest = createHash("sha256").update(`${media}:${path}:${contentHash}`).digest("hex");
  const manifest = JSON.stringify([{ id: media, path, sha256: contentHash }]);
  await db.query(
    `insert into app_security.listing_media_verified_hashes(media_id,listing_id,original_storage_path,content_sha256,generation_id)
     values($1,$2,$3,$4,$5)`,
    [media, listing, path, contentHash, request.generation_id],
  );

  const azChecks = PROVIDERS[1].checks;
  const gChecks = PROVIDERS[2].checks;
  const rows = provider.mode === "dual_cloud"
    ? [["india_azure_v1.0.0", "multimodal_five_check", azChecks], ["india_google_v1.0.0", "multimodal_five_check", gChecks]]
    : [[provider.policy, provider.scope, provider.checks]];

  for (const [rPolicy, rScope, rChecks] of rows) {
    await db.query(
      `insert into app_security.listing_moderation_scan_receipts(
         request_id,listing_id,listing_revision,generation_id,media_digest,verdict,ruleset_version,scope,
         completed_checks,failed_checks,flags,manifest,scanned_media_count
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],$10::text[],$11::jsonb,$12::jsonb,1)`,
      [request.id, listing, request.listing_revision, request.generation_id, digest, verdict, rPolicy, rScope, rChecks, failedChecks, flags, manifest],
    );
  }
  return { request, token, digest, manifest, path, contentHash };
}

async function setProviderFlags(db, provider) {
  await db.query("update public.app_system_settings set setting_value=$1 where setting_key='moderation_azure_enabled'", [String(provider.azure)]);
  await db.query("update public.app_system_settings set setting_value=$1 where setting_key='moderation_google_cloud_enabled'", [String(provider.google)]);
  await db.query("update public.app_system_settings set setting_value='true' where setting_key='moderation_automation_enabled'");
}

export async function verifyPetsOnlyManualReview({ db, scalar, role, owner, other, nonStaff, city, locality, inventory }) {
  await installEmailTriggers(db);
  const preMigrationFlags = (await db.query(
    "select slug, enabled, draft_only from app_security.ordinary_goods_contracts_v3 order by slug",
  )).rows;
  await db.exec(readFileSync(MIGRATION_PATH, "utf8"));

  // 1. Contract modes and constraint enforcement
  const staffIntakeSlugs = (await db.query(
    "select slug from app_security.ordinary_goods_contracts_v3 where moderation_mode='staff_intake' order by slug",
  )).rows.map(r => r.slug);
  assert.deepEqual(staffIntakeSlugs, ["v2-dogs", "v2-other-pets"]);

  assert.equal(await scalar("select count(*)::integer from app_security.ordinary_goods_contracts_v3 where moderation_mode='five_check'"), 58);
  const postMigrationFlags = (await db.query(
    "select slug, enabled, draft_only from app_security.ordinary_goods_contracts_v3 order by slug",
  )).rows;
  assert.deepEqual(postMigrationFlags, preMigrationFlags, "migration must preserve enabled and draft_only flags");
  const draftSlugs = postMigrationFlags.filter(r => r.draft_only).map(r => r.slug);
  assert.deepEqual(draftSlugs, ["v2-cars", "v2-motorcycles-scooters"]);

  for (const [slug, targetMode] of [
    ["v2-books", "staff_intake"],
    ["v2-bicycles", "staff_intake"],
    ["v2-shops-offices", "staff_intake"],
    ["v2-cars", "staff_intake"],
    ["v2-dogs", "five_check"],
    ["v2-other-pets", "five_check"],
  ]) {
    await db.exec("begin");
    try {
      await assert.rejects(
        db.query("update app_security.ordinary_goods_contracts_v3 set moderation_mode=$1 where slug=$2", [targetMode, slug]),
        /goods_v3_macro_check/,
        `constraint must reject ${slug} -> ${targetMode}`,
      );
    } finally {
      await db.exec("rollback");
    }
  }
  console.log("PASS #246 contracts: only v2-dogs and v2-other-pets use staff_intake; constraint rejects drift");

  // 1b. Pre-migration non-pet V3 pending_review listings are neither stranded nor bulk-published
  const preExistingRows = (await db.query(
    `select g.slug, l.id, l.status, l.revision, r.decision, r.outcome
     from public.listings l
     join app_security.ordinary_goods_contracts_v3 g on g.category_id = l.category_id
     join public.listing_moderation_results r on r.listing_id = l.id and r.listing_revision = l.revision
     where g.slug in ('v2-bicycles','v2-bike-accessories-parts','v2-car-accessories-parts','v2-land-plots','v2-shops-offices','v2-warehouses-godowns')
       and l.seller_id = $1
     order by g.slug`,
    [owner],
  )).rows;
  assert.equal(preExistingRows.length, 6, "expected 6 pre-migration pending V3 non-pet listings from setup");
  for (const row of preExistingRows) {
    assert.equal(row.status, "pending_review", row.slug + " must not be bulk-published by migration");
    assert.equal(row.decision, "routed_to_admin", row.slug);
    assert.equal(row.outcome, "needs_review", row.slug);
  }

  for (const preSlug of ["v2-bicycles", "v2-shops-offices"]) {
    await db.exec("begin");
    try {
      const preRow = (await db.query(
        `select l.id, l.revision, r.request_id, s.id as receipt_id, m.id as media_id, m.original_storage_path as media_path
         from public.listings l
         join app_security.ordinary_goods_contracts_v3 g on g.category_id = l.category_id
         join public.listing_moderation_results r on r.listing_id = l.id and r.listing_revision = l.revision
         join app_security.listing_moderation_scan_receipts s on s.request_id = r.request_id
         join public.listing_media m on m.listing_id = l.id
         where g.slug = $1 and l.seller_id = $2
         limit 1`,
        [preSlug, owner],
      )).rows[0];
      assert.ok(preRow, "expected pre-migration row for " + preSlug);

      // Direct publication & unauthorized staff calls remain blocked; flagged/tampered/stale receipts remain blocked
      for (const [spName, action, pattern] of [
        ["pre_direct", () => db.query("update public.listings set status='active' where id=$1", [preRow.id]), /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/],
        ["pre_nonstaff", async () => {
          await role("authenticated", nonStaff);
          await db.query("select set_config('request.fixture_aal','aal2',false)");
          await db.exec("select set_config('request.fixture_aal2','yes',false)");
          return scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision]);
        }, /Staff authorization required/],
        ["pre_owner", async () => {
          await role("authenticated", owner);
          await db.query("select set_config('request.fixture_aal','aal2',false)");
          await db.exec("select set_config('request.fixture_aal2','yes',false)");
          return scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision]);
        }, /Listing unavailable/],
        ["pre_aal1", async () => {
          await role("authenticated", other);
          await db.query("select set_config('request.fixture_aal','aal1',false)");
          await db.exec("select set_config('request.fixture_aal2','no',false)");
          return scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision]);
        }, /Staff authorization required/],
        ["pre_stale_rev", async () => {
          await role("authenticated", other);
          await db.query("select set_config('request.fixture_aal','aal2',false)");
          await db.exec("select set_config('request.fixture_aal2','yes',false)");
          return scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision + 1]);
        }, /MODERATION_REVIEW_CONFLICT/],
      ]) {
        await db.exec(`savepoint ${spName}`);
        try {
          await assert.rejects(action, pattern, `${preSlug} ${spName}`);
        } finally {
          await db.exec(`rollback to savepoint ${spName}; release savepoint ${spName}; reset role;`);
        }
      }

      for (const [spName, tamperSql] of [
        ["tamper_result_flags", `update public.listing_moderation_results set flags='[{"reason":"flagged"}]' where request_id='${preRow.request_id}'`],
        ["tamper_receipt_flags", `update app_security.listing_moderation_scan_receipts set flags='[{"reason":"flagged"}]' where id='${preRow.receipt_id}'`],
        ["tamper_receipt_verdict", `update app_security.listing_moderation_scan_receipts set verdict='FLAG' where id='${preRow.receipt_id}'`],
        ["tamper_receipt_unconsumed", `update app_security.listing_moderation_scan_receipts set consumed=false where id='${preRow.receipt_id}'`],
      ]) {
        await db.exec(`savepoint ${spName}`);
        try {
          await db.exec(tamperSql);
          await role("authenticated", other);
          await db.query("select set_config('request.fixture_aal','aal2',false)");
          await db.exec("select set_config('request.fixture_aal2','yes',false)");
          await assert.rejects(
            scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision]),
            /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/,
            `${preSlug} ${spName}`,
          );
        } finally {
          await db.exec(`rollback to savepoint ${spName}; release savepoint ${spName}; reset role;`);
        }
      }

      // Authorized AAL2 moderator approval succeeds on pre-migration clean receipt & enqueues email
      await role("authenticated", other);
      await db.query("select set_config('request.fixture_aal','aal2',false)");
      await db.exec("select set_config('request.fixture_aal2','yes',false)");
      assert.deepEqual(
        await scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [preRow.id, preRow.revision]),
        { success: true, status: "active" },
        preSlug + " pre-migration clean receipt staff approval",
      );
      await db.exec("reset role");
      assert.equal(await scalar("select status from public.listings where id=$1", [preRow.id]), "active");
      assert.equal(
        await scalar("select count(*)::integer from public.email_outbox where listing_id=$1 and event_type='listing_approved'", [preRow.id]),
        1,
      );

      // Seller reserve / unreserve / pause / resume lifecycle works after staff approval
      await role("authenticated", owner);
      for (const [action, expectedStatus] of [["reserve", "reserved"], ["unreserve", "active"], ["pause", "paused"], ["resume", "active"]]) {
        assert.deepEqual(
          await scalar("select public.seller_transition_listing($1,$2)", [preRow.id, action]),
          { success: true, new_status: expectedStatus },
          `${preSlug} seller ${action}`,
        );
        assert.equal(await scalar("select revision from public.listings where id=$1", [preRow.id]), preRow.revision);
      }
      await db.exec("reset role");

      // Material edit invalidates pre-migration approval and returns listing to pending_review
      await db.query("update public.listings set title=title||' edited' where id=$1", [preRow.id]);
      assert.deepEqual(
        (await db.query("select status, revision from public.listings where id=$1", [preRow.id])).rows[0],
        { status: "pending_review", revision: preRow.revision + 1 },
      );
      await db.exec("savepoint post_edit_direct");
      try {
        await assert.rejects(
          db.query("update public.listings set status='active' where id=$1", [preRow.id]),
          /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/,
        );
      } finally {
        await db.exec("rollback to savepoint post_edit_direct; release savepoint post_edit_direct;");
      }

      // Unfinalized pre-migration scan now auto-approves on post-migration finalization
      await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
      await setProviderFlags(db, PROVIDERS[1]);
      const { request, token } = await createScanEvidence(db, preRow.id, preRow.media_id, preRow.media_path, PROVIDERS[1]);
      await role("service_role");
      const reEvaluated = await scalar(
        `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
        [request.id, token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
      );
      await db.exec("reset role");
      assert.equal(reEvaluated.decision, "auto_approved", preSlug + " post-migration re-evaluation");
      assert.equal(await scalar("select status from public.listings where id=$1", [preRow.id]), "active");
    } finally {
      await db.exec("rollback");
    }
  }
  console.log("PASS #246 pre-migration non-pet V3 pending listings remain pending_review, approve safely via AAL2 staff, keep seller lifecycle & support re-evaluation");

  // 2. All 8 live V3 non-pet vehicles/property categories auto-approve across all 4 provider modes
  const v3NonPetSlugs = [
    "v2-bicycles",
    "v2-bike-accessories-parts",
    "v2-car-accessories-parts",
    "v2-commercial-vehicles",
    "v2-electric-cycles-low-speed-evs",
    "v2-land-plots",
    "v2-shops-offices",
    "v2-warehouses-godowns",
  ];
  let v3AutoPublications = 0;

  for (const slug of v3NonPetSlugs) {
    let listingRow = (await db.query(
      `select l.id, m.id as media_id, m.original_storage_path as media_path, g.category_id
       from public.listings l
       join app_security.ordinary_goods_contracts_v3 g on g.category_id = l.category_id
       join public.listing_media m on m.listing_id = l.id
       where g.slug = $1 and l.seller_id = $2
       order by l.created_at asc limit 1`,
      [slug, owner],
    )).rows[0];
    if (!listingRow) {
      const def = (await db.query("select * from app_security.ordinary_goods_contracts_v3 where slug=$1", [slug])).rows[0];
      const sId = randomUUID();
      const mId = randomUUID();
      await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
      await role("authenticated", owner);
      await db.exec("select set_config('request.identity','true',false)");
      const created = await scalar("select public.ordinary_goods_session_v3($1,$2,'create')", [slug, sId]);
      const lId = created.session.listing_id;
      const reserved = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)", [slug, sId, mId]);
      await role("service_role");
      await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)", [sId, mId, reserved.media[0].attempt]);
      await db.exec("reset role");
      for (const name of ["original", "thumb", "medium", "large"]) {
        await db.query("insert into storage.objects values ($1,$2)", [name === "original" ? "listing-originals" : "listing-derivatives", `${lId}/${mId}/${name}.webp`]);
      }
      await role("authenticated", owner);
      const answers = {
        safety_confirmed: true,
        power_safe: true,
        defects: "",
        ...Object.fromEntries(def.fields.filter(f => f.required).map(f => [f.key, f.kind === "number" ? f.min : (f.choices?.[0] ?? "Sample")])),
      };
      const payload = {
        slug,
        category_id: def.category_id,
        revision: def.revision,
        session_id: sId,
        media_ids: [mId],
        title: `Valid ${slug} listing`,
        description: "Carefully maintained item in clean condition.",
        condition: "good",
        price_type: "fixed",
        price_paise: 50000,
        pin_code: "560001",
        city_id: city,
        locality_id: locality,
        answers,
      };
      await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify(payload)]);
      await scalar("select public.ordinary_goods_submit_v3($1::jsonb)", [JSON.stringify(payload)]);
      await db.exec("reset role");
      listingRow = { id: lId, media_id: mId, media_path: `${lId}/${mId}/original.webp`, category_id: def.category_id };
    }
    assert.ok(listingRow, "expected submitted listing for " + slug);

    // Turning IDV off keeps non-goods V3 categories unavailable and blocks auto-approval
    await db.exec("begin");
    try {
      await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
      await setProviderFlags(db, PROVIDERS[1]);
      await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [listingRow.id]);
      const { request, token } = await createScanEvidence(db, listingRow.id, listingRow.media_id, listingRow.media_path, PROVIDERS[1]);
      await db.exec("update public.app_system_settings set setting_value='false' where setting_key='identity_verification_required'");
      assert.equal(await scalar("select app_security.ordinary_goods_available_v3($1)", [listingRow.category_id]), false);
      await role("service_role");
      const res = await scalar(
        `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
        [request.id, token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
      );
      await db.exec("reset role");
      assert.equal(res.decision, "routed_to_admin", slug + " must not auto-approve when IDV disabled");
      assert.equal(await scalar("select status from public.listings where id=$1", [listingRow.id]), "pending_review");
    } finally {
      await db.exec("rollback");
    }

    for (const provider of PROVIDERS) {
      await db.exec("begin");
      try {
        await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
        await setProviderFlags(db, provider);
        await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [listingRow.id]);
        const { request, token } = await createScanEvidence(db, listingRow.id, listingRow.media_id, listingRow.media_path, provider);

        // Kill-switch veto blocks auto-approval
        await db.exec("savepoint ks_v3");
        await db.exec("update public.app_system_settings set setting_value='false' where setting_key='moderation_automation_enabled'");
        await role("service_role");
        const vetoed = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, provider.policy, provider.scope, provider.checks],
        );
        await db.exec("reset role");
        assert.notEqual(vetoed.decision, "auto_approved");
        await db.exec("rollback to savepoint ks_v3");

        // Disabled category blocks auto-approval
        await db.exec("savepoint cat_disabled_v3");
        await db.query("update public.categories set is_active=false where id=$1", [listingRow.category_id]);
        await role("service_role");
        const disabledCat = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, provider.policy, provider.scope, provider.checks],
        );
        await db.exec("reset role");
        assert.equal(disabledCat.decision, "routed_to_admin");
        assert.equal(await scalar("select status from public.listings where id=$1", [listingRow.id]), "pending_review");
        await db.exec("rollback to savepoint cat_disabled_v3");

        // Clean auto-approval succeeds and enqueues listing_approved email
        await role("service_role");
        const approved = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, provider.policy, provider.scope, provider.checks],
        );
        await db.exec("reset role");
        assert.equal(approved.decision, "auto_approved", `${slug} ${provider.mode}`);
        assert.equal(await scalar("select status from public.listings where id=$1", [listingRow.id]), "active", `${slug} ${provider.mode}`);
        assert.equal(
          await scalar("select count(*)::integer from public.email_outbox where listing_id=$1 and event_type='listing_approved'", [listingRow.id]),
          1,
          `${slug} ${provider.mode} listing_approved email`,
        );

        // Independent trigger blocks tampered / incomplete receipts even after auto-approval reset
        await db.query("update public.listings set status='pending_review' where id=$1", [listingRow.id]);
        await db.exec("savepoint tamper_v3");
        await db.query("update app_security.listing_moderation_scan_receipts set consumed=false where request_id=$1", [request.id]);
        await assert.rejects(
          db.query("update public.listings set status='active' where id=$1", [listingRow.id]),
          /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/,
        );
        await db.exec("rollback to savepoint tamper_v3");

        v3AutoPublications++;
      } finally {
        await db.exec("rollback");
      }
    }
  }
  assert.equal(v3AutoPublications, 8 * 4);
  console.log("PASS #246 all 8 V3 non-pet vehicles/property categories auto-approve in all 4 modes (32/32) with IDV, kill-switch & email checks");

  // OpenAI-failure reviewed manual approval fallback preserves goods-only eligibility (excludes vehicles & property)
  for (const [slug, shouldAllow] of [["v2-bicycles", false], ["v2-shops-offices", false], ["v2-laptops", true]]) {
    await db.exec("begin");
    try {
      await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
      let row = (await db.query(
        `select l.id, m.id as media_id, m.original_storage_path as path
         from public.listings l
         join app_security.ordinary_goods_contracts_v3 g on g.category_id = l.category_id
         join public.listing_media m on m.listing_id = l.id
         where g.slug = $1 and l.seller_id = $2 limit 1`,
        [slug, owner],
      )).rows[0];
      assert.ok(row, "expected listing row for " + slug);
      const revision = await scalar("update public.listings set status='pending_review',revision=revision+1 where id=$1 returning revision", [row.id]);
      const request = (await db.query("select * from public.listing_moderation_requests where listing_id=$1 and status='pending'", [row.id])).rows[0];
      const token = randomUUID();
      const sha256 = "d".repeat(64);
      const digest = createHash("sha256").update(`${row.media_id}:${row.path}:${sha256}`).digest("hex");
      const manifest = JSON.stringify([{ id: row.media_id, path: row.path, sha256 }]);
      const errors = JSON.stringify({ media_digest: digest, scanned_media_count: 1, mode: "baseline" });
      await db.query(
        `update public.listing_moderation_requests
         set status='claimed',claim_token=$2,claim_expires_at=clock_timestamp()+interval '5 minutes',
             claimed_at=clock_timestamp(),attempt_count=max_attempts where id=$1`,
        [request.id, token],
      );
      await role("service_role");
      await scalar(
        `select app_security.register_moderation_scan_receipt(
           $1,$2,$3,$4,$5,$6,'INCOMPLETE','india_baseline_v1.0.0','baseline_two_check',
           array['check_india_fraud_rules'],array['check_openai_moderation'],'[]','{}',$7,1)`,
        [request.id, token, row.id, revision, request.generation_id, digest, manifest],
      );
      const escalated = await scalar(
        `select app_security.impl_finalize_moderation_result(
           $1,$2,'checks_incomplete','india_baseline_v1.0.0','baseline_two_check',
           array['check_india_fraud_rules'],array['check_openai_moderation'],'[]',$3)`,
        [request.id, token, errors],
      );
      assert.equal(escalated.decision, "escalated_to_admin");
      await role("authenticated", other);
      await db.query("select set_config('request.fixture_aal','aal2',false)");
      await db.exec("select set_config('request.fixture_aal2','yes',false)");
      if (shouldAllow) {
        assert.deepEqual(
          await scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [row.id, revision]),
          { success: true, status: "active" },
          slug + " goods OpenAI-failure fallback preserved",
        );
        await db.exec("reset role");
        assert.equal(
          await scalar("select count(*)::integer from app_security.ordinary_goods_manual_approvals where listing_id=$1 and receipt_id is not null", [row.id]),
          1,
        );
      } else {
        await db.exec("savepoint openai_reject");
        try {
          await assert.rejects(
            scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [row.id, revision]),
            /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/,
            slug + " must NOT qualify for goods-only OpenAI-failure manual approval fallback",
          );
        } finally {
          await db.exec("rollback to savepoint openai_reject; release savepoint openai_reject; reset role;");
        }
        assert.equal(await scalar("select status from public.listings where id=$1", [row.id]), "pending_review");
        assert.equal(
          await scalar("select count(*)::integer from app_security.ordinary_goods_manual_approvals where listing_id=$1", [row.id]),
          0,
        );
      }
    } finally {
      await db.exec("rollback");
    }
  }
  console.log("PASS #246 OpenAI-failure reviewed manual approval fallback stays goods-only and excludes vehicles and property");

  // 3. Mobile phones & Wearables moderation preserved
  await db.exec("begin");
  try {
    await db.exec("update public.posting_category_definitions set enabled=true where category_key='mobiles' and subcategory_key='mobile-phones'");
    await db.exec("update public.categories set status='live',is_active=true where slug in ('mobile-phones','wearables')");
    const mobileCatId = await scalar("select id from public.categories where slug='mobile-phones'");
    const mobileBrandId = await scalar("select id from public.phone_brands limit 1");
    const mobileModelId = await scalar("select id from public.phone_models where brand_id=$1 limit 1", [mobileBrandId]);
    const mobileListing = randomUUID();
    const mobileMedia = randomUUID();
    const mobilePath = `${mobileListing}/${mobileMedia}/original.webp`;
    await db.query(
      `insert into public.listings(id,seller_id,category_id,city_id,locality_id,pin_code,title,description,condition,price_type,price_paise,status)
       values($1,$2,$3,$4,$5,'560001','Clean Smartphone','Well maintained mobile phone','good','fixed',1500000,'draft')`,
      [mobileListing, owner, mobileCatId, city, locality],
    );
    await db.query(
      `insert into public.listing_mobile_contexts(listing_id,category_id,brand_id,model_id,brand_name,model_name,storage,ram,included)
       values($1,$2,$3,$4,'Brand','Model','128 GB','8 GB',array['Original box'])`,
      [mobileListing, mobileCatId, mobileBrandId, mobileModelId],
    );
    await db.query(
      `insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,original_storage_path,processing_status)
       values($1,$2,$3,'phone.webp','image/webp',1024,$4,'ready')`,
      [mobileMedia, mobileListing, owner, mobilePath],
    );
    for (const provider of PROVIDERS) {
      await db.exec("savepoint mobile_mode");
      await setProviderFlags(db, provider);
      await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [mobileListing]);
      const { request, token } = await createScanEvidence(db, mobileListing, mobileMedia, mobilePath, provider);
      await role("service_role");
      const res = await scalar(
        `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
        [request.id, token, provider.policy, provider.scope, provider.checks],
      );
      await db.exec("reset role");
      assert.equal(res.decision, "auto_approved", "mobile phone " + provider.mode);
      assert.equal(await scalar("select status from public.listings where id=$1", [mobileListing]), "active");
      await db.exec("rollback to savepoint mobile_mode");
    }

    // Wearable risk flag blocks auto-approval; clean wearable auto-approves
    const wearableCatId = await scalar("select category_id from public.wearable_release_v1 limit 1");
    const wearableSession = randomUUID();
    const wearableListing = randomUUID();
    const wearableMedia = randomUUID();
    const wearablePath = `${wearableListing}/${wearableMedia}/original.webp`;
    await db.query("insert into public.posting_upload_sessions(id,owner_id,listing_id) values($1,$2,$3)", [wearableSession, owner, wearableListing]);
    await db.query("insert into public.wearable_session_bindings_v1(session_id,category_id) values($1,$2)", [wearableSession, wearableCatId]);
    await db.query(
      `insert into public.listings(id,seller_id,category_id,city_id,locality_id,pin_code,title,description,condition,price_type,price_paise,status)
       values($1,$2,$3,$4,$5,'560001','Smartwatch V1','Clean fitness wearable watch','good','fixed',800000,'draft')`,
      [wearableListing, owner, wearableCatId, city, locality],
    );
    await db.query(
      `insert into public.listing_wearable_contexts_v1(
         listing_id,category_id,device_type,brand_id,model_id,brand_name,model_name,other_model,
         catalogue_revision,pairing_status,transfer_ready,details
       ) values($1,$2,'smartwatch','wb_amazfit','wm_0795aecf2f1d','Amazfit','Amazfit Bip',false,'8dd5783ac9b7e12e','reset_ready',true,'{"condition":"good"}'::jsonb)`,
      [wearableListing, wearableCatId],
    );
    await db.query("update public.listings set status='pending_review' where id=$1", [wearableListing]);
    await db.query(
      `insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,original_storage_path,processing_status)
       values($1,$2,$3,'watch.webp','image/webp',1024,$4,'ready')`,
      [wearableMedia, wearableListing, owner, wearablePath],
    );
    await setProviderFlags(db, PROVIDERS[1]);
    await db.exec("savepoint wearable_risk");
    await db.query("insert into public.listing_wearable_risk_flags_v1(listing_id,signal) values($1,'still_paired')", [wearableListing]);
    const evFlagged = await createScanEvidence(db, wearableListing, wearableMedia, wearablePath, PROVIDERS[1]);
    await role("service_role");
    const wFlaggedRes = await scalar(
      `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
      [evFlagged.request.id, evFlagged.token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
    );
    await db.exec("reset role");
    assert.equal(wFlaggedRes.decision, "routed_to_admin");
    assert.equal(await scalar("select status from public.listings where id=$1", [wearableListing]), "pending_review");
    await db.exec("rollback to savepoint wearable_risk");

    const evClean = await createScanEvidence(db, wearableListing, wearableMedia, wearablePath, PROVIDERS[1]);
    await role("service_role");
    const wCleanRes = await scalar(
      `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
      [evClean.request.id, evClean.token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
    );
    await db.exec("reset role");
    assert.equal(wCleanRes.decision, "auto_approved");
    assert.equal(await scalar("select status from public.listings where id=$1", [wearableListing]), "active");
  } finally {
    await db.exec("rollback");
  }
  console.log("PASS #246 mobile phone quad-mode auto-approval and wearable risk-flag routing preserved");

  // 4. Both Pets -> Dogs (v2-dogs) and Pets -> Other Pets (v2-other-pets) stay pending_review until AAL2 staff approval
  await db.exec("begin");
  try {
    const petDefs = (await db.query("select * from app_security.ordinary_goods_contracts_v3 where slug in ('v2-dogs','v2-other-pets') order by slug")).rows;
    assert.equal(petDefs.length, 2);
    for (const petDef of petDefs) {
      const pSess = randomUUID();
      const pMedia = randomUUID();
      await role("authenticated", owner);
      const created = await scalar("select public.ordinary_goods_session_v3($1,$2,'create')", [petDef.slug, pSess]);
      const pListing = created.session.listing_id;
      const reserved = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)", [petDef.slug, pSess, pMedia]);
      await role("service_role");
      await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)", [pSess, pMedia, reserved.media[0].attempt]);
      await db.exec("reset role");
      for (const name of ["original", "thumb", "medium", "large"]) {
        await db.query("insert into storage.objects values ($1,$2)", [name === "original" ? "listing-originals" : "listing-derivatives", `${pListing}/${pMedia}/${name}.webp`]);
      }
      await role("authenticated", owner);
      const petAnswers = petDef.slug === "v2-dogs"
        ? { safety_confirmed: true, power_safe: true, defects: "", pet_type: "Dog adoption", breed: "Indie", age: "2 years", health_status: "Vaccinated", rehoming_reason: "Relocating", adoption_terms: "Free adoption to a caring home" }
        : { safety_confirmed: true, power_safe: true, defects: "", species: "Cat / Kitten", breed: "Domestic Shorthair", age: "1 year", health_status: "Vaccinated", rehoming_reason: "Relocating", adoption_terms: "Free adoption to a caring home" };
      const petPayload = {
        slug: petDef.slug, category_id: petDef.category_id, revision: petDef.revision, session_id: pSess, media_ids: [pMedia],
        title: `Friendly ${petDef.slug} looking for home`, description: "Healthy vaccinated pet for free adoption to a caring home.",
        condition: null, price_type: "free", price_paise: 0, pin_code: "560001", city_id: city, locality_id: locality,
        answers: petAnswers,
      };
      await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify(petPayload)]);
      await scalar("select public.ordinary_goods_submit_v3($1::jsonb)", [JSON.stringify(petPayload)]);
      await db.exec("reset role");
      // Avoid sub-microsecond clock_timestamp() ties in PGlite WASM between draft insert and pending_review submit
      await db.query("update public.listing_status_transitions set created_at=created_at-interval '1 second' where listing_id=$1 and to_status='draft'", [pListing]);

      const pPath = `${pListing}/${pMedia}/original.webp`;

      // Worker clean no_review_flags across all 4 modes NEVER auto-approves Pets; routes to admin & enqueues staff email
      for (const provider of PROVIDERS) {
        await db.exec("savepoint pet_mode");
        await setProviderFlags(db, provider);
        const { request, token } = await createScanEvidence(db, pListing, pMedia, pPath, provider);
        await role("service_role");
        const fRes = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, provider.policy, provider.scope, provider.checks],
        );
        await db.exec("reset role");
        assert.equal(fRes.decision, "routed_to_admin", `${petDef.slug} ${provider.mode}`);
        assert.equal(await scalar("select status from public.listings where id=$1", [pListing]), "pending_review");
        assert.equal(
          await scalar("select count(*)::integer from public.email_outbox where listing_id=$1 and event_type='listing_submitted_for_review' and recipient_user_id=$2", [pListing, other]),
          1,
          `${petDef.slug} ${provider.mode} review email queued for moderator`,
        );

        // Unauthorized publication attempts blocked
        for (const [spName, action, pattern] of [
          ["pet_direct_pub", () => db.query("update public.listings set status='active' where id=$1", [pListing]), /GOODS_STAFF_INTAKE_PUBLICATION_DISABLED|ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/],
          ["pet_nonstaff_pub", async () => {
            await role("authenticated", nonStaff);
            await db.query("select set_config('request.fixture_aal','aal2',false)");
            await db.exec("select set_config('request.fixture_aal2','yes',false)");
            return scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')", [pListing]);
          }, /Staff authorization required/],
          ["pet_owner_pub", async () => {
            await role("authenticated", owner);
            await db.query("select set_config('request.fixture_aal','aal2',false)");
            await db.exec("select set_config('request.fixture_aal2','yes',false)");
            return scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')", [pListing]);
          }, /Listing unavailable/],
          ["pet_aal1_pub", async () => {
            await role("authenticated", other);
            await db.query("select set_config('request.fixture_aal','aal1',false)");
            await db.exec("select set_config('request.fixture_aal2','no',false)");
            return scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')", [pListing]);
          }, /Staff authorization required/],
        ]) {
          await db.exec(`savepoint ${spName}`);
          try {
            await assert.rejects(action, pattern);
          } finally {
            await db.exec(`rollback to savepoint ${spName}; release savepoint ${spName}; reset role;`);
          }
        }

        // Authorized AAL2 moderator approval with clean scan succeeds and enqueues listing_approved email
        await role("authenticated", other);
        await db.query("select set_config('request.fixture_aal','aal2',false)");
        await db.exec("select set_config('request.fixture_aal2','yes',false)");
        assert.deepEqual(
          await scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')", [pListing]),
          { success: true, status: "active" },
        );
        await db.exec("reset role");
        assert.equal(await scalar("select status from public.listings where id=$1", [pListing]), "active");
        assert.equal(
          await scalar("select count(*)::integer from public.email_outbox where listing_id=$1 and event_type='listing_approved'", [pListing]),
          1,
          `${petDef.slug} ${provider.mode} staff approval email queued`,
        );
        await db.exec("rollback to savepoint pet_mode");
      }
    }
  } finally {
    await db.exec("rollback");
  }
  console.log("PASS #246 v2-dogs and v2-other-pets remain pending_review across all 4 modes until AAL2 staff approval, with review/approval emails");

  // 5. All 28 specialist subcategories (9 Cars + 9 Two-wheelers + 10 Property Rentals) in Production-shaped family_review_permits lifecycle
  await db.exec("begin");
  try {
    await db.exec(`
      create table if not exists app_security.family_review_permits (
        listing_id uuid not null,
        transaction_id bigint not null,
        requested_status public.listing_status_enum not null,
        primary key (listing_id, transaction_id)
      );
      create or replace function app_security.is_specialist_category(p_cat uuid)
      returns boolean language sql stable security definer set search_path='' as $$
        select exists (select 1 from public.car_category_contracts where category_id = p_cat)
            or exists (select 1 from public.vehicle_category_contracts where category_id = p_cat)
            or exists (select 1 from public.property_category_contracts where category_id = p_cat);
      $$;
      create or replace function app_security.production_submission_lifecycle()
      returns trigger language plpgsql security definer set search_path='' as $$
      begin
        if not app_security.is_specialist_category(coalesce(new.category_id, old.category_id)) then
          return new;
        end if;
        if tg_op = 'UPDATE' and old.status = 'pending_review' and new.status = 'active' then
          if exists (
            select 1 from app_security.family_review_permits p
            where p.listing_id = old.id and p.transaction_id = txid_current() and p.requested_status = 'active'
          ) then
            new.revision := old.revision + 1;
            return new;
          end if;
          raise exception using errcode = '42501', message = 'Family status transition is not authorized';
        end if;
        return new;
      end $$;
      drop trigger if exists z_0_production_submission_lifecycle on public.listings;
      create trigger z_0_production_submission_lifecycle
      before insert or update on public.listings
      for each row execute function app_security.production_submission_lifecycle();
    `);

    const specialistLeaves = inventory.test;
    assert.equal(specialistLeaves.length, 28);
    let specialistAutoPublications = 0;

    for (const leaf of specialistLeaves) {
      const macro = leaf.family === "property" ? "property" : "vehicles";
      const table = leaf.family === "car" ? "car" : leaf.family === "two_wheeler" ? "vehicle" : "property";
      const existingCat = await db.query("select id from public.categories where id=$1", [leaf.id]);
      if (existingCat.rows.length === 0) {
        await db.query(
          "insert into public.categories(id,slug,name,macro_category,is_active,new_listing_enabled) values($1,$2,$2,$3,true,true)",
          [leaf.id, leaf.slug, macro],
        );
      } else {
        await db.query("update public.categories set is_active=true,new_listing_enabled=true where id=$1", [leaf.id]);
      }
      if (table !== "property") {
        await db.query(
          `insert into public.${table}_contract_versions values($1,$2) on conflict do nothing`,
          [leaf.version_id, table === "car" ? "cars-draft-v1" : "two-wheeler-draft-v1"],
        );
        const existsContract = await db.query(`select 1 from public.${table}_category_contracts where category_id=$1`, [leaf.id]);
        if (existsContract.rows.length === 0) {
          await db.query(
            `insert into public.${table}_category_contracts values($1,$2,$3,$4)`,
            [leaf.id, leaf.version_id, JSON.stringify(leaf.path), JSON.stringify(leaf.fields)],
          );
        }
      } else {
        const existsProp = await db.query("select 1 from public.property_category_contracts where category_id=$1", [leaf.id]);
        if (existsProp.rows.length === 0) {
          await db.query("insert into public.property_category_contracts(category_id) values($1)", [leaf.id]);
        }
      }

      const sListing = randomUUID();
      const sMedia = randomUUID();
      const sPath = `${sListing}/${sMedia}/original.webp`;
      await db.query(
        `insert into public.listings(id,seller_id,category_id,city_id,locality_id,pin_code,title,description,condition,price_type,price_paise,status)
         values($1,$2,$3,$4,$5,'560001',$6,'Verified specialist listing details here.',$7,$8,$9,'draft')`,
        [
          sListing,
          owner,
          leaf.id,
          city,
          locality,
          `Specialist ${leaf.slug}`,
          macro === "property" ? null : "good",
          macro === "property" ? null : "fixed",
          macro === "property" ? null : 500000,
        ],
      );
      await db.query(
        `insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,original_storage_path,processing_status)
         values($1,$2,$3,'specialist.webp','image/webp',2048,$4,'ready')`,
        [sMedia, sListing, owner, sPath],
      );

      for (const provider of PROVIDERS) {
        await db.exec("savepoint specialist_mode");
        await setProviderFlags(db, provider);
        await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [sListing]);
        const { request, token } = await createScanEvidence(db, sListing, sMedia, sPath, provider);

        // Unauthorized direct update fails without permit
        await db.exec("savepoint spec_unauth");
        try {
          await assert.rejects(
            db.query("update public.listings set status='active' where id=$1", [sListing]),
            /Family status transition is not authorized/,
          );
        } finally {
          await db.exec("rollback to savepoint spec_unauth; release savepoint spec_unauth");
        }

        await role("service_role");
        const res = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, provider.policy, provider.scope, provider.checks],
        );
        await db.exec("reset role");

        assert.equal(res.decision, "auto_approved", `${leaf.slug} ${provider.mode}`);
        assert.equal(await scalar("select status from public.listings where id=$1", [sListing]), "active", `${leaf.slug} ${provider.mode}`);
        assert.equal(
          await scalar("select count(*)::integer from app_security.family_review_permits where listing_id=$1", [sListing]),
          0,
          "transaction permit cleaned up",
        );
        assert.equal(
          await scalar("select count(*)::integer from public.email_outbox where listing_id=$1 and event_type='listing_approved'", [sListing]),
          1,
          `${leaf.slug} ${provider.mode} email queued`,
        );

        // Representative negative moderation gates on first car, two_wheeler, property leaf
        if (["car-hatchback", "tw-commuter-bikes", "rental-apartment-or-flat"].includes(leaf.slug) && provider.mode === "azure") {
          for (const [negLabel, setupSql, outcome, expectedDecision] of [
            ["flagged outcome", null, "needs_review", "routed_to_admin"],
            ["invalid input", null, "invalid_input", "rejected_invalid"],
            ["disabled category", `update public.categories set is_active=false where id='${leaf.id}'`, "no_review_flags", "routed_to_admin"],
            ["kill switch off", "update public.app_system_settings set setting_value='false' where setting_key='moderation_automation_enabled'", "no_review_flags", "routed_to_admin"],
            ["wrong provider mode", "update public.app_system_settings set setting_value='false' where setting_key='moderation_azure_enabled'", "no_review_flags", "routed_to_admin"],
          ]) {
            await db.exec("savepoint spec_neg");
            await setProviderFlags(db, provider);
            await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [sListing]);
            const negEv = await createScanEvidence(db, sListing, sMedia, sPath, provider);
            if (setupSql) await db.exec(setupSql);
            await role("service_role");
            const negRes = await scalar(
              `select app_security.impl_finalize_moderation_result($1,$2,$3,$4,$5,$6::text[],array[]::text[],'[]','{}')`,
              [negEv.request.id, negEv.token, outcome, provider.policy, provider.scope, provider.checks],
            );
            await db.exec("reset role");
            assert.equal(negRes.decision, expectedDecision, `${leaf.slug} ${negLabel}`);
            assert.equal(await scalar("select status from public.listings where id=$1", [sListing]), "pending_review");
            await db.exec("rollback to savepoint spec_neg");
          }

          // Stale revision / edited title -> superseded
          await db.exec("savepoint spec_stale");
          await setProviderFlags(db, provider);
          await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [sListing]);
          const staleEv = await createScanEvidence(db, sListing, sMedia, sPath, provider);
          await db.query("update public.listings set title='Modified while in review' where id=$1", [sListing]);
          await role("service_role");
          const staleRes = await scalar(
            `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
            [staleEv.request.id, staleEv.token, provider.policy, provider.scope, provider.checks],
          );
          await db.exec("reset role");
          assert.equal(staleRes.decision, "superseded");
          await db.exec("rollback to savepoint spec_stale");

          // Incomplete checks -> awaiting_retry -> escalated_to_admin
          await db.exec("savepoint spec_incomplete");
          await setProviderFlags(db, provider);
          await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1", [sListing]);
          const incEv = await createScanEvidence(db, sListing, sMedia, sPath, provider, { verdict: "INCOMPLETE", failedChecks: ["check_openai_moderation"] });
          await role("service_role");
          const incRes1 = await scalar(
            `select app_security.impl_finalize_moderation_result($1,$2,'checks_incomplete',$3,$4,$5::text[],array['check_openai_moderation'],'[]','{}')`,
            [incEv.request.id, incEv.token, provider.policy, provider.scope, provider.checks],
          );
          assert.equal(incRes1.decision, "awaiting_retry");
          await db.exec("reset role");
          await db.query(
            "update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=clock_timestamp()+interval '5 minutes',claimed_at=clock_timestamp(),attempt_count=max_attempts where id=$1",
            [incEv.request.id, incEv.token],
          );
          await role("service_role");
          const incRes2 = await scalar(
            `select app_security.impl_finalize_moderation_result($1,$2,'checks_incomplete',$3,$4,$5::text[],array['check_openai_moderation'],'[]','{}')`,
            [incEv.request.id, incEv.token, provider.policy, provider.scope, provider.checks],
          );
          await db.exec("reset role");
          assert.equal(incRes2.decision, "escalated_to_admin");
          assert.equal(await scalar("select status from public.listings where id=$1", [sListing]), "pending_review");
          await db.exec("rollback to savepoint spec_incomplete");
        }

        await db.exec("rollback to savepoint specialist_mode");
        specialistAutoPublications++;
      }
    }
    assert.equal(specialistAutoPublications, 28 * 4);

    // Unsupported macro_category / inactive category stays routed_to_admin
    const unsupportedCat = randomUUID();
    const unsupportedListing = randomUUID();
    const unsupportedMedia = randomUUID();
    const uPath = `${unsupportedListing}/${unsupportedMedia}/original.webp`;
    await db.query("insert into public.categories(id,slug,name,macro_category,is_active,new_listing_enabled) values($1,'v2-services-test','Services Test','services',false,false)", [unsupportedCat]);
    await db.query(
      `insert into public.listings(id,seller_id,category_id,city_id,locality_id,pin_code,title,description,condition,price_type,price_paise,status)
       values($1,$2,$3,$4,$5,'560001','Disabled service','Disabled service listing','good','fixed',50000,'pending_review')`,
      [unsupportedListing, owner, unsupportedCat, city, locality],
    );
    await db.query(
      `insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,original_storage_path,processing_status)
       values($1,$2,$3,'svc.webp','image/webp',1024,$4,'ready')`,
      [unsupportedMedia, unsupportedListing, owner, uPath],
    );
    await setProviderFlags(db, PROVIDERS[1]);
    const uEv = await createScanEvidence(db, unsupportedListing, unsupportedMedia, uPath, PROVIDERS[1]);
    await role("service_role");
    const uRes = await scalar(
      `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
      [uEv.request.id, uEv.token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
    );
    await db.exec("reset role");
    assert.equal(uRes.decision, "routed_to_admin");
    assert.equal(await scalar("select status from public.listings where id=$1", [unsupportedListing]), "pending_review");
  } finally {
    await db.exec("rollback");
  }
  console.log("PASS #246 all 28 specialist subcategories auto-approve in all 4 modes (112/112) with family_review_permits, email & negative gates");
}

export async function verifyTestLifecycleWithPetsOnly(PGlite) {
  const db = new PGlite({ extensions: [] });
  const read = p => readFileSync(p, "utf8");
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const role = async (name, user = "") => {
    await db.exec("reset role");
    await db.query("select set_config('request.user',$1,false)", [user]);
    await db.exec("set role " + name);
  };
  try {
    await setupOrdinaryGoodsFixture(sql => db.exec(sql), {
      providerNeutral: true,
      beforeV3: async () => {
        await db.exec("drop table public.car_category_contracts,public.vehicle_category_contracts,public.car_contract_versions,public.vehicle_contract_versions");
        for (const file of [
          "20261009201151_two_wheeler_draft_v1.sql",
          "20261009202059_two_wheeler_catalogue_lookup.sql",
          "20261009203141_two_wheeler_unresolved_mapping_correction.sql",
          "20261010064518_car_draft_v1.sql",
          "20261010084523_property_rental_draft_v1.sql",
        ]) {
          await db.exec(read("supabase/migrations/" + file));
        }
        await db.exec("drop function app_security.submission_family(uuid,uuid)");
        await db.exec(read("supabase/migrations/20261011092234_test_family_submission_v1.sql"));
        await db.exec(read("supabase/migrations/20261011095100_enable_test_family_submission_v1.sql"));
        await db.exec(read("releases/production/vehicles-property-launch-v1/test-family-review-install.sql"));
        for (const file of [
          "20261009203412_enable_test_two_wheeler_draft_categories.sql",
          "20261010064519_enable_test_car_draft_categories.sql",
          "20261010084524_enable_test_property_rental_drafts.sql",
        ]) {
          await db.exec(read("supabase/migrations/" + file));
        }
      },
    });
    await db.exec(`create or replace function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('role',current_setting('role',true),'aal',current_setting('request.fixture_aal',true))
    $$;`);
    await setupReviewedApprovalFixture(sql => db.exec(sql));
    const moderationSource = read("supabase/migrations/20260914000008_create_listing_rpcs.sql");
    const approvalStart = moderationSource.indexOf("CREATE OR REPLACE FUNCTION app_security.impl_moderate_listing(");
    const approvalEnd = moderationSource.indexOf("CREATE OR REPLACE FUNCTION public.moderate_listing(", approvalStart);
    await db.exec(moderationSource.slice(approvalStart, approvalEnd));
    await db.exec(read("supabase/migrations/20261007153744_atomic_reviewed_moderation.sql"));
    await db.exec(read("supabase/migrations/20261010080000_remediate_legacy_moderate_listing.sql"));

    await db.exec(read(base + "unified-publishing-v3/supabase/migrations/20261123123000_canonical_family_chooser_v1.sql"));
    await db.exec(read(base + "unified-publishing-v3/supabase/migrations/20261123190000_remaining_categories_launch_v1.sql"));
    await db.exec(read(base + "ordinary-goods-manual-approval/supabase/migrations/20261208115402_ordinary_goods_manual_approval.sql"));
    await db.exec(read(base + "optional-appliance-capacity/supabase/migrations/20261209090000_optional_appliance_capacity.sql"));
    await db.exec(read(base + "post-ad-quality-release/supabase/migrations/20261129120000_post_ad_quality_release.sql"));

    const seller = randomUUID();
    const staff = randomUUID();
    const city = randomUUID();
    const locality = randomUUID();
    await db.query("insert into auth.users values ($1),($2)", [seller, staff]);
    await db.query(
      `insert into public.user_accounts values
       ($1,'active','2026-09-18','2026-09-18','2026-09-18',18,now()),
       ($2,'active','2026-09-18','2026-09-18','2026-09-18',18,now())`,
      [seller, staff],
    );
    await db.query("insert into public.staff_roles values ($1,'moderator')", [staff]);
    await db.query("insert into public.policy_acceptance_records select * from public.user_accounts");
    await db.query("insert into public.cities values ($1,true,'Bengaluru','Karnataka')", [city]);
    await db.query("insert into public.localities values ($1,$2,true,'Locality')", [locality, city]);
    await db.query("insert into public.postal_pincode_localities values ('560001',$1)", [locality]);

    const insertSpecialistDraft = async (kind, catSlug) => {
      const catId = await scalar("select id from public.categories where slug=$1", [catSlug]);
      const versionId = await scalar(`select id from public.${kind === "car" ? "car" : "property"}_contract_versions limit 1`);
      const lId = randomUUID();
      const mId = randomUUID();
      const mPath = `${lId}/${mId}/original.webp`;
      await db.query(
        `insert into public.listings(id,seller_id,category_id,city_id,locality_id,pin_code,title,description,condition,price_type,price_paise,category_attributes,status)
         values($1,$2,$3,$4,$5,'560001',$6,'Clean specialist listing in good condition.',$7,$8,$9,$10::jsonb,'draft')`,
        [
          lId, seller, catId, city, locality, `Real Test ${catSlug}`,
          kind === "property" ? null : "good",
          kind === "property" ? null : "fixed",
          kind === "property" ? null : 450000,
          kind === "car" ? "{}" : JSON.stringify({ bhk: 2, bathrooms: 2, area_sqft: 1000 }),
        ],
      );
      if (kind === "car") {
        await db.query(
          `insert into public.listing_car_contexts(listing_id,category_id,version_id,mode,brand_text,model_text)
           values($1,$2,$3,'not_listed','CustomMake','CustomModel')`,
          [lId, catId, versionId],
        );
      } else {
        await role("authenticated", seller);
        await db.query(
          `insert into public.listing_property_contexts(listing_id,category_id,version_id,financial)
           values($1,$2,$3,'{"currency":"INR","period":"month","basis":"dwelling","rent":{"state":"known","amount_paise":2000000}}'::jsonb)`,
          [lId, catId, versionId],
        );
        await db.exec("reset role");
      }
      await db.query(
        `insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,original_storage_path,processing_status)
         values($1,$2,$3,'photo.webp','image/webp',1024,$4,'ready')`,
        [mId, lId, seller, mPath],
      );
      await db.query(
        "insert into app_security.test_submission_permits(listing_id,transaction_id,operation) values($1,txid_current(),'submit')",
        [lId],
      );
      await db.query("update public.listings set status='pending_review' where id=$1", [lId]);
      await db.query("delete from app_security.test_submission_permits where listing_id=$1 and transaction_id=txid_current()", [lId]);
      return { lId, mId, mPath };
    };

    // Pre-migration specialist listings: one finalized pre-migration as routed_to_admin, one left pending
    let preSpecFinalized;
    let preSpecPending;
    await db.exec("begin");
    try {
      await setProviderFlags(db, PROVIDERS[1]);
      preSpecFinalized = await insertSpecialistDraft("car", "car-hatchback");
      const preEv = await createScanEvidence(db, preSpecFinalized.lId, preSpecFinalized.mId, preSpecFinalized.mPath, PROVIDERS[1]);
      await role("service_role");
      const preSpecRes = await scalar(
        `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
        [preEv.request.id, preEv.token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
      );
      await db.exec("reset role");
      assert.equal(preSpecRes.decision, "routed_to_admin");
      assert.equal(await scalar("select status from public.listings where id=$1", [preSpecFinalized.lId]), "pending_review");

      preSpecPending = await insertSpecialistDraft("property", "rental-apartment-or-flat");
      await db.exec("commit");
    } catch (error) {
      await db.exec("rollback");
      throw error;
    }

    await db.exec(read(MIGRATION_PATH));

    // Neither pre-migration specialist listing was bulk-published
    assert.equal(await scalar("select status from public.listings where id=$1", [preSpecFinalized.lId]), "pending_review");
    assert.equal(await scalar("select status from public.listings where id=$1", [preSpecPending.lId]), "pending_review");

    // Pre-migration finalized specialist listing approves safely via AAL2 moderate_family_reviewed
    await db.exec("begin");
    try {
      await db.exec("savepoint spec_aal1");
      try {
        await role("authenticated", staff);
        await db.query("select set_config('request.fixture_aal','aal1',false)");
        await assert.rejects(
          scalar("select public.get_staff_family_review($1)", [preSpecFinalized.lId]),
          /Authorized AAL2 staff required/,
        );
      } finally {
        await db.exec("rollback to savepoint spec_aal1; release savepoint spec_aal1; reset role;");
      }
      await role("authenticated", staff);
      await db.query("select set_config('request.fixture_aal','aal2',false)");
      const reviewPayload = await scalar("select public.get_staff_family_review($1)", [preSpecFinalized.lId]);
      assert.deepEqual(
        await scalar(
          "select public.moderate_family_reviewed($1,'approve',null,$2,$3)",
          [preSpecFinalized.lId, reviewPayload.identity.revision, reviewPayload.fingerprint],
        ),
        { success: true, status: "active" },
      );
      await db.exec("reset role");
      assert.equal(await scalar("select status from public.listings where id=$1", [preSpecFinalized.lId]), "active");
    } finally {
      await db.exec("rollback");
    }

    // Pre-migration unfinalized specialist listing auto-approves on post-migration finalization
    await db.exec("begin");
    try {
      const pendEv = await createScanEvidence(db, preSpecPending.lId, preSpecPending.mId, preSpecPending.mPath, PROVIDERS[1]);
      await role("service_role");
      const postSpecRes = await scalar(
        `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
        [pendEv.request.id, pendEv.token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
      );
      await db.exec("reset role");
      assert.equal(postSpecRes.decision, "auto_approved");
      assert.equal(await scalar("select status from public.listings where id=$1", [preSpecPending.lId]), "active");
    } finally {
      await db.exec("rollback");
    }

    // Chooser readiness preserved on real Test lifecycle
    for (const slug of ["v2-cars", "v2-motorcycles-scooters", "v2-houses-apartments", "v2-pg-hostels-guest-houses", "v2-flatmates-shared-rooms"]) {
      assert.equal(await scalar("select app_security.canonical_family_chooser_v1($1)", [slug]), true, slug);
    }

    // Real Test-lifecycle specialist car & property listings auto-approve via z_0_test_submission_lifecycle + family_review_permits
    for (const [kind, catSlug] of [["car", "car-hatchback"], ["property", "rental-apartment-or-flat"]]) {
      await db.exec("begin");
      try {
        const { lId, mId, mPath } = await insertSpecialistDraft(kind, catSlug);

        const { request, token } = await createScanEvidence(db, lId, mId, mPath, PROVIDERS[1]);
        await role("service_role");
        const res = await scalar(
          `select app_security.impl_finalize_moderation_result($1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','{}')`,
          [request.id, token, PROVIDERS[1].policy, PROVIDERS[1].scope, PROVIDERS[1].checks],
        );
        await db.exec("reset role");
        assert.equal(res.decision, "auto_approved", "real Test lifecycle " + catSlug);
        assert.equal(await scalar("select status from public.listings where id=$1", [lId]), "active");
        assert.equal(await scalar("select count(*)::integer from app_security.family_review_permits where listing_id=$1", [lId]), 0);
      } finally {
        await db.exec("rollback");
      }
    }
    console.log("PASS #246 real untouched Test specialist lifecycle (pre-migration staff/re-eval, z_0_test_submission_lifecycle + chooser readiness) verified");
  } finally {
    await db.close();
  }
}
