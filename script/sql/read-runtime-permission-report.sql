-- runtime role の実効権限を読み取りだけで report へ出す。
-- 本文データ・password・owner_id は読まない。psql 変数 runtime_role を省略すると skillsheet_runtime。
-- 使い方:
--   psql -X -q -At -v ON_ERROR_STOP=1 -v runtime_role=skillsheet_runtime \
--     -f script/sql/read-runtime-permission-report.sql
\if :{?runtime_role}
\else
  \set runtime_role skillsheet_runtime
\endif

WITH params AS (
  SELECT :'runtime_role'::text AS runtime_role
), runtime AS (
  SELECT r.oid, r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb,
    r.rolcanlogin, r.rolreplication, r.rolbypassrls
  FROM pg_catalog.pg_roles r JOIN params ON r.rolname = params.runtime_role
), database_fact AS (
  SELECT datname, datdba AS owner_oid, pg_catalog.pg_get_userbyid(datdba) AS owner_name
  FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
), allowed_dml_tables(table_name) AS (
  VALUES
    ('user'), ('session'), ('account'), ('verification'), ('jwks'), ('viewer_login_attempt'),
    ('drive_destination'), ('oauth_client'), ('oauth_client_assertion'), ('oauth_client_resource'),
    ('oauth_consent'), ('oauth_access_token'), ('oauth_refresh_token'), ('oauth_resource')
), relation_scope AS (
  SELECT c.oid, n.nspname AS schema_name, c.relname AS relation_only_name,
    n.nspname || '.' || c.relname AS relation_name, pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
    c.relkind,
    n.nspname = 'public' AND c.relname IN (SELECT table_name FROM allowed_dml_tables) AS expects_runtime_dml
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'skillsheet_private') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
), table_privileges(privilege) AS (
  SELECT privilege FROM (VALUES
    ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER'), ('MAINTAIN')
  ) AS all_privileges(privilege)
  -- PG16にはMAINTAINがない。権限関数へ渡す行だけを版で絞り、未知 privilege のエラーを避ける。
  WHERE privilege <> 'MAINTAIN' OR pg_catalog.current_setting('server_version_num')::integer >= 170000
), table_matrix AS (
  SELECT s.*, p.privilege,
    s.expects_runtime_dml AND p.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE') AS expected_allowed,
    pg_catalog.has_table_privilege(runtime.oid, s.oid, p.privilege) AS actual_allowed
  FROM relation_scope s CROSS JOIN table_privileges p LEFT JOIN runtime ON true
), table_summary AS (
  SELECT oid, schema_name, relation_only_name, relation_name, owner_name, relkind, expects_runtime_dml,
    COALESCE(pg_catalog.jsonb_agg(privilege ORDER BY privilege) FILTER (WHERE actual_allowed IS TRUE AND NOT expected_allowed), '[]'::jsonb) AS unexpected_table_privileges,
    COALESCE(pg_catalog.jsonb_agg(privilege ORDER BY privilege) FILTER (WHERE expected_allowed AND actual_allowed IS NOT TRUE), '[]'::jsonb) AS missing_table_privileges,
    pg_catalog.bool_or(actual_allowed IS DISTINCT FROM expected_allowed) AS table_mismatch
  FROM table_matrix
  GROUP BY oid, schema_name, relation_only_name, relation_name, owner_name, relkind, expects_runtime_dml
), column_privileges(privilege) AS (
  VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')
), column_matrix AS (
  SELECT s.oid, s.relation_name, p.privilege,
    s.expects_runtime_dml AND p.privilege IN ('SELECT', 'INSERT', 'UPDATE') AS expected_allowed,
    pg_catalog.bool_or(pg_catalog.has_column_privilege(runtime.oid, s.oid, a.attnum, p.privilege)) AS actual_allowed
  FROM relation_scope s
  CROSS JOIN column_privileges p
  JOIN pg_catalog.pg_attribute a ON a.attrelid = s.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN runtime ON true
  GROUP BY s.oid, s.relation_name, s.expects_runtime_dml, p.privilege
), column_summary AS (
  SELECT oid, relation_name,
    COALESCE(pg_catalog.jsonb_agg(privilege ORDER BY privilege) FILTER (WHERE actual_allowed IS TRUE AND NOT expected_allowed), '[]'::jsonb) AS unexpected_column_privileges,
    COALESCE(pg_catalog.jsonb_agg(privilege ORDER BY privilege) FILTER (WHERE expected_allowed AND actual_allowed IS NOT TRUE), '[]'::jsonb) AS missing_column_privileges,
    pg_catalog.bool_or(actual_allowed IS DISTINCT FROM expected_allowed) AS column_mismatch
  FROM column_matrix
  GROUP BY oid, relation_name
), relation_report AS (
  SELECT t.relation_name, t.owner_name, t.relkind, t.expects_runtime_dml,
    t.unexpected_table_privileges, t.missing_table_privileges,
    COALESCE(c.unexpected_column_privileges, '[]'::jsonb) AS unexpected_column_privileges,
    COALESCE(c.missing_column_privileges, '[]'::jsonb) AS missing_column_privileges,
    NOT COALESCE(t.table_mismatch, false) AND NOT COALESCE(c.column_mismatch, false) AS ok
  -- 列を持たない table でも table 権限の漏れを落とさない。列側の集計は無くてよい。
  FROM table_summary t LEFT JOIN column_summary c USING (oid, relation_name)
), expected_runtime_functions(function_signature) AS (
  VALUES
    ('skillsheet_private.read_snapshot(uuid,text)'),
    ('skillsheet_private.list_sheets(text)'),
    ('skillsheet_private.replace_sheet(uuid,text,text,jsonb,text)'),
    ('skillsheet_private.create_sheet(uuid,text,jsonb,text)'),
    ('skillsheet_private.delete_sheet(uuid,text,text)'),
    ('skillsheet_private.history_list(uuid,text,integer,text)'),
    ('skillsheet_private.history_read(uuid,text,text)'),
    ('skillsheet_private.history_count_after(uuid,text,text,text)'),
    ('skillsheet_private.history_restore(uuid,text,text,text)'),
    ('skillsheet_private.deleted_document_list(text)'),
    ('skillsheet_private.restore_deleted_document(uuid,text,text)')
), function_scope AS (
  -- regprocedure の表示は search_path で schema 名が消える。owner 判定と同じ文字列が
  -- 接続環境で変わらないよう、schema 付きの識別子へ組み立て直す。
  SELECT p.oid,
    pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(p.proname)
      || '(' || pg_catalog.replace(pg_catalog.oidvectortypes(p.proargtypes), ', ', ',') || ')' AS function_signature,
    p.proname,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name, p.prosecdef,
    pg_catalog.has_function_privilege(runtime.oid, p.oid, 'EXECUTE') AS runtime_execute,
    EXISTS (
      SELECT FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
      WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
    ) AS public_execute
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  LEFT JOIN runtime ON true
  WHERE n.nspname = 'skillsheet_private'
), function_report AS (
  SELECT function_signature, owner_name, prosecdef, runtime_execute, public_execute,
    function_signature IN (SELECT expected_runtime_functions.function_signature FROM expected_runtime_functions) AS expected_runtime_execute,
    CASE function_signature
      WHEN 'skillsheet_private.read_snapshot(uuid,text)' THEN 'skillsheet_document_reader'
      WHEN 'skillsheet_private.list_sheets(text)' THEN 'skillsheet_document_reader'
      WHEN 'skillsheet_private.replace_sheet(uuid,text,text,jsonb,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.create_sheet(uuid,text,jsonb,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.delete_sheet(uuid,text,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.checked_blocks(jsonb)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.capture_document(uuid,text,bigint,text,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.capture_document_blocks()' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.capture_document_trigger()' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.history_owner(text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.history_list(uuid,text,integer,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.history_read(uuid,text,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.history_count_after(uuid,text,text,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.history_restore(uuid,text,text,text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.deleted_document_list(text)' THEN 'skillsheet_document_writer'
      WHEN 'skillsheet_private.restore_deleted_document(uuid,text,text)' THEN 'skillsheet_document_writer'
    END AS expected_owner
  FROM function_scope
), function_eval AS (
  SELECT function_signature, owner_name, prosecdef, runtime_execute, public_execute,
    expected_runtime_execute, expected_owner,
    runtime_execute IS DISTINCT FROM expected_runtime_execute
      OR (expected_owner IS NOT NULL AND owner_name IS DISTINCT FROM expected_owner)
      OR (expected_runtime_execute AND NOT prosecdef) AS mismatch
  FROM function_report
), public_definer_report AS (
  SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(p.proname)
      || '(' || pg_catalog.replace(pg_catalog.oidvectortypes(p.proargtypes), ', ', ',') || ')' AS function_signature,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    pg_catalog.has_function_privilege(runtime.oid, p.oid, 'EXECUTE') AS runtime_execute
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  LEFT JOIN runtime ON true
  WHERE n.nspname = 'public' AND p.prosecdef
), sequence_privileges(privilege) AS (
  VALUES ('SELECT'), ('USAGE'), ('UPDATE')
), sequence_matrix AS (
  SELECT c.oid, n.nspname || '.' || c.relname AS sequence_name, pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
    p.privilege, pg_catalog.has_sequence_privilege(runtime.oid, c.oid, p.privilege) AS actual_allowed
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN sequence_privileges p LEFT JOIN runtime ON true
  WHERE n.nspname IN ('public', 'skillsheet_private') AND c.relkind = 'S'
), sequence_report AS (
  SELECT oid, sequence_name, owner_name,
    COALESCE(pg_catalog.jsonb_agg(privilege ORDER BY privilege) FILTER (WHERE actual_allowed IS TRUE), '[]'::jsonb) AS unexpected_sequence_privileges,
    pg_catalog.bool_or(actual_allowed IS TRUE) AS mismatch
  FROM sequence_matrix
  GROUP BY oid, sequence_name, owner_name
), membership_rows AS (
  SELECT role_owner.rolname AS role_name, member.rolname AS member_name, grantor.rolname AS grantor_name,
    am.admin_option, am.inherit_option, am.set_option, am.roleid, am.member
  FROM pg_catalog.pg_auth_members am
  JOIN pg_catalog.pg_roles role_owner ON role_owner.oid = am.roleid
  JOIN pg_catalog.pg_roles member ON member.oid = am.member
  JOIN pg_catalog.pg_roles grantor ON grantor.oid = am.grantor
  JOIN params ON role_owner.rolname = params.runtime_role OR member.rolname = params.runtime_role
), membership_eval AS (
  SELECT m.*,
    m.member = runtime.oid
      OR (m.roleid = runtime.oid AND (
        m.member <> database_fact.owner_oid OR m.inherit_option OR m.set_option
      )) AS mismatch
  FROM membership_rows m CROSS JOIN database_fact LEFT JOIN runtime ON true
), default_owner_roles(owner_oid, object_type) AS (
  -- 関数や relation を1つも持たず CREATE 権だけを持つ role も、後から object を作れる。
  -- 既存 object の owner や pg_default_acl の行から拾うと、その role の組込み既定
  -- （関数の PUBLIC EXECUTE）を見落とすため、role 全件を型ごとに並べて CREATE 権で絞る。
  -- pg_database_owner も public schema など object の owner になり得るため、検査から外さない。
  SELECT r.oid, t.object_type
  FROM pg_catalog.pg_roles r CROSS JOIN (VALUES ('f'::text), ('r'::text), ('S'::text)) AS t(object_type)
), default_target_schemas(schema_oid, schema_name) AS (
  SELECT oid, nspname FROM pg_catalog.pg_namespace WHERE nspname IN ('public', 'skillsheet_private')
), effective_default_acl AS (
  -- pg_default_acl に行が無い時は組込み既定へ戻る。関数はそこに PUBLIC EXECUTE を含む。
  -- schema 別の行は global/built-in の権限を消せず、追加だけなので ACL を合成する。
  SELECT owner.owner_oid, pg_catalog.pg_get_userbyid(owner.owner_oid) AS owner_role,
    schema.schema_name, owner.object_type,
    COALESCE(global_acl.defaclacl, pg_catalog.acldefault(owner.object_type::"char", owner.owner_oid))
      || COALESCE(schema_acl.defaclacl, '{}'::aclitem[]) AS effective_acl
  FROM default_owner_roles owner
  CROSS JOIN default_target_schemas schema
  LEFT JOIN pg_catalog.pg_default_acl global_acl
    ON global_acl.defaclrole = owner.owner_oid
    AND global_acl.defaclnamespace = 0
    AND global_acl.defaclobjtype::text = owner.object_type
  LEFT JOIN pg_catalog.pg_default_acl schema_acl
    ON schema_acl.defaclrole = owner.owner_oid
    AND schema_acl.defaclnamespace = schema.schema_oid
    AND schema_acl.defaclobjtype::text = owner.object_type
  -- CREATE 権の無い role はその schema に object を作れない。ありえない作成経路まで
  -- 漏れとすると、直すべき本当の default ACL がノイズへ埋もれる。
  WHERE pg_catalog.has_schema_privilege(owner.owner_oid, schema.schema_oid, 'CREATE')
), default_acl_leaks AS (
  SELECT DISTINCT owner_role, schema_name, object_type,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type
  FROM effective_default_acl
  CROSS JOIN LATERAL pg_catalog.aclexplode(effective_acl) acl
  LEFT JOIN runtime ON true
  WHERE acl.grantee IN (0, runtime.oid)
    AND (
      (object_type = 'f' AND acl.privilege_type = 'EXECUTE')
      OR (object_type IN ('r', 'S') AND acl.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN', 'USAGE'))
    )
), missing_runtime_dml_tables AS (
  SELECT table_name
  FROM allowed_dml_tables
  WHERE pg_catalog.to_regclass(pg_catalog.format('public.%I', table_name)) IS NULL
), missing_runtime_functions AS (
  SELECT function_signature
  FROM expected_runtime_functions
  WHERE pg_catalog.to_regprocedure(function_signature) IS NULL
), measurements AS (
  SELECT
    runtime.oid IS NOT NULL AS runtime_exists,
    COALESCE(runtime.rolcanlogin, false)
      AND NOT COALESCE(runtime.rolsuper, true)
      AND NOT COALESCE(runtime.rolinherit, true)
      AND NOT COALESCE(runtime.rolcreaterole, true)
      AND NOT COALESCE(runtime.rolcreatedb, true)
      AND NOT COALESCE(runtime.rolreplication, true)
      AND NOT COALESCE(runtime.rolbypassrls, true) AS role_attributes_ok,
    (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_namespace n
      WHERE n.nspname IN ('public', 'skillsheet_private') AND n.nspowner = runtime.oid
    ) + (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'skillsheet_private') AND c.relowner = runtime.oid
    ) + (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'skillsheet_private') AND p.proowner = runtime.oid
    ) + (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database() AND d.datdba = runtime.oid
    ) AS ownership_violations,
    (SELECT pg_catalog.count(*) FROM membership_eval WHERE mismatch) AS membership_violations,
    (SELECT pg_catalog.count(*) FROM skillsheet_private.principals p JOIN params ON p.login_name = params.runtime_role) AS principal_mapping_count,
    pg_catalog.has_database_privilege(runtime.oid, pg_catalog.current_database(), 'CONNECT') AS database_connect,
    pg_catalog.has_database_privilege(runtime.oid, pg_catalog.current_database(), 'CREATE') AS database_create,
    pg_catalog.has_database_privilege(runtime.oid, pg_catalog.current_database(), 'TEMP') AS database_temp,
    pg_catalog.has_schema_privilege(runtime.oid, 'public', 'USAGE') AS public_usage,
    pg_catalog.has_schema_privilege(runtime.oid, 'public', 'CREATE') AS public_create,
    pg_catalog.has_schema_privilege(runtime.oid, 'skillsheet_private', 'USAGE') AS private_usage,
    pg_catalog.has_schema_privilege(runtime.oid, 'skillsheet_private', 'CREATE') AS private_create,
    (SELECT pg_catalog.count(*) FROM relation_report WHERE NOT ok) AS relation_violations,
    (SELECT pg_catalog.count(*) FROM function_eval WHERE mismatch) AS function_violations,
    (SELECT pg_catalog.count(*) FROM function_eval WHERE public_execute) AS function_public_execute_count,
    (SELECT pg_catalog.count(*) FROM public_definer_report WHERE runtime_execute IS TRUE) AS public_definer_violations,
    (SELECT pg_catalog.count(*) FROM sequence_report WHERE mismatch) AS sequence_violations,
    (SELECT pg_catalog.count(*) FROM default_acl_leaks) AS default_acl_leak_count
  FROM params LEFT JOIN runtime ON true
), check_rows AS (
  SELECT 'runtime_role_exists'::text AS check_name, runtime_exists AS ok,
    pg_catalog.jsonb_build_object('runtime_role', (SELECT runtime_role FROM params)) AS detail FROM measurements
  UNION ALL
  SELECT 'runtime_role_attributes', role_attributes_ok,
    pg_catalog.jsonb_build_object('expected', 'login only; no inherit/superuser/createdb/createrole/replication/bypassrls') FROM measurements
  UNION ALL
  SELECT 'runtime_object_ownership', ownership_violations = 0,
    pg_catalog.jsonb_build_object('violations', ownership_violations) FROM measurements
  UNION ALL
  SELECT 'runtime_membership', membership_violations = 0,
    pg_catalog.jsonb_build_object('violations', membership_violations) FROM measurements
  UNION ALL
  SELECT 'principal_mapping', principal_mapping_count = 1,
    pg_catalog.jsonb_build_object('rows', principal_mapping_count) FROM measurements
  UNION ALL
  SELECT 'database_privileges', database_connect IS TRUE AND database_create IS FALSE,
    pg_catalog.jsonb_build_object('connect', database_connect, 'create', database_create, 'temp', database_temp) FROM measurements
  UNION ALL
  SELECT 'schema_privileges', public_usage IS TRUE AND private_usage IS TRUE
      AND public_create IS FALSE AND private_create IS FALSE,
    pg_catalog.jsonb_build_object('public_usage', public_usage, 'public_create', public_create,
      'private_usage', private_usage, 'private_create', private_create) FROM measurements
  UNION ALL
  SELECT 'relation_privileges', relation_violations = 0,
    pg_catalog.jsonb_build_object('violations', relation_violations) FROM measurements
  UNION ALL
  SELECT 'function_privileges', function_violations = 0,
    pg_catalog.jsonb_build_object('violations', function_violations) FROM measurements
  UNION ALL
  SELECT 'function_public_execute', function_public_execute_count = 0,
    pg_catalog.jsonb_build_object('violations', function_public_execute_count) FROM measurements
  UNION ALL
  SELECT 'public_security_definer_execute', public_definer_violations = 0,
    pg_catalog.jsonb_build_object('violations', public_definer_violations) FROM measurements
  UNION ALL
  SELECT 'sequence_privileges', sequence_violations = 0,
    pg_catalog.jsonb_build_object('violations', sequence_violations) FROM measurements
  UNION ALL
  SELECT 'default_acl', default_acl_leak_count = 0,
    pg_catalog.jsonb_build_object('violations', default_acl_leak_count) FROM measurements
), check_summary AS (
  SELECT pg_catalog.bool_and(ok) AS ok,
    pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('name', check_name, 'ok', ok, 'detail', detail) ORDER BY check_name) AS checks
  FROM check_rows
)
SELECT pg_catalog.jsonb_pretty(pg_catalog.jsonb_build_object(
  'ok', check_summary.ok,
  'runtime_role', params.runtime_role,
  'database', pg_catalog.jsonb_build_object(
    'name', database_fact.datname,
    'owner', database_fact.owner_name,
    'server_version', pg_catalog.current_setting('server_version'),
    'transaction_read_only', pg_catalog.current_setting('transaction_read_only')
  ),
  'role_attributes', COALESCE((
    SELECT pg_catalog.jsonb_build_object(
      'login', runtime.rolcanlogin,
      'superuser', runtime.rolsuper,
      'inherit', runtime.rolinherit,
      'createrole', runtime.rolcreaterole,
      'createdb', runtime.rolcreatedb,
      'replication', runtime.rolreplication,
      'bypassrls', runtime.rolbypassrls
    ) FROM runtime
  ), pg_catalog.jsonb_build_object('exists', false)),
  'schema_privileges', pg_catalog.jsonb_build_object(
    'database_connect', measurements.database_connect,
    'database_create', measurements.database_create,
    'database_temp', measurements.database_temp,
    'public_usage', measurements.public_usage,
    'public_create', measurements.public_create,
    'private_usage', measurements.private_usage,
    'private_create', measurements.private_create
  ),
  'principal_mapping_count', measurements.principal_mapping_count,
  'missing_runtime_dml_tables', COALESCE((
    SELECT pg_catalog.jsonb_agg(table_name ORDER BY table_name) FROM missing_runtime_dml_tables
  ), '[]'::jsonb),
  'missing_runtime_functions', COALESCE((
    SELECT pg_catalog.jsonb_agg(function_signature ORDER BY function_signature) FROM missing_runtime_functions
  ), '[]'::jsonb),
  'checks', check_summary.checks,
  'relations', COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'relation', relation_name,
      'owner', owner_name,
      'kind', relkind,
      'expects_runtime_dml', expects_runtime_dml,
      'unexpected_table_privileges', unexpected_table_privileges,
      'missing_table_privileges', missing_table_privileges,
      'unexpected_column_privileges', unexpected_column_privileges,
      'missing_column_privileges', missing_column_privileges,
      'ok', ok
    ) ORDER BY relation_name) FROM relation_report
  ), '[]'::jsonb),
  'functions', COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'function', function_signature,
      'owner', owner_name,
      'expected_owner', expected_owner,
      'security_definer', prosecdef,
      'runtime_execute', runtime_execute,
      'expected_runtime_execute', expected_runtime_execute,
      'public_execute', public_execute,
      'ok', NOT mismatch AND NOT public_execute
    ) ORDER BY function_signature) FROM function_eval
  ), '[]'::jsonb),
  'public_security_definer_functions', COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'function', function_signature,
      'owner', owner_name,
      'runtime_execute', runtime_execute,
      'ok', runtime_execute IS NOT TRUE
    ) ORDER BY function_signature) FROM public_definer_report
  ), '[]'::jsonb),
  'sequences', COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'sequence', sequence_name,
      'owner', owner_name,
      'unexpected_sequence_privileges', unexpected_sequence_privileges,
      'ok', NOT mismatch
    ) ORDER BY sequence_name) FROM sequence_report
  ), '[]'::jsonb),
  'memberships', COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'role', role_name,
      'member', member_name,
      'grantor', grantor_name,
      'admin_option', admin_option,
      'inherit_option', inherit_option,
      'set_option', set_option,
      'ok', NOT mismatch
    ) ORDER BY role_name, member_name, grantor_name) FROM membership_eval
  ), '[]'::jsonb),
  'default_acl_leaks', COALESCE((
    SELECT pg_catalog.jsonb_agg(to_jsonb(default_acl_leaks) ORDER BY owner_role, schema_name, object_type, grantee, privilege_type)
    FROM default_acl_leaks
  ), '[]'::jsonb)
)) AS report
FROM params, database_fact, measurements, check_summary;
