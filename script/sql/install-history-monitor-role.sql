-- 履歴容量の監視（#590）が使う読取専用の LOGIN role を作り、容量の照会
-- （script/sql/history-size-report.sql）に必要な最小限の SELECT だけを付与し、
-- 既定の transaction を READ ONLY に固定する。
-- migration 0011（document_versions / deleted_documents）と
-- install-document-history.sql の適用済み DB へ管理接続で実行する。
-- 履歴表の無い DB では、GRANT が対象を外れて無意味な role だけ残らないよう先に止まる。
--
-- 使い方（値はすべて必須）:
--   PGSERVICE=skillsheet_admin psql -X -v ON_ERROR_STOP=1 \
--     -v monitor_role='history_monitor_ro' \
--     -f "$PRIVATE_MONITOR_WRAPPER"
-- monitor_password は引数に置かず、0600 の私有 wrapper に次の2行を保存する:
--   \set monitor_password '<generated>'
--   \ir '/absolute/path/to/script/sql/install-history-monitor-role.sql'
--
-- monitor role は境界関数を使わず、履歴2表を直接 SELECT する（容量は
-- pg_total_relation_size・pg_column_size で測るため、境界の公開関数では取れない）。
-- 直接読めるのは document_versions / deleted_documents だけで、それ以外の表・
-- sequence・関数・skillsheet_private には触れない。reader/writer の member にもしない
-- （membership は SET ROLE を許し、境界関数を迂回した直接テーブル操作を可能にするため）。
-- 再実行は毎回 password を巻き直す。pg_service.conf の秘密値は同じ実行で更新すること。
--
-- password は install-runtime-role.sql と同じく bind 値で渡す。読取専用でも
-- document_versions にはシート本文が入るため、資格情報の取り回しは runtime と同じ
-- 基準にする。所要時間・抽出のログは DETAIL へ値を出しうるので、値を出さない
-- log_parameter_max_length=0 か、所要時間・抽出・auto_explain のログ無効を入力前に求める。
-- lock-wait ログが有効なら、PASSWORD 文だけを deadlock 検査より短い待機に制限する。
-- server/client は PostgreSQL 16+ 前提（psql の bind を使う）。
--
-- 既存 role には手作業や旧版の GRANT 残骸・INHERIT 属性・membership が残りうる。
-- ALTER ROLE では属性しか正規化できず付与済みの権限は消えないため、毎回
-- 「宣言した状態へ収束」させる —— 属性・membership・権限を除去してから
-- 宣言分だけ付与し直す（付与だけでなく除去も冪等にするのがこのファイルの役目）。
-- skillsheet_private 側の object は境界 owner の持ち物で、管理接続からは剥がせない。
-- そこに権限が見つかった時は収束を試みず、異常として停止する（末尾の検査）。
--
-- $$ 内では psql 変数が展開されないため、一度カスタム GUC へ入れて
-- current_setting() で読む。
BEGIN;
-- 必須変数の入力失敗も同じ transaction を中断し、前回の値で再設定しない。
SET vars.monitor_role = :'monitor_role';
-- superuser の管理接続では、入力判定より先にこの session の bind 値のログを止める。
-- 判定後に server 側の設定が再読込されても、session 内の値はその再読込では戻らない。
-- auto_explain は読み込まれていなくても set_config が通る（未読込なら単なる名前のない設定になる）。
-- 読み込まれている時は、reload で log_min_duration を 0 にされても、この transaction の
-- bind 付き照会が auto_explain のログ対象にならないよう、先に -1 へ固定する。
-- 非 superuser では log_parameter_max_length を変えられないので、後段の判定へ進む。
DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    PERFORM set_config('log_parameter_max_length', '0', true);
    PERFORM set_config('log_parameter_max_length_on_error', '0', true);
    PERFORM set_config('auto_explain.log_min_duration', '-1', true);
    -- track を session 内で固定しないと、判定後に reload されて 'all' へ戻った時、
    -- 同じ transaction の bind 付き PASSWORD 文が pg_stat_statements に残る経路が残る。
    PERFORM set_config('pg_stat_statements.track', 'none', true);
  END IF;
END
$$;
-- utility の SET へ秘密を埋め込むと PG17 の pg_stat_statements に残る。入力前に監視条件を検査する。
\set monitor_password_input_allowed false
-- 単位付きの表示値ではなく、pg_settings の基本単位の値で比べる。読めない設定は拒否側に倒す。
SELECT COALESCE(COALESCE(current_setting('pg_stat_statements.track', true), 'none') <> 'all'
  AND current_setting('log_statement') <> 'all'
  -- 文が失敗した時の CONTEXT にも bind 値が出る。
  AND s.on_error_length = 0
  AND (s.parameter_length = 0
    OR (s.min_duration = -1
      AND (s.min_duration_sample = -1 OR s.statement_sample_rate = 0)
      AND s.transaction_sample_rate = 0))
  -- auto_explain は Query Parameters として値を出す。未読込なら GUC は無い。
  AND (COALESCE(current_setting('auto_explain.log_min_duration', true), '-1') = '-1'
    OR COALESCE(current_setting('auto_explain.log_parameter_max_length', true), '-1') = '0'), false)
  AS monitor_password_input_allowed
FROM (
  SELECT
    max(setting::numeric) FILTER (WHERE name = 'log_parameter_max_length_on_error') AS on_error_length,
    max(setting::numeric) FILTER (WHERE name = 'log_parameter_max_length') AS parameter_length,
    max(setting::numeric) FILTER (WHERE name = 'log_min_duration_statement') AS min_duration,
    max(setting::numeric) FILTER (WHERE name = 'log_min_duration_sample') AS min_duration_sample,
    max(setting::numeric) FILTER (WHERE name = 'log_statement_sample_rate') AS statement_sample_rate,
    max(setting::numeric) FILTER (WHERE name = 'log_transaction_sample_rate') AS transaction_sample_rate
  FROM pg_settings
) s
\gset
\if :{?monitor_password}
\if :monitor_password_input_allowed
  SELECT set_config('vars.monitor_password', $1, true) IS NOT NULL
  \bind :monitor_password
  \g
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'UNSAFE_MONITOR_PASSWORD_TELEMETRY' USING ERRCODE = '42501',
      HINT = 'log_statement と pg_stat_statements.track を all 以外、log_parameter_max_length_on_error を 0 にする。'
        || 'さらに log_parameter_max_length を 0 にするか、log_min_duration_statement と log_min_duration_sample を -1、'
        || 'log_transaction_sample_rate を 0 にする（auto_explain 読込時は auto_explain.log_min_duration を -1 にする）。';
  END $$;
\endif
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'INVALID_MONITOR_PASSWORD' USING ERRCODE = '22023';
  END $$;
\endif
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 履歴表より先に role だけ作ると、GRANT が対象を失って空の role だけ残る。
-- 適用ゲートの順序（表の導入 → role 作成）をここで強制する。
DO $$
BEGIN
  IF current_setting('vars.monitor_password') = '' THEN
    RAISE EXCEPTION 'INVALID_MONITOR_PASSWORD' USING ERRCODE = '22023';
  END IF;
  IF to_regclass('public.document_versions') IS NULL OR to_regclass('public.deleted_documents') IS NULL THEN
    RAISE EXCEPTION 'HISTORY_TABLES_MISSING' USING ERRCODE = '42P01',
      HINT = '履歴表の導入（document-history.md 適用ゲートの手順 1〜3）より先にこの role は作れない。';
  END IF;
END
$$;

DO $$
DECLARE
  monitor_oid oid;
  monitor_createdb boolean;
  monitor_createrole boolean;
  credential_lock_timeout text;
  credential_lock_ms numeric;
  deadlock_timeout_ms numeric;
  credential_wait_ms bigint;
BEGIN
  SELECT oid, rolcreatedb, rolcreaterole INTO monitor_oid, monitor_createdb, monitor_createrole
  FROM pg_roles WHERE rolname = current_setting('vars.monitor_role');
  -- 降格できない属性や所有権は、password・membership を変える前に拒否する。
  -- connlimit 0 や期限切れは人が意図して止めた形なので、黙って復活させない。
  IF EXISTS (SELECT FROM pg_roles WHERE oid = monitor_oid
    AND (rolname = SESSION_USER OR rolsuper OR rolreplication OR rolbypassrls OR rolconnlimit = 0
      OR rolvaliduntil <= clock_timestamp())) THEN
    RAISE EXCEPTION 'UNSAFE_MONITOR_ROLE' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = monitor_oid)
    OR EXISTS (SELECT FROM pg_namespace WHERE nspname IN ('public','skillsheet_private') AND nspowner = monitor_oid)
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public','skillsheet_private') AND c.relowner = monitor_oid)
    OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public','skillsheet_private') AND p.proowner = monitor_oid)
    OR EXISTS (SELECT FROM pg_largeobject_metadata WHERE lomowner = monitor_oid) THEN
    RAISE EXCEPTION 'UNSAFE_MONITOR_OWNERSHIP' USING ERRCODE = '42501';
  END IF;
  -- LOG の lock-wait 報告は例外処理より先に動的 PASSWORD 文を記録しうる。
  credential_lock_timeout := current_setting('lock_timeout');
  IF current_setting('log_lock_waits')::boolean THEN
    deadlock_timeout_ms := floor(EXTRACT(EPOCH FROM current_setting('deadlock_timeout')::interval) * 1000);
    IF deadlock_timeout_ms <= 1 THEN
      RAISE EXCEPTION 'UNSAFE_MONITOR_PASSWORD_LOGGING' USING ERRCODE = '42501';
    END IF;
    credential_wait_ms := greatest(1, floor(deadlock_timeout_ms / 2)::bigint);
    credential_lock_ms := EXTRACT(EPOCH FROM credential_lock_timeout::interval) * 1000;
  END IF;
  BEGIN
    IF credential_wait_ms IS NOT NULL
      AND (credential_lock_ms = 0 OR credential_lock_ms > credential_wait_ms) THEN
      PERFORM set_config('lock_timeout', credential_wait_ms::text || 'ms', true);
    END IF;
    IF monitor_oid IS NULL THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD %L',
        current_setting('vars.monitor_role'), current_setting('vars.monitor_password')
      );
    ELSE
      -- false の属性を再指定すると、不要な管理権限の検査が発生する。
      EXECUTE format(
        'ALTER ROLE %I LOGIN %s %s NOINHERIT PASSWORD %L',
        current_setting('vars.monitor_role'),
        CASE WHEN monitor_createdb THEN 'NOCREATEDB' ELSE '' END,
        CASE WHEN monitor_createrole THEN 'NOCREATEROLE' ELSE '' END,
        current_setting('vars.monitor_password')
      );
    END IF;
    PERFORM set_config('lock_timeout', credential_lock_timeout, true);
  EXCEPTION WHEN query_canceled OR assert_failure OR OTHERS THEN
    -- 元の動的 SQL や DETAIL を再掲すると PASSWORD がログへ出る。
    RAISE EXCEPTION 'MONITOR_ROLE_ATTRIBUTE_UPDATE_FAILED' USING ERRCODE = SQLSTATE;
  END;
END
$$;

-- monitor への・からの membership を除去（SET ROLE による境界迂回を防ぐ）。
-- 管理は管理接続から行うので、runtime と違って管理者側の任意の membership は残さない。
-- 既存のものだけ剥がす: 無関係な role への REVOKE は権限不足で失敗しうる。
-- PostgreSQL 16 以降では、非 superuser の CREATEROLE role が作った role へ
-- member=作成者・ADMIN・SET なし・INHERIT なしの行が bootstrap superuser から自動で付く。
-- 作成者自身では剥がせず、SET も INHERIT も効かない行なので、この1行だけは許可する。
DO $$
DECLARE
  m record;
  monitor_oid oid;
  installer_oid oid;
  bootstrap_superuser_oid constant oid := 10;
BEGIN
  -- ::regrole は引用符の無い入力を小文字へ畳む。CREATE ROLE の %I と同じ表記で
  -- 残るよう、catalog の rolname と完全一致で解決する。
  SELECT oid INTO monitor_oid FROM pg_roles WHERE rolname = current_setting('vars.monitor_role');
  SELECT oid INTO installer_oid FROM pg_roles WHERE rolname = current_user;
  IF monitor_oid IS NULL OR installer_oid IS NULL THEN
    RAISE EXCEPTION 'MONITOR_ROLE_RESOLUTION_FAILED' USING ERRCODE = '42704';
  END IF;
  FOR m IN
    SELECT am.roleid, am.member AS member_oid, am.grantor, r.rolname AS role, me.rolname AS member,
      g.rolname AS grantor_name, am.admin_option, am.set_option, am.inherit_option
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles me ON me.oid = am.member
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE r.rolname = current_setting('vars.monitor_role')
       OR me.rolname = current_setting('vars.monitor_role')
  LOOP
    -- PostgreSQL の自動行だけは bootstrap superuser（固定OID）を grantor に持つ。
    -- 同じ見た目へ寄せた手動行を自動行と混同しないよう grantor まで確かめる。
    IF m.roleid = monitor_oid AND m.member_oid = installer_oid AND m.grantor = bootstrap_superuser_oid
      AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option THEN
      CONTINUE;
    END IF;
    EXECUTE format('REVOKE %I FROM %I GRANTED BY %I CASCADE', m.role, m.member, m.grantor_name);
  END LOOP;
END
$$;

-- いったん public schema の権限を全除去してから宣言分だけ付け直すことで、
-- 残骸（他表への直接 SELECT や DML 等）も毎回消える。
-- public schema 自体の USAGE は PUBLIC 経由でどうせ残るが、宣言は明示しておく。
DO $$
BEGIN
  IF has_database_privilege(current_setting('vars.monitor_role'), current_database(), 'CREATE') THEN
    EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), current_setting('vars.monitor_role'));
  END IF;
  EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM %I', current_setting('vars.monitor_role'));
  EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM %I', current_setting('vars.monitor_role'));
  EXECUTE format('REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM %I', current_setting('vars.monitor_role'));
  EXECUTE format('REVOKE ALL PRIVILEGES ON SCHEMA public FROM %I', current_setting('vars.monitor_role'));
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', current_setting('vars.monitor_role'));
  EXECUTE format(
    'GRANT SELECT ON public.document_versions, public.deleted_documents TO %I',
    current_setting('vars.monitor_role'));
END
$$;


-- PostgreSQL の large object 関数は ACL が PUBLIC へ開いており、role 単位の DENY は無い。
-- READ WRITE を明示された時に監視資格情報で永続データを書けないよう、superuser の管理接続では
-- この DB の large object 関数の PUBLIC EXECUTE を剥がす。アプリ本体・境界関数は large object を
-- 使っていない。将来どうしても使う機能が出た時は、PUBLIC へ戻さず、監査したうえで専用 role へだけ GRANT する。
--
-- 本番（Neon）の管理接続は superuser ではなく、pg_catalog の組み込み関数は bootstrap
-- superuser（固定OID 10）の所有物なので、非 superuser はオーナーでも GRANT OPTION 保持者でもなく
-- 実 superuser でもないため、PUBLIC からの REVOKE が原理的にできない（PostgreSQL の権限モデル:
-- REVOKE は owner・GRANT OPTION 保持者・superuser のいずれかにしか許されない）。この経路を
-- MONITOR_LO_FUNCTIONS_PRIVILEGED で止めると、本番ではこの役目の install 自体が常に失敗し、
-- 読取専用 role を一切作れなくなる（#690 の must 指摘）。
-- そのため非 superuser の管理接続では、PUBLIC EXECUTE が残っていても install は止めず、
-- NOTICE で既知の残存リスクを明示するだけにする。残るリスクは「monitor 資格情報が漏洩し、
-- 明示的な READ WRITE transaction で使われた場合、large object 関数経由で永続データを書ける」
-- という一点に限られる（履歴2表への直接 DML・他 schema の読取は、この DO 節の前後にある
-- GRANT/REVOKE と末尾の検査で引き続き閉じている）。このリスクを無くす設計（Neon サポートへ
-- 一度だけの REVOKE 依頼・監視を固定の照会だけ返す経路に作り直す・資格情報の運用強化を受け入れる、等）の
-- 選択は本番・費用の判断が要るため、決定者を明記した上で doc/document-history-operation.md に残す
-- （2026-12-06 時点で未決定。決定者: 磯貝さん）。
DO $$
DECLARE
  f record;
  installer_is_super boolean;
BEGIN
  SELECT rolsuper INTO installer_is_super FROM pg_roles WHERE rolname = current_user;
  IF installer_is_super THEN
    FOR f IN
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'pg_catalog' AND (p.proname ~ '^lo_' OR p.proname IN ('loread','lowrite'))
    LOOP
      EXECUTE format('REVOKE EXECUTE ON FUNCTION pg_catalog.%I(%s) FROM PUBLIC', f.proname, f.args);
    END LOOP;
  ELSIF EXISTS (
    SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE n.nspname = 'pg_catalog' AND (p.proname ~ '^lo_' OR p.proname IN ('loread','lowrite'))
      AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE NOTICE 'MONITOR_LO_FUNCTIONS_PUBLIC_EXECUTE_RESIDUAL'
      USING HINT = '非 superuser の管理接続では large object 関数（pg_catalog.lo_* / loread / lowrite）の'
        || ' PUBLIC EXECUTE を剥がせない（所有者が bootstrap superuser のため、REVOKE の権限が無い）。'
        || ' monitor 資格情報が漏洩し明示的な READ WRITE transaction で使われると、large object 経由で'
        || ' 永続データを書ける残存リスクがある。閉じる設計の選定は本番・費用の判断が要るため'
        || ' doc/document-history-operation.md の記載と決定者（磯貝さん）の判断を待つ。';
  END IF;
END
$$;

-- 新規 transaction の既定を READ ONLY に固定する。collector は PGOPTIONS でも同じ指定を
-- 付けるが、role 側にも置いて、どちらか片方だけが外れても既定値は READ ONLY にする
-- （照会は READ ONLY で取る決まり: document-history-operation.md）。これは既定値で、
-- 明示的な READ WRITE transaction の開始を禁止するものではない。履歴表への書込みは
-- ACL が拒否する。role に残ったほかの GUC は管理者の設定として保持し、ここでは触れない。
DO $$
BEGIN
  -- database 固有の設定は role 全体の設定より優先される。off が残っていると
  -- この DB への新規接続が writable になるので、対象 DB 固有の値だけを除去する。
  EXECUTE format(
    'ALTER ROLE %I IN DATABASE %I RESET default_transaction_read_only',
    current_setting('vars.monitor_role'), current_database());
  EXECUTE format('ALTER ROLE %I SET default_transaction_read_only = on', current_setting('vars.monitor_role'));
END
$$;

-- PUBLIC 等の継承権限は直接 REVOKE だけでは消えない。共有権限を勝手に変更せず停止する。
-- pg_catalog・information_schema は誰でも読める基盤なので対象外とし、それ以外の
-- ユーザー schema は public / skillsheet_private に限らず検査する。
DO $$
DECLARE
  monitor_oid oid;
  installer_oid oid;
  installer_is_super boolean;
BEGIN
  SELECT oid INTO monitor_oid FROM pg_roles WHERE rolname = current_setting('vars.monitor_role');
  SELECT oid INTO installer_oid FROM pg_roles WHERE rolname = current_user;
  SELECT rolsuper INTO installer_is_super FROM pg_roles WHERE rolname = current_user;
  IF monitor_oid IS NULL OR installer_oid IS NULL THEN
    RAISE EXCEPTION 'MONITOR_ROLE_RESOLUTION_FAILED' USING ERRCODE = '42704';
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members am
    WHERE (am.member = monitor_oid OR am.roleid = monitor_oid)
      AND NOT (am.roleid = monitor_oid AND am.member = installer_oid
        AND am.admin_option AND NOT am.set_option AND NOT am.inherit_option))
    -- 履歴2表には SELECT 以外を持たない。読取権限を他 role へ配れる SELECT WITH GRANT OPTION も残さない。
    OR has_table_privilege(monitor_oid, 'public.document_versions', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,SELECT WITH GRANT OPTION')
    OR has_table_privilege(monitor_oid, 'public.deleted_documents', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,SELECT WITH GRANT OPTION')
    OR has_any_column_privilege(monitor_oid, 'public.document_versions', 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
    OR has_any_column_privilege(monitor_oid, 'public.deleted_documents', 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
    -- 履歴2表以外は、view・matview・foreign table・列 ACL も含め一切持たない。
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f')
        AND NOT (n.nspname = 'public' AND c.relname IN ('document_versions','deleted_documents'))
        AND (has_table_privilege(monitor_oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(monitor_oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')))
    -- sequence だけに見せる。CASE を外すと planner が filter より先に関数を評価し、
    -- sequence でない行（toast 等）で "is not a sequence" になる。
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind = 'S'
        AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(monitor_oid, c.oid, 'SELECT,USAGE,UPDATE') ELSE false END)
    OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND has_function_privilege(monitor_oid, p.oid, 'EXECUTE')
        AND (n.nspname = 'skillsheet_private' OR p.prosecdef))
    -- 明示された将来テーブル/sequence への自動 grant も、role/PUBLIC 経由の漏洩として停止する。
    OR EXISTS (SELECT FROM pg_default_acl d
      LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      WHERE d.defaclobjtype IN ('r','S')
        AND (d.defaclnamespace = 0 OR (n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'))
        AND a.grantee IN (0, monitor_oid)
        AND a.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN','USAGE'))
    -- large object 関数の EXECUTE は、monitor_oid 個別への明示 GRANT なら常に漏洩として止める。
    -- PUBLIC 経由（grantee=0）は、superuser の管理接続（剥がせたはずなのに残っている＝バグ）の
    -- 時だけ止める。非 superuser は剥がす権限自体が無いため、ここで止めても直せない
    -- （解消は doc/document-history-operation.md の残存リスクの記載と決定者の判断に委ねる）。
    OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
      WHERE n.nspname = 'pg_catalog' AND (p.proname ~ '^lo_' OR p.proname IN ('loread','lowrite'))
        AND acl.privilege_type = 'EXECUTE'
        AND (acl.grantee = monitor_oid OR (installer_is_super AND acl.grantee = 0)))
    OR has_database_privilege(monitor_oid, current_database(), 'CREATE')
    OR has_schema_privilege(monitor_oid, 'public', 'CREATE')
    OR EXISTS (SELECT FROM pg_namespace n
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND n.nspname <> 'public'
        AND has_schema_privilege(monitor_oid, n.oid, 'USAGE,CREATE'))
    -- 宣言した READ ONLY の固定が残っていない時も停止する（照会の既定が writable になるため）。
    OR NOT EXISTS (SELECT FROM pg_db_role_setting s
      WHERE s.setrole = monitor_oid AND s.setdatabase = 0
        AND 'default_transaction_read_only=on' = ANY (s.setconfig)) THEN
    RAISE EXCEPTION 'MONITOR_PERMISSION_LEAK' USING ERRCODE = '42501',
      HINT = 'membership・宣言外の権限・default_transaction_read_only のどれかが宣言と違う。'
        || 'skillsheet_private 側の権限は境界 owner の持ち物なので、この script では剥がせない。人が権限を確かめて剥がす。';
  END IF;
  -- MAINTAIN は PG17 で追加されたため、PG16 では評価しない。
  IF current_setting('server_version_num')::integer >= 170000 THEN
    IF EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','v','m','f')
        AND has_table_privilege(monitor_oid, c.oid, 'MAINTAIN')) THEN
      RAISE EXCEPTION 'MONITOR_PERMISSION_LEAK' USING ERRCODE = '42501';
    END IF;
  END IF;
END
$$;

COMMIT;
