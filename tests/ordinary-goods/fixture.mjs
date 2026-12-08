import {readFileSync} from "node:fs";

const base = "supabase/forward-migrations/";
export async function setupOrdinaryGoodsFixture(exec, {beforeV3, providerNeutral = false} = {}) {
  const migrate = path => exec(readFileSync(path, "utf8"));
  await migrate("tests/taxonomy-v2/fixture.sql");
  await exec("alter table public.listings add column landmark text");
  await exec(`create schema vault;
    create table vault.decrypted_secrets(name text,decrypted_secret text);
    create table public.app_system_settings(setting_key text primary key,setting_value text,description text);
    insert into public.app_system_settings(setting_key,setting_value) values('moderation_automation_enabled','true');`);
  await exec(`
    create table public.car_contract_versions(id uuid primary key,contract_key text not null);
    create table public.vehicle_contract_versions(id uuid primary key,contract_key text not null);
    create table public.car_category_contracts(category_id uuid,version_id uuid,source_path jsonb,fields jsonb);
    create table public.vehicle_category_contracts(category_id uuid,version_id uuid,source_path jsonb,fields jsonb);
  `);
  for (const path of [
    base+"posting-v2/supabase/migrations/20261025131116_posting_v2_mobiles.sql",
    base+"posting-v2/session-recovery/supabase/migrations/20261101234604_posting_v212_session_recovery.sql",
    base+"accessories-v1/foundation/supabase/migrations/20261102164135_accessories_v1.sql",
    base+"tablets-v1/supabase/migrations/20261102165946_posting_v2_tablets.sql",
    base+"wearables-v1/supabase/migrations/20261104120000_posting_v2_wearables.sql",
    base+"taxonomy-v2/supabase/migrations/20261117185218_taxonomy_v2_foundation.sql",
    base+"taxonomy-v2/catalogue/supabase/migrations/20261118092010_taxonomy_v2_catalogue.sql",
    "supabase/migrations/20261010090000_invalidate_resubmission_review_token.sql",
    "supabase/migrations/20261011000038_create_moderation_queue_and_results.sql",
    base+"moderation-azure-v1/20261104113705_azure_moderation_finalizer.sql",
    base+"moderation-switching-v1/20261104223000_moderation_provider_switching.sql",
    base+"wearables-v1/activation/supabase/migrations/20261104230000_activate_wearables_v1.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119092042_ordinary_goods_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119100640_bounded_goods_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119102359_pedal_and_parts_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119103516_property_intake_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119105021_regulated_vehicle_drafts_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119111559_specialist_vehicle_draft_binding_v3.sql",
    base+"unified-publishing-v3/supabase/migrations/20261119114512_v3_require_active_seller_identity.sql",
  ]) {
    if (beforeV3 && path.endsWith('_ordinary_goods_v3.sql')) await beforeV3();
    try { await migrate(path); }
    catch (error) { throw Error(path + ": " + error.message, { cause: error }); }
  }
  if (providerNeutral) {
    await exec("alter table public.app_system_settings add column updated_at timestamptz default clock_timestamp()");
    await migrate(base+"moderation-google-cloud-v1/20261120000000_google_cloud_moderation_v1.sql");
    await migrate(base+"unified-publishing-v3/supabase/migrations/20261122213157_v3_provider_neutral_activation.sql");
  }
}

// Exercise the historical authorization and lifecycle functions against fixture rows.
export async function setupReviewedApprovalFixture(exec) {
  const migrateFunction = async (path, name) => {
    const source = readFileSync(`supabase/migrations/${path}.sql`, "utf8");
    const start = source.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
    const end = source.indexOf("$$;", start);
    if (start < 0 || end < 0) throw new Error(`Fixture function missing: ${name}`);
    await exec(source.slice(start, end + 3));
  };
  await exec(`
    create type public.account_status_enum as enum ('active','suspended');
    create table public.staff_roles (user_id uuid primary key references auth.users, role public.staff_role_enum);
    create table public.user_accounts (
      user_id uuid primary key references auth.users, account_status public.account_status_enum,
      terms_version text, privacy_policy_version text, acceptable_use_version text,
      minimum_age_confirmed int, age_confirmed_at timestamptz
    );
    create table public.policy_acceptance_records (like public.user_accounts);
    create or replace function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('role',current_setting('role',true),'aal',current_setting('request.fixture_aal',true))
    $$;
    create table public.fixture_audit (action text, target uuid, details jsonb);
    create or replace function app_security.log_audit_event(text,text,uuid,jsonb)
      returns void language sql as $$insert into public.fixture_audit values ($1,$3,$4)$$;
    alter table public.listings add column sold_at timestamptz;
  `);
  await migrateFunction("20260914000002_create_staff_and_security", "app_security.is_active_staff_aal2");
  await migrateFunction("20260918000021_policy_reacceptance_records", "app_security.has_current_policy_acceptance");
  await migrateFunction("20260914000008_create_listing_rpcs", "app_security.impl_seller_transition_listing");
  await migrateFunction("20260914000008_create_listing_rpcs", "public.seller_transition_listing");
  await migrateFunction("20260914000005_create_listings", "public.handle_listing_before_update");
  await exec(`
    grant execute on function app_security.impl_seller_transition_listing(uuid,text) to authenticated;
    revoke all on function public.seller_transition_listing(uuid,text) from public;
    grant execute on function public.seller_transition_listing(uuid,text) to authenticated;
    create trigger trg_listings_before_update before update on public.listings
      for each row execute function public.handle_listing_before_update();
  `);
}
