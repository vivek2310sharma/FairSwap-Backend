#!/usr/bin/env bash
# Dedicated native Linux fixture; private Unix socket, no hosted URL or credentials.
set -euo pipefail
# --pg-bin <absolute bin dir> reuses the job's already installed checksum-pinned PG17 and Supabase CLI.
[[ $(uname -s) == Linux && ( $# == 0 || ( $# == 1 && $1 == --prebuilt ) || ( $# == 2 && $1 == --pg-bin && $2 == /* ) ) ]]
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
classify(){ node scripts/release/protected-inbox-plan.mjs classify "$1"; }
task_tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/chat-inbox-native.XXXXXXXX")
chmod 700 "$task_tmp"
pg_bin="$task_tmp/install/bin"
prebuilt=false
if [[ ${1:-} == --pg-bin ]]; then
  pg_bin=$2
elif [[ ${1:-} == --prebuilt ]] || (
  [[ $(uname -m) == x86_64 && -r /etc/os-release ]] &&
  . /etc/os-release && [[ $ID == ubuntu && $VERSION_ID == 24.04 ]]
); then
  prebuilt=true
  pg_bin="$task_tmp/pg17/install/bin"
fi
cleanup() {
  if [[ -f "$task_tmp/data/postmaster.pid" ]]; then
    "$pg_bin/pg_ctl" -D "$task_tmp/data" -m immediate stop >/dev/null || return
  fi
  if [[ ${socket_dir:-} == /tmp/chat-pg.* ]]; then rm -rf -- "$socket_dir"; fi
  if [[ $task_tmp == */chat-inbox-native.* ]]; then rm -rf -- "$task_tmp"; fi
}
trap cleanup EXIT
if "$prebuilt"; then
  bash scripts/ci/install-prebuilt-pg17.sh "$task_tmp/pg17"
elif [[ ${1:-} != --pg-bin ]]; then
  echo 'FAIL: use the checksum-pinned Ubuntu PG17 binaries or pass --pg-bin' >&2
  exit 1
fi
pg_version=$("$pg_bin/postgres" --version)
[[ $pg_version =~ ^postgres\ \(PostgreSQL\)\ 17\.6($|[[:space:]]) ]]
if ! "$pg_bin/initdb" -D "$task_tmp/data" -U inbox_fixture_admin --auth-local=trust --auth-host=trust >"$task_tmp/init.log" 2>&1; then
  echo 'FAIL: native PG17 initdb did not initialize the disposable cluster' >&2
  tail -n 15 "$task_tmp/init.log" >&2
  exit 1
fi
# The CLI requires TCP. Ask the kernel for an available loopback port and
# keep the Unix socket directory short and private.
socket_dir=$(mktemp -d /tmp/chat-pg.XXXXXXXX)
task_port=$(node --input-type=module -e '
import {createServer} from "node:net";
const server = createServer();
server.listen(0, "127.0.0.1", () => {
  console.log(server.address().port);
  server.close();
});')
if ! "$pg_bin/pg_ctl" -D "$task_tmp/data" -l "$task_tmp/server.log" -o "-k $socket_dir -p $task_port -c listen_addresses=127.0.0.1" -w start >/dev/null; then
  echo 'FAIL: native PG17 did not become ready on the disposable loopback listener' >&2
  tail -n 15 "$task_tmp/server.log" >&2
  exit 1
fi
[[ $("$pg_bin/psql" -XAt -h "$socket_dir" -p "$task_port" -U inbox_fixture_admin -d postgres -c 'show server_version_num') == 170006 ]]
if ! node scripts/ci/prepare-chat-inbox-cli-fixture.mjs "$task_tmp" seed >"$task_tmp/seed-plan.log" 2>&1; then echo "FAIL fixture preparation: $(classify "$task_tmp/seed-plan.log")";exit 1;fi
"$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U inbox_fixture_admin -d postgres -v ON_ERROR_STOP=1 -f "$task_tmp/prepare.sql" >"$task_tmp/prepare.log" 2>&1
if [[ ${1:-} == --pg-bin ]]; then
  # The caller already ran the pinned installer; never install a second copy.
  task_cli=$(dirname -- "$(command -v supabase)")
else
  if ! bash scripts/release/install-inbox-cli.sh >"$task_tmp/install-cli.log" 2>&1; then echo 'FAIL pinned CLI installation';exit 1;fi
  task_cli=$(tail -n1 "$GITHUB_PATH")
fi
task_connection="postgresql://postgres@127.0.0.1:$task_port/postgres?sslmode=disable"
# Use a minimal explicit CLI environment: never inherit hosted connection credentials.
cli(){ env -i PATH="$PATH" HOME="$HOME" NO_COLOR=1 "$task_cli/supabase" "$@"; }
if ! cli migration up --include-all --db-url "$task_connection" --workdir "$task_tmp/seed" >"$task_tmp/seed-cli.log" 2>&1; then echo "FAIL CLI fixture seed: $(classify "$task_tmp/seed-cli.log")";exit 1;fi
# Capture metadata from genuinely CLI-applied fixtures; never invent ledger rows/files.
if ! "$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U postgres -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -c "select jsonb_agg(jsonb_build_object('version',version,'name',name,'statementsSha256',encode(sha256(convert_to(coalesce(to_jsonb(statements)::text,'null'),'UTF8')),'hex')) order by version) from supabase_migrations.schema_migrations" >"$task_tmp/history.json" 2>"$task_tmp/history.log"; then echo "FAIL CLI ledger capture: $(classify "$task_tmp/history.log")";exit 1;fi
if ! cli migration fetch --db-url "$task_connection" --workdir "$task_tmp" >"$task_tmp/fetch-cli.log" 2>&1; then echo "FAIL CLI history fetch: $(classify "$task_tmp/fetch-cli.log")";exit 1;fi
if ! node scripts/ci/prepare-chat-inbox-cli-fixture.mjs "$task_tmp" plan >"$task_tmp/plan.log" 2>&1; then echo "FAIL fixture history planning: $(classify "$task_tmp/plan.log")";exit 1;fi
if ! "$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U postgres -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -f "$task_tmp/preflight.sql" >"$task_tmp/preflight.log" 2>&1; then echo "FAIL native preflight: $(classify "$task_tmp/preflight.log")";exit 1;fi
task_migration="$task_tmp/supabase/migrations/20261025204922_chat_v2_inbox_and_safety.sql"
printf '\ndo $$begin raise exception '\''CHAT_FIXTURE_ROLLBACK'\'';end$$;\n' >> "$task_migration"
if cli migration up --include-all --db-url "$task_connection" --workdir "$task_tmp" >"$task_tmp/negative-cli.log" 2>&1; then echo 'FAIL CLI accepted intentionally failed migration';exit 1;fi
task_negative_class=$(classify "$task_tmp/negative-cli.log")
node scripts/release/protected-inbox-plan.mjs diagnose "$task_tmp/negative-cli.log"
if [[ $task_negative_class != EXPECTED_SQL_ROLLBACK ]]; then echo "FAIL negative CLI did not reach rollback sentinel: $task_negative_class";exit 1;fi
if ! task_rollback=$("$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U postgres -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -f "$task_tmp/rollback-check.sql" 2>"$task_tmp/rollback-check.log"); then echo "FAIL rollback check: $(classify "$task_tmp/rollback-check.log")";exit 1;fi
if [[ $task_rollback != t ]]; then echo 'FAIL schema/history atomicity check';exit 1;fi
echo 'PASS negative migration rollback: all foundation objects absent; exact seed history and data retained'
cp -- "$task_tmp/approved.sql" "$task_migration"
if ! cli migration up --include-all --db-url "$task_connection" --workdir "$task_tmp" >"$task_tmp/cli.log" 2>&1; then echo "FAIL supported CLI history contract: $(classify "$task_tmp/cli.log")";exit 1;fi
if ! "$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U postgres -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -f "$task_tmp/postflight.sql" >"$task_tmp/post.log" 2>&1; then echo "FAIL CLI history postflight: $(classify "$task_tmp/post.log")";exit 1;fi
echo 'PASS positive CLI migration and exact-history postflight; five flags off'
if ! "$pg_bin/psql" -XAtq -h "$socket_dir" -p "$task_port" -U postgres -d postgres -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -f "$task_tmp/security.sql" >"$task_tmp/result.log" 2>&1; then echo "FAIL native inbox PG17 security fixture: $(classify "$task_tmp/result.log")";node scripts/release/protected-inbox-plan.mjs diagnose "$task_tmp/result.log";exit 1;fi
grep '^PASS native inbox security and migration contract$' "$task_tmp/result.log"
echo 'PASS supported Supabase migration up history contract'
