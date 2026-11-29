begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Hold the table lock across catalog verification and the non-concurrent drop.
lock table public.support_tickets in access exclusive mode;

do $$
declare
  redundant oid := 'public.idx_support_tickets_user'::regclass;
  retained oid := 'public.idx_support_tickets_quota'::regclass;
begin
  if not exists (
    select 1
    from pg_catalog.pg_index u
    join pg_catalog.pg_index q using (indrelid)
    where u.indexrelid = redundant and q.indexrelid = retained
      and u.indrelid = 'public.support_tickets'::regclass
      and u.indisvalid and u.indisready and u.indislive
      and q.indisvalid and q.indisready and q.indislive
      and not (u.indisunique or u.indisprimary or u.indisexclusion
               or u.indisreplident or u.indisclustered)
      and pg_catalog.substr(pg_catalog.pg_get_indexdef(redundant),
                            pg_catalog.strpos(pg_catalog.pg_get_indexdef(redundant), ' ON '))
          = pg_catalog.substr(pg_catalog.pg_get_indexdef(retained),
                              pg_catalog.strpos(pg_catalog.pg_get_indexdef(retained), ' ON '))
  ) or exists (
    select 1
    from pg_catalog.pg_depend
    where refclassid = 'pg_catalog.pg_class'::regclass
      and refobjid = redundant
  ) then
    raise exception 'Support ticket indexes differ or the redundant index has dependents';
  end if;
end;
$$;

drop index public.idx_support_tickets_user restrict;

-- Preserve the function body, ownership, grants and trigger binding.
alter function public.generate_postal_source_record_key() set search_path = '';

-- The existing pending/retry index covers due work. Keep stale-lease lookups
-- bounded by the small set of claimed requests as the queue history grows.
create index idx_moderation_requests_claim_expiry
  on public.listing_moderation_requests (claim_expires_at)
  where status = 'claimed';

-- Keep the existing schedule, role and environment-specific retry function.
-- The scheduled job only dispatches when work can be claimed or a lease has expired.
do $$
declare
  retry_job cron.job%rowtype;
begin
  select * into strict retry_job
  from cron.job
  where jobname = 'process-moderation-queue-retries';

  if retry_job.command <> 'SELECT app_security.invoke_moderation_retry_batch();' then
    raise exception 'Unexpected moderation retry job command';
  end if;

  perform cron.alter_job(retry_job.jobid, command := $job$
SELECT app_security.invoke_moderation_retry_batch()
WHERE EXISTS (
  SELECT 1 FROM public.listing_moderation_requests
  WHERE status IN ('pending', 'retry') AND next_attempt_at <= pg_catalog.statement_timestamp()
) OR EXISTS (
  SELECT 1 FROM public.listing_moderation_requests
  WHERE status = 'claimed' AND claim_expires_at < pg_catalog.statement_timestamp()
);
$job$);
end;
$$;

commit;
