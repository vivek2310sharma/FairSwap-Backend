// Disposable PGlite, no Supabase credentials or network.
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setupOrdinaryGoodsFixture, setupReviewedApprovalFixture } from "./fixture.mjs";
import { verifyExistingTestLifecycle } from "../canonical-family-chooser/test-lifecycle.mjs";
import { verifyPetsOnlyManualReview, verifyTestLifecycleWithPetsOnly } from "./pets-only-manual-review.mjs";
const require = createRequire(resolve(process.argv[2] ?? "tests/ratings", "package.json"));
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
const db = new PGlite({extensions: {pgcrypto}});
const base = "supabase/forward-migrations/";
const migrate = path => db.exec(readFileSync(path, "utf8"));
try {
  await setupOrdinaryGoodsFixture(sql => db.exec(sql), {providerNeutral: true});

  await db.exec(`create or replace function auth.jwt() returns jsonb language sql stable as $$
    select jsonb_build_object('role',current_setting('role',true))
  $$;
  create or replace function public.seller_submit_listing(uuid) returns jsonb language sql
  as $$select app_security.impl_seller_submit_listing($1)$$;`);
  const scalar = async (sql, args=[]) => Object.values((await db.query(sql,args)).rows[0])[0];
  const role = async (name, user="") => {
    await db.exec("reset role");
    await db.query("select set_config('request.user',$1,false)",[user]);
    await db.exec("set role " + name);
  };
  let quadModePublications = 0;
  let ordinaryListing;
  async function fourModes(listing, media) {
    const baseChecks=['check_india_fraud_rules','check_openai_moderation'];
    const az=[...baseChecks,'check_azure_vision_nsfw','check_azure_vision_category','check_azure_ocr_qr'];
    const google=[...baseChecks,'check_google_vision_nsfw','check_google_vision_category','check_google_ocr_qr'];
    for (const [mode,azure,gcloud,policy,scope,checks] of [
      ['baseline',false,false,'india_baseline_v1.0.0','baseline_two_check',baseChecks],
      ['azure',true,false,'india_azure_v1.0.0','multimodal_five_check',az],
      ['google',false,true,'india_google_v1.0.0','multimodal_five_check',google],
      ['dual',true,true,'india_dual_cloud_v1.0.0','multimodal_eight_check',[...az,...google.slice(2)]]
    ]) {
      await db.exec('begin');
      try {
        // Both optional-provider flags and identity enforcement stay independent of category availability.
        await db.query("update public.app_system_settings set setting_value=$1 where setting_key='moderation_azure_enabled'",[String(azure)]);
        await db.query("update public.app_system_settings set setting_value=$1 where setting_key='moderation_google_cloud_enabled'",[String(gcloud)]);
        await db.exec("update public.app_system_settings set setting_value='false' where setting_key='identity_verification_required'");
        await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1",[listing]);
        const request=(await db.query("select * from public.listing_moderation_requests where listing_id=$1 and status='pending'",[listing])).rows[0];
        const token='00000000-0000-4000-8000-000000000041';
        await db.query("update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=clock_timestamp()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",[request.id,token]);
        const path=await scalar('select original_storage_path from public.listing_media where id=$1',[media]);
        const contentHash='a'.repeat(64);
        const digest=createHash('sha256').update(`${media}:${path}:${contentHash}`).digest('hex');
        const manifest=JSON.stringify([{id:media,path,sha256:contentHash}]);
        await db.query(`insert into app_security.listing_media_verified_hashes(media_id,listing_id,original_storage_path,content_sha256,generation_id)
          values($1,$2,$3,$4,$5)`,[media,listing,path,contentHash,request.generation_id]);
        for(const [receiptPolicy,receiptScope,receiptChecks] of mode==='dual'
          ? [['india_azure_v1.0.0','multimodal_five_check',az],['india_google_v1.0.0','multimodal_five_check',google]]
          : [[policy,scope,checks]]) {
          await db.query(`insert into app_security.listing_moderation_scan_receipts(request_id,listing_id,listing_revision,generation_id,
            media_digest,verdict,ruleset_version,scope,completed_checks,manifest,scanned_media_count)
            values($1,$2,$3,$4,$5,'APPROVE',$6,$7,$8::text[],$9::jsonb,1)`,
            [request.id,listing,request.listing_revision,request.generation_id,digest,receiptPolicy,receiptScope,receiptChecks,manifest]);
        }
        const finalize=()=>scalar(`select app_security.impl_finalize_moderation_result(
          $1,$2,'no_review_flags',$3,$4,$5::text[],array[]::text[],'[]','[]')`,[request.id,token,policy,scope,checks]);
        // A master kill switch veto must remain effective for every provider mode.
        await db.exec('savepoint kill_switch');
        await db.exec("update public.app_system_settings set setting_value='false' where setting_key='moderation_automation_enabled'");
        assert.notEqual((await finalize()).decision,'auto_approved',mode);
        await db.exec('rollback to kill_switch');
        assert.equal((await finalize()).decision,'auto_approved',mode);
        assert.equal(await scalar('select status from public.listings where id=$1',[listing]),'active',mode);
        // The independent trigger still denies incomplete/failed, stale, unconsumed,
        // wrong-manifest and wrong-content-hash evidence in every mode.
        await db.query("update public.listings set status='pending_review' where id=$1",[listing]);
        for (const mutation of [
          "update app_security.listing_moderation_scan_receipts set completed_checks=array['check_india_fraud_rules'] where request_id=$1",
          "update app_security.listing_moderation_scan_receipts set failed_checks=array['check_openai_moderation'] where request_id=$1",
          "update app_security.listing_moderation_scan_receipts set consumed=false where request_id=$1",
          "update app_security.listing_moderation_scan_receipts set listing_revision=listing_revision+1 where request_id=$1",
          "update app_security.listing_moderation_scan_receipts set manifest='[]'::jsonb where request_id=$1",
          "delete from app_security.listing_media_verified_hashes where generation_id=$1",
          ...(mode==='dual' ? ["update app_security.listing_moderation_scan_receipts set consumed=false where request_id=$1 and ruleset_version='india_google_v1.0.0'"] : [])
        ]) {
          await db.exec('savepoint tamper');
          await db.query(mutation,[mutation.startsWith('delete') ? request.generation_id : request.id]);
          await assert.rejects(db.query("update public.listings set status='active' where id=$1",[listing]),/ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/,mode);
          await db.exec('rollback to tamper');
        }
        quadModePublications++;
      } finally { await db.exec('rollback'); }
    }
  }
  const moderationSource=readFileSync("supabase/migrations/20260914000008_create_listing_rpcs.sql","utf8");
  const approvalStart=moderationSource.indexOf("CREATE OR REPLACE FUNCTION app_security.impl_moderate_listing(");
  const approvalEnd=moderationSource.indexOf("CREATE OR REPLACE FUNCTION public.moderate_listing(",approvalStart);
  assert(approvalStart>=0 && approvalEnd>approvalStart);
  await db.exec(moderationSource.slice(approvalStart,approvalEnd));
  await migrate("supabase/migrations/20261007153744_atomic_reviewed_moderation.sql");
  await migrate("supabase/migrations/20261010080000_remediate_legacy_moderate_listing.sql");
  await db.exec(`create or replace function app_security.is_active_staff_aal2(public.staff_role_enum)
    returns boolean language sql stable as $$select current_setting('request.fixture_aal2',true)='yes' and auth.uid() is not null$$`);
  const owner = "00000000-0000-4000-8000-000000000011";
  const other = "00000000-0000-4000-8000-000000000012";
  const city = "00000000-0000-4000-8000-000000000013";
  const locality = "00000000-0000-4000-8000-000000000014";
  await db.query("insert into auth.users values ($1),($2)",[owner,other]);
  await db.query("insert into public.cities values ($1,true,'Bengaluru','Karnataka')",[city]);
  await db.query("insert into public.localities values ($1,$2,true,'Locality')",[locality,city]);
  await db.query("insert into public.postal_pincode_localities values ('560001',$1)",[locality]);
  await db.exec(`update public.app_system_settings set setting_value='true' where setting_key='moderation_azure_enabled';
    create table public.property_category_contracts(category_id uuid);
    create table public.listing_car_contexts(listing_id uuid);
    create table public.listing_vehicle_contexts(listing_id uuid);
    create table public.listing_property_contexts(listing_id uuid);`);
  const inventory=JSON.parse(readFileSync("docs/publishing/unified-v3-subtype-bindings.json","utf8"));
  const representative={
    "v2-cars":{legacy:"car-hatchback", prefix:"car", key:"cars-draft-v1"},
    "v2-motorcycles-scooters":{legacy:"tw-commuter-bikes", prefix:"vehicle", key:"two-wheeler-draft-v1"},
  };
  async function installReference(config,environment) {
    const row=inventory[environment].find(r=>r.slug===config.legacy);
    await db.query("insert into public.categories(id,slug,name,macro_category,is_active,new_listing_enabled) values($1,$2,$2,'vehicles',false,false)",[row.id,row.slug]);
    await db.query(`insert into public.${config.prefix}_contract_versions values($1,$2) on conflict do nothing`,[row.version_id,config.key]);
    await db.query(`insert into public.${config.prefix}_category_contracts values($1,$2,$3,$4)`,
      [row.id,row.version_id,JSON.stringify(row.path),JSON.stringify(row.fields)]);
    return row;
  }
  for (const config of Object.values(representative)) await installReference(config,"test");
  const definitions=(await db.query("select * from app_security.ordinary_goods_contracts_v3 order by slug")).rows;
  assert.equal(definitions.length,58);
  assert.equal(definitions.filter(x=>x.enabled).length,0);
  await role("anon");
  await assert.rejects(db.query("select public.ordinary_goods_v3()"), /permission denied/);
  await role("authenticated",owner);
  assert.deepEqual(await scalar("select public.ordinary_goods_v3()"),{});
  await assert.rejects(db.query("select * from app_security.ordinary_goods_sessions_v3"),/permission denied/);
  await assert.rejects(db.query("select public.ordinary_goods_session_v3('v2-books',gen_random_uuid(),'create')"),/ORDINARY_GOODS_CONTRACT_UNAVAILABLE/);
  await db.exec("reset role");
  assert.equal(await scalar("select count(*)::integer from app_security.ordinary_goods_contracts_v3 g join public.categories c on c.id=g.category_id and c.slug=g.slug where not c.new_listing_enabled"),58);

  // Test operator activation transaction on one leaf. Identity hooks here are
  // synthetic so this proves activation conditions, never hosted IDV behavior.
  const activation = readFileSync(base+"unified-publishing-v3/activate-one.operator.sql","utf8")
    .split("\n").filter(line=>!line.startsWith("\\")).join("\n")
    .replace(":'moderation_mode'","'five_check'").replace(":'slug'","'v2-books'").replace(":'web_commit'","'"+"a".repeat(40)+"'");
  await assert.rejects(db.exec(activation),/GOODS_LISTING_OR_IDENTITY_GUARDS_MISSING/);
  await db.exec("rollback");
  await db.exec(`create function app_security.enforce_verified_actor(uuid,boolean) returns void language plpgsql as $$
    begin if exists(select 1 from public.app_system_settings where setting_key='identity_verification_required' and setting_value='true') and current_setting('request.identity',true)='false' then raise exception 'IDENTITY_VERIFICATION_REQUIRED'; end if; end$$;
    create function app_security.trg_identity_gate_listings() returns trigger language plpgsql as $$begin return new; end$$;
    create trigger trg_identity_gate before insert on public.listings for each row execute function app_security.trg_identity_gate_listings();
    create function app_security.trg_identity_gate_by_listing() returns trigger language plpgsql as $$begin return new; end$$;
    create trigger trg_identity_gate before insert on public.listing_media for each row execute function app_security.trg_identity_gate_by_listing();
    create function app_security.trg_identity_gate_posting_session() returns trigger language plpgsql as $$begin return new; end$$;
    create trigger trg_identity_gate before insert on public.posting_upload_sessions for each row execute function app_security.trg_identity_gate_posting_session();
    create function app_security.trg_identity_gate_staged_media() returns trigger language plpgsql as $$begin return new; end$$;
    create trigger trg_identity_gate before insert on public.posting_staged_media for each row execute function app_security.trg_identity_gate_staged_media();`);
  await db.exec("insert into public.app_system_settings(setting_key,setting_value,description) values ('identity_verification_required','false','Fixture enforcement')");
  const intake = activation.replace("'five_check', true)", "'staff_intake', true)");
  await db.exec("update public.app_system_settings set setting_value='false' where setting_key='moderation_azure_enabled'");
  await db.exec("update public.app_system_settings set setting_value='false' where setting_key='moderation_automation_enabled'");
  await assert.rejects(db.exec(activation),/GOODS_MODERATION_NOT_READY/);
  await db.exec("rollback");
  await db.exec("update public.app_system_settings set setting_value='true' where setting_key='moderation_automation_enabled'");
  await db.exec(intake);
  await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
  const activateBicycle = sql => sql.replace("'v2-books'", "'v2-bicycles'");
  await assert.rejects(db.exec(activateBicycle(activation)), /GOODS_CATEGORY_DRIFT/);
  await db.exec("rollback");
  await db.exec(activateBicycle(intake));
  assert.equal(await scalar("select moderation_mode from app_security.ordinary_goods_contracts_v3 where slug='v2-bicycles'"),"staff_intake");
  await db.exec("update public.app_system_settings set setting_value='true' where setting_key='moderation_azure_enabled'");

  assert.deepEqual(Object.keys(await scalar("select app_security.ordinary_goods_read_v3(null)")).sort(),["v2-bicycles","v2-books"]);
  await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
  await role("authenticated",owner);
  await db.exec("select set_config('request.identity','false',false)");
  await assert.rejects(db.query("select public.ordinary_goods_session_v3('v2-books',gen_random_uuid(),'create')"),/IDENTITY_VERIFICATION_REQUIRED/);
  await db.exec("select set_config('request.identity','true',false);reset role");

  const gated = new Set(["v2-baby-gear-car-seats", "v2-other-items"]);
  for (const d of definitions.filter(row => gated.has(row.slug))) {
    await assert.rejects(db.exec(activation.replace("'v2-books'", "'" + d.slug + "'")), /GOODS_CATEGORY_DRIFT/);
    await db.exec("rollback");
    await db.query("update app_security.ordinary_goods_contracts_v3 set enabled=true where category_id=$1",[d.category_id]);
    assert.equal(await scalar("select app_security.ordinary_goods_available_v3($1)",[d.category_id]),false);
  }
  assert.equal(await scalar("select count(*)::integer from public.categories c join public.categories p on p.id=c.parent_id where p.slug like 'v2-%' and c.posting_flow is not null"),63);
  for (const slug of ["v2-dogs", "v2-other-pets"]) {
    const id=await scalar("select id from public.categories where slug=$1",[slug]);
    assert.ok(id);
    assert.equal(await scalar("select app_security.impl_taxonomy_v2_can_post($1)",[id]),false);
  }
  for (const slug of ["v2-services","v2-jobs"]) {
    assert.equal(await scalar("select count(*)::integer from public.categories c join public.categories p on p.id=c.parent_id where p.slug=$1",[slug]),0);
  }
  const eligible = definitions.filter(row => !gated.has(row.slug));
  // Exercise every canonical mapping against the real taxonomy predicate.
  for (const d of eligible) {
    await db.query("update public.categories set is_active=true,status='live' where id=$1",[d.category_id]);
    await db.query("update app_security.ordinary_goods_contracts_v3 set enabled=true where category_id=$1",[d.category_id]);
    assert.equal(await scalar("select app_security.impl_taxonomy_v2_can_post($1)",[d.category_id]),true);
  }
  assert.equal(Object.keys(await scalar("select app_security.ordinary_goods_read_v3(null)")).length,56);
  await db.exec("update public.app_system_settings set setting_value='false' where setting_key='identity_verification_required'");
  assert.equal(Object.keys(await scalar("select app_security.ordinary_goods_read_v3(null)")).length,43);
  await role("authenticated",owner);
  await db.exec("begin");
  assert.equal((await scalar("select public.ordinary_goods_session_v3('v2-books',$1,'create')",[owner])).session.owner_id,owner);
  await db.exec("rollback");
  await db.exec("reset role");
  await db.exec("update public.app_system_settings set setting_value='true' where setting_key='identity_verification_required'");
  console.log("PASS all 43 approved goods remain available and sessions open with global identity enforcement off");

  for (const [i,d] of eligible.entries()) {
    const session = `00000000-0000-4000-8000-${String(100+i).padStart(12,"0")}`;
    const media = `00000000-0000-4000-8000-${String(200+i).padStart(12,"0")}`;
    await role("authenticated",owner);
    const created = await scalar("select public.ordinary_goods_session_v3($1,$2,'create')",[d.slug,session]);
    const listing = created.session.listing_id;
    assert.equal(created.session.owner_id,owner);
    await assert.rejects(db.query("select public.ordinary_goods_session_v3($1,$2,'read')",[d.slug === "v2-books" ? "v2-tvs" : "v2-books",session]),/UPLOAD_SESSION_UNAVAILABLE/);
    await assert.rejects(db.query("select public.posting_v2_session($1,'read',null)",[session]),/UPLOAD_SESSION_UNAVAILABLE/);
    await role("authenticated",other);
    await assert.rejects(db.query("select public.ordinary_goods_session_v3($1,$2,'read')",[d.slug,session]),/UPLOAD_SESSION_UNAVAILABLE/);
    await role("authenticated",owner);
    const payload = {
      slug:d.slug, category_id:d.category_id, revision:1, session_id:session, media_ids:[media],
      title:"Sample item in good condition", description:"Carefully used for two years.", condition:"good",
      price_type:i%2 ? "negotiable" : "free", price_paise:i%2 ? 50000 : 0, pin_code:"560001", city_id:city, locality_id:locality,
      answers:{safety_confirmed:true, defects:"", power_safe:true,
        ...Object.fromEntries(d.fields.filter(f=>f.required).map(f=>[f.key,f.kind==="number"?f.min:f.choices?.[0] ?? "Sample"]))},
    };
    const property = d.macro_category === "property";
    if (property) {
      payload.condition = payload.price_type = payload.price_paise = null;
      payload.answers.amount_paise = 3_125_000_001;
      if (d.fields.find(f => f.key === "offer").choices.includes("Sale")) payload.answers.offer = "Sale";
    }
    const prepare = value => scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify(value)]);
    const submit = value => scalar("select public.ordinary_goods_submit_v3($1::jsonb)",[JSON.stringify(value)]);
    if (d.draft_only) {
      const specialist = representative[d.slug];
      if (specialist) {
        const ref=inventory.test.find(r=>r.slug===specialist.legacy);
        await db.exec("reset role");
        assert.deepEqual(await scalar("select specialist_binding from app_security.ordinary_goods_sessions_v3 where session_id=$1",[session]),[ref.id,ref.version_id]);
        await db.query(`update public.${specialist.prefix}_category_contracts set fields='[]' where category_id=$1`,[ref.id]);
        assert.equal(await scalar("select app_security.ordinary_goods_available_v3($1)",[d.category_id]),false);
        await role("authenticated",owner);
        await assert.rejects(db.query("select public.ordinary_goods_session_v3($1,$2,'read')",[d.slug,session]),/UPLOAD_SESSION_UNAVAILABLE/);
        await db.exec("reset role");
        await db.query(`update public.${specialist.prefix}_category_contracts set fields=$2 where category_id=$1`,[ref.id,JSON.stringify(ref.fields)]);
        await db.query(`delete from public.${specialist.prefix}_category_contracts where category_id=$1`,[ref.id]);
        await db.query("delete from public.categories where id=$1",[ref.id]);
        const prod=await installReference(specialist,"prod");
        assert.deepEqual(await scalar("select app_security.specialist_vehicle_draft_binding_v3($1)",[d.category_id]),[prod.id,prod.version_id]);
        await role("authenticated",owner);
        await assert.rejects(db.query("select public.ordinary_goods_session_v3($1,$2,'read')",[d.slug,session]),/UPLOAD_SESSION_UNAVAILABLE/);
        await db.exec("reset role");
        await db.query(`delete from public.${specialist.prefix}_category_contracts where category_id=$1`,[prod.id]);
        await db.query("delete from public.categories where id=$1",[prod.id]);
        await installReference(specialist,"test");
        await role("authenticated",owner);
      }
      const reserved = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)",[d.slug,session,media]);
      await role("service_role");
      assert.equal(await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)",[session,media,reserved.media[0].attempt]),true);
      await role("authenticated",owner);
      assert.equal((await scalar("select public.ordinary_goods_session_v3($1,$2,'read')",[d.slug,session])).media[0].state,"ready");
      for (const description of ["Certified exempt based on top speed.", "Registered electric scooter."]) {
        await assert.rejects(prepare({...payload,description}),/REGULATED_VEHICLE_DRAFT_ONLY/);
        await assert.rejects(submit({...payload,description}),/REGULATED_VEHICLE_DRAFT_ONLY/);
      }
      await db.exec("reset role");
      await role("authenticated",owner);
      for (const answers of [
        { ...payload.answers, authority: "Registered owner", registration: "Registered in India" },
        { ...payload.answers, authority: "Authorised representative", eligibility_verified: true },
        { ...payload.answers, verification: { owner_id: other, verified_at: "2000-01-01", subtype_id: listing, version_id: media } },
      ]) {
        await assert.rejects(prepare({...payload,answers}),/REGULATED_VEHICLE_DRAFT_ONLY/);
        await assert.rejects(submit({...payload,answers}),/REGULATED_VEHICLE_DRAFT_ONLY/);
      }
      await role("service_role");
      await assert.rejects(db.query("select public.ordinary_goods_submit_v3($1::jsonb)",[JSON.stringify(payload)]),/permission denied/);
      await db.exec("reset role");
      assert.equal(await scalar("select count(*)::integer from public.listing_moderation_requests where listing_id=$1",[listing]),0);
      assert.equal(await scalar("select frozen_payload from app_security.ordinary_goods_sessions_v3 where session_id=$1",[session]),null);
      await assert.rejects(db.query("insert into public.listings(id,seller_id,category_id,title,status) values($1,$2,$3,'Bypass','active')",[listing,owner,d.category_id]),/REGULATED_VEHICLE_DRAFT_ONLY/);
      await db.query("update public.posting_upload_sessions set expires_at=now()-interval '1 minute' where id=$1",[session]);
      await role("authenticated",owner);
      await assert.rejects(db.query("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)",[d.slug,session,media]),/UPLOAD_SESSION_EXPIRED/);
      console.log("PASS",d.slug,"owned draft photo recovery, expiry and blocked submission");
      continue;
    }
    await assert.rejects(prepare({...payload,revision:2}),/ORDINARY_GOODS_CONTRACT_UNAVAILABLE/);
    await assert.rejects(prepare({...payload,category_id:definitions.find(x=>x!==d).category_id}),/ORDINARY_GOODS_CONTRACT_UNAVAILABLE/);
    await assert.rejects(prepare({...payload,description:"Send an advance payment via UPI before viewing."}),/payment/i);
    await assert.rejects(prepare({...payload,description:"Device with a swollen battery."}),/ORDINARY_GOODS_BLOCKED_CONTENT|ORDINARY_GOODS_PEDAL_ONLY/);
    await assert.rejects(prepare({...payload,description:"Live animals for sale."}),/ORDINARY_GOODS_BLOCKED_CONTENT/);
    if (d.slug === "v2-bicycles") {
      await assert.rejects(prepare({...payload,description:"Includes an electric conversion kit."}),/ORDINARY_GOODS_PEDAL_ONLY/);
    }
    if (property) {
      if (payload.answers.offer === "Sale") {
        await assert.rejects(prepare({...payload,answers:{...payload.answers,deposit_paise:50_000}}),/PROPERTY_SALE_RENT_TERMS_FORBIDDEN/);
      }
      await assert.rejects(prepare({...payload,price_paise:100}),/PROPERTY_ITEM_TERMS_FORBIDDEN/);
      await assert.rejects(prepare({...payload,description:"Visit unit number 23B."}),/PROPERTY_PRIVATE_OR_UNVERIFIED_CONTENT/);
      await assert.rejects(prepare({...payload,answers:{...payload.answers,amount_paise:100.5}}),/PROPERTY_INTEGER_TERMS_REQUIRED/);
      await assert.rejects(prepare({...payload,answers:{...payload.answers,amount_paise:1_000_000_000_001}}),/ORDINARY_GOODS_INVALID_FIELD/);
    }
    const choiceField = d.fields.find(f => f.choices);
    if (choiceField) await assert.rejects(prepare({...payload,answers:{...payload.answers,[choiceField.key]:"Unlisted subtype"}}),/ORDINARY_GOODS_INVALID_FIELD/);
    await assert.rejects(prepare(payload),/ORDINARY_GOODS_INVALID_MEDIA/);
    const reserved = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)",[d.slug,session,media]);
    await assert.rejects(prepare(payload),/ORDINARY_GOODS_INVALID_MEDIA/);
    await role("service_role");
    assert.equal(await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)",[session,media,reserved.media[0].attempt]),true);
    await role("authenticated",owner);
    assert.equal((await prepare(payload)).session.state,"finalizing");
    await assert.rejects(prepare({...payload,title:"Changed pending title"}),/ORDINARY_GOODS_FROZEN_CONFLICT/);
    await assert.rejects(submit(payload),/ORDINARY_GOODS_MEDIA_NOT_PREPARED/);
    await db.exec("reset role");
    for (const name of ["original","thumb","medium","large"]) {
      await db.query("insert into storage.objects values ($1,$2)",[name==="original"?"listing-originals":"listing-derivatives",`${listing}/${media}/${name}.webp`]);
    }
    await role("authenticated",owner);
    assert.deepEqual(await submit(payload),{success:true,listing_id:listing});
    assert.deepEqual(await submit(payload),{success:true,listing_id:listing});
    assert.equal(await scalar("select category_id from public.listings where id=$1",[listing]),d.category_id);
    if (property) {
      assert.equal(await scalar("select category_attributes->>'amount_paise' from public.listings where id=$1",[listing]),"3125000001");
      assert.equal(await scalar("select price_paise is null and price_type is null and condition is null from public.listings where id=$1",[listing]),true);
    }
    await assert.rejects(db.query("insert into public.listings(seller_id,category_id,title) values($1,$2,'Direct attempt')",[owner,d.category_id]),/ORDINARY_GOODS_BOUND_SESSION_REQUIRED|row-level security/);
    await role("service_role");
    await assert.rejects(db.query("select public.ordinary_goods_submit_v3($1)",[JSON.stringify(payload)]),/permission denied/);
    await db.exec("reset role");
    assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"pending_review");
    assert.equal(await scalar("select count(*)::integer from public.listing_media where listing_id=$1",[listing]),1);
    await assert.rejects(db.query("update public.listings set status='active' where id=$1",[listing]),/ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED|GOODS_STAFF_INTAKE_PUBLICATION_DISABLED/);
    await assert.rejects(db.query("update public.listings set landmark='Private data' where id=$1",[listing]),/ORDINARY_GOODS_INVALID_LOCATION/);
    assert.equal(await scalar("select count(*)::integer from public.listing_moderation_requests where listing_id=$1",[listing]),1);
    const request=(await db.query("select id,generation_id,listing_revision from public.listing_moderation_requests where listing_id=$1",[listing])).rows[0];
    const ticket = "00000000-0000-4000-8000-000000000041";
    const checks = ["check_india_fraud_rules","check_openai_moderation","check_vision_nsfw","check_vision_category","check_ocr_qr"];
    const finalize = () => scalar(`select app_security.impl_finalize_moderation_result(
      $1,$2,'no_review_flags','india_v1.0.0','multimodal_five_check',$3::text[],array[]::text[],'[]','[]')`,[request.id,ticket,checks]);
    await db.query("update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=now()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",[request.id,ticket]);
    assert.equal((await finalize()).decision,"awaiting_retry");
    assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"pending_review");
    await db.query("update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=now()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",[request.id,ticket]);
    const path=`${listing}/${media}/original.webp`;
    const hash="a".repeat(64);
    const digest=createHash("sha256").update(`${media}:${path}:${hash}`).digest("hex");
    await db.query(`insert into app_security.listing_media_verified_hashes(media_id,listing_id,original_storage_path,content_sha256,generation_id)
      values($1,$2,$3,$4,$5)`,[media,listing,path,hash,request.generation_id]);
    await db.query(`insert into app_security.listing_moderation_scan_receipts(request_id,listing_id,listing_revision,generation_id,
      media_digest,verdict,ruleset_version,scope,completed_checks,manifest,scanned_media_count)
      values($1,$2,$3,$4,$5,'APPROVE','india_v1.0.0','multimodal_five_check',$6::text[],$7::jsonb,1)`,
      [request.id,listing,request.listing_revision,request.generation_id,digest,checks,JSON.stringify([{id:media,path,sha256:hash}])]);
    const staffApprove = revision => scalar("select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')",[listing,revision]);
    if (i===0 || d.slug==="v2-books") {
      await role("authenticated",other);
      await db.exec("select set_config('request.fixture_aal2','yes',false)");
      await assert.rejects(staffApprove(request.listing_revision+1),/MODERATION_REVIEW_CONFLICT/);
      await assert.rejects(staffApprove(request.listing_revision),/GOODS_STAFF_INTAKE_PUBLICATION_DISABLED|ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/);
      await db.exec("reset role");
    }
    if (d.slug === "v2-books" || d.macro_category === "vehicles" || property) {
      assert.equal((await finalize()).decision,"routed_to_admin");
      assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"pending_review");
      await assert.rejects(db.query("update public.listings set status='active' where id=$1",[listing]),/GOODS_STAFF_INTAKE_PUBLICATION_DISABLED/);
      if (d.slug==="v2-books") {
        await role("authenticated",other);
        await assert.rejects(staffApprove(request.listing_revision),/GOODS_STAFF_INTAKE_PUBLICATION_DISABLED/);
        await assert.rejects(staffApprove(request.listing_revision),/GOODS_STAFF_INTAKE_PUBLICATION_DISABLED/);
        await db.exec("reset role");
        assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"pending_review");
      }
      if(d.slug==='v2-books') {
        await db.exec("update app_security.ordinary_goods_contracts_v3 set moderation_mode='five_check' where slug='v2-books'");
        await fourModes(listing,media);
        await db.exec("update app_security.ordinary_goods_contracts_v3 set moderation_mode='staff_intake' where slug='v2-books'");
      }
      console.log("PASS", d.slug, "staff intake blocks publication even with a five-check result");
      continue;
    }
    assert.equal((await finalize()).decision,"auto_approved");
    assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"active");
    if (d.slug === "v2-laptops") ordinaryListing = {listing, media};
    await assert.rejects(db.query("update public.listings set revision=revision+1 where id=$1",[listing]),/ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/);
    if (i===0) {
      for (const receiptChange of ["failed_checks=array['check_ocr_qr']", "completed_checks=array['check_india_fraud_rules']"]) {
        await db.exec("begin");
        try {
          await db.query("update public.listings set status='pending_review' where id=$1",[listing]);
          await db.query(`update app_security.listing_moderation_scan_receipts set ${receiptChange} where request_id=$1`,[request.id]);
          await assert.rejects(db.query("update public.listings set status='active' where id=$1",[listing]),
            /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/);
        } finally {
          await db.exec("rollback");
        }
      }
      console.log("PASS a failed or incomplete receipt cannot authorize a V3 publication");
      await role("authenticated",other);
      await assert.rejects(staffApprove(request.listing_revision),/MODERATION_REVIEW_CONFLICT/);
      await db.exec("reset role");
      console.log("PASS staff approval before and after worker approval is blocked for current and stale snapshots");
      await db.query("update public.listings set status='pending_review',revision=revision+1 where id=$1",[listing]);
      await db.exec("update public.app_system_settings set setting_value='false' where setting_key='moderation_azure_enabled'");
      const next=(await db.query("select id,generation_id,listing_revision from public.listing_moderation_requests where listing_id=$1 and status='pending'",[listing])).rows[0];
      await db.query("update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=now()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",[next.id,ticket]);
      await db.query(`insert into app_security.listing_media_verified_hashes(media_id,listing_id,original_storage_path,content_sha256,generation_id)
        values($1,$2,$3,$4,$5)`,[media,listing,path,hash,next.generation_id]);
      await db.query(`insert into app_security.listing_moderation_scan_receipts(request_id,listing_id,listing_revision,generation_id,
        media_digest,verdict,ruleset_version,scope,completed_checks,manifest,scanned_media_count)
        values($1,$2,$3,$4,$5,'APPROVE','india_baseline_v1.0.0','baseline_two_check',$6::text[],$7::jsonb,1)`,
        [next.id,listing,next.listing_revision,next.generation_id,digest,checks.slice(0,2),JSON.stringify([{id:media,path,sha256:hash}])]);
      const result=await scalar(`select app_security.impl_finalize_moderation_result(
        $1,$2,'no_review_flags','india_baseline_v1.0.0','baseline_two_check',$3::text[],array[]::text[],'[]','[]')`,[next.id,ticket,checks.slice(0,2)]);
      assert.equal(result.decision,"auto_approved");
      assert.equal(await scalar("select status from public.listings where id=$1",[listing]),"active");
      await db.exec("update public.app_system_settings set setting_value='true' where setting_key='moderation_azure_enabled'");
      console.log("PASS baseline mode publishes through the shared receipt pipeline");
    }
    await fourModes(listing,media);
    console.log("PASS",d.slug,"session, ownership, photo readiness, atomic submit, idempotency and publication gate");
  }
  assert.equal(quadModePublications,43*4);
  console.log("PASS all 43 approved categories publish in all four modes (172), with kill-switch and incomplete-receipt rejection");
  console.log("PASS 58 disabled defaults, 52 end-to-end SQL fixture submissions and four protected draft-only journeys, two forced gates and negative boundaries");

  // Verify remaining categories launch migration
  await migrate(base+"unified-publishing-v3/supabase/migrations/20261123190000_remaining_categories_launch_v1.sql");
  await migrate(base+"ordinary-goods-manual-approval/supabase/migrations/20261208115402_ordinary_goods_manual_approval.sql");
  const applianceSlugs = ["v2-air-conditioners", "v2-refrigerators", "v2-washing-machines"];
  const preCapacityDefs = (await db.query(
    "select slug,fields,revision,enabled,moderation_mode from app_security.ordinary_goods_contracts_v3 where slug=any($1) order by slug",
    [applianceSlugs])).rows;
  // FS-05 (#446): forward-only migration that relaxes only capacity.required.
  await migrate(base+"optional-appliance-capacity/supabase/migrations/20261209090000_optional_appliance_capacity.sql");
  const postLaunchDefs = (await db.query("select * from app_security.ordinary_goods_contracts_v3 order by slug")).rows;
  assert.equal(postLaunchDefs.length, 60);
  const remainingDraft = postLaunchDefs.filter(x => x.draft_only).map(x => x.slug).sort();
  assert.deepEqual(remainingDraft, ["v2-cars", "v2-motorcycles-scooters"]);
  for (const before of preCapacityDefs) {
    const after = postLaunchDefs.find(x => x.slug === before.slug);
    assert.equal(after.revision, before.revision, before.slug + " revision must be preserved");
    assert.equal(after.enabled, before.enabled, before.slug + " enabled must be preserved");
    assert.equal(after.moderation_mode, before.moderation_mode, before.slug + " moderation_mode must be preserved");
    assert.deepEqual(after.fields, before.fields.map(f => f.key === "capacity" ? { ...f, required: false } : f),
      before.slug + " may only relax capacity.required");
  }
  // Listings submitted before the migration keep their stored capacity values.
  for (const [slug, stored] of [["v2-refrigerators", "1"], ["v2-washing-machines", "1"], ["v2-air-conditioners", "0.1"]]) {
    const value = await scalar(
      "select l.category_attributes->>'capacity' from public.listings l join app_security.ordinary_goods_contracts_v3 g on g.category_id=l.category_id where g.slug=$1 and l.seller_id=$2 limit 1",
      [slug, owner]);
    assert.equal(value, stored, slug + " existing listing capacity preserved");
  }
  console.log("PASS FS-05 migration: capacity optional on the three appliance leaves; revisions, flags and existing values preserved");

  // Test dog adoption constraints
  const dogDef = postLaunchDefs.find(x => x.slug === "v2-dogs");
  assert.ok(dogDef);
  assert.equal(dogDef.posting_flow, "adoption_rehoming");
  assert.equal(dogDef.enabled, true);

  const petSession = "00000000-0000-4000-8000-000000000999";
  const petMedia = "00000000-0000-4000-8000-000000000998";
  await role("authenticated", owner);
  const petCreated = await scalar("select public.ordinary_goods_session_v3('v2-dogs',$1,'create')",[petSession]);
  const petListing = petCreated.session.listing_id;
  const petReserved = await scalar("select public.ordinary_goods_session_v3('v2-dogs',$1,'reserve',$2)",[petSession, petMedia]);
  await role("service_role");
  await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)",[petSession, petMedia, petReserved.media[0].attempt]);
  await role("authenticated", owner);

  const validPetPayload = {
    slug: "v2-dogs", category_id: dogDef.category_id, revision: 1, session_id: petSession, media_ids: [petMedia],
    title: "Loving dog looking for a home", description: "Friendly 2-year-old rescued dog looking for a caring home.",
    condition: "good", price_type: "free", price_paise: 0, pin_code: "560001", city_id: city, locality_id: locality,
    answers: {
      safety_confirmed: true, power_safe: true, defects: "",
      pet_type: "Dog adoption", breed: "Indian Pariah Dog", age: "2 years",
      health_status: "Fully vaccinated and dewormed", rehoming_reason: "Relocating abroad",
      adoption_terms: "Free adoption to a caring home"
    }
  };

  // Paid transfer rejected
  await assert.rejects(scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify({...validPetPayload, price_paise: 5000})]), /PET_REHOMING_FREE_ONLY/);
  // Commercial sale keyword rejected
  await assert.rejects(scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify({...validPetPayload, description: "Puppies for sale at best price."})]), /PET_REHOMING_COMMERCIAL_FORBIDDEN/);
  // Prohibited species rejected
  await assert.rejects(scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify({...validPetPayload, description: "Exotic monkey and parrot available."})]), /PET_REHOMING_SPECIES_FORBIDDEN/);

  // Valid prepare and submit succeeds
  const petPrep = await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify(validPetPayload)]);
  assert.equal(petPrep.session.state, "finalizing");

  await db.exec("reset role");
  for (const name of ["original","thumb","medium","large"]) {
    await db.query("insert into storage.objects values ($1,$2)",[name==="original"?"listing-originals":"listing-derivatives",`${petListing}/${petMedia}/${name}.webp`]);
  }
  await role("authenticated", owner);
  assert.deepEqual(await scalar("select public.ordinary_goods_submit_v3($1::jsonb)",[JSON.stringify(validPetPayload)]), {success: true, listing_id: petListing});
  await db.exec("reset role");

  // Negative regression tests for clean scan enforcement & staff-intake authorization:
  // 1. Staff cannot activate pet listing without clean scan receipt
  await role("authenticated", other);
  await db.exec("select set_config('request.fixture_aal2','yes',false)");
  await assert.rejects(
    scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')",[petListing]),
    /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/
  );
  await db.exec("reset role");

  // Set up clean scan receipt and finalize moderation with routed_to_admin
  const petReq = (await db.query("select id,generation_id,listing_revision from public.listing_moderation_requests where listing_id=$1 and status='pending'",[petListing])).rows[0];
  const petToken = randomUUID();
  const petChecks = ["check_india_fraud_rules","check_openai_moderation","check_vision_nsfw","check_vision_category","check_ocr_qr"];
  await db.query("update public.listing_moderation_requests set status='claimed',claim_token=$2,claim_expires_at=now()+interval '5 minutes',claimed_at=clock_timestamp() where id=$1",[petReq.id,petToken]);
  const petHash = "b".repeat(64);
  const petPath = `${petListing}/${petMedia}/original.webp`;
  const petDigest = createHash("sha256").update(`${petMedia}:${petPath}:${petHash}`).digest("hex");
  await db.query(`insert into app_security.listing_media_verified_hashes(media_id,listing_id,original_storage_path,content_sha256,generation_id)
    values($1,$2,$3,$4,$5)`,[petMedia,petListing,petPath,petHash,petReq.generation_id]);
  await db.query(`insert into app_security.listing_moderation_scan_receipts(request_id,listing_id,listing_revision,generation_id,
    media_digest,verdict,ruleset_version,scope,completed_checks,manifest,scanned_media_count)
    values($1,$2,$3,$4,$5,'APPROVE','india_v1.0.0','multimodal_five_check',$6::text[],$7::jsonb,1)`,
    [petReq.id,petListing,petReq.listing_revision,petReq.generation_id,petDigest,petChecks,JSON.stringify([{id:petMedia,path:petPath,sha256:petHash}])]);
  const petFinalize = await scalar(`select app_security.impl_finalize_moderation_result(
    $1,$2,'no_review_flags','india_v1.0.0','multimodal_five_check',$3::text[],array[]::text[],'[]','[]')`,[petReq.id,petToken,petChecks]);
  assert.equal(petFinalize.decision, "routed_to_admin");
  assert.equal(await scalar("select status from public.listings where id=$1",[petListing]), "pending_review");

  // 2. Non-staff update to active is rejected
  await role("authenticated", owner);
  await assert.rejects(
    scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')",[petListing]),
    /Listing unavailable|permission denied|GOODS_STAFF_INTAKE_PUBLICATION_DISABLED/
  );
  await db.exec("reset role");

  // 3. Staff approval with tampered/incomplete scan receipt is rejected
  await db.query("update app_security.listing_moderation_scan_receipts set failed_checks=array['check_ocr_qr'] where request_id=$1",[petReq.id]);
  await role("authenticated", other);
  await db.exec("select set_config('request.fixture_aal2','yes',false)");
  await assert.rejects(
    scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')",[petListing]),
    /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/
  );
  await db.exec("reset role");
  // Restore clean checks
  await db.query("update app_security.listing_moderation_scan_receipts set failed_checks=array[]::text[] where request_id=$1",[petReq.id]);

  // 4. Staff cannot bypass clean scan when receipt is missing
  await db.query("delete from app_security.listing_moderation_scan_receipts where listing_id=$1",[petListing]);
  await role("authenticated", other);
  await db.exec("select set_config('request.fixture_aal2','yes',false)");
  await assert.rejects(
    scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')",[petListing]),
    /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/
  );
  await db.exec("reset role");

  // Restore clean scan receipt for positive publication
  await db.query(`insert into app_security.listing_moderation_scan_receipts(request_id,listing_id,listing_revision,generation_id,
    media_digest,verdict,ruleset_version,scope,completed_checks,manifest,scanned_media_count,consumed)
    values($1,$2,$3,$4,$5,'APPROVE','india_v1.0.0','multimodal_five_check',$6::text[],$7::jsonb,1,true)`,
    [petReq.id,petListing,petReq.listing_revision,petReq.generation_id,petDigest,petChecks,JSON.stringify([{id:petMedia,path:petPath,sha256:petHash}])]);

  // Positive test: staff moderator with AAL2 approves petListing after clean scan
  await role("authenticated", other);
  await db.exec("select set_config('request.fixture_aal2','yes',false)");
  const petStaffApprove = await scalar("select public.moderate_listing_reviewed($1,'approve',null,1,'pending_review')",[petListing]);
  assert.ok(petStaffApprove);
  await db.exec("reset role");
  assert.equal(await scalar("select status from public.listings where id=$1",[petListing]), "active");
  console.log("PASS remaining categories launch verified: pet rehoming constraints, free adoption, clean-scan requirement and staff intake publication");

  // Exercise the new forward migration on the real disposable V3 schema, after
  // all earlier publication, ownership and clean-scan assertions have passed.
  await migrate(base+"post-ad-quality-release/supabase/migrations/20261129120000_post_ad_quality_release.sql");
  const sellerContext = id => scalar("select public.get_seller_ordinary_goods_context($1::uuid)",[id]);
  // The seven original standalone pgTAP assertions run here against the
  // migrated V3 schema, instead of an unregistered baseline-only pgTAP file.
  const bookListing = await scalar("select l.id from public.listings l join app_security.ordinary_goods_contracts_v3 g on g.category_id=l.category_id where g.slug='v2-books' and l.seller_id=$1 limit 1",[owner]);
  assert.ok(bookListing);
  await role("anon");
  await assert.rejects(sellerContext(bookListing), {code:"42501"});
  await role("authenticated", other);
  await assert.rejects(sellerContext(bookListing), {code:"42501",message:"Listing unavailable or access denied"});
  await role("authenticated", owner);
  assert.equal((await sellerContext(bookListing)).slug,"v2-books");
  assert.equal((await sellerContext(petListing)).slug,"v2-dogs");
  await db.exec("reset role");

  const validateQuality = (slug,title,description,answers,condition="good",priceType="fixed",price=35000) =>
    scalar("select app_security.validate_ordinary_goods_v3($1::uuid,$2::text,$3::text,$4::text,$5::text,$6::integer,$7::jsonb)",
      [postLaunchDefs.find(d=>d.slug===slug).category_id,title,description,condition,priceType,price,
        JSON.stringify({safety_confirmed:true,defects:"",...answers})]);
  await validateQuality("v2-books","Clean Code Book","Paperback in good readable condition.",{book_title:"Clean Code"});
  await assert.rejects(validateQuality("v2-washing-machines","Front Load Washer","Working washing machine in good condition.",{capacity:7}),{code:"22023",message:"ORDINARY_GOODS_INVALID_DETAILS"});
  await validateQuality("v2-aquariums-fish-supplies","Empty glass tank","Glass tank in good condition.",{item_type:"Empty tank"});
  await assert.rejects(validateQuality("v2-aquariums-fish-supplies","Aquarium pump","Working pump in good condition.",{item_type:"Pump"}),/ORDINARY_GOODS_INVALID_DETAILS/);
  await validateQuality("v2-aquariums-fish-supplies","Aquarium pump","Working pump in good condition.",{item_type:"Pump",power_safe:true});
  const strollerFields=await scalar("select fields from app_security.ordinary_goods_contracts_v3 where slug='v2-strollers-prams'");
  assert.equal(strollerFields.find(f=>f.key==="folding").required,true);
  await validateQuality("v2-strollers-prams","Fixed frame pram","Fixed frame with working brakes.",{item_type:"Pram",brakes:"Working",folding:"Not applicable (non-folding)",included:"Complete"});
  await validateQuality("v2-strollers-prams","Non-folding pram","This pram does not fold. Fixed frame with working brakes.",{item_type:"Pram",brakes:"Working",folding:"Not applicable (non-folding)",included:"Complete"});
  await assert.rejects(validateQuality("v2-strollers-prams","Baby pram","This pram does not fold properly.",{item_type:"Pram",brakes:"Working",folding:"Not applicable (non-folding)",included:"Complete"}),/ORDINARY_GOODS_INVALID_DETAILS/);
  await assert.rejects(validateQuality("v2-strollers-prams","Baby pram","Fixed frame with working brakes.",{item_type:"Pram",brakes:"Working",included:"Complete"}),/ORDINARY_GOODS_INVALID_DETAILS/);
  await assert.rejects(validateQuality("v2-aquariums-fish-supplies","Empty glass tank","Glass tank in good condition.",{item_type:"Empty tank",defects:"LED light needs replacing"}),/ORDINARY_GOODS_INVALID_DETAILS/);
  await assert.rejects(validateQuality("v2-strollers-prams","Folding pram","Folding frame with working brakes.",{item_type:"Pram",brakes:"Working",folding:"Not applicable (non-folding)",included:"Complete"}),/ORDINARY_GOODS_INVALID_DETAILS/);
  await validateQuality("v2-strollers-prams","Folding pram","Folding frame with working brakes.",{item_type:"Pram",brakes:"Working",folding:"Locks securely",included:"Complete"});
  await validateQuality("v2-dogs","Friendly Indie Dog","Healthy vaccinated dog for free adoption with no adoption fee.",validPetPayload.answers,null,"free",0);
  await assert.rejects(validateQuality("v2-dogs","Puppy for sale","Commercial puppy sale with kennel papers.",validPetPayload.answers,null,"free",0),{code:"22023",message:"PET_REHOMING_COMMERCIAL_FORBIDDEN"});

  // FS-05 (#446): the existing validator accepts an omitted capacity on all three
  // appliance leaves and still enforces type and numeric bounds when present.
  for (const [slug, valid, invalid] of [
    ["v2-refrigerators", 250, [0, 0.5, 2001, "250", Number.NaN]],
    ["v2-washing-machines", 7, [0, 0.5, 101, "7", Number.NaN]],
    ["v2-air-conditioners", 1.5, [0, 0.05, 26, "1.5", Number.NaN]],
  ]) {
    const applianceAnswers = { power_safe: true };
    await validateQuality(slug, "Sample appliance", "Carefully used appliance in good condition.", applianceAnswers);
    await validateQuality(slug, "Sample appliance", "Carefully used appliance in good condition.", { ...applianceAnswers, capacity: valid });
    for (const bad of invalid) await assert.rejects(
      validateQuality(slug, "Sample appliance", "Carefully used appliance in good condition.", { ...applianceAnswers, capacity: bad }),
      { code: "22023", message: "ORDINARY_GOODS_INVALID_FIELD" }, slug + " capacity=" + String(bad));
  }
  // Unrelated required numeric fields (TV size) are unchanged and still enforced.
  await assert.rejects(validateQuality("v2-tvs", "Sample TV", "Carefully used television in good condition.", { power_safe: true }),
    { code: "22023", message: "ORDINARY_GOODS_INVALID_FIELD" });
  await validateQuality("v2-tvs", "Sample TV", "Carefully used television in good condition.", { power_safe: true, screen: 55 });
  console.log("PASS FS-05 validator: omitted capacity accepted, valid values accepted (incl. fractional tonnes), invalid/zero/out-of-range rejected, TV size still required");

  // FS-05 (#446): actual session prepare/submit with omitted capacity, frozen
  // replay (draft recovery), and a seller edit that clears capacity.
  let applianceCount = 0;
  for (const [slug, validCapacity] of [["v2-refrigerators", 250], ["v2-washing-machines", 7], ["v2-air-conditioners", 1.5]]) {
    const d = postLaunchDefs.find(x => x.slug === slug);
    const session = randomUUID(), media = randomUUID();
    await role("authenticated", owner);
    const created = await scalar("select public.ordinary_goods_session_v3($1,$2,'create')", [slug, session]);
    const listing = created.session.listing_id;
    // Invalid capacity values are rejected before freezing.
    for (const bad of [0, 99999, "7"]) {
      await assert.rejects(
        scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify({
          slug, category_id: d.category_id, revision: d.revision, session_id: session, media_ids: [media],
          title: "Sample appliance listing", description: "Carefully used appliance in good condition.", condition: "good",
          price_type: "fixed", price_paise: 35000, pin_code: "560001", city_id: city, locality_id: locality,
          answers: { safety_confirmed: true, power_safe: true, defects: "", capacity: bad },
        })]), /ORDINARY_GOODS_INVALID_FIELD/, slug + " prepare capacity=" + String(bad));
    }
    const reserved = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)", [slug, session, media]);
    await role("service_role");
    await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)", [session, media, reserved.media[0].attempt]);
    await db.exec("reset role");
    for (const name of ["original", "thumb", "medium", "large"]) {
      await db.query("insert into storage.objects values ($1,$2)", [name === "original" ? "listing-originals" : "listing-derivatives", `${listing}/${media}/${name}.webp`]);
    }
    await role("authenticated", owner);
    const payload = {
      slug, category_id: d.category_id, revision: d.revision, session_id: session, media_ids: [media],
      title: "Sample appliance listing", description: "Carefully used appliance in good condition.", condition: "good",
      price_type: "fixed", price_paise: 35000, pin_code: "560001", city_id: city, locality_id: locality,
      answers: { safety_confirmed: true, power_safe: true, defects: "" },
    };
    // Omitted capacity freezes, submits and replays identically.
    assert.equal((await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify(payload)])).session.state, "finalizing");
    await assert.rejects(scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify({ ...payload, answers: { ...payload.answers, capacity: validCapacity } })]), /ORDINARY_GOODS_FROZEN_CONFLICT/);
    assert.deepEqual(await scalar("select public.ordinary_goods_submit_v3($1::jsonb)", [JSON.stringify(payload)]), { success: true, listing_id: listing });
    assert.deepEqual(await scalar("select public.ordinary_goods_submit_v3($1::jsonb)", [JSON.stringify(payload)]), { success: true, listing_id: listing });
    assert.equal(await scalar("select category_attributes->>'capacity' from public.listings where id=$1", [listing]), null, slug + " omitted capacity stays absent");
    // A second session with a valid capacity still works after the relaxation.
    const session2 = randomUUID(), media2 = randomUUID();
    const created2 = await scalar("select public.ordinary_goods_session_v3($1,$2,'create')", [slug, session2]);
    const reserved2 = await scalar("select public.ordinary_goods_session_v3($1,$2,'reserve',$3)", [slug, session2, media2]);
    await role("service_role");
    await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)", [session2, media2, reserved2.media[0].attempt]);
    await role("authenticated", owner);
    const withCapacity = { ...payload, session_id: session2, media_ids: [media2], answers: { ...payload.answers, capacity: validCapacity } };
    assert.equal((await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)", [JSON.stringify(withCapacity)])).session.state, "finalizing");
    // Seller edit on the submitted listing: set a known capacity first so the
    // later clear removes an actual stored value, then clear it again.
    await db.query("update public.listings set category_attributes=$2::jsonb where id=$1",
      [listing, JSON.stringify({ safety_confirmed: true, power_safe: true, defects: "", capacity: validCapacity })]);
    assert.equal(await scalar("select category_attributes->>'capacity' from public.listings where id=$1", [listing]), String(validCapacity), slug + " edit stores the known capacity");
    await db.query("update public.listings set category_attributes='{\"safety_confirmed\":true,\"power_safe\":true,\"defects\":\"\"}'::jsonb where id=$1", [listing]);
    assert.equal(await scalar("select category_attributes->>'capacity' from public.listings where id=$1", [listing]), null, slug + " clearing capacity removes the stored value");
    assert.deepEqual(await scalar("select category_attributes from public.listings where id=$1", [listing]),
      { safety_confirmed: true, power_safe: true, defects: "" }, slug + " other answers preserved after clearing");
    await assert.rejects(
      db.query("update public.listings set category_attributes='{\"safety_confirmed\":true,\"power_safe\":true,\"defects\":\"\",\"capacity\":0}'::jsonb where id=$1", [listing]),
      /ORDINARY_GOODS_INVALID_FIELD/, slug + " edit with zero capacity must be rejected");
    // Existing recovery surfaces still show the frozen draft details and photos.
    await db.exec("reset role");
    assert.deepEqual(await scalar("select frozen_payload->'answers' from app_security.ordinary_goods_sessions_v3 where session_id=$1", [session]),
      payload.answers, slug + " frozen draft answers intact");
    assert.deepEqual(await scalar("select frozen_payload->'answers' from app_security.ordinary_goods_sessions_v3 where session_id=$1", [session2]),
      withCapacity.answers, slug + " second session frozen answers intact");
    assert.equal(await scalar("select count(*)::integer from public.listing_media where listing_id=$1", [listing]), 1, slug + " photo row intact");
    assert.equal(await scalar("select count(*)::integer from storage.objects where name like $1", [`${listing}/${media}/%`]), 4, slug + " stored photo objects intact");
    assert.equal(await scalar("select title from public.listings where id=$1", [listing]), "Sample appliance listing", slug + " draft title intact");
    await role("authenticated", owner);
    applianceCount++;
  }
  assert.equal(applianceCount, 3);
  console.log("PASS FS-05 submission, frozen replay and edit: omitted/valid capacity accepted, capacity stays absent when omitted, invalid and zero rejected, clearing removes a stored value, frozen drafts and photos intact");

  // The actual seller path (not just validation) must accept a null condition,
  // keep rehoming free, and create a pending-review listing.
  const qualitySession=randomUUID(),qualityMedia=randomUUID();
  await role("authenticated",owner);
  const qualityCreated=await scalar("select public.ordinary_goods_session_v3('v2-dogs',$1,'create')",[qualitySession]);
  const qualityListing=qualityCreated.session.listing_id;
  const qualityReserved=await scalar("select public.ordinary_goods_session_v3('v2-dogs',$1,'reserve',$2)",[qualitySession,qualityMedia]);
  await role("service_role");
  await scalar("select public.posting_v2_media_ready($1,$2,$3,400,20,20)",[qualitySession,qualityMedia,qualityReserved.media[0].attempt]);
  await role("authenticated",owner);
  const qualityPayload={...validPetPayload,session_id:qualitySession,media_ids:[qualityMedia],condition:null,
    title:"Friendly Indie Dog",description:"Healthy vaccinated dog for free adoption with no adoption fee."};
  await assert.rejects(scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify({...qualityPayload,price_paise:5000})]),/PET_REHOMING_FREE_ONLY/);
  assert.equal((await scalar("select public.ordinary_goods_prepare_v3($1::jsonb)",[JSON.stringify(qualityPayload)])).session.state,"finalizing");
  await db.exec("reset role");
  for (const name of ["original","thumb","medium","large"]) {
    await db.query("insert into storage.objects values ($1,$2)",[name==="original"?"listing-originals":"listing-derivatives",qualityListing+"/"+qualityMedia+"/"+name+".webp"]);
  }
  await role("authenticated",owner);
  assert.deepEqual(await scalar("select public.ordinary_goods_submit_v3($1::jsonb)",[JSON.stringify(qualityPayload)]),{success:true,listing_id:qualityListing});
  assert.equal((await sellerContext(qualityListing)).slug,"v2-dogs");
  await db.exec("reset role");
  assert.deepEqual((await db.query("select status,condition,price_paise from public.listings where id=$1",[qualityListing])).rows[0],
    {status:"pending_review",condition:null,price_paise:0});
  console.log("PASS Post Ad quality migration executed: owner context, conditional safety, stroller folding, free rehoming and moderation boundary");

  assert.ok(ordinaryListing);
  const {listing, media} = ordinaryListing;
  await fourModes(listing, media);
  assert.equal(quadModePublications, 43*4 + 4);
  console.log("PASS automatic approval, kill switch and invalid receipts in all four modes after manual approval migration");

  await db.exec("create schema extensions; create extension pgcrypto schema extensions");
  await setupReviewedApprovalFixture(sql => db.exec(sql));
  const nonStaff = randomUUID();
  await db.query("insert into auth.users values ($1)", [nonStaff]);
  await db.query(`insert into public.user_accounts values
    ($1,'active','2026-09-18','2026-09-18','2026-09-18',18,now()),
    ($2,'active','2026-09-18','2026-09-18','2026-09-18',18,now()),
    ($3,'active','2026-09-18','2026-09-18','2026-09-18',18,now())`, [owner, other, nonStaff]);
  await db.query("insert into public.staff_roles values ($1,'moderator'),($2,'moderator')", [owner, other]);

  const deny = /ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED/;
  const setStaff = async (user = other, aal = "aal2") => {
    await role("authenticated", user);
    await db.query("select set_config('request.fixture_aal',$1,false)", [aal]);
  };
  const withoutChanges = async test => {
    await db.exec("savepoint approval_negative");
    try { await test(); }
    finally { await db.exec("rollback to approval_negative; release approval_negative"); }
  };

  for (const [provider, policy, scope] of [
    ["baseline", "india_baseline_v1.0.0", "baseline_two_check"],
    ["azure", "india_azure_v1.0.0", "multimodal_five_check"],
    ["google_cloud", "india_google_v1.0.0", "multimodal_five_check"],
    ["dual_cloud", "india_dual_cloud_v1.0.0", "multimodal_eight_check"],
  ]) {
    await db.exec("begin");
    try {
      const revision = await scalar("update public.listings set status='pending_review',revision=revision+1 where id=$1 returning revision", [listing]);
      const request = (await db.query("select * from public.listing_moderation_requests where listing_id=$1 and status='pending'", [listing])).rows[0];
      const approve = (expected = revision) => scalar(
        "select public.moderate_listing_reviewed($1,'approve',null,$2,'pending_review')", [listing, expected]
      );
      const token = randomUUID();
      const path = await scalar("select original_storage_path from public.listing_media where id=$1", [media]);
      const sha256 = "e".repeat(64);
      const digest = createHash("sha256").update(`${media}:${path}:${sha256}`).digest("hex");
      const manifest = JSON.stringify([{id: media, path, sha256}]);
      const errors = JSON.stringify({media_digest: digest, scanned_media_count: 1, mode: provider});
      const completed = ["check_india_fraud_rules"];
      const failed = ["check_openai_moderation"];
      await withoutChanges(async () => {
        await setStaff();
        await assert.rejects(approve(), deny, "no scan");
      });
      await db.query(`update public.listing_moderation_requests
        set status='claimed',claim_token=$2,claim_expires_at=now()+interval '5 minutes',
            claimed_at=clock_timestamp(),attempt_count=max_attempts where id=$1`, [request.id, token]);
      await role("service_role");
      const receipt = await scalar(`select app_security.register_moderation_scan_receipt(
        $1,$2,$3,$4,$5,$6,'INCOMPLETE',$7,$8,$9::text[],$10::text[],'[]','{}',$11,1)`,
      [request.id, token, listing, revision, request.generation_id, digest, policy, scope, completed, failed, manifest]);
      await db.exec("reset role");
      await withoutChanges(async () => {
        await setStaff();
        await assert.rejects(approve(), deny, "actively processing");
      });
      await role("service_role");
      const escalated = await scalar(`select app_security.impl_finalize_moderation_result(
        $1,$2,'checks_incomplete',$3,$4,$5::text[],$6::text[],'[]',$7)`,
      [request.id, token, policy, scope, completed, failed, errors]);
      assert.equal(escalated.decision, "escalated_to_admin", provider);
      await db.exec("reset role");

      if (provider === "baseline") {
        for (const [user, aal, error] of [
          [nonStaff, "aal2", /Staff authorization required/],
          [owner, "aal2", /Listing unavailable/],
          [other, "aal1", /Staff authorization required/],
        ]) await withoutChanges(async () => {
          await setStaff(user, aal);
          await assert.rejects(approve(), error);
        });

        await withoutChanges(async () => {
          await db.query("update public.user_accounts set terms_version=null where user_id=$1", [other]);
          await setStaff();
          await assert.rejects(approve(), /Staff authorization required/);
        });
        await withoutChanges(async () => {
          await setStaff();
          await assert.rejects(approve(revision-1), /MODERATION_REVIEW_CONFLICT/);
        });
        await withoutChanges(async () => {
          await role("anon");
          await assert.rejects(approve(), /permission denied/);
        });
        await withoutChanges(async () => {
          await setStaff();
          await assert.rejects(scalar("select app_security.impl_moderate_listing($1,'approve',null)", [listing]),
            /permission denied/);
        });
        await withoutChanges(async () => {
          await setStaff();
          await assert.rejects(db.query("insert into app_security.ordinary_goods_manual_approvals values($1,$2,$3)",
            [listing, revision, receipt]), /permission denied/);
        });
        await withoutChanges(async () => {
          await setStaff(owner);
          await assert.rejects(db.query("update public.listings set status='active' where id=$1", [listing]), deny);
        });
        await withoutChanges(async () => {
          await assert.rejects(db.query("update public.listings set status='active' where id=$1", [listing]), deny);
        });
        for (const [label, change, arg] of [
          ["flagged result", "update public.listing_moderation_results set flags='[{}]' where request_id=$1", request.id],
          ["flagged receipt", "update app_security.listing_moderation_scan_receipts set flags='[{}]' where id=$1", receipt],
          ["fraud check absent", "update public.listing_moderation_results set completed_rules='{}' where request_id=$1", request.id],
          ["fraud check failed", "update public.listing_moderation_results set failed_rules=array['check_india_fraud_rules','check_openai_moderation'] where request_id=$1", request.id],
          ["stale evidence", "update public.listing_moderation_results set listing_revision=listing_revision-1 where request_id=$1", request.id],
          ["changed photo path", "update public.listing_media set original_storage_path=original_storage_path||'.changed' where id=$1", media],
          ["changed photo hash", "update app_security.listing_media_verified_hashes set content_sha256=repeat('f',64) where generation_id=$1", request.generation_id],
          ["staff intake", "update app_security.ordinary_goods_contracts_v3 set moderation_mode='staff_intake' where category_id=(select category_id from public.listings where id=$1)", listing],
          ["restricted contract", "insert into public.property_category_contracts select category_id from public.listings where id=$1", listing],
          ["new scan queued", "insert into public.listing_moderation_requests (listing_id,listing_revision) select id,revision from public.listings where id=$1", listing],
        ]) await withoutChanges(async () => {
          await db.query(change, [arg]);
          await setStaff();
          await assert.rejects(approve(), deny, label);
        });
      }

      await setStaff();
      assert.deepEqual(await approve(), {success: true, status: "active"}, provider);
      await db.exec("reset role");
      assert.deepEqual((await db.query(
        "select verdict, consumed from app_security.listing_moderation_scan_receipts where request_id=$1", [request.id]
      )).rows, [{verdict: "INCOMPLETE", consumed: provider !== "dual_cloud"}]);
      assert.deepEqual((await db.query("select details from public.fixture_audit where action='listing.approved' and target=$1", [listing])).rows,
        [{details: {revision}}]);

      await role("authenticated", owner);
      for (const [action, status] of [["reserve","reserved"],["unreserve","active"],["pause","paused"],["resume","active"]]) {
        assert.deepEqual(await scalar("select public.seller_transition_listing($1,$2)", [listing, action]),
          {success: true, new_status: status});
        assert.equal(await scalar("select revision from public.listings where id=$1", [listing]), revision);
      }
      await db.query("update public.listings set title=title||' updated' where id=$1", [listing]);
      assert.deepEqual((await db.query("select status,revision from public.listings where id=$1", [listing])).rows,
        [{status: "pending_review", revision: revision+1}]);
      await setStaff();
      await assert.rejects(approve(revision+1), deny);
    } finally { await db.exec("rollback"); }
  }
  console.log("PASS reviewed OpenAI failure approval in four modes, staff and evidence denials, lifecycle and material edit invalidation");

  await verifyPetsOnlyManualReview({ db, scalar, role, owner, other, nonStaff, city, locality, inventory });

} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode=1;
} finally { await db.close(); }

// The existing CI job also exercises the specialist migration on a fresh Test-family baseline.
if (!process.exitCode) {
  await verifyExistingTestLifecycle(PGlite, base + "unified-publishing-v3/supabase/migrations/20261123123000_canonical_family_chooser_v1.sql");
  await verifyTestLifecycleWithPetsOnly(PGlite);
}
