import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setupOrdinaryGoodsFixture, setupReviewedApprovalFixture } from "../ordinary-goods/fixture.mjs";

const pglitePath = process.env.FSW_PGLITE_MODULE ?? "tests/ratings/node_modules/@electric-sql/pglite/dist/index.js";
const hasPglite = existsSync(pglitePath);

if (!hasPglite && process.env.CI === "true") {
  test("PGlite module is required in CI", () => {
    assert.fail(`Missing PGlite module at ${pglitePath}`);
  });
}

function findPgBin() {
  const dirs = [
    process.env.FSW_TEST_PG_BIN,
    "/private/tmp/tablets-integration/pg17/bin",
    ...(existsSync("/usr/lib/postgresql")
      ? readdirSync("/usr/lib/postgresql").sort().reverse().map((v) => `/usr/lib/postgresql/${v}/bin`)
      : []),
  ];
  return dirs.find(
    (d) => d && existsSync(join(d, "initdb")) && existsSync(join(d, "postgres")) && existsSync(join(d, "psql"))
  );
}

function startPg(bin) {
  const dir = mkdtempSync("/tmp/fs-openai-pg-");
  const sh = (cmd, args, opts = {}) => {
    const r = spawnSync(join(bin, cmd), args, { encoding: "utf8", ...opts });
    if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
    return r.stdout;
  };
  sh("initdb", ["-D", join(dir, "data"), "-U", "postgres", "--auth=trust", "-E", "UTF8"]);
  sh("pg_ctl", [
    "-D",
    join(dir, "data"),
    "-w",
    "-l",
    join(dir, "log"),
    "-o",
    `-c listen_addresses='' -c unix_socket_directories='${dir}' -c fsync=off`,
    "start",
  ]);
  const psql = (sql, db = "postgres") =>
    spawnSync(join(bin, "psql"), ["-XqAt", "-v", "ON_ERROR_STOP=1", "-h", dir, "-U", "postgres", "-d", db, "-c", sql], {
      encoding: "utf8",
    });
  const run = (sql, db) => {
    const r = psql(sql, db);
    if (r.status !== 0) throw Object.assign(new Error(r.stderr), { stderr: r.stderr });
    return r.stdout;
  };
  const runAsync = (sql, db = "postgres") =>
    new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(join(bin, "psql"), ["-XqAt", "-v", "ON_ERROR_STOP=1", "-h", dir, "-U", "postgres", "-d", db, "-c", sql], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code !== 0) {
          rejectPromise(new Error(`psql exited ${code}: ${stderr}`));
        } else {
          resolvePromise(stdout);
        }
      });
    });
  return {
    run,
    psql,
    runAsync,
    stop: () => {
      try {
        sh("pg_ctl", ["-D", join(dir, "data"), "-m", "immediate", "stop"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const pgBin = findPgBin();
if (!pgBin && process.env.REQUIRE_REAL_PG === "1") {
  test("real PostgreSQL 17 is required for concurrent OpenAI moderation budget tests in CI", () => {
    assert.fail("no PostgreSQL server binaries found (set FSW_TEST_PG_BIN)");
  });
}

async function installManualApprovalFixtures(exec) {
  await exec("create table if not exists public.property_category_contracts(category_id uuid);");
  await exec(`
    create schema if not exists extensions;
    grant usage on schema extensions to public;
    create or replace function app_security.enforce_verified_actor(uuid, boolean)
    returns void language sql as $$select$$;
    create or replace function public.seller_submit_listing(uuid)
    returns jsonb language sql as $$select app_security.impl_seller_submit_listing($1)$$;
  `);
  const moderationSource = readFileSync("supabase/migrations/20260914000008_create_listing_rpcs.sql", "utf8");
  const approvalStart = moderationSource.indexOf("CREATE OR REPLACE FUNCTION app_security.impl_moderate_listing(");
  const approvalEnd = moderationSource.indexOf("CREATE OR REPLACE FUNCTION public.moderate_listing(", approvalStart);
  assert.ok(approvalStart >= 0 && approvalEnd > approvalStart);
  await exec(moderationSource.slice(approvalStart, approvalEnd));
  await exec(readFileSync("supabase/migrations/20261007153744_atomic_reviewed_moderation.sql", "utf8"));
  await exec(readFileSync("supabase/migrations/20261010080000_remediate_legacy_moderate_listing.sql", "utf8"));
  await exec(
    readFileSync(
      "supabase/forward-migrations/unified-publishing-v3/supabase/migrations/20261123190000_remaining_categories_launch_v1.sql",
      "utf8"
    )
  );
  await exec(
    readFileSync(
      "supabase/forward-migrations/ordinary-goods-manual-approval/supabase/migrations/20261208115402_ordinary_goods_manual_approval.sql",
      "utf8"
    )
  );
}

test(
  "disposable PostgreSQL (PGlite): 20261208180000_openai_moderation_budget enforces TPM/RPM, lease extension, deferral cap, flag preservation, ACLs, and #228 manual approval compatibility",
  { skip: !hasPglite },
  async () => {
    const { PGlite } = await import(pathToFileURL(resolve(pglitePath)).href);
    const require = createRequire(resolve("tests/ratings", "package.json"));
    const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
    const db = new PGlite({ extensions: { pgcrypto } });

    try {
      await db.exec("create schema if not exists extensions; create extension if not exists pgcrypto schema extensions;");
      await setupOrdinaryGoodsFixture((sql) => db.exec(sql), { providerNeutral: true });
      await setupReviewedApprovalFixture((sql) => db.exec(sql));
      await installManualApprovalFixtures((sql) => db.exec(sql));

      const migrationSql = readFileSync(
        "supabase/forward-migrations/openai-moderation-budget/supabase/migrations/20261208180000_openai_moderation_budget.sql",
        "utf8"
      );
      await db.exec(migrationSql);

      // 1. Postflight must pass cleanly
      const postflightSql = readFileSync(
        "supabase/forward-migrations/openai-moderation-budget/postflight.readonly.sql",
        "utf8"
      );
      const postflightExec = await db.exec(postflightSql);
      const postflightSelect = postflightExec.find((r) => r.rows.length > 0);
      const postflightRaw = Object.values(postflightSelect.rows[0])[0];
      assert.deepEqual(JSON.parse(postflightRaw), {
        columns_present: true,
        tables_rls_forced: true,
        seed_state_present: true,
        rpc_acl_least_privilege: true,
      });

      // 2. Verify anon and authenticated cannot access budget state, queue table (openai_progress), or execute RPCs
      for (const role of ["anon", "authenticated"]) {
        await db.exec("begin");
        await db.exec(`set local role ${role}`);
        await assert.rejects(db.query("select * from app_security.openai_moderation_budget_state"));
        await assert.rejects(db.query("select openai_progress from public.listing_moderation_requests"));
        await assert.rejects(
          db.query("select public.acquire_openai_moderation_budget(gen_random_uuid(), gen_random_uuid(), 100)")
        );
        await assert.rejects(
          db.query("select public.complete_openai_moderation_budget(gen_random_uuid(), 'succeeded')")
        );
        await assert.rejects(
          db.query(
            `select public.load_openai_moderation_progress(gen_random_uuid(), gen_random_uuid(), 1, gen_random_uuid(), '${"a".repeat(64)}')`
          )
        );
        await assert.rejects(
          db.query(
            `select public.save_openai_moderation_subcheck(gen_random_uuid(), gen_random_uuid(), 1, gen_random_uuid(), '${"a".repeat(64)}', 'text_0', 'text', '${"b".repeat(64)}', 'omni-moderation-latest', true, false)`
          )
        );
        await assert.rejects(
          db.query("select public.defer_moderation_request_for_budget(gen_random_uuid(), gen_random_uuid(), clock_timestamp())")
        );
        await db.exec("rollback");
      }

      // 3. Seed location, seller, staff moderator, plain category for budget queue tests, and two claimed requests
      const sellerId = "10000000-0000-4000-8000-000000000001";
      const staffId = "10000000-0000-4000-8000-000000000002";
      const plainCategoryId = "10000000-0000-4000-8000-000000000099";
      const cityId = "10000000-0000-4000-8000-000000000010";
      const localityId = "10000000-0000-4000-8000-000000000011";

      await db.query("insert into auth.users(id) values ($1), ($2) on conflict do nothing", [sellerId, staffId]);
      await db.query(
        "insert into public.user_accounts(user_id, account_status, terms_version, privacy_policy_version, acceptable_use_version, minimum_age_confirmed, age_confirmed_at) values ($1, 'active', '2026-09-18', '2026-09-18', '2026-09-18', 18, now()), ($2, 'active', '2026-09-18', '2026-09-18', '2026-09-18', 18, now()) on conflict do nothing",
        [sellerId, staffId]
      );
      await db.query("insert into public.staff_roles(user_id, role) values ($1, 'moderator') on conflict do nothing", [staffId]);
      await db.query(
        "insert into public.categories(id, slug, name) values ($1, 'test-plain-cat', 'Test Category') on conflict do nothing",
        [plainCategoryId]
      );
      await db.query("insert into public.cities(id, is_active, name, state) values ($1, true, 'Bengaluru', 'Karnataka') on conflict do nothing", [cityId]);
      await db.query("insert into public.localities(id, city_id, is_active, name) values ($1, $2, true, 'Indiranagar') on conflict do nothing", [localityId, cityId]);
      await db.query("insert into public.postal_pincode_localities(pincode, locality_id) values ('560038', $1) on conflict do nothing", [localityId]);

      const listing1 = "20000000-0000-4000-8000-000000000001";
      const listing2 = "20000000-0000-4000-8000-000000000002";
      const gen1 = "30000000-0000-4000-8000-000000000001";
      const gen2 = "30000000-0000-4000-8000-000000000002";
      const tok1 = "40000000-0000-4000-8000-000000000001";
      const tok2 = "40000000-0000-4000-8000-000000000002";

      for (const [lid, title] of [
        [listing1, "Listing 1"],
        [listing2, "Listing 2"],
      ]) {
        await db.query(
          `insert into public.listings(id, seller_id, category_id, title, description, price_paise, status, revision)
           values ($1, $2, $3, $4, 'Test listing description', 50000, 'pending_review', 1)`,
          [lid, sellerId, plainCategoryId, title]
        );
      }

      await db.query("delete from public.listing_moderation_requests where listing_id in ($1, $2)", [listing1, listing2]);
      const req1 = "50000000-0000-4000-8000-000000000001";
      const req2 = "50000000-0000-4000-8000-000000000002";
      for (const [rid, lid, gid, tok] of [
        [req1, listing1, gen1, tok1],
        [req2, listing2, gen2, tok2],
      ]) {
        await db.query(
          `insert into public.listing_moderation_requests(
             id, listing_id, listing_revision, generation_id, status, claim_token,
             claimed_at, claim_expires_at, attempt_count, max_attempts
           ) values (
             $1, $2, 1, $3, 'claimed', $4, clock_timestamp(), clock_timestamp() + interval '15 seconds', 1, 3
           )`,
          [rid, lid, gid, tok]
        );
      }

      // 4. Shared TPM & RPM budget enforcement + inline lease extension via p_extend_lease_seconds
      const beforeExpiry = (
        await db.query("select claim_expires_at from public.listing_moderation_requests where id = $1", [req1])
      ).rows[0].claim_expires_at;

      const acq1 = (
        await db.query("select public.acquire_openai_moderation_budget($1, $2, 1800, 1, 4000, 12, 180) as res", [
          req1,
          tok1,
        ])
      ).rows[0].res;
      assert.equal(acq1.allowed, true);
      assert.equal(acq1.used_tokens, 1800);
      assert.ok(new Date(acq1.claim_expires_at).getTime() > new Date(beforeExpiry).getTime());

      const acq2 = (
        await db.query("select public.acquire_openai_moderation_budget($1, $2, 1800, 1, 4000, 12, null) as res", [
          req2,
          tok2,
        ])
      ).rows[0].res;
      assert.equal(acq2.allowed, true);
      assert.equal(acq2.used_tokens, 3600);

      // Next 1500 tokens would reach 5100 > 4000 -> rejected cleanly with wait_until
      const acq3 = (
        await db.query("select public.acquire_openai_moderation_budget($1, $2, 1500, 1, 4000, 12, null) as res", [
          req1,
          tok1,
        ])
      ).rows[0].res;
      assert.equal(acq3.allowed, false);
      assert.equal(acq3.reason, "OPENAI_TPM_BUDGET_EXHAUSTED");
      assert.ok(acq3.wait_until);

      // RPM cap check (already 2 requests in rolling 60s window)
      const acqRpm = (
        await db.query("select public.acquire_openai_moderation_budget($1, $2, 100, 1, 4000, 2, null) as res", [
          req1,
          tok1,
        ])
      ).rows[0].res;
      assert.equal(acqRpm.allowed, false);
      assert.equal(acqRpm.reason, "OPENAI_RPM_BUDGET_EXHAUSTED");

      // 5. Rate-limit completion activates global cooldown
      const comp429 = (
        await db.query(
          "select public.complete_openai_moderation_budget($1, 'rate_limited', 429, 'OPENAI_HTTP_429', 30, null) as res",
          [acq2.reservation_id]
        )
      ).rows[0].res;
      assert.equal(comp429.ok, true);
      assert.ok(comp429.cooldown_until);

      const acqDuringCooldown = (
        await db.query("select public.acquire_openai_moderation_budget($1, $2, 100, 1, 4000, 12, null) as res", [
          req1,
          tok1,
        ])
      ).rows[0].res;
      assert.equal(acqDuringCooldown.allowed, false);
      assert.equal(acqDuringCooldown.reason, "OPENAI_COOLDOWN_ACTIVE");

      await db.query("update app_security.openai_moderation_budget_state set cooldown_until = null where singleton_id = 1");

      // 6. Progress stored in listing_moderation_requests.openai_progress + claim_expires_at returned
      const digestA = "a".repeat(64);
      const digestB = "b".repeat(64);
      const imgSha = "c".repeat(64);

      await db.query(
        `select public.save_openai_moderation_subcheck(
           $1, $2, 1, $3, $4, 'image_0', 'image', $5, 'omni-moderation-latest',
           true, true, '[{"category":"violence","score":0.95}]'::jsonb, '{"httpStatus":200}'::jsonb
         )`,
        [req2, tok2, gen2, digestA, imgSha]
      );

      // Re-saving same item_sha256 with empty flags preserves prior flagged=true and flags
      await db.query(
        `select public.save_openai_moderation_subcheck(
           $1, $2, 1, $3, $4, 'image_0', 'image', $5, 'omni-moderation-latest',
           true, false, '[]'::jsonb, '{"httpStatus":200}'::jsonb
         )`,
        [req2, tok2, gen2, digestA, imgSha]
      );

      const loaded = (
        await db.query("select public.load_openai_moderation_progress($1, $2, 1, $3, $4) as res", [
          req2,
          tok2,
          gen2,
          digestA,
        ])
      ).rows[0].res;
      assert.equal(loaded.items.length, 1);
      assert.equal(loaded.items[0].flagged, true);
      assert.equal(loaded.items[0].flags[0].category, "violence");
      assert.ok(loaded.claimed_at);
      assert.ok(loaded.claim_expires_at);

      await assert.rejects(
        db.query("select public.load_openai_moderation_progress($1, $2, 2, $3, $4)", [req2, tok2, gen2, digestA]),
        /REVISION_OR_GENERATION_MISMATCH/
      );

      // 7. Queue deferral + 24-deferral cap behavior (both p_release_on_limit=false and p_release_on_limit=true)
      const deferRes = (
        await db.query(
          `select public.defer_moderation_request_for_budget(
             $1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{"httpStatus":429}'::jsonb, false
           ) as res`,
          [req1, tok1]
        )
      ).rows[0].res;
      assert.equal(deferRes.deferred, true);
      assert.equal(deferRes.status, "retry");
      assert.equal(deferRes.budget_defer_count, 1);

      const req1AfterDefer = (await db.query("select * from public.listing_moderation_requests where id = $1", [req1])).rows[0];
      assert.equal(req1AfterDefer.status, "retry");
      assert.equal(req1AfterDefer.attempt_count, 0);
      assert.equal(req1AfterDefer.claim_token, null);

      // Single-job limit check (p_release_on_limit = false): keeps claim active so worker can finalize cleanly
      await db.query(
        "update public.listing_moderation_requests set status = 'claimed', claim_token = $2, claimed_at = clock_timestamp(), claim_expires_at = clock_timestamp() + interval '60 seconds', budget_defer_count = 24 where id = $1",
        [req1, tok1]
      );
      const keepClaimCap = (
        await db.query(
          `select public.defer_moderation_request_for_budget(
             $1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{}'::jsonb, false
           ) as res`,
          [req1, tok1]
        )
      ).rows[0].res;
      assert.equal(keepClaimCap.deferred, false);
      assert.equal(keepClaimCap.status, "claimed");
      assert.equal(keepClaimCap.reason, "BUDGET_DEFER_LIMIT_EXCEEDED");

      // Batch deferral limit check (p_release_on_limit = true) on req2 with preserved flag -> releases claim & routes to admin
      await db.query("update public.listing_moderation_requests set budget_defer_count = 24 where id = $1", [req2]);
      const batchCapWithFlag = (
        await db.query(
          `select public.defer_moderation_request_for_budget(
             $1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{}'::jsonb, true
           ) as res`,
          [req2, tok2]
        )
      ).rows[0].res;
      assert.equal(batchCapWithFlag.deferred, false);
      assert.equal(batchCapWithFlag.status, "failed");
      assert.equal(batchCapWithFlag.decision, "routed_to_admin");
      assert.equal(batchCapWithFlag.preserved_flags_count, 1);

      const req2AfterCap = (await db.query("select * from public.listing_moderation_requests where id = $1", [req2])).rows[0];
      assert.equal(req2AfterCap.status, "failed");
      assert.equal(req2AfterCap.claim_token, null);
      const res2Row = (
        await db.query("select outcome, decision, flags from public.listing_moderation_results where request_id = $1", [req2])
      ).rows[0];
      assert.equal(res2Row.outcome, "needs_review");
      assert.equal(res2Row.decision, "routed_to_admin");
      assert.equal(res2Row.flags[0].rule, "check_openai_moderation");
      assert.equal(res2Row.flags[0].category, "violence");

      // Changed input_digest clears stale progress
      await db.query(
        "update public.listing_moderation_requests set status = 'claimed', claim_token = $2, claimed_at = clock_timestamp(), claim_expires_at = clock_timestamp() + interval '60 seconds' where id = $1",
        [req2, tok2]
      );
      const clearedProgress = (
        await db.query("select public.load_openai_moderation_progress($1, $2, 1, $3, $4) as res", [
          req2,
          tok2,
          gen2,
          digestB,
        ])
      ).rows[0].res;
      assert.deepEqual(clearedProgress.items, []);

      // Stale listing revision drift marks request superseded on defer
      await db.query("update public.listing_moderation_requests set budget_defer_count = 0, listing_revision = 0 where id = $1", [req2]);
      const staleRes = (
        await db.query(
          "select public.defer_moderation_request_for_budget($1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{}'::jsonb, true) as res",
          [req2, tok2]
        )
      ).rows[0].res;
      assert.equal(staleRes.deferred, false);
      assert.equal(staleRes.status, "superseded");
      assert.equal(staleRes.reason, "LISTING_CHANGED_OR_STALE");

      // 8. #228 manual approval compatibility via real V3 ordinary goods submission (v2-books)
      await db.exec(`
        update public.categories set status = 'live', macro_category = 'goods', is_active = true, new_listing_enabled = false where slug = 'v2-books';
        update public.categories set status = 'live', is_active = true where id = (select parent_id from public.categories where slug = 'v2-books');
        update app_security.ordinary_goods_contracts_v3 set enabled = true, moderation_mode = 'five_check' where slug = 'v2-books';
        update public.app_system_settings set setting_value = 'true' where setting_key = 'moderation_azure_enabled';
      `);
      const v3Contract = (
        await db.query("select category_id, fields from app_security.ordinary_goods_contracts_v3 where slug = 'v2-books'")
      ).rows[0];

      const v3SessionId = "70000000-0000-4000-8000-000000000001";
      const v3MediaId = "70000000-0000-4000-8000-000000000002";
      await db.query("select set_config('request.user', $1, false)", [sellerId]);
      await db.exec("set role authenticated");
      const created = (await db.query("select public.ordinary_goods_session_v3('v2-books', $1, 'create') as res", [v3SessionId])).rows[0].res;
      const v3ListingId = created.session.listing_id;
      const reserved = (await db.query("select public.ordinary_goods_session_v3('v2-books', $1, 'reserve', $2) as res", [v3SessionId, v3MediaId])).rows[0].res;
      await db.exec("reset role");
      await db.exec("set role service_role");
      await db.query("select public.posting_v2_media_ready($1, $2, $3, 400, 20, 20)", [v3SessionId, v3MediaId, reserved.media[0].attempt]);
      await db.exec("reset role");
      for (const name of ["original", "thumb", "medium", "large"]) {
        await db.query("insert into storage.objects values ($1, $2)", [
          name === "original" ? "listing-originals" : "listing-derivatives",
          `${v3ListingId}/${v3MediaId}/${name}.webp`,
        ]);
      }

      const answers = {
        safety_confirmed: true,
        defects: "",
        power_safe: true,
        ...Object.fromEntries(
          v3Contract.fields
            .filter((f) => f.required)
            .map((f) => [f.key, f.kind === "number" ? f.min : (f.choices?.[0] ?? "Sample")])
        ),
      };
      const v3Payload = {
        slug: "v2-books",
        category_id: v3Contract.category_id,
        revision: 1,
        session_id: v3SessionId,
        media_ids: [v3MediaId],
        title: "Physics Textbook V3 Edition",
        description: "Clean paperback textbook in good condition.",
        condition: "good",
        price_type: "fixed",
        price_paise: 50000,
        pin_code: "560038",
        city_id: cityId,
        locality_id: localityId,
        answers,
      };

      await db.query("select set_config('request.user', $1, false)", [sellerId]);
      await db.exec("set role authenticated");
      await db.query("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify(v3Payload)]);
      await db.query("select public.ordinary_goods_submit_v3($1::jsonb)", [JSON.stringify(v3Payload)]);
      await db.exec("reset role");

      const v3Req = (
        await db.query("select id, generation_id from public.listing_moderation_requests where listing_id = $1", [v3ListingId])
      ).rows[0];
      const v3Tok = "40000000-0000-4000-8000-000000000099";
      await db.query(
        `update public.listing_moderation_requests
         set status = 'claimed', claim_token = $2, claimed_at = clock_timestamp(),
             claim_expires_at = clock_timestamp() + interval '60 seconds', attempt_count = 3, max_attempts = 3
         where id = $1`,
        [v3Req.id, v3Tok]
      );

      const mediaPath = `${v3ListingId}/${v3MediaId}/original.webp`;
      const mediaSha = "d".repeat(64);
      const mediaDigest = createHash("sha256").update(`${v3MediaId}:${mediaPath}:${mediaSha}`).digest("hex");
      const manifest = [{ id: v3MediaId, path: mediaPath, sha256: mediaSha }];

      await db.query(
        `select app_security.register_moderation_scan_receipt(
           $1, $2, $3, 1, $4, $5, 'INCOMPLETE', 'india_azure_v1.0.0', 'multimodal_five_check',
           ARRAY['check_india_fraud_rules','check_azure_vision_nsfw','check_azure_vision_category','check_azure_ocr_qr']::text[],
           ARRAY['check_openai_moderation']::text[],
           '[]'::jsonb, '{}'::jsonb, $6::jsonb, 1
         )`,
        [v3Req.id, v3Tok, v3ListingId, v3Req.generation_id, mediaDigest, JSON.stringify(manifest)]
      );

      // 8a. Clean OpenAI budget exhaustion -> escalated_to_admin -> #228 manual approval succeeds
      await db.exec("begin");
      await db.exec("savepoint before_flagged_vs_clean");
      const finClean = (
        await db.query(
          `select app_security.impl_finalize_moderation_result(
             $1, $2, 'checks_incomplete', 'india_azure_v1.0.0', 'multimodal_five_check',
             ARRAY['check_india_fraud_rules','check_azure_vision_nsfw','check_azure_vision_category','check_azure_ocr_qr']::text[],
             ARRAY['check_openai_moderation']::text[],
             '[]'::jsonb,
             $3::jsonb
           ) as res`,
          [v3Req.id, v3Tok, JSON.stringify({ media_digest: mediaDigest, scanned_media_count: 1 })]
        )
      ).rows[0].res;
      assert.equal(finClean.decision, "escalated_to_admin");

      await db.query("select set_config('request.user', $1, true), set_config('request.fixture_aal', 'aal2', true)", [staffId]);
      const manualOk = (
        await db.query(
          "select app_security.impl_moderate_listing_reviewed($1, 'approve', 'Manual check ok', 1, 'pending_review'::public.listing_status_enum) as res",
          [v3ListingId]
        )
      ).rows[0].res;
      assert.equal(manualOk.success, true);
      assert.equal(manualOk.status, "active");

      // 8b. Preserved OpenAI flag blocks #228 manual approval
      await db.exec("rollback to savepoint before_flagged_vs_clean");
      const finFlagged = (
        await db.query(
          `select app_security.impl_finalize_moderation_result(
             $1, $2, 'needs_review', 'india_azure_v1.0.0', 'multimodal_five_check',
             ARRAY['check_india_fraud_rules','check_azure_vision_nsfw','check_azure_vision_category','check_azure_ocr_qr']::text[],
             ARRAY['check_openai_moderation']::text[],
             '[{"rule":"check_openai_moderation","category":"violence","score":0.95}]'::jsonb,
             $3::jsonb
           ) as res`,
          [v3Req.id, v3Tok, JSON.stringify({ media_digest: mediaDigest, scanned_media_count: 1 })]
        )
      ).rows[0].res;
      assert.equal(finFlagged.decision, "routed_to_admin");

      await db.query("select set_config('request.user', $1, true), set_config('request.fixture_aal', 'aal2', true)", [staffId]);
      await assert.rejects(
        db.query(
          "select app_security.impl_moderate_listing_reviewed($1, 'approve', 'Try override', 1, 'pending_review'::public.listing_status_enum)",
          [v3ListingId]
        ),
        /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/
      );
      await db.exec("rollback");
    } finally {
      await db.close();
    }
  }
);

test(
  "real PostgreSQL 17: concurrent multi-connection acquire_openai_moderation_budget never exceeds 4,000 TPM cap and preserves #228 compatibility",
  { skip: pgBin ? false : "no local PostgreSQL binaries (set FSW_TEST_PG_BIN); enforced when REQUIRE_REAL_PG=1" },
  async () => {
    const pg = startPg(pgBin);
    try {
      pg.run(`
        create schema if not exists extensions;
        grant usage on schema extensions to public;
        create or replace function extensions.digest(data text, type text) returns bytea language plpgsql immutable as $$
        begin
          if lower(type) is distinct from 'sha256' then raise exception 'FIXTURE_DIGEST_UNSUPPORTED_ALGORITHM: %', type; end if;
          return sha256(convert_to(data, 'UTF8'));
        end $$;
        create or replace function extensions.digest(data bytea, type text) returns bytea language plpgsql immutable as $$
        begin
          if lower(type) is distinct from 'sha256' then raise exception 'FIXTURE_DIGEST_UNSUPPORTED_ALGORITHM: %', type; end if;
          return sha256(data);
        end $$;
      `);
      await setupOrdinaryGoodsFixture((sql) => pg.run(sql), { providerNeutral: true });
      await setupReviewedApprovalFixture((sql) => pg.run(sql));
      await installManualApprovalFixtures((sql) => pg.run(sql));
      pg.run(
        readFileSync(
          "supabase/forward-migrations/openai-moderation-budget/supabase/migrations/20261208180000_openai_moderation_budget.sql",
          "utf8"
        )
      );

      const postflightOut = pg.run(
        readFileSync("supabase/forward-migrations/openai-moderation-budget/postflight.readonly.sql", "utf8")
      );
      const postflightLine = postflightOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith("{"));
      assert.ok(postflightLine, `Expected JSON line in postflight output, got: ${postflightOut}`);
      assert.deepEqual(JSON.parse(postflightLine), {
        columns_present: true,
        tables_rls_forced: true,
        seed_state_present: true,
        rpc_acl_least_privilege: true,
      });

      const sellerId = "10000000-0000-4000-8000-000000000001";
      const categoryId = "10000000-0000-4000-8000-000000000099";
      pg.run(`
        insert into auth.users(id) values ('${sellerId}') on conflict do nothing;
        insert into public.categories(id, slug, name) values ('${categoryId}', 'pg17-conc-cat', 'PG17 Category') on conflict do nothing;
      `);

      const workers = [1, 2, 3, 4].map((i) => ({
        listingId: `20000000-0000-4000-8000-00000000000${i}`,
        genId: `30000000-0000-4000-8000-00000000000${i}`,
        tokId: `40000000-0000-4000-8000-00000000000${i}`,
        reqId: `50000000-0000-4000-8000-00000000000${i}`,
      }));

      for (const w of workers) {
        pg.run(`
          insert into public.listings(id, seller_id, category_id, title, description, price_paise, status, revision)
          values ('${w.listingId}', '${sellerId}', '${categoryId}', 'PG17 Concurrent Listing', 'Test description', 50000, 'pending_review', 1);
          delete from public.listing_moderation_requests where listing_id = '${w.listingId}';
          insert into public.listing_moderation_requests(
            id, listing_id, listing_revision, generation_id, status, claim_token,
            claimed_at, claim_expires_at, attempt_count, max_attempts
          ) values (
            '${w.reqId}', '${w.listingId}', 1, '${w.genId}', 'claimed', '${w.tokId}',
            clock_timestamp(), clock_timestamp() + interval '60 seconds', 1, 3
          );
        `);
      }

      // Fire 4 truly simultaneous independent PostgreSQL connections each requesting 1,500 tokens against a 4,000 TPM budget
      const rawResults = await Promise.all(
        workers.map((w) =>
          pg.runAsync(
            `select public.acquire_openai_moderation_budget('${w.reqId}'::uuid, '${w.tokId}'::uuid, 1500, 1, 4000, 12, null)::text`
          )
        )
      );

      const parsed = rawResults.map((out) => JSON.parse(out.trim()));
      const allowed = parsed.filter((r) => r.allowed === true);
      const denied = parsed.filter((r) => r.allowed === false);

      assert.equal(allowed.length, 2, `Expected exactly 2 concurrent grants (3000 <= 4000), got ${JSON.stringify(parsed)}`);
      assert.equal(denied.length, 2, `Expected exactly 2 concurrent denials, got ${JSON.stringify(parsed)}`);
      assert.ok(denied.every((r) => r.reason === "OPENAI_TPM_BUDGET_EXHAUSTED"));
      assert.ok(allowed.every((r) => r.used_tokens <= 4000));

      // Concurrent cooldown propagation across connections
      await pg.runAsync(
        `select public.complete_openai_moderation_budget('${allowed[0].reservation_id}'::uuid, 'rate_limited', 429, 'OPENAI_HTTP_429', 20, null)::text`
      );
      const blockedAfter429 = JSON.parse(
        (
          await pg.runAsync(
            `select public.acquire_openai_moderation_budget('${workers[0].reqId}'::uuid, '${workers[0].tokId}'::uuid, 100, 1, 4000, 12, null)::text`
          )
        ).trim()
      );
      assert.equal(blockedAfter429.allowed, false);
      assert.equal(blockedAfter429.reason, "OPENAI_COOLDOWN_ACTIVE");
    } finally {
      pg.stop();
    }
  }
);
