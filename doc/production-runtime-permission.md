# 本番 DB の runtime 実効権限の読み取り記録

#596 のうち、既定シート不正時の回帰試験は PR #600 で入っている。この文書は残りの「本番 DB の接続先・owner・実効権限」を、書き込みなしで確かめた記録。

> [!WARNING]
> 2026-12-04 の再照会では、既存 object の権限は期待どおりだったが、将来 `skillsheet_document_reader` が `skillsheet_private` に作る関数へ PostgreSQL の組込み既定で PUBLIC EXECUTE が付く状態だった。本番への是正は書き込みになるためこの PR では行っていない。

## 照会の条件

- 初回: 2026-12-02 18:15 UTC（2026-12-03 03:15 JST）
- 再照会: 2026-12-04 07:30 UTC（2026-12-04 16:30 JST）。初回の SQL は default ACL の組込み既定を見落としていたため、修正後の SQL で読み直した
- Neon project: `cool-boat-26004396`
- branch: `main`（`br-empty-forest-aqe1538i`）
- database: `neondb`
- 照会に使った接続先: `ep-solitary-pine-aqt46uyc-pooler.c-8.us-east-1.aws.neon.tech`
- 照会に使った接続 role: `neondb_owner`（`current_user` で確認）
- PostgreSQL: 17.12
- 照会方法: `PGOPTIONS=--default_transaction_read_only=on` を付けて `script/sql/read-runtime-permission-report.sql` を実行。report 上も `transaction_read_only=on`
- 秘密値・シート本文・タイトル・`owner_id` の値は記録していない

接続文字列の host・database・user は秘密ではないが、password は秘密なのでここにも PR にも書かない。照会には 1Password の「skillsheet-viewer Neon DATABASE_URL」を権限 600 の一時ファイルへ入れ、終了後に消した。

## 結果

`report.ok=false`。13 項目中 12 項目は合格で、`default_acl` だけが不合格だった。public schema には SECURITY DEFINER 関数が無かった。

### 接続先と owner

| 対象 | owner |
| --- | --- |
| database `neondb` | `neondb_owner` |
| schema `public` | `pg_database_owner` |
| schema `skillsheet_private` | `skillsheet_document_reader` |
| public の各 table | `neondb_owner` |
| `skillsheet_private.principals` | `skillsheet_document_reader` |

### runtime role の属性と membership

`skillsheet_runtime` は login だけが有効で、次は全部 false だった: superuser・inherit・createrole・createdb・replication・bypassrls。

`skillsheet_runtime` 自身はどの role の member でもない。逆方向の membership として、`neondb_owner` が `skillsheet_runtime` の member になっている行が 1 件ある（grantor `cloud_admin`、admin option true、inherit false、set false）。これは管理側が runtime を管理するための行で、`skillsheet_runtime` へ reader/writer の権限を継承させるものではない。set も inherit も無効なので、管理側がこの membership から runtime へ切り替わる経路にもなっていない。

`skillsheet_private.principals` には `skillsheet_runtime` の写像が 1 行だけあり、`owner_id` は空ではない。値そのものは公開記録へ出さない。

### schema / table / sequence の実効権限

| 対象 | 実測 |
| --- | --- |
| database | CONNECT あり、CREATE なし |
| schema `public` | USAGE あり、CREATE なし |
| schema `skillsheet_private` | USAGE あり、CREATE なし |
| 認証・OAuth・閲覧制限の 13 table | SELECT・INSERT・UPDATE・DELETE だけあり、TRUNCATE・REFERENCES・TRIGGER・MAINTAIN はなし |
| `public.skill_sheets` / `public.blocks` / `public.skillsheet_state` / `skillsheet_private.principals` / `public.real_volume_demo_fixtures` | table・column の両方で runtime の権限なし |
| sequence | public・skillsheet_private に存在しない。漏れもなし |
| default ACL | **不合格**。`skillsheet_document_reader` が `skillsheet_private` に今後作る関数へ PUBLIC EXECUTE が付く |

対象の 13 table は `user`・`session`・`account`・`verification`・`jwks`・`viewer_login_attempt`・`oauth_client`・`oauth_client_assertion`・`oauth_client_resource`・`oauth_consent`・`oauth_access_token`・`oauth_refresh_token`・`oauth_resource`。

### 関数の owner と実効権限

| 関数 | owner | SECURITY DEFINER | runtime EXECUTE | PUBLIC EXECUTE |
| --- | --- | --- | --- | --- |
| `skillsheet_private.read_snapshot(uuid,text)` | `skillsheet_document_reader` | true | true | false |
| `skillsheet_private.list_sheets(text)` | `skillsheet_document_reader` | true | true | false |
| `skillsheet_private.replace_sheet(uuid,text,text,jsonb,text)` | `skillsheet_document_writer` | true | true | false |
| `skillsheet_private.create_sheet(uuid,text,jsonb,text)` | `skillsheet_document_writer` | true | true | false |
| `skillsheet_private.delete_sheet(uuid,text,text)` | `skillsheet_document_writer` | true | true | false |
| `skillsheet_private.checked_blocks(jsonb)` | `skillsheet_document_writer` | false | false | false |

### default ACL の不合格

PostgreSQL の default ACL では、schema 限定の `REVOKE` は組込み既定の PUBLIC EXECUTE を消せない。実際の catalog にも runtime/PUBLIC へ権限を足す明示行は無かったが、行が無い場合の組込み既定まで計算すると、`skillsheet_document_reader` が `skillsheet_private` に作る将来の関数には PUBLIC EXECUTE が付く。

この PR では installer 側を直し、今後の導入では reader/writer 両方について全局の default ACL から PUBLIC EXECUTE を外すようにした。ただし、既に本番へ適用済みの状態を変えるには `ALTER DEFAULT PRIVILEGES` の実行が要る。これは本番書き込みなので、この PR の読み取り範囲では行っていない。

report は、関数や relation を1つも持たず schema への CREATE 権だけを持つ role も、後から作る object の既定権限の評価対象にしている。DB owner や管理 role（`neondb_owner` など）も CREATE 権を持つので対象になる。installer が変えるのは reader/writer の既定だけなので、管理 role の既定を `ALTER DEFAULT PRIVILEGES FOR ROLE <管理 role> REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` で取り消すまでは、本番の `default_acl` は合格にならない。合成 cluster の試験は、この是正を済ませた状態を正常の基準にしている。

## 今回の範囲外・残る確認

- 本番には `drive_destination` table と履歴 table（`document_versions`・`deleted_documents`）がまだ無い。履歴公開関数 6 件も無い。report は missing として次を返した: `drive_destination`、`history_list`、`history_read`、`history_count_after`、`history_restore`、`deleted_document_list`、`restore_deleted_document`。これらは本番へ migration / installer を適用したあとで、同じ report をもう一度読んで確かめる。
- 本番の default ACL を直すかどうかは、本番書き込みを伴う別の運用判断。直したあとで同じ report を読み、`default_acl` が合格へ戻ることを確かめる。
- 照会には管理接続 `neondb_owner` を使った。Vercel Production の `DATABASE_URL` の実値は読んでいないため、アプリのデプロイが実際に `skillsheet_runtime` で接続しているかは、この記録だけでは証明しない。ここで確かめたのは、本番 DB 上の `skillsheet_runtime` の実効権限と owner の状態。
- `pg_stat_activity` の瞬時値はデプロイの接続 role の証明に使わない。serverless / pooler の待機接続が無い時に見えないため。

## 再現手順

合成 cluster では `script/verify-runtime-permission-report.sh` が、正常時に report が通ること、table/function/role attribute/membership/public schema の SECURITY DEFINER 関数への EXECUTE・列の無い table・search_path・default ACL の漏れをそれぞれ落とすことを確かめる。CI では `.github/ci/run.sh` の `history-db` 段に入っている。

本番へ再照会するときは、接続文字列を引数へ書かず、権限 600 の service file にして `sslmode=verify-full` で接続する。macOS の libpq では `sslrootcert=system` が要る環境がある。

```sh
PGSERVICEFILE="$PWD/.pg_service.conf" \
PGOPTIONS='--default_transaction_read_only=on' \
psql service=sheet -X -q -At -v ON_ERROR_STOP=1 -v runtime_role=skillsheet_runtime \
  -f script/sql/read-runtime-permission-report.sql > report.json
```

使った `.conn` と `.pg_service.conf` はコミットせず、終了後に消す。
