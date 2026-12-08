import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setupOrdinaryGoodsFixture } from "../ordinary-goods/fixture.mjs";

const pglitePath = process.env.FSW_PGLITE_MODULE ?? "tests/ratings/node_modules/@electric-sql/pglite/dist/index.js";
const hasPglite = existsSync(pglitePath);

test("disposable PostgreSQL: 20261208180000_openai_moderation_budget enforces TPM/RPM, cooldown, progress binding, lease renewal, and ACLs", {
  skip: !hasPglite,
}, async () => {
  const { PGlite } = await import(pathToFileURL(resolve(pglitePath)).href);
  const require = createRequire(resolve("tests/ratings", "package.json"));
  const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
  const db = new PGlite({ extensions: { pgcrypto } });

  try {
    await setupOrdinaryGoodsFixture(sql => db.exec(sql), { providerNeutral: true });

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
    const postflightSelect = postflightExec.find(r => r.rows.length > 0);
    const postflightRaw = Object.values(postflightSelect.rows[0])[0];
    const postflight = JSON.parse(postflightRaw);
    assert.deepEqual(postflight, {
      columns_present: true,
      tables_rls_forced: true,
      seed_state_present: true,
      rpc_acl_least_privilege: true,
    });

    // 2. Verify anon and authenticated cannot access internal tables or execute RPCs
    for (const role of ["anon", "authenticated"]) {
      await db.exec("begin");
      await db.exec(`set local role ${role}`);
      await assert.rejects(db.query("select * from app_security.openai_moderation_budget_state"));
      await assert.rejects(db.query("select * from app_security.openai_moderation_budget_ledger"));
      await assert.rejects(db.query("select * from app_security.openai_moderation_subcheck_progress"));
      await assert.rejects(
        db.query("select public.acquire_openai_moderation_budget(gen_random_uuid(), gen_random_uuid(), 100)")
      );
      await assert.rejects(
        db.query("select public.defer_moderation_request_for_budget(gen_random_uuid(), gen_random_uuid(), clock_timestamp())")
      );
      await db.exec("rollback");
    }

    // 3. Seed two pending_review listings & claimed moderation requests
    const sellerId = "10000000-0000-4000-8000-000000000001";
    const categoryId = "10000000-0000-4000-8000-000000000099";
    await db.query(
      "insert into public.categories(id, slug, name) values ($1, 'test-plain-cat', 'Test Category') on conflict do nothing",
      [categoryId]
    );
    const listing1 = "20000000-0000-4000-8000-000000000001";
    const listing2 = "20000000-0000-4000-8000-000000000002";
    const gen1 = "30000000-0000-4000-8000-000000000001";
    const gen2 = "30000000-0000-4000-8000-000000000002";
    const tok1 = "40000000-0000-4000-8000-000000000001";
    const tok2 = "40000000-0000-4000-8000-000000000002";

    await db.query("insert into auth.users(id) values ($1) on conflict do nothing", [sellerId]);
    for (const [lid, title] of [[listing1, "Listing 1"], [listing2, "Listing 2"]]) {
      await db.query(
        `insert into public.listings(id, seller_id, category_id, title, description, price_paise, status, revision)
         values ($1, $2, $3, $4, 'Test listing description', 50000, 'pending_review', 1)`,
        [lid, sellerId, categoryId, title]
      );
    }

    // Trigger created pending rows or insert claimed rows directly if needed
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
           $1, $2, 1, $3, 'claimed', $4, clock_timestamp(), clock_timestamp() + interval '60 seconds', 1, 3
         )`,
        [rid, lid, gid, tok]
      );
    }

    // 4. Shared TPM & RPM budget enforcement across two claimed requests
    const acq1 = (
      await db.query("select public.acquire_openai_moderation_budget($1, $2, 1800, 1, 4000, 12) as res", [req1, tok1])
    ).rows[0].res;
    assert.equal(acq1.allowed, true);
    assert.equal(acq1.used_tokens, 1800);

    const acq2 = (
      await db.query("select public.acquire_openai_moderation_budget($1, $2, 1800, 1, 4000, 12) as res", [req2, tok2])
    ).rows[0].res;
    assert.equal(acq2.allowed, true);
    assert.equal(acq2.used_tokens, 3600);

    // Next 1500 tokens would reach 5100 > 4000 -> rejected cleanly with wait_until
    const acq3 = (
      await db.query("select public.acquire_openai_moderation_budget($1, $2, 1500, 1, 4000, 12) as res", [req1, tok1])
    ).rows[0].res;
    assert.equal(acq3.allowed, false);
    assert.equal(acq3.reason, "OPENAI_TPM_BUDGET_EXHAUSTED");
    assert.ok(acq3.wait_until);

    // RPM cap check (already 2 requests in rolling 60s window, rpm_limit=2 denies 3rd small request)
    const acqRpm = (
      await db.query("select public.acquire_openai_moderation_budget($1, $2, 100, 1, 4000, 2) as res", [req1, tok1])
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
      await db.query("select public.acquire_openai_moderation_budget($1, $2, 100, 1, 4000, 12) as res", [req1, tok1])
    ).rows[0].res;
    assert.equal(acqDuringCooldown.allowed, false);
    assert.equal(acqDuringCooldown.reason, "OPENAI_COOLDOWN_ACTIVE");

    // Clear cooldown for remaining checks
    await db.query("update app_security.openai_moderation_budget_state set cooldown_until = null where singleton_id = 1");

    // 6. Progress save, prior-flag preservation, and input_digest / revision binding
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);
    const imgSha = "c".repeat(64);

    await db.query(
      `select public.save_openai_moderation_subcheck(
         $1, $2, 1, $3, $4, 'image_0', 'image', $5, 'omni-moderation-latest',
         true, true, '[{"category":"violence","score":0.95}]'::jsonb, '{"httpStatus":200}'::jsonb
       )`,
      [req1, tok1, gen1, digestA, imgSha]
    );

    // Re-saving same item_sha256 with empty flags must preserve prior flagged=true and flags
    await db.query(
      `select public.save_openai_moderation_subcheck(
         $1, $2, 1, $3, $4, 'image_0', 'image', $5, 'omni-moderation-latest',
         true, false, '[]'::jsonb, '{"httpStatus":200}'::jsonb
       )`,
      [req1, tok1, gen1, digestA, imgSha]
    );

    const loaded = (
      await db.query("select public.load_openai_moderation_progress($1, $2, 1, $3, $4) as res", [req1, tok1, gen1, digestA])
    ).rows[0].res;
    assert.equal(loaded.items.length, 1);
    assert.equal(loaded.items[0].flagged, true);
    assert.equal(loaded.items[0].flags[0].category, "violence");

    // Mismatched revision must reject
    await assert.rejects(
      db.query("select public.load_openai_moderation_progress($1, $2, 2, $3, $4)", [req1, tok1, gen1, digestA]),
      /REVISION_OR_GENERATION_MISMATCH/
    );

    // Changed input_digest purges old progress rows and returns empty list
    const loadedChanged = (
      await db.query("select public.load_openai_moderation_progress($1, $2, 1, $3, $4) as res", [req1, tok1, gen1, digestB])
    ).rows[0].res;
    assert.deepEqual(loadedChanged.items, []);

    // 7. Lease renewal extends claim_expires_at
    const beforeExpiry = (await db.query("select claim_expires_at from public.listing_moderation_requests where id = $1", [req2])).rows[0].claim_expires_at;
    const renewed = (
      await db.query("select public.renew_moderation_request_lease($1, $2, 180) as res", [req2, tok2])
    ).rows[0].res;
    assert.equal(renewed.renewed, true);
    const afterExpiry = (await db.query("select claim_expires_at from public.listing_moderation_requests where id = $1", [req2])).rows[0].claim_expires_at;
    assert.ok(new Date(afterExpiry).getTime() > new Date(beforeExpiry).getTime());

    // 8. Clean queue deferral restores attempt_count, increments budget_defer_count, and enforces 24-defer cap
    const deferRes = (
      await db.query(
        `select public.defer_moderation_request_for_budget(
           $1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{"httpStatus":429}'::jsonb
         ) as res`,
        [req1, tok1]
      )
    ).rows[0].res;
    assert.equal(deferRes.deferred, true);
    assert.equal(deferRes.status, "retry");
    assert.equal(deferRes.budget_defer_count, 1);

    const req1Row = (await db.query("select * from public.listing_moderation_requests where id = $1", [req1])).rows[0];
    assert.equal(req1Row.status, "retry");
    assert.equal(req1Row.attempt_count, 0);
    assert.equal(req1Row.claim_token, null);
    assert.equal(req1Row.last_moderation_error_code, "OPENAI_TPM_BUDGET_EXHAUSTED");

    // 24-defer cap check on req2
    await db.query("update public.listing_moderation_requests set budget_defer_count = 24 where id = $1", [req2]);
    const cappedRes = (
      await db.query(
        "select public.defer_moderation_request_for_budget($1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{}'::jsonb) as res",
        [req2, tok2]
      )
    ).rows[0].res;
    assert.equal(cappedRes.deferred, false);
    assert.equal(cappedRes.reason, "BUDGET_DEFER_LIMIT_EXCEEDED");

    // Stale listing revision drift marks request superseded on defer
    await db.query("update public.listing_moderation_requests set budget_defer_count = 0, listing_revision = 0 where id = $1", [req2]);
    const staleRes = (
      await db.query(
        "select public.defer_moderation_request_for_budget($1, $2, clock_timestamp() + interval '20 seconds', 'OPENAI_TPM_BUDGET_EXHAUSTED', '{}'::jsonb) as res",
        [req2, tok2]
      )
    ).rows[0].res;
    assert.equal(staleRes.deferred, false);
    assert.equal(staleRes.status, "superseded");
    assert.equal(staleRes.reason, "LISTING_CHANGED_OR_STALE");
  } finally {
    await db.close();
  }
});
