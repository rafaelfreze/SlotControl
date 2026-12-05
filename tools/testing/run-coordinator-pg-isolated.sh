#!/usr/bin/env bash
set -euo pipefail
# Called only by the disposable systemd sandbox; never source a production env.
test "${COINOPS_V7_ISOLATED_PG:-}" = 'coinops-v7-pg-20261205'
root=/usr/local/lib/coinops-v7-pg-20261205
test "${RUNTIME_DIRECTORY:-}" = /run/coinops-v7-pg-20261205
export LD_LIBRARY_PATH="$root/root/usr/lib/x86_64-linux-gnu"
pgbin="$root/root/usr/lib/postgresql/16/bin"
data="$RUNTIME_DIRECTORY/data"
mkdir -m 700 "$data"
"$pgbin/initdb" -D "$data" -U coinops_fixture --auth=trust --no-locale -E UTF8 -L "$root/root/usr/share/postgresql/16" >/dev/null
started=false
finish() { if $started; then "$pgbin/pg_ctl" -D "$data" -m fast -w stop >/dev/null; fi; }
trap finish EXIT
"$pgbin/pg_ctl" -D "$data" -l "$RUNTIME_DIRECTORY/postgres.log" -o "-p 55479 -h 127.0.0.1 -k $RUNTIME_DIRECTORY -c shared_buffers=16MB -c max_connections=12 -c work_mem=1MB -c fsync=on" -w start >/dev/null
started=true
"$pgbin/createdb" -h 127.0.0.1 -p 55479 -U coinops_fixture coinops_coordinator_fixture_v7
export COINOPS_COORDINATOR_TEST_PSQL="$pgbin/psql" COINOPS_COORDINATOR_TEST_PGPORT=55479
export COINOPS_COORDINATOR_TEST_PGDATABASE=coinops_coordinator_fixture_v7 COINOPS_COORDINATOR_TEST_PGUSER=coinops_fixture
cd "$root"
case "${COINOPS_V7_PG_SUITE:-concurrency}" in
  concurrency) suite=coordinator-authority-concurrency.test.mjs ;;
  distributed) suite=coordinator-distributed-pg.test.mjs ;;
  *) exit 2 ;;
esac
"$root/node" --test "tools/testing/$suite"
