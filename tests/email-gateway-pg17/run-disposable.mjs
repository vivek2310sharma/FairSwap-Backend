// Run against a fresh PostgreSQL 17 cluster listening on a local Unix socket.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const [socket, port] = process.argv.slice(2);
assert(socket && isAbsolute(socket) && /^\d{4,5}$/.test(port ?? "") &&
  existsSync(join(socket, `.s.PGSQL.${port}`)), "Provide the disposable cluster's Unix socket directory and port");

function sql(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.GATEWAY_TEST_PSQL ?? "psql", [
      "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1",
      "-h", socket, "-p", port, "-d", "postgres",
    ], {
      env: { PATH: process.env.PATH, LC_ALL: "C" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(errors)));
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}
const safe = await sql(`
  select current_setting('server_version_num')::integer / 10000 = 17
    and not exists (select 1 from pg_tables where schemaname not in ('pg_catalog', 'information_schema'))
    and not exists (select 1 from pg_roles where rolname in ('anon', 'authenticated', 'service_role'))
    and inet_server_addr() is null;
`);
assert.equal(safe, "t", "Tests require a fresh local PostgreSQL 17 cluster");

const files = [
  "./fixture.sql",
  "../../supabase/migrations/20260926000022_listing_email_notifications.sql",
  "../../supabase/forward-migrations/account-security-email/20261122213000_account_security_digilocker_email_outbox.sql",
  "./fixture-jobs.sql",
  "../../supabase/forward-migrations/communication-gateway-v1/20261130130000_communication_gateway_v1.sql",
  "../../supabase/forward-migrations/communication-gateway-v2/20261130150000_communication_gateway_v2.sql",
  "./assertions.sql",
];
await sql(files.map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n"));
console.log("PASS: database gateway assertions");

const ids = ["7505908c-882f-465a-92de-4f45c656d5bc", "8a9f13b6-8b41-48b9-9e1f-67d2d7d34c20"];
const seedIds = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];
await sql(`
  select public.fixture_claim_gateway_job('listing', '${ids[0]}');
  select public.fixture_claim_gateway_job('security', '${ids[1]}');
  ${seedIds.map((seed) => `
    insert into public.email_delivery_attempts (id, queue, job_id, lock_token, provider, recipient_hash, status)
    values ('${seed}', 'listing', '${seed}', '${seed}', 'mailtrap', repeat('d', 64), 'accepted');
    insert into public.email_provider_usage (attempt_id, provider, reserved_at)
    values ('${seed}', 'mailtrap', clock_timestamp());
  `).join("\n")}
`);
const results = await Promise.all(ids.map((id, index) => sql(`
  begin;
  set local role service_role;
  select public.reserve_email_gateway_attempt(
    '${index === 0 ? "listing" : "security"}', '${id}', '95797af6-dead-4d85-8f3b-16ab19b0c21b', array['mailtrap'], repeat('c', 64)
  )->>'status';
  select pg_sleep(0.5);
  commit;
`)));
assert.deepEqual(results.sort(), ["deferred", "reserved"]);
assert.equal(await sql("select count(*) from public.email_provider_usage where charged"), "4");
console.log("PASS: concurrent reservations share one rate-limit slot");
