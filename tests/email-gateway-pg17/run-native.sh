#!/usr/bin/env bash
set -euo pipefail
pg_bin="${1:?Provide the PostgreSQL 17 bin directory}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
scratch="$(mktemp -d /tmp/fairswap-mail-pg17.XXXXXXXX)"
trap '"$pg_bin/pg_ctl" -D "$scratch/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$scratch"' EXIT
"$pg_bin/initdb" -D "$scratch/data" --auth=trust --no-locale --encoding=UTF8 >/dev/null
"$pg_bin/pg_ctl" -D "$scratch/data" -l "$scratch/postgres.log" \
  -o "-h '' -k '$scratch' -p 55431" -w start >/dev/null
GATEWAY_TEST_PSQL="$pg_bin/psql" node "$root/tests/email-gateway-pg17/run-disposable.mjs" "$scratch" 55431
