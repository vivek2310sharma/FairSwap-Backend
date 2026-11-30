#!/usr/bin/env bash
# HDR-03 role, RLS, count and signal assertions on disposable native PG17 (replaces the Docker service).
set -euo pipefail
[[ $# == 1 && $1 == /* ]] || { echo "Usage: $0 <absolute-pg17-bin-dir>" >&2; exit 2; }
pg_bin=$1
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$root"
[[ "$("$pg_bin/postgres" --version)" == 'postgres (PostgreSQL) 17.'* ]]
workdir="$(mktemp -d /tmp/fairswap-hdr03-pg17-XXXXXX)"
socketdir="$workdir/socket"
mkdir -m 700 "$socketdir"
datadir="$workdir/data"
started=false
cleanup() {
  if "$started"; then "$pg_bin/pg_ctl" -D "$datadir" -m fast -w stop >/dev/null 2>&1 || true; fi
  [[ "$workdir" == */fairswap-hdr03-pg17-* ]] && rm -rf -- "$workdir"
}
trap cleanup EXIT
# Private Unix socket: no TCP port allocation race or network listener.
port=5432
"$pg_bin/initdb" -D "$datadir" -U postgres --auth=trust --encoding=UTF8 --locale=C > "$workdir/initdb.log" 2>&1
if ! "$pg_bin/pg_ctl" -D "$datadir" -l "$workdir/postgres.log" -o "-h '' -p $port -k $socketdir -c unix_socket_permissions=0700" -w start; then
  # The cluster is disposable and uses no hosted credentials.
  tail -n 40 "$workdir/postgres.log" >&2 || true
  exit 1
fi
started=true
"$pg_bin/createdb" -h "$socketdir" -p "$port" -U postgres hdr03_disposable
node tests/hdr-03/run-disposable.mjs --emit-sql > "$workdir/hdr03-disposable.sql"
"$pg_bin/psql" -X -h "$socketdir" -p "$port" -U postgres -d hdr03_disposable -v ON_ERROR_STOP=1 -f "$workdir/hdr03-disposable.sql"
