create function public.fixture_claim_gateway_job(queue text, job uuid default gen_random_uuid())
returns uuid language plpgsql as $$
declare
  recipient uuid := gen_random_uuid();
  listing uuid := gen_random_uuid();
  transition uuid := gen_random_uuid();
  lease constant uuid := '95797af6-dead-4d85-8f3b-16ab19b0c21b';
begin
  insert into auth.users(id) values (recipient);
  if queue = 'security' then
    insert into public.security_email_outbox(id, event_type, recipient_user_id)
      values (job, 'account_security_digilocker', recipient);
    return (select id from public.claim_security_email_outbox_job_by_id(job, lease));
  end if;
  insert into public.listings(id) values (listing);
  insert into public.listing_status_transitions(id, listing_id) values (transition, listing);
  insert into public.email_outbox(id, event_type, recipient_user_id, listing_id, transition_id)
    values (job, 'listing_approved', recipient, listing, transition);
  return (select id from public.claim_email_outbox_job_by_id(job, lease));
end
$$;
