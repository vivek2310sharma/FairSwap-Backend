do $$ begin if not exists (select 1 from pg_roles where rolname = 'postgres') then create role postgres; end if; end $$;
create role anon;
create role authenticated;
create role service_role;
create schema app_security;
grant usage on schema app_security to authenticated, service_role;

create function app_security.is_active_staff_aal2(role text)
returns boolean language sql as $$
  select role = 'administrator' and current_setting('test.staff_aal', true) = 'aal2'
$$;
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(), actor_id uuid, action text, target_entity text,
  target_id uuid, details jsonb, created_at timestamptz default clock_timestamp()
);
create function app_security.log_audit_event(text, text, uuid, jsonb)
returns void language sql as $$
  insert into public.audit_logs(action, target_entity, target_id, details) values ($1, $2, $3, $4)
$$;

-- Only upstream relations are stubbed. Both outbox tables, their triggers,
-- constraints, RLS, and lease RPCs come from their unmodified migrations.
create schema auth;
create table auth.users (id uuid primary key, email_confirmed_at timestamptz);
create table public.listings (id uuid primary key, seller_id uuid, title text, slug text);
create table public.listing_status_transitions (id uuid primary key, listing_id uuid, to_status text);
