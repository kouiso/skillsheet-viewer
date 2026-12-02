#!/usr/bin/env bash
# 新規ローカルcluster専用。実効権限の読取reportが、正常時と権限漏れ時を区別することを検証する。
set -euo pipefail
umask 077
pg_major="$(initdb --version | sed -E 's/.* ([0-9]+)\..*/\1/')"
if (( pg_major < 16 )); then printf 'PostgreSQL 16以上のbinをPATHへ指定してください。\n' >&2; exit 1; fi
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
run_dir="$(mktemp -d /tmp/skillsheet-runtime-report.XXXXXX)"
for pg_variable in ${!PG@}; do unset "$pg_variable"; done
unset DATABASE_URL
cleanup() {
  if [[ -f "$run_dir/data/postmaster.pid" ]]; then
    pg_ctl -D "$run_dir/data" -m fast -w stop >>"$run_dir/server.log" 2>&1
  fi
}
finish() {
  result=$?
  cleanup || result=1
  if (( result != 0 )); then printf '検証失敗。私有ログ: %s\n' "$run_dir" >&2; fi
  exit "$result"
}
trap finish EXIT
initdb -D "$run_dir/data" -U boundary_admin --auth=trust --no-locale -E UTF8 >"$run_dir/init.log" 2>&1
pg_ctl -D "$run_dir/data" -l "$run_dir/server.log" -o "-c listen_addresses='' -k '$run_dir' -p 55452" -w start >/dev/null
psql_args=(-X -q -v ON_ERROR_STOP=1 -h "$run_dir" -p 55452 -U boundary_admin -d postgres)
for migration in "$repo_dir"/drizzle/migration/*.sql; do
  psql "${psql_args[@]}" -f "$migration" >>"$run_dir/migrations.log" 2>&1
done
for stage in install-skillsheet-read-boundary install-skillsheet-write-boundary install-document-history; do
  psql "${psql_args[@]}" -f "$repo_dir/script/sql/$stage.sql" >"$run_dir/$stage.log" 2>&1
done
psql "${psql_args[@]}" -v installer_file="$repo_dir/script/sql/install-runtime-role.sql" \
  >"$run_dir/install-runtime.log" 2>&1 <<'SQL'
\set runtime_role skillsheet_runtime
\set runtime_password synthetic-runtime-report-only
\set owner_id runtime-report-owner
\i :installer_file
SQL

assert_report() {
  local expected="$1" label="$2" output="$3"
  psql "${psql_args[@]}" -At -v runtime_role=skillsheet_runtime \
    -f "$repo_dir/script/sql/read-runtime-permission-report.sql" >"$output"
  node - "$output" "$expected" "$label" <<'NODE'
const { readFileSync } = require('node:fs');
const [reportPath, expected, label] = process.argv.slice(2);
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const shouldPass = expected === 'pass';
if (report.ok !== shouldPass) {
  const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
  console.error(`${label}: expected ok=${shouldPass}, actual ok=${report.ok}, failed=${failed.join(',')}`);
  process.exit(1);
}
if (!Array.isArray(report.relations) || !Array.isArray(report.functions)) {
  console.error(`${label}: report shape is incomplete`);
  process.exit(1);
}
NODE
}

assert_report pass 'provisioned runtime' "$run_dir/report-pass.json"

psql "${psql_args[@]}" -c 'GRANT SELECT ON public.skill_sheets TO skillsheet_runtime' >"$run_dir/leak-table.log" 2>&1
assert_report fail 'direct table leak' "$run_dir/report-table-leak.json"
psql "${psql_args[@]}" -c 'REVOKE SELECT ON public.skill_sheets FROM skillsheet_runtime' >"$run_dir/leak-table-revert.log" 2>&1

psql "${psql_args[@]}" -c 'GRANT EXECUTE ON FUNCTION skillsheet_private.checked_blocks(jsonb) TO skillsheet_runtime' >"$run_dir/leak-function.log" 2>&1
assert_report fail 'internal function leak' "$run_dir/report-function-leak.json"
psql "${psql_args[@]}" -c 'REVOKE EXECUTE ON FUNCTION skillsheet_private.checked_blocks(jsonb) FROM skillsheet_runtime' >"$run_dir/leak-function-revert.log" 2>&1

psql "${psql_args[@]}" -c 'ALTER ROLE skillsheet_runtime CREATEDB' >"$run_dir/leak-attribute.log" 2>&1
assert_report fail 'role attribute leak' "$run_dir/report-attribute-leak.json"
psql "${psql_args[@]}" -c 'ALTER ROLE skillsheet_runtime NOCREATEDB' >"$run_dir/leak-attribute-revert.log" 2>&1

psql "${psql_args[@]}" >"$run_dir/leak-membership.log" 2>&1 <<'SQL'
CREATE ROLE runtime_report_guest LOGIN;
GRANT skillsheet_runtime TO runtime_report_guest WITH SET TRUE;
SQL
assert_report fail 'runtime membership leak' "$run_dir/report-membership-leak.json"
psql "${psql_args[@]}" >"$run_dir/leak-membership-revert.log" 2>&1 <<'SQL'
REVOKE skillsheet_runtime FROM runtime_report_guest;
DROP ROLE runtime_report_guest;
SQL

psql "${psql_args[@]}" >"$run_dir/leak-public-definer.log" 2>&1 <<'SQL'
CREATE FUNCTION public.runtime_report_definer_leak() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN END $$;
REVOKE EXECUTE ON FUNCTION public.runtime_report_definer_leak() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.runtime_report_definer_leak() TO skillsheet_runtime;
SQL
assert_report fail 'public security definer leak' "$run_dir/report-public-definer-leak.json"
psql "${psql_args[@]}" -c 'DROP FUNCTION public.runtime_report_definer_leak()' >"$run_dir/leak-public-definer-revert.log" 2>&1

assert_report pass 'reverted runtime' "$run_dir/report-reverted-pass.json"
printf 'runtime実効権限reportの正常・table/function/attribute/membership/public definer漏れ検知: PASS\n'
