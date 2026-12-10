begin;
select plan(15);

create temp table review_email_users as
select label, gen_random_uuid() as id
from (values ('seller'), ('admin'), ('moderator'), ('support'), ('suspended')) u(label);

insert into auth.users (id, email, created_at, updated_at, raw_user_meta_data)
select id, id::text || '@example.invalid', clock_timestamp(), clock_timestamp(),
  '{"display_name":"Review email fixture","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'
from review_email_users;
insert into public.staff_roles (user_id, role)
select id, case label when 'support' then 'support_agent'
  when 'moderator' then 'moderator' else 'administrator' end::public.staff_role_enum
from review_email_users;
update public.user_accounts set account_status = 'suspended'
where user_id = (select id from review_email_users where label = 'suspended');
insert into public.policy_acceptance_records
  (user_id, terms_version, privacy_policy_version, acceptable_use_version, minimum_age_confirmed)
select id, '2026-09-18', '2026-09-18', '2026-09-18', 18
from review_email_users where label = 'seller';

insert into public.cities (name, state, slug)
values ('Review email city', 'Fixture state', 'review-email-fixture');
insert into public.categories (name, slug, is_active, macro_category, new_listing_enabled)
values ('Review email category', 'review-email-fixture', true, 'goods', true);

create temp table review_email_cases as
select label, gen_random_uuid() as listing_id
from (values ('auto'), ('routed'), ('retry'), ('expired'), ('rejected')) c(label);

insert into public.listings (id, seller_id, category_id, city_id, title, description)
select c.listing_id, u.id, cat.id, city.id, 'Review email ' || c.label, 'Synthetic listing'
from review_email_cases c
cross join review_email_users u
cross join public.categories cat
cross join public.cities city
where u.label = 'seller' and cat.slug = 'review-email-fixture' and city.slug = 'review-email-fixture';

insert into public.listing_media (listing_id, uploader_id, original_filename, content_type, file_size_bytes)
select c.listing_id, u.id, 'fixture.jpg', 'image/jpeg', 100
from review_email_cases c cross join review_email_users u
where c.label = 'auto' and u.label = 'seller';
update public.listing_media m
set processing_status = 'ready', original_storage_path = 'fixture/' || m.id || '.jpg'
from review_email_cases c where c.label = 'auto' and c.listing_id = m.listing_id;

update public.listings set status = 'pending_review'
where id in (select listing_id from review_email_cases);

create function pg_temp.email_count(p_case text, p_event public.email_outbox_event_type)
returns bigint language sql as $$
  select count(*) from public.email_outbox o
  join review_email_cases c using (listing_id)
  where (p_case is null or c.label = p_case) and o.event_type = p_event;
$$;

create function pg_temp.claim_review(p_case text)
returns uuid language sql as $$
  select request_id from public.claim_moderation_batch(1, 120, (
    select r.id from public.listing_moderation_requests r
    join review_email_cases c using (listing_id)
    where c.label = p_case
  ));
$$;

create function pg_temp.finish_review(p_case text, p_outcome text)
returns jsonb language sql as $$
  select public.impl_finalize_moderation_result(
    r.id, r.claim_token, p_outcome, 'prototype_v0.1.1', 'title_description',
    array['rule_prohibited_item_wording', 'rule_shortened_link', 'rule_payment_before_viewing'],
    array[]::text[], '[]', '[]')
  from public.listing_moderation_requests r join review_email_cases c using (listing_id)
  where c.label = p_case;
$$;

select is(pg_temp.email_count(null, 'listing_submitted_for_review'), 0::bigint,
  'Entering pending review does not notify staff');
select pg_temp.claim_review('auto');
select is(pg_temp.email_count('auto', 'listing_submitted_for_review'), 0::bigint,
  'A claimed request does not notify staff');
update public.app_system_settings set setting_value = 'true'
where setting_key = 'moderation_automation_enabled';
select is(pg_temp.finish_review('auto', 'no_review_flags')->>'decision', 'auto_approved',
  'Clean eligible listing was auto-approved');
select is(pg_temp.email_count('auto', 'listing_submitted_for_review'), 0::bigint,
  'Auto-approval does not notify staff');
select is(pg_temp.email_count('auto', 'listing_approved'), 1::bigint,
  'Seller still gets the approval email');

select pg_temp.claim_review('routed');
select is(pg_temp.finish_review('routed', 'needs_review')->>'decision', 'routed_to_admin',
  'Flagged listing is routed to staff');
select results_eq(
  $$select u.label from public.email_outbox o join review_email_users u on u.id = o.recipient_user_id
    join review_email_cases c using (listing_id) where c.label = 'routed'
      and o.event_type = 'listing_submitted_for_review' order by u.label$$,
  $$values ('admin'::text), ('moderator'::text)$$,
  'Only active administrators and moderators other than the seller are notified');
select pg_temp.finish_review('routed', 'needs_review');
-- Replay terminal evidence to exercise the outbox key independently of lease validation.
insert into public.listing_moderation_results
  (request_id, listing_id, listing_revision, generation_id, outcome, ruleset_version, scope, decision)
select r.request_id, r.listing_id, r.listing_revision, r.generation_id, r.outcome, r.ruleset_version, r.scope, r.decision
from public.listing_moderation_results r join review_email_cases c using (listing_id)
where c.label = 'routed';
select is(pg_temp.email_count('routed', 'listing_submitted_for_review'), 2::bigint,
  'Repeated finalization and replayed evidence do not duplicate email');

select pg_temp.claim_review('retry');
select is(pg_temp.finish_review('retry', 'checks_incomplete')->>'decision', 'awaiting_retry',
  'Incomplete checks are retried while attempts remain');
select is(pg_temp.email_count('retry', 'listing_submitted_for_review'), 0::bigint,
  'A retryable incomplete check does not notify staff');
update public.listing_moderation_requests r
set next_attempt_at = clock_timestamp(), attempt_count = max_attempts - 1
from review_email_cases c where c.label = 'retry' and r.listing_id = c.listing_id;
select pg_temp.claim_review('retry');
select is(pg_temp.finish_review('retry', 'checks_incomplete')->>'decision', 'escalated_to_admin',
  'Final incomplete attempt is escalated');
select is(pg_temp.email_count('retry', 'listing_submitted_for_review'), 2::bigint,
  'Final incomplete attempt notifies both eligible recipients');

select pg_temp.claim_review('expired');
update public.listing_moderation_requests r
set claim_expires_at = clock_timestamp() - interval '1 minute', attempt_count = max_attempts
from review_email_cases c where c.label = 'expired' and r.listing_id = c.listing_id;
select pg_temp.claim_review('expired');
select pg_temp.claim_review('expired');
select is(pg_temp.email_count('expired', 'listing_submitted_for_review'), 2::bigint,
  'Expired terminal lease notifies both recipients once');

update public.listings set status = 'rejected', rejection_reason = 'Fixture rejection'
where id = (select listing_id from review_email_cases where label = 'rejected');
select is(pg_temp.email_count('rejected', 'listing_rejected'), 1::bigint,
  'Seller still gets the rejection email');
select ok(
  not has_function_privilege('anon', 'app_security.trg_fn_enqueue_listing_review_outcome_email()', 'EXECUTE')
    and not has_function_privilege('authenticated', 'app_security.trg_fn_enqueue_listing_review_outcome_email()', 'EXECUTE'),
  'Clients cannot execute the staff email trigger function');
select * from finish();
rollback;
