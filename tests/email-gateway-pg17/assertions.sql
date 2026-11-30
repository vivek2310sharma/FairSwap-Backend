begin;

set local role service_role;
do $$
begin
  if public.email_gateway_activated(false, null, '{}') is distinct from false then
    raise exception 'Legacy gateway marker should be unset';
  end if;
  begin
    perform public.email_gateway_activated(true, 'test', '{}');
    raise sqlstate 'ZX001' using message = 'Empty provider selection activated the gateway';
  exception when raise_exception then null;
  end;
  begin
    perform public.email_gateway_activated(true, 'production', array['mailtrap']);
    raise sqlstate 'ZX001' using message = 'Production activated with Test quotas';
  exception when raise_exception then null;
  end;
  begin
    perform public.email_gateway_activated(true, 'test', array['loops']);
    raise sqlstate 'ZX001' using message = 'Disabled Loops activated the gateway';
  exception when raise_exception then null;
  end;
  if public.email_gateway_activated(false, null, '{}') is distinct from false
    or public.email_gateway_activated(true, 'test', array['mailtrap']) is distinct from true
    or public.email_gateway_activated(false, null, '{}') is distinct from true then
    raise exception 'Gateway activation did not persist';
  end if;
end
$$;

set local role anon;
do $$
begin
  begin
    perform public.staff_email_gateway('providers');
    raise exception 'Anonymous staff RPC was authorized';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.email_gateway_aggregate();
    raise exception 'Anonymous aggregate was authorized';
  exception when insufficient_privilege then null;
  end;
end
$$;

set local role authenticated;
do $$
begin
  begin
    perform public.staff_email_gateway('providers');
    raise exception 'Staff RPC without AAL2 was authorized';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.reserve_email_gateway_attempt('listing', null, null, null, null);
    raise exception 'Authenticated worker RPC was authorized';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.email_delivery_attempts;
    raise exception 'Direct attempt reads were authorized';
  exception when insufficient_privilege then null;
  end;
end
$$;

set local test.staff_aal = 'aal2';
do $$
begin
  perform public.staff_email_gateway('configure', 'mailtrap', true, 10, 1, 1);
  begin
    perform public.staff_email_gateway('configure', 'mailtrap', true, 10, 21, 501);
    raise exception 'Test ceiling was bypassed';
  exception when check_violation then null;
  end;
  if jsonb_array_length(public.staff_email_gateway('audit')) <> 1 then
    raise exception 'Configuration audit not recorded';
  end if;
end
$$;
reset role;

do $$
declare
  lease constant uuid := '95797af6-dead-4d85-8f3b-16ab19b0c21b';
  recipient constant text := repeat('a', 64);
  distinct_recipient constant text := repeat('b', 64);
  first_job uuid;
  other_job uuid;
  loop_job uuid;
  unresolved_job uuid;
  rejected_job uuid;
  lookup jsonb;
  attempt uuid;
  first_attempt uuid;
  prior timestamp with time zone;
begin
  update public.email_providers set period_budget = 1, enabled = true where provider = 'loops';

  first_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', first_job, lease, array['mailtrap', 'brevo'], recipient);
  if lookup->>'provider' is distinct from 'mailtrap' then raise exception 'Primary not selected'; end if;
  first_attempt := (lookup->>'attempt')::uuid;
  if not public.finish_email_gateway_attempt('listing', first_job, lease, first_attempt, 'accepted', 'id-first', 200, 0) then
    raise exception 'Acceptance not persisted';
  end if;

  other_job := public.fixture_claim_gateway_job('security');
  lookup := public.reserve_email_gateway_attempt('security', other_job, lease, array['mailtrap', 'brevo'], recipient);
  if lookup->>'provider' is distinct from 'brevo' then raise exception 'Daily exhaustion did not fail over'; end if;
  attempt := (lookup->>'attempt')::uuid;
  if not public.finish_email_gateway_attempt('security', other_job, lease, attempt, 'deferred', null, 429, 60) then
    raise exception '429 not persisted';
  end if;
  if (select charged from public.email_provider_usage where attempt_id = attempt) then
    raise exception '429 consumed quota';
  end if;

  update public.email_provider_usage set reserved_at = clock_timestamp() - interval '25 hours' where attempt_id = first_attempt;
  lookup := public.reserve_email_gateway_attempt('security', other_job, lease, array['mailtrap', 'brevo'], recipient);
  if lookup->>'status' is distinct from 'deferred' then raise exception 'Monthly exhaustion or cooldown bypassed'; end if;
  if (select attempt_count from public.security_email_outbox where id = other_job) <> 0 then
    raise exception 'Deferral consumed delivery retry';
  end if;

  update public.email_provider_usage set reserved_at = clock_timestamp() - interval '32 days' where attempt_id = first_attempt;
  unresolved_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', unresolved_job, lease, array['mailtrap', 'brevo'], recipient);
  if lookup->>'provider' is distinct from 'mailtrap' then raise exception 'Primary did not recover'; end if;
  attempt := (lookup->>'attempt')::uuid;

  update public.email_outbox set locked_at = clock_timestamp() - interval '11 minutes' where id = unresolved_job;
  perform public.claim_email_outbox_job_by_id(unresolved_job, lease);
  lookup := public.reserve_email_gateway_attempt('listing', unresolved_job, lease, array['mailtrap', 'brevo'], recipient);
  if lookup->>'status' is distinct from 'ambiguous' then raise exception 'Lost persistence permitted duplicate send'; end if;
  perform public.record_email_gateway_event('mailtrap', attempt, 'id-reconciled', 'delivered');
  if (select status from public.email_delivery_attempts where id = attempt) <> 'delivered'
    or (select status from public.email_outbox where id = unresolved_job) <> 'sent' then
    raise exception 'Correlated callback did not reconcile ambiguity';
  end if;

  perform public.record_email_gateway_event('mailtrap', null, 'id-first', 'bounced');
  select updated_at into prior from public.email_delivery_attempts where id = first_attempt;
  perform public.record_email_gateway_event('mailtrap', null, 'id-first', 'bounced');
  perform public.record_email_gateway_event('mailtrap', null, 'id-first', 'delivered');
  if (select updated_at from public.email_delivery_attempts where id = first_attempt) is distinct from prior then
    raise exception 'Duplicate or stale callback mutated state';
  end if;
  perform public.record_email_gateway_event('mailtrap', null, 'id-first', 'complained');
  if (select reason from public.email_suppressions where recipient_hash = recipient) is distinct from 'complained' then
    raise exception 'Complaint did not update suppression';
  end if;
  first_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', first_job, lease, array['loops'], recipient);
  if lookup->>'status' is distinct from 'suppressed' then raise exception 'Suppression bypassed'; end if;

  loop_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', loop_job, lease, array['loops'], distinct_recipient);
  if lookup->>'provider' is distinct from 'loops' then raise exception 'Loops not selected'; end if;
  attempt := (lookup->>'attempt')::uuid;
  perform public.finish_email_gateway_attempt('listing', loop_job, lease, attempt, 'accepted', null, 200, 0);

  update public.email_provider_usage set reserved_at = clock_timestamp() - interval '719 hours' where attempt_id = attempt;
  loop_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', loop_job, lease, array['loops'], distinct_recipient);
  if lookup->>'status' is distinct from 'deferred' then raise exception 'Rolling quota bypassed'; end if;

  update public.email_provider_usage set reserved_at = clock_timestamp() - interval '721 hours' where attempt_id = attempt;
  rejected_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', rejected_job, lease, array['loops'], distinct_recipient);
  if lookup->>'provider' is distinct from 'loops' then raise exception 'Rolling quota did not reset'; end if;
  perform public.finish_email_gateway_attempt('listing', rejected_job, lease, (lookup->>'attempt')::uuid, 'rejected', null, 422, 0);
  if public.staff_email_gateway('retry', queue => 'listing', job => rejected_job) <> 'true'::jsonb then
    raise exception 'Confirmed safe failure was not requeued';
  end if;
  if public.staff_email_gateway('retry', queue => 'listing', job => unresolved_job) <> 'false'::jsonb then
    raise exception 'Reconciled attempt was requeued';
  end if;
  if public.staff_email_gateway('jobs', queue => 'listing', job => unresolved_job)->0->>'delivery_status' is distinct from 'delivered' then
    raise exception 'Admin did not show reconciled delivery';
  end if;

  update public.email_provider_usage set reserved_at = clock_timestamp() - interval '721 hours'
    where provider = 'loops';
  loop_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', loop_job, lease, array['loops'], distinct_recipient);
  perform public.finish_email_gateway_attempt('listing', loop_job, lease,
    (lookup->>'attempt')::uuid, 'unavailable', null, 401, 0);
  if (select suspended_reason from public.email_providers where provider = 'loops') is distinct from 'unavailable' then
    raise exception 'Credential failure did not suspend provider';
  end if;
  lookup := public.reserve_email_gateway_attempt('listing', loop_job, lease, array['loops'], distinct_recipient);
  if lookup->>'status' is distinct from 'deferred'
    or (select status from public.email_outbox where id = loop_job) <> 'retry' then
    raise exception 'Unavailable provider did not preserve queued mail';
  end if;
  perform public.staff_email_gateway('configure', 'loops', true, 30, 0, 1);
  rejected_job := public.fixture_claim_gateway_job('listing');
  lookup := public.reserve_email_gateway_attempt('listing', rejected_job, lease, array['loops'], distinct_recipient);
  perform public.finish_email_gateway_attempt('listing', rejected_job, lease,
    (lookup->>'attempt')::uuid, 'restricted', null, 403, 0);
  if (select suspended_reason from public.email_providers where provider = 'loops') is distinct from 'restricted'
    or public.staff_email_gateway('retry', queue => 'listing', job => rejected_job) <> 'false'::jsonb then
    raise exception 'Policy refusal was retryable or did not suspend provider';
  end if;
end
$$;

rollback;
