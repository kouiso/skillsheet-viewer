#!/usr/bin/env bash
# 履歴容量監視の読取専用 role の install SQL（#590、script/sql/install-history-monitor-role.sql）を
# 新規ローカル cluster の合成データだけで確かめる。本番・共有DB・DATABASE_URL には接続しない。確かめること:
#   - install は履歴表のある DB では冪等に宣言状態へ収束し、無い DB では理由を付けて止まる。
#   - monitor role は document_versions / deleted_documents だけ SELECT でき、他の表の読取と全ての書込みは拒否される。
#   - monitor role で開く transaction は既定で READ ONLY。
#   - history-size-report.sql が monitor role で通り、collector が偽の Neon API まで通しで観測を書く。
#   - 汚した状態（余分な権限・membership・INHERIT・read_only の除去）から再実行で宣言状態へ戻る。
#   - install が設定した password で scram 認証のログインが通り、誤った password では落ちる。
#   - superuser の管理接続では auto_explain が全件ログ（log_analyze 付き）でも install が通り、password がサーバーログに出ない。
# 使い方: ./script/verify-history-monitor-role.sh   （PostgreSQL 16 以上の bin を PATH に置く。node_modules が要る）
set -euo pipefail
umask 077

# pwd -P で実パスにする。/tmp 等の symlink 経由だと、tsx で動かす script が
# import.meta.url と argv[1] の不一致で main を起動せず、出力なしの exit 0 になる。
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
for pg_variable in ${!PG@}; do unset "$pg_variable"; done
unset DATABASE_URL
export LC_MESSAGES=C PGCLIENTENCODING=UTF8
for binary in initdb pg_ctl psql node jq curl; do
  command -v "$binary" >/dev/null || { printf '%s が PATH に無い\n' "$binary" >&2; exit 1; }
done
pg_major="$(initdb --version | sed -E 's/.* ([0-9]+)(\.[0-9]+)?.*/\1/')"
if (( pg_major < 16 )); then printf 'PostgreSQL 16 以上が必要（今は %s）\n' "$pg_major" >&2; exit 1; fi
tsx="$repo_dir/node_modules/.bin/tsx"
[[ -x "$tsx" ]] || { printf 'node_modules が無い（pnpm install --frozen-lockfile を先に実行する）\n' >&2; exit 1; }

run_dir="$(mktemp -d /tmp/skillsheet-monitor-role.XXXXXX)"
port=55452
fake_api_port=''
cleanup() {
  cleanup_status=0
  if [[ -n "${fake_api_pid:-}" ]] && kill -0 "$fake_api_pid" 2>/dev/null; then
    if ! kill "$fake_api_pid" 2>/dev/null; then cleanup_status=1; fi
    # TERM 自体は非零で返るのが正常なので、終了コードではなく wait 後の実存で確かめる。
    if wait "$fake_api_pid" 2>/dev/null; then :; fi
    if kill -0 "$fake_api_pid" 2>/dev/null; then cleanup_status=1; fi
  fi
  if [[ -f "$run_dir/data/postmaster.pid" ]]; then
    if ! pg_ctl -D "$run_dir/data" -m fast -w stop >>"$run_dir/server-stop.log" 2>&1; then
      cleanup_status=1
    fi
  fi
  # PostgreSQL が止まらなかった時は data を残し、後から process と照合できるようにする。
  if (( cleanup_status == 0 )); then
    if ! rm -rf -- "$run_dir/data"; then cleanup_status=1; fi
  fi
}
finish() {
  local result=$?
  cleanup_status=0
  cleanup
  if (( cleanup_status != 0 && result == 0 )); then result=1; fi
  if (( result != 0 )); then printf '検証失敗。私用ログ: %s\n' "$run_dir" >&2; fi
  exit "$result"
}
trap finish EXIT

initdb -D "$run_dir/data" -U monitor_verify_admin --auth=trust --no-locale -E UTF8 >"$run_dir/init.log" 2>&1
pg_ctl -D "$run_dir/data" -l "$run_dir/server.log" -o "-c listen_addresses='' -k '$run_dir' -p $port" -w start >/dev/null
admin=(psql -X -q -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_admin -d postgres)
admin_out=(psql -X -q -At -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_admin -d postgres)
for migration in "$repo_dir"/drizzle/migration/*.sql; do "${admin[@]}" -f "$migration" >>"$run_dir/migration.log" 2>&1; done
for stage in install-skillsheet-read-boundary install-skillsheet-write-boundary install-document-history; do
  "${admin[@]}" -f "$repo_dir/script/sql/$stage.sql" >"$run_dir/$stage.log" 2>&1
done

# 合成の履歴1件と削除1件。容量の照会が実際に列を読む経路を通す。
"${admin[@]}" >"$run_dir/seed.log" 2>&1 <<'SQL'
INSERT INTO public.document_versions (sheet_id, owner_id, revision, title, blocks, action, transaction_id)
VALUES ('dddddddd-0000-4000-8000-000000000001', 'monitor-verify-owner', 0, 'MONITOR_VERIFY_TITLE', '[]'::jsonb, 'create', 100);
INSERT INTO public.deleted_documents (sheet_id, owner_id, revision)
VALUES ('dddddddd-0000-4000-8000-000000000002', 'monitor-verify-owner', 3);
SQL

# 手順書どおりの入口: 0600 の私有 wrapper に \set と \ir を書き、psql 変数は role 名だけ渡す。
# パスワードは合成の捨て値。wrapper の書き方が doc と違うと、doc だけ壊れても緑になるので本文の2行を固定で使う。
write_wrapper() {
  # psql の \ir は空白で引数を分ける。単一引用符の中の ' は2つ重ねる。
  local escaped_repo_dir
  escaped_repo_dir="$(printf '%s' "$repo_dir" | sed "s/'/''/g")"
  cat >"$run_dir/monitor-wrapper.psql" <<EOF
\\set monitor_password 'synthetic-monitor-verify-only'
\\ir '$escaped_repo_dir/script/sql/install-history-monitor-role.sql'
EOF
  chmod 0600 "$run_dir/monitor-wrapper.psql"
}
install_role() {
  write_wrapper
  psql -X -q -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U "${3:-monitor_verify_admin}" -d "${1:-postgres}" \
    -v monitor_role="${2:-monitor_verify_ro}" \
    -f "$run_dir/monitor-wrapper.psql"
}

# ---- 履歴表の無い DB では、理由を付けて止まり、role も残らない ----
"${admin[@]}" -c 'CREATE DATABASE empty_verify_db' >"$run_dir/empty-db.log" 2>&1
if install_role empty_verify_db >"$run_dir/install-empty.log" 2>&1; then
  printf '履歴表の無い DB で install が通った\n' >&2; exit 1
fi
grep -q 'HISTORY_TABLES_MISSING' "$run_dir/install-empty.log" || { printf '履歴表なしの停止理由が違う\n' >&2; exit 1; }
if ! empty_role_exists="$("${admin_out[@]}" -c "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = 'monitor_verify_ro')")"; then
  printf '失敗した install の role 照会自体が失敗した\n' >&2; exit 1
fi
if [[ "$empty_role_exists" != f ]]; then
  printf '失敗した install の role が残った\n' >&2; exit 1
fi
printf '履歴表の無い DB では HISTORY_TABLES_MISSING で停止・rollback: PASS\n'

# ---- 初回の install ----
install_role >"$run_dir/install-first.log" 2>&1
printf '初回の install: PASS\n'

# role の属性・READ ONLY の固定・membership を catalog から確かめる。
"${admin_out[@]}" >"$run_dir/role-catalog.json" <<'SQL'
SELECT jsonb_build_object(
  'canlogin', r.rolcanlogin, 'super', r.rolsuper, 'inherit', r.rolinherit,
  'createrole', r.rolcreaterole, 'createdb', r.rolcreatedb,
  'replication', r.rolreplication, 'bypassrls', r.rolbypassrls,
  'readonlySettings', (SELECT count(*) FROM pg_db_role_setting s
    WHERE s.setrole = r.oid AND s.setdatabase = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)),
  'memberships', (SELECT count(*) FROM pg_auth_members am WHERE am.member = r.oid OR am.roleid = r.oid)
)::text FROM pg_roles r WHERE r.rolname = 'monitor_verify_ro';
SQL
node -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const bad = [];
if (r.canlogin !== true) bad.push("login でない");
if (r.super !== false || r.createrole !== false || r.createdb !== false || r.replication !== false || r.bypassrls !== false) bad.push("危険属性が残る");
if (r.inherit !== false) bad.push("INHERIT が残る");
if (r.readonlySettings !== 1) bad.push("default_transaction_read_only=on が無い");
if (r.memberships !== 0) bad.push("membership が残る");
if (bad.length) { console.error(bad.join(" / ")); process.exit(1); }
' "$run_dir/role-catalog.json"
printf 'role 属性（login のみ・INHERIT なし）・READ ONLY 固定・membership なし: PASS\n'

# ---- monitor が large object を所有していると、関数を閉じても後で権限が戻った時に書き込める。
# 所有物ごと止め、人が削除してから再実行できる ----
install_role postgres monitor_verify_lo_ro >"$run_dir/install-lo-owner-first.log" 2>&1
"${admin[@]}" >"$run_dir/prepare-lo-owner.log" 2>&1 <<'SQL'
SELECT lo_create(424242);
ALTER LARGE OBJECT 424242 OWNER TO monitor_verify_lo_ro;
SQL
if install_role postgres monitor_verify_lo_ro >"$run_dir/install-lo-owner.log" 2>&1; then
  printf 'monitor role が large object を所有しても install が通った
' >&2; exit 1
fi
grep -q 'UNSAFE_MONITOR_OWNERSHIP' "$run_dir/install-lo-owner.log" || { printf 'large object 所有の停止理由が違う
' >&2; exit 1; }
"${admin[@]}" -c 'SELECT lo_unlink(424242)' >"$run_dir/drop-lo-owner.log" 2>&1
install_role postgres monitor_verify_lo_ro >"$run_dir/install-lo-owner-fixed.log" 2>&1
printf 'large object の所有は UNSAFE_MONITOR_OWNERSHIP で停止・削除後は収束: PASS
'

# ---- PostgreSQL 16 以降の非 superuser CREATEROLE 管理接続でも初回導入が通る ----
# 作った role へ bootstrap superuser から自動付与される member=作成者・ADMIN・SET なし・
# INHERIT なしの1行は剥がせない。危険な SET/INHERIT を持たないこの行だけを許すことを確かめる。
"${admin[@]}" >"$run_dir/prepare-createrole-admin.log" 2>&1 <<'SQL'
CREATE ROLE monitor_verify_mgr LOGIN CREATEROLE;
GRANT USAGE ON SCHEMA public TO monitor_verify_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO monitor_verify_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO monitor_verify_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public TO monitor_verify_mgr WITH GRANT OPTION;
SQL
install_role postgres monitor_verify_mgr_ro monitor_verify_mgr >"$run_dir/install-createrole-first.log" 2>&1
install_role postgres monitor_verify_mgr_ro monitor_verify_mgr >"$run_dir/install-createrole-second.log" 2>&1
"${admin_out[@]}" >"$run_dir/createrole-membership.json" <<'SQL'
SELECT jsonb_build_object(
  'memberships', count(*),
  'automaticMemberships', count(*) FILTER (
    WHERE am.member = 'monitor_verify_mgr'::regrole
      AND am.grantor = 10
      AND am.admin_option AND NOT am.set_option AND NOT am.inherit_option),
  'dangerousMemberships', count(*) FILTER (
    WHERE am.member <> 'monitor_verify_mgr'::regrole
      OR am.grantor <> 10
      OR NOT am.admin_option OR am.set_option OR am.inherit_option)
)::text
FROM pg_auth_members am
WHERE am.roleid = 'monitor_verify_mgr_ro'::regrole OR am.member = 'monitor_verify_mgr_ro'::regrole;
SQL
node -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
if (r.memberships !== 1 || r.automaticMemberships !== 1 || r.dangerousMemberships !== 0) {
  console.error(JSON.stringify(r));
  process.exit(1);
}
' "$run_dir/createrole-membership.json"
printf '非 superuser CREATEROLE 管理接続の初回・再実行（自動 ADMIN 行のみ許可）: PASS\n'

# ---- 本番（Neon）相当: superuser が一度も PUBLIC EXECUTE を剥がしていない新規 DB に、
# 非 superuser の CREATEROLE 管理接続だけで初回導入する。
# "postgres" db では直前の superuser 接続の install が PUBLIC EXECUTE を剥がし済みなので、
# 本番の初回導入（PUBLIC EXECUTE が残ったまま非 superuser で入れる）は別 db で再現する。
"${admin[@]}" -c 'CREATE DATABASE neonlike_verify_db' >"$run_dir/neonlike-db.log" 2>&1
neonlike_admin=(psql -X -q -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_admin -d neonlike_verify_db)
for migration in "$repo_dir"/drizzle/migration/*.sql; do "${neonlike_admin[@]}" -f "$migration" >>"$run_dir/neonlike-migration.log" 2>&1; done
# role は cluster 全域なので、先に "postgres" db で作った skillsheet_document_reader/writer を
# ここでも再利用する（各 script の allow_existing_role、doc/document-history.md の適用順序と同じ前提）。
for stage in install-skillsheet-read-boundary install-skillsheet-write-boundary; do
  "${neonlike_admin[@]}" -v allow_existing_role=on -f "$repo_dir/script/sql/$stage.sql" >"$run_dir/neonlike-$stage.log" 2>&1
done
"${neonlike_admin[@]}" -f "$repo_dir/script/sql/install-document-history.sql" >"$run_dir/neonlike-install-document-history.log" 2>&1
"${neonlike_admin[@]}" >"$run_dir/neonlike-prepare-mgr.log" 2>&1 <<'SQL'
CREATE ROLE monitor_verify_neonlike_mgr LOGIN CREATEROLE;
GRANT USAGE ON SCHEMA public TO monitor_verify_neonlike_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO monitor_verify_neonlike_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO monitor_verify_neonlike_mgr WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public TO monitor_verify_neonlike_mgr WITH GRANT OPTION;
SQL
# この db では superuser による lo_* の PUBLIC EXECUTE 剥がしを一度も実行していない
# （Neon の管理接続が superuser でないのと同じ前提）ことを確認してから進む。
neonlike_lo_public_before="$(psql -X -q -At -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_admin -d neonlike_verify_db -c \
  "SELECT has_function_privilege('public', 'pg_catalog.lo_create(oid)', 'EXECUTE')")"
[[ "$neonlike_lo_public_before" == t ]] || { printf 'neonlike db で PUBLIC EXECUTE が前提どおり残っていない\n' >&2; exit 1; }
if ! install_role neonlike_verify_db monitor_verify_neonlike_ro monitor_verify_neonlike_mgr \
    >"$run_dir/install-neonlike-first.log" 2>&1; then
  printf '本番相当（PUBLIC EXECUTE が残ったまま非 superuser で導入）の初回 install が失敗した: %s\n' \
    "$(tail -5 "$run_dir/install-neonlike-first.log" | tr '\n' ' ')" >&2
  exit 1
fi
grep -q 'MONITOR_LO_FUNCTIONS_PUBLIC_EXECUTE_RESIDUAL' "$run_dir/install-neonlike-first.log" \
  || { printf '本番相当の install が残存リスクの NOTICE を出さない\n' >&2; exit 1; }
printf '本番相当（PUBLIC EXECUTE が残ったまま非 superuser CREATEROLE で導入）の初回 install: PASS\n'

# monitor role 個別へ large object 関数の EXECUTE が直接付くと、PUBLIC 経由ではなくても
# READ WRITE を明示した接続から永続データを書ける。非 superuser の install では剥がせないので、
# 黙って通さず最終検査で止まることを確かめる。
"${neonlike_admin[@]}" -c 'GRANT EXECUTE ON FUNCTION pg_catalog.lo_create(oid) TO monitor_verify_neonlike_ro' \
  >"$run_dir/neonlike-pollute-direct-lo.log" 2>&1
if install_role neonlike_verify_db monitor_verify_neonlike_ro monitor_verify_neonlike_mgr \
    >"$run_dir/install-neonlike-direct-lo.log" 2>&1; then
  printf 'monitor role への直接 GRANT があっても本番相当の install が通った\n' >&2; exit 1
fi
grep -q 'MONITOR_PERMISSION_LEAK' "$run_dir/install-neonlike-direct-lo.log" \
  || { printf 'monitor role への直接 GRANT の停止理由が違う\n' >&2; exit 1; }
"${neonlike_admin[@]}" -c 'REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid) FROM monitor_verify_neonlike_ro' \
  >"$run_dir/neonlike-unpollute-direct-lo.log" 2>&1
install_role neonlike_verify_db monitor_verify_neonlike_ro monitor_verify_neonlike_mgr \
  >"$run_dir/install-neonlike-direct-lo-fixed.log" 2>&1
printf 'monitor role への large object 直接 GRANT は MONITOR_PERMISSION_LEAK で停止・除去後は収束: PASS\n'

neonlike_monitor=(psql -X -q -At -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_neonlike_ro -d neonlike_verify_db)
[[ "$("${neonlike_monitor[@]}" -c 'SHOW transaction_read_only')" == on ]] \
  || { printf '本番相当 monitor の既定 transaction が READ ONLY でない\n' >&2; exit 1; }
# 履歴2表への直接 DML・他表の読取は、この導入でも引き続き閉じている。
if printf '%s\n' 'START TRANSACTION READ WRITE;' \
  "INSERT INTO public.document_versions (sheet_id, owner_id, revision, title, blocks, action, transaction_id) VALUES ('dddddddd-0000-4000-8000-000000000003', 'x', 97, 'x', '[]', 'save', 103);" \
  'ROLLBACK;' | psql -X -q -At -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -h "$run_dir" -p "$port" -U monitor_verify_neonlike_ro -d neonlike_verify_db \
    >"$run_dir/neonlike-insert.log" 2>&1; then
  printf '本番相当 monitor の INSERT が拒否されなかった\n' >&2; exit 1
fi
grep -q '42501' "$run_dir/neonlike-insert.log" || { printf '本番相当 monitor の INSERT 拒否理由が SQLSTATE 42501 でない\n' >&2; exit 1; }
# 既知の残存リスク: PUBLIC EXECUTE を剥がせないため、明示的な READ WRITE では lo_create が成功する。
# ここで失敗を期待すると、閉じていない前提をテストが隠してしまう。
if ! printf '%s\n' 'START TRANSACTION READ WRITE;' 'SELECT lo_unlink(lo_create(0));' 'ROLLBACK;' \
    | psql -X -q -At -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_neonlike_ro -d neonlike_verify_db \
    >"$run_dir/neonlike-lo-create.log" 2>&1; then
  printf '本番相当 monitor の lo_create が成功しなかった（残存リスクの前提が崩れている。doc/document-history-operation.md の記載を見直す）: %s\n' \
    "$(cat "$run_dir/neonlike-lo-create.log")" >&2
  exit 1
fi
printf '本番相当 monitor は履歴表以外への書込みは拒否しつつ、残存リスク（lo_create）は文書どおり閉じていない: PASS\n'

# ---- 委任された管理 role が付与元になった membership も、GRANTED BY を指定して剥がす ----
install_role postgres monitor_verify_delegated_ro >"$run_dir/install-delegated-first.log" 2>&1
"${admin[@]}" >"$run_dir/prepare-delegated-membership.log" 2>&1 <<'SQL'
CREATE ROLE monitor_verify_delegate LOGIN;
CREATE ROLE monitor_verify_member LOGIN;
GRANT monitor_verify_delegated_ro TO monitor_verify_delegate WITH ADMIN TRUE, SET FALSE, INHERIT FALSE;
SQL
psql -X -q -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_delegate -d postgres \
  -c 'GRANT monitor_verify_delegated_ro TO monitor_verify_member WITH ADMIN TRUE, SET FALSE, INHERIT FALSE' \
  >"$run_dir/grant-delegated-membership.log" 2>&1
install_role postgres monitor_verify_delegated_ro >"$run_dir/install-delegated-second.log" 2>&1
delegated_left="$("${admin_out[@]}" -c "SELECT count(*) FROM pg_auth_members am WHERE am.roleid = 'monitor_verify_delegated_ro'::regrole OR am.member = 'monitor_verify_delegated_ro'::regrole")"
[[ "$delegated_left" == 0 ]] || { printf '委任された membership が残った: %s\n' "$delegated_left" >&2; exit 1; }
printf '委任された grantor の membership は GRANTED BY 付きで剥がす: PASS\n'

# ---- role 名に大文字があっても、作成時の表記のまま初回・再実行できる ----
install_role postgres MonitorVerifyMixed >"$run_dir/install-mixedcase-first.log" 2>&1
install_role postgres MonitorVerifyMixed >"$run_dir/install-mixedcase-second.log" 2>&1
printf '大文字を含む role 名の初回・再実行（作成時の表記で OID 解決）: PASS\n'

# ---- 履歴2表の SELECT WITH GRANT OPTION は、非 superuser installer が剥がせない。
# plain SELECT は許すが grant option だけは残さないので、最終検査で止まる ----
install_role postgres monitor_verify_go_ro monitor_verify_mgr >"$run_dir/install-grantoption-first.log" 2>&1
"${admin[@]}" -c 'GRANT SELECT ON public.document_versions TO monitor_verify_go_ro WITH GRANT OPTION' >"$run_dir/pollute-grantoption.log" 2>&1
if install_role postgres monitor_verify_go_ro monitor_verify_mgr >"$run_dir/install-grantoption.log" 2>&1; then
  printf '履歴表の SELECT WITH GRANT OPTION が残っても install が通った\n' >&2; exit 1
fi
grep -q 'MONITOR_PERMISSION_LEAK' "$run_dir/install-grantoption.log" || { printf 'grant option の停止理由が違う\n' >&2; exit 1; }
"${admin[@]}" -c 'REVOKE GRANT OPTION FOR SELECT ON public.document_versions FROM monitor_verify_go_ro' >"$run_dir/unpollute-grantoption.log" 2>&1
install_role postgres monitor_verify_go_ro monitor_verify_mgr >"$run_dir/install-grantoption-fixed.log" 2>&1
printf '履歴2表の SELECT WITH GRANT OPTION は MONITOR_PERMISSION_LEAK で停止・grant option 除去後は収束: PASS\n'

monitor=(psql -X -q -At -v ON_ERROR_STOP=1 -h "$run_dir" -p "$port" -U monitor_verify_ro -d postgres)
monitor_verbose=(psql -X -q -At -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -h "$run_dir" -p "$port" -U monitor_verify_ro -d postgres)
# 接続すると既定で READ ONLY。READ ONLY は既定値なので、ACL の検査は明示した
# READ WRITE transaction で行い、拒否が権限不足（SQLSTATE 42501）によることを見る。
expect_sqlstate_42501() {
  local label="$1" sql="$2" log="$3"
  if printf '%s\n' 'START TRANSACTION READ WRITE;' "$sql;" 'ROLLBACK;' \
    | "${monitor_verbose[@]}" >"$log" 2>&1; then
    printf '%sが拒否されなかった\n' "$label" >&2
    return 1
  fi
  if ! grep -q '42501' "$log"; then
    printf '%sの拒否理由が SQLSTATE 42501 でない: %s\n' "$label" "$(tail -5 "$log" | tr '\n' ' ')" >&2
    return 1
  fi
}
# 接続すると既定で READ ONLY。
[[ "$("${monitor[@]}" -c 'SHOW transaction_read_only')" == on ]] || { printf 'monitor の既定 transaction が READ ONLY でない\n' >&2; exit 1; }
printf 'monitor 接続の既定 transaction_read_only=on: PASS\n'

# 履歴2表は SELECT できる。書込みは権限と READ ONLY の両方で止まる。
[[ "$("${monitor[@]}" -c 'SELECT count(*) FROM public.document_versions')" == 1 ]] || { printf 'document_versions が読めない\n' >&2; exit 1; }
[[ "$("${monitor[@]}" -c 'SELECT count(*) FROM public.deleted_documents')" == 1 ]] || { printf 'deleted_documents が読めない\n' >&2; exit 1; }
expect_sqlstate_42501 'monitor role の large object 作成' 'SELECT lo_create(0)' "$run_dir/monitor-lo-create.log"
expect_sqlstate_42501 'monitor role の large object bytea 作成' "SELECT lo_from_bytea(0, '\\x00'::bytea)" "$run_dir/monitor-lo-from-bytea.log"
expect_sqlstate_42501 'monitor role の large object 書込み' "SELECT lowrite(0, decode('00', 'hex'))" "$run_dir/monitor-lowrite.log"
expect_sqlstate_42501 'monitor role の INSERT' "INSERT INTO public.document_versions (sheet_id, owner_id, revision, title, blocks, action, transaction_id) VALUES ('dddddddd-0000-4000-8000-000000000001', 'x', 99, 'x', '[]', 'save', 101)" "$run_dir/monitor-insert.log"
printf '履歴2表の SELECT 可・INSERT 拒否（SQLSTATE 42501）: PASS\n'

# 他の表は読めない。境界の外にある auth 系・境界対象・private 台帳の代表を確かめる。
for table in 'public.skill_sheets' 'public.blocks' 'public.skillsheet_state' 'public."user"' 'public.session' 'skillsheet_private.principals'; do
  expect_sqlstate_42501 "monitor role の $table の読取" "SELECT count(*) FROM $table" "$run_dir/monitor-other.log"
done
printf '他の表（skill_sheets / blocks / skillsheet_state / auth 系 / principals）の読取拒否（SQLSTATE 42501）: PASS\n'

# 照会 SQL が monitor role で通り、READ ONLY で版数と容量が取れる。
"${monitor[@]}" -f "$repo_dir/script/sql/history-size-report.sql" >"$run_dir/sample-raw.json"
node -e '
const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const bad = [];
if (s.transactionReadOnly !== "on") bad.push("READ ONLY でない");
if (s.versionCount !== 1) bad.push("版数が違う");
if (!(s.databaseBytes > 0)) bad.push("databaseBytes が無い");
if (!s.relations || !(s.relations.document_versions && s.relations.document_versions.totalBytes > 0)) bad.push("document_versions の容量が無い");
if (!s.relations || !s.relations.deleted_documents) bad.push("deleted_documents の容量が無い");
if (bad.length) { console.error(bad.join(" / ")); process.exit(1); }
' "$run_dir/sample-raw.json"
printf 'history-size-report.sql（READ ONLY・版数・表ごとの容量）: PASS\n'

# ---- collector を本番と同じ形で通す: pg_service.conf の monitor role + 偽の Neon API ----
cat >"$run_dir/pg_service.conf" <<EOF
[history-monitor]
host=$run_dir
port=$port
dbname=postgres
user=monitor_verify_ro
password=synthetic-monitor-verify-only
EOF
chmod 0600 "$run_dir/pg_service.conf"
# 偽の Neon API。Bearer monitor-fake-key 以外は 401、正しければ logical_size を返す。
cat >"$run_dir/fake-neon-api.mjs" <<'EOF'
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const server = createServer((req, res) => {
  if (req.headers.authorization === 'Bearer monitor-fake-key') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ branch: { logical_size: 50782208 } }));
  } else {
    res.writeHead(401).end('unauthorized');
  }
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(process.argv[2], String(server.address().port));
});
EOF
node "$run_dir/fake-neon-api.mjs" "$run_dir/fake-api.port" >"$run_dir/fake-api.log" 2>&1 &
fake_api_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if [[ -s "$run_dir/fake-api.port" ]]; then
    fake_api_port="$(cat "$run_dir/fake-api.port")"
    break
  fi
  if ! kill -0 "$fake_api_pid" 2>/dev/null; then break; fi
  sleep 0.3
done
[[ -n "$fake_api_port" ]] || { printf '偽の Neon API の port が取れない: %s\n' "$(cat "$run_dir/fake-api.log")" >&2; exit 1; }
# 偽 API は認証なしだと 401 を返すので、-f ではなく応答そのもの（何らかの status）で起動を見る。
ready=false
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$fake_api_port/" 2>"$run_dir/curl-ready.log")"; then
    curl_status=0
  else
    curl_status=$?
  fi
  if (( curl_status == 0 )) && [[ "$code" == 401 || "$code" == 200 ]]; then
    ready=true
    break
  fi
  # 起動直後の接続拒否（7）と timeout（28）だけ待つ。それ以外は環境・指定の失敗として残す。
  if (( curl_status != 0 && curl_status != 7 && curl_status != 28 )); then
    printf '偽の Neon API 起動確認の curl が失敗（exit %s）: %s\n' "$curl_status" "$(cat "$run_dir/curl-ready.log")" >&2
    exit 1
  fi
  sleep 0.3
done
[[ "$ready" == true ]] || { printf '偽の Neon API が起動しない\n' >&2; exit 1; }

env PGSERVICEFILE="$run_dir/pg_service.conf" \
  HISTORY_MONITOR_PG_SERVICE=history-monitor \
  NEON_API_KEY=monitor-fake-key \
  NEON_PROJECT_ID=monitor-verify-project \
  NEON_BRANCH_ID=br-monitor-verify \
  NEON_API_BASE="http://127.0.0.1:$fake_api_port" \
  "$repo_dir/script/collect-history-capacity-sample.sh" "$run_dir/sample.json" >"$run_dir/collect.log" 2>&1 \
  || { printf 'collector が monitor role で通らない: %s\n' "$(cat "$run_dir/collect.log")" >&2; exit 1; }
node -e '
const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const bad = [];
if (s.transactionReadOnly !== "on") bad.push("観測が READ ONLY でない");
if (s.branchLogicalBytes !== 50782208) bad.push("Neon の論理容量が付いていない");
if (s.versionCount !== 1) bad.push("版数が違う");
if (bad.length) { console.error(bad.join(" / ")); process.exit(1); }
' "$run_dir/sample.json"
printf 'collector 端到端（pg_service.conf の monitor role → 照会 → 偽 Neon API の論理容量付加）: PASS\n'

# 観測を判定まで通し、正常系が 0 で終わる。
cp "$run_dir/sample.json" "$run_dir/sample-monitor.json"
"$tsx" "$repo_dir/script/history-capacity-monitor.ts" --sample "$run_dir/sample-monitor.json" >"$run_dir/monitor-result.json" \
  || { printf '判定が正常系で 0 以外を返した\n' >&2; exit 1; }
grep -q '"status": "normal"' "$run_dir/monitor-result.json" || { printf '判定が normal を返さない\n' >&2; exit 1; }
printf '判定（normal / exit 0）: PASS\n'

# ---- 冪等: 2回目も通る（password は巻き直し。trust 認証の合成 cluster では影響しない）----
install_role >"$run_dir/install-second.log" 2>&1
printf '再実行（冪等）: PASS\n'

# ---- 収束: 汚してから再実行すると宣言状態へ戻る ----
# install が剥がせるのは public schema 側の権限・membership・属性・GUC。
# skillsheet_private 側は境界 owner の持ち物なので、ここには入れない（後で拒否を別に確かめる）。
"${admin[@]}" >"$run_dir/pollute.log" 2>&1 <<'SQL'
CREATE ROLE monitor_verify_guest LOGIN NOSUPERUSER;
GRANT SELECT, INSERT ON public.document_versions TO monitor_verify_ro;
GRANT SELECT ON public.skill_sheets TO monitor_verify_ro;
GRANT monitor_verify_guest TO monitor_verify_ro;
GRANT EXECUTE ON FUNCTION pg_catalog.lo_create(oid) TO PUBLIC;
ALTER ROLE monitor_verify_ro INHERIT;
ALTER ROLE monitor_verify_ro SET default_transaction_read_only = off;
ALTER ROLE monitor_verify_ro IN DATABASE postgres SET default_transaction_read_only = off;
SQL
install_role >"$run_dir/install-converge.log" 2>&1
# 汚す前と同じ検査をもう一度通す。
"${admin_out[@]}" >"$run_dir/role-catalog-after.json" <<'SQL'
SELECT jsonb_build_object(
  'canlogin', r.rolcanlogin, 'super', r.rolsuper, 'inherit', r.rolinherit,
  'createrole', r.rolcreaterole, 'createdb', r.rolcreatedb,
  'replication', r.rolreplication, 'bypassrls', r.rolbypassrls,
  'readonlySettings', (SELECT count(*) FROM pg_db_role_setting s
    WHERE s.setrole = r.oid AND s.setdatabase = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)),
  'memberships', (SELECT count(*) FROM pg_auth_members am WHERE am.member = r.oid OR am.roleid = r.oid)
)::text FROM pg_roles r WHERE r.rolname = 'monitor_verify_ro';
SQL
node -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const bad = [];
if (r.inherit !== false) bad.push("INHERIT が戻っていない");
if (r.readonlySettings !== 1) bad.push("READ ONLY の固定が戻っていない");
if (r.memberships !== 0) bad.push("membership が剥がれていない");
if (bad.length) { console.error(bad.join(" / ")); process.exit(1); }
' "$run_dir/role-catalog-after.json"
expect_sqlstate_42501 '収束後の large object 作成' 'SELECT lo_create(0)' "$run_dir/converge-lo-create.log"
expect_sqlstate_42501 '収束後の large object bytea 作成' "SELECT lo_from_bytea(0, '\\x00'::bytea)" "$run_dir/converge-lo-from-bytea.log"
expect_sqlstate_42501 '収束後の large object 書込み' "SELECT lowrite(0, decode('00', 'hex'))" "$run_dir/converge-lowrite.log"
expect_sqlstate_42501 '収束後の INSERT' "INSERT INTO public.document_versions (sheet_id, owner_id, revision, title, blocks, action, transaction_id) VALUES ('dddddddd-0000-4000-8000-000000000001', 'x', 98, 'x', '[]', 'save', 102)" "$run_dir/converge-insert.log"
expect_sqlstate_42501 '収束後の skill_sheets の読取' 'SELECT count(*) FROM public.skill_sheets' "$run_dir/converge-select.log"
[[ "$("${monitor[@]}" -c 'SELECT count(*) FROM public.document_versions')" == 1 ]] || { printf '収束後に履歴表が読めない\n' >&2; exit 1; }
[[ "$("${monitor[@]}" -c 'SHOW transaction_read_only')" == on ]] || { printf 'database 固有の read_only=off が残った\n' >&2; exit 1; }
printf '収束（余分な権限・membership・INHERIT・read_only=off を剥がして宣言状態へ）: PASS\n'

# ---- skillsheet_private 側の権限は境界 owner の持ち物で install では剥がせない。
# 見つけた時は黙って通さず MONITOR_PERMISSION_LEAK で停止し、人が剥がした後はまた通る ----
"${admin[@]}" -c 'GRANT USAGE ON SCHEMA skillsheet_private TO monitor_verify_ro' >"$run_dir/pollute-private.log" 2>&1
if install_role >"$run_dir/install-private-leak.log" 2>&1; then
  printf 'skillsheet_private への権限があっても install が通った\n' >&2; exit 1
fi
grep -q 'MONITOR_PERMISSION_LEAK' "$run_dir/install-private-leak.log" || { printf 'skillsheet_private 漏洩の停止理由が違う\n' >&2; exit 1; }
"${admin[@]}" -c 'REVOKE USAGE ON SCHEMA skillsheet_private FROM monitor_verify_ro' >"$run_dir/unpollute-private.log" 2>&1
install_role >"$run_dir/install-after-cleanup.log" 2>&1
printf 'skillsheet_private 側の権限は MONITOR_PERMISSION_LEAK で停止・除去後は収束: PASS\n'

# ---- public / skillsheet_private 以外のユーザー schema に残った権限も漏洩として止める ----
"${admin[@]}" >"$run_dir/pollute-extra-schema.log" 2>&1 <<'SQL'
CREATE SCHEMA monitor_verify_extra;
CREATE TABLE monitor_verify_extra.secret_items (id integer);
GRANT USAGE ON SCHEMA monitor_verify_extra TO monitor_verify_ro;
GRANT SELECT ON monitor_verify_extra.secret_items TO monitor_verify_ro;
SQL
if install_role >"$run_dir/install-extra-schema-leak.log" 2>&1; then
  printf '別 schema の表権限が残っても install が通った\n' >&2; exit 1
fi
grep -q 'MONITOR_PERMISSION_LEAK' "$run_dir/install-extra-schema-leak.log" || { printf '別 schema 漏洩の停止理由が違う\n' >&2; exit 1; }
"${admin[@]}" >"$run_dir/unpollute-extra-schema.log" 2>&1 <<'SQL'
REVOKE SELECT ON monitor_verify_extra.secret_items FROM monitor_verify_ro;
REVOKE USAGE ON SCHEMA monitor_verify_extra FROM monitor_verify_ro;
SQL
install_role >"$run_dir/install-after-extra-schema-cleanup.log" 2>&1
printf '別 schema の非履歴表権限は MONITOR_PERMISSION_LEAK で停止・除去後は収束: PASS\n'

# ---- 文のログが全件記録になる設定では、password がログへ出るので入力を拒否する ----
"${admin[@]}" -c "ALTER SYSTEM SET log_statement = 'all'" >"$run_dir/telemetry-on.log" 2>&1
"${admin[@]}" -c 'SELECT pg_reload_conf()' >"$run_dir/telemetry-reload.log" 2>&1
# reload は非同期なので、新しい接続で設定が見えるまで待つ。
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ "$("${admin_out[@]}" -c 'SHOW log_statement' 2>/dev/null)" == all ]] && break
  sleep 0.3
done
[[ "$("${admin_out[@]}" -c 'SHOW log_statement')" == all ]] || { printf 'log_statement=all が効かない\n' >&2; exit 1; }
if install_role >"$run_dir/install-telemetry.log" 2>&1; then
  printf 'log_statement=all でも install が通った\n' >&2; exit 1
fi
grep -q 'UNSAFE_MONITOR_PASSWORD_TELEMETRY' "$run_dir/install-telemetry.log" || { printf 'telemetry 拒否の理由が違う\n' >&2; exit 1; }
"${admin[@]}" -c 'ALTER SYSTEM RESET log_statement' >"$run_dir/telemetry-off.log" 2>&1
"${admin[@]}" -c 'SELECT pg_reload_conf()' >>"$run_dir/telemetry-reload.log" 2>&1
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ "$("${admin_out[@]}" -c 'SHOW log_statement' 2>/dev/null)" == none ]] && break
  sleep 0.3
done
install_role >"$run_dir/install-after-telemetry.log" 2>&1
printf 'log_statement=all では UNSAFE_MONITOR_PASSWORD_TELEMETRY で拒否・戻せば通る: PASS\n'

# ---- install が設定した password で本当にログインできるか（trust では試せないので scram に切り替えて確かめる）----
# monitor だけ scram-sha-256 を要求し、service file の password で通り、誤った password では落ちる。
printf 'local all monitor_verify_ro scram-sha-256\n' | cat - "$run_dir/data/pg_hba.conf" >"$run_dir/pg_hba.new"
mv "$run_dir/pg_hba.new" "$run_dir/data/pg_hba.conf"
"${admin[@]}" -c 'SELECT pg_reload_conf()' >"$run_dir/scram-reload.log" 2>&1
if ! env PGSERVICEFILE="$run_dir/pg_service.conf" psql -X -q -At -v ON_ERROR_STOP=1 "service=history-monitor" \
    -c 'SELECT 1' >"$run_dir/scram-ok.log" 2>&1; then
  printf 'install が設定した password で scram ログインできない\n' >&2; exit 1
fi
# reload は非同期。固定時間ではなく、誤った password が拒否されるまで期限付きで確かめる。
wrong_password_rejected=false
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if env PGPASSWORD=wrong-synthetic-password psql -X -q -At -h "$run_dir" -p "$port" -U monitor_verify_ro -d postgres \
      -c 'SELECT 1' >"$run_dir/scram-ng.log" 2>&1; then
    sleep 0.3
  else
    wrong_password_rejected=true
    break
  fi
done
[[ "$wrong_password_rejected" == true ]] || { printf '誤った password が scram 反映後も拒否されない\n' >&2; exit 1; }
# 接続失敗一般ではなく password 認証の失敗であることを確かめる（scram が反映された証拠）。
grep -q 'password authentication failed' "$run_dir/scram-ng.log" || { printf '誤った password の拒否が password 認証の失敗ではない\n' >&2; exit 1; }
# scram の反映を確かめた後で、正しい password でもう一度入る。反映前の trust で通った先の接続だけでは、保存された password の正しさを確かめたことにならない。
if ! env PGSERVICEFILE="$run_dir/pg_service.conf" psql -X -q -At -v ON_ERROR_STOP=1 "service=history-monitor" \
    -c 'SELECT 1' >"$run_dir/scram-ok-after-reload.log" 2>&1; then
  printf 'scram 反映後に install が設定した password でログインできない\n' >&2; exit 1
fi
printf 'local all monitor_verify_ro trust\n' | cat - "$run_dir/data/pg_hba.conf" >"$run_dir/pg_hba.new"
mv "$run_dir/pg_hba.new" "$run_dir/data/pg_hba.conf"
"${admin[@]}" -c 'SELECT pg_reload_conf()' >>"$run_dir/scram-reload.log" 2>&1
printf 'password の scram ログイン（正しい値で通り、誤った値で落ちる）: PASS\n'

# ---- superuser の管理接続では pg_stat_statements.track=all でも、install は password を統計へ残さない ----
# pg_stat_statements は shared preload が要るので、使い捨て cluster だけを再起動して載せる。
"${admin[@]}" -c "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'" >"$run_dir/pgss-on.log" 2>&1
pg_ctl -D "$run_dir/data" -l "$run_dir/server.log" -o "-c listen_addresses='' -k '$run_dir' -p $port" -w restart \
  >>"$run_dir/pgss-restart.log" 2>&1
# track の設定名は library を読み込んだ後でないと認識されない。
"${admin[@]}" -c "ALTER SYSTEM SET pg_stat_statements.track = 'all'" >>"$run_dir/pgss-on.log" 2>&1
"${admin[@]}" -c 'SELECT pg_reload_conf()' >"$run_dir/pgss-reload.log" 2>&1
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ "$("${admin_out[@]}" -c 'SHOW pg_stat_statements.track' 2>/dev/null)" == all ]] && break
  sleep 0.3
done
[[ "$("${admin_out[@]}" -c 'SHOW pg_stat_statements.track')" == all ]] || { printf 'pg_stat_statements.track=all が効かない\n' >&2; exit 1; }
"${admin[@]}" >"$run_dir/pgss-extension.log" 2>&1 <<'SQL'
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
-- extension の初期設定は集計 view へ PUBLIC SELECT を付ける。履歴監視 role の「public の他表を読めない」
-- 宣言と衝突するので、この検証 cluster では管理者だけが読める形に戻す。
REVOKE SELECT ON pg_stat_statements FROM PUBLIC;
REVOKE SELECT ON pg_stat_statements_info FROM PUBLIC;
SQL
"${admin[@]}" -c 'SELECT pg_stat_statements_reset()' >"$run_dir/pgss-reset.log" 2>&1
# 対照: track=all の時は、コメントを残した照会が統計へ見える。これが見えないと下の試験が空振りになる。
"${admin[@]}" -c 'SELECT /*synthetic-pgss-control-marker*/ 1' >"$run_dir/pgss-control.log" 2>&1
pgss_control_count="$("${admin_out[@]}" -c "SELECT count(*) FROM pg_stat_statements WHERE query LIKE '%synthetic-pgss-control-marker%'")"
[[ "$pgss_control_count" -gt 0 ]] || { printf 'pg_stat_statements の対照クエリが統計へ出ない（試験が成り立たない）\n' >&2; exit 1; }
install_role >"$run_dir/install-pgss.log" 2>&1
pgss_password_leaked="$("${admin_out[@]}" -c "SELECT EXISTS (SELECT FROM pg_stat_statements WHERE query LIKE '%synthetic-monitor-verify-only%')")"
[[ "$pgss_password_leaked" == f ]] || { printf 'pg_stat_statements.track=all でも install の password が統計へ残った\n' >&2; exit 1; }
printf 'superuser の管理接続は pg_stat_statements.track=all でも install が通り password は統計に残らない: PASS\n'

# ---- superuser の管理接続では auto_explain が全件ログでも、install は password をログへ出さない ----
# 管理 role だけに auto_explain の全件ログ（Query Parameters 付き）を設定する。role の設定は reload を待たずに次の接続から効く。
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin SET session_preload_libraries = 'auto_explain'" >"$run_dir/auto-explain-on.log" 2>&1
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin SET auto_explain.log_min_duration = 0" >>"$run_dir/auto-explain-on.log" 2>&1
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin SET auto_explain.log_analyze = on" >>"$run_dir/auto-explain-on.log" 2>&1
# 対照: 同じ設定の管理接続で bind 値付きの照会を流すと、実際に Query Parameters がログへ出る（出ない設定だと下の試験が空振りになる）。
"${admin[@]}" >"$run_dir/auto-explain-control.log" 2>&1 <<'SQL'
SELECT set_config('vars.auto_explain_control', $1, false)
\bind synthetic-auto-explain-control-marker
\g
SQL
grep -q 'synthetic-auto-explain-control-marker' "$run_dir/server.log" || { printf 'auto_explain の対照でログに bind 値が出ない（試験が成り立たない）\n' >&2; exit 1; }
install_role >"$run_dir/install-auto-explain.log" 2>&1
if grep -q 'synthetic-monitor-verify-only' "$run_dir/server.log" "$run_dir/install-auto-explain.log"; then
  printf 'auto_explain が全件ログでも install の password がログへ出た\n' >&2; exit 1
fi
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin RESET session_preload_libraries" >"$run_dir/auto-explain-off.log" 2>&1
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin RESET auto_explain.log_min_duration" >>"$run_dir/auto-explain-off.log" 2>&1
"${admin[@]}" -c "ALTER ROLE monitor_verify_admin RESET auto_explain.log_analyze" >>"$run_dir/auto-explain-off.log" 2>&1
printf 'superuser の管理接続は auto_explain が全件ログでも install が通り password はログに出ない: PASS\n'

# ---- superuser にされた role は収束を試みず拒否し、失敗は rollback される ----
"${admin[@]}" -c 'ALTER ROLE monitor_verify_ro SUPERUSER' >"$run_dir/promote.log" 2>&1
if install_role >"$run_dir/install-superuser.log" 2>&1; then
  printf 'superuser の role を install が通した\n' >&2; exit 1
fi
grep -q 'UNSAFE_MONITOR_ROLE' "$run_dir/install-superuser.log" || { printf 'superuser 拒否の理由が違う\n' >&2; exit 1; }
"${admin[@]}" -c 'ALTER ROLE monitor_verify_ro NOSUPERUSER' >"$run_dir/demote.log" 2>&1
printf 'superuser・他人管理不能な属性は UNSAFE_MONITOR_ROLE で拒否: PASS\n'

printf '私用ログ: %s\n' "$run_dir"
