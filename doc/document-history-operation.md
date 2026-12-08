# 版履歴の容量監視と運用手順

版履歴（[document-history.md](document-history.md)）の容量を見張り、復元を壊さずに運用するための手順（#577）。
ここにある監視と試験は読み取りだけで、どの版も消さない。保持方針は全版保持＋監視に決めた（[document-history.md](document-history.md)「保持方針」）。閾値はまだ本番で確かめていない値なので「候補」と書く。

## いまの状態

| 項目 | 状態 | 根拠 |
| --- | --- | --- |
| 容量の計測 | 合成データで計測済み。本番の実測ではない | [document-history-capacity.md](document-history-capacity.md)（#574） |
| 保持案 | 全版保持＋監視に決定（2026-10-21） | [document-history-retention.md](document-history-retention.md)（#575） |
| 保持案の試算 | dry-run あり。削除の経路は無い | `script/history-retention-dry-run.ts`（#576、#591） |
| 決めた方針 | 全版保持＋監視。山南敬助（副長）の決定 | [#564 の山南敬助（副長）の決定コメント（2026-10-21 17:13 JST 投稿）](https://github.com/kouiso/skillsheet-viewer/issues/564#issuecomment-6311303506) |
| 本番への導入 | 履歴表そのものが未導入（2026-10-21 13:23 JST の本番読取で `document_versions` / `deleted_documents` は 0 件、#574）。監視・保持処理とも未導入 | [document-history.md](document-history.md)「適用ゲート」 |

## 監視

### 観測を取る

`script/sql/history-size-report.sql` を READ ONLY の接続で実行し、1回の観測を JSON 1行で保存する。
本文・title は読まない。接続文字列は引数に書かず、権限 0600 の `pg_service.conf` に置いて `service=` で指す。

```sh
PGOPTIONS='-c default_transaction_read_only=on' \
  psql -X -q -At -v ON_ERROR_STOP=1 "service=<接続名>" -f script/sql/history-size-report.sql > sample-<日時>.raw.json
```

Neon の容量上限が数える branch の論理容量は SQL では読めないので、Neon API の `branch.logical_size` を同じ観測に足す。API キーは環境変数で渡し、引数やファイルに書かない。
`curl -H "Authorization: Bearer $NEON_API_KEY"` と書くと、shell が展開したキーが curl の引数に載り、同じ機械で `ps` を打てる人と `set -x` のログから読める。`printf ... "$NEON_API_KEY" | curl` も `set -x` には出る。キーはヒアドキュメントで標準入力へ流し、`curl --config -` で読ませる。ヒアドキュメントの中身は、どのコマンドの引数にも `set -x` の出力にも出ない。

```sh
logical=$(curl -fsS --config - "https://console.neon.tech/api/v2/projects/<project_id>/branches/<branch_id>" <<EOF | jq -e '.branch.logical_size'
header = "Authorization: Bearer $NEON_API_KEY"
EOF
)
jq -c --argjson logical "$logical" '. + {branchLogicalBytes: $logical}' sample-<日時>.raw.json > sample-<日時>.json
```

照会は接続先 DB の `pg_database_size`（`databaseBytes`）、template 以外の全 DB の和（`allDatabasesBytes`）と、`document_versions` などの heap・TOAST・索引を `pg_total_relation_size` の内訳として出す（二重に数えない）。
`transactionReadOnly` が `on` でない観測と、`branchLogicalBytes` の無い観測は、監視側で失敗として扱う。

### 判定する

```sh
pnpm exec tsx script/history-capacity-monitor.ts --sample sample-1.json --sample sample-2.json
```

観測は古い順に渡す。出力は今の容量・内訳・1日あたりの増え方・上限に届く見込み日と、次の状態のどれか。

| 状態 | 意味 | 終了コード |
| --- | --- | --- |
| normal | 候補の警告値より下 | 0 |
| warning | 履歴が警告値（候補 200MiB）以上 | 5 |
| exceeded | 履歴が上限値（候補 256MiB）以上、または branch の論理容量が 1,024MiB 以上 | 3 |
| measurement-failed | 最新の観測が読めない、READ ONLY でない、履歴表が無い、branch の論理容量が無い、内訳の和が総量と合わない、時刻が逆順 | 4 |

0 以外はすべて人に知らせる。warning を 0 にすると、終了コードで知らせる定期実行では警告が届かない。

- 増え方は最小二乗で出す。1日以上離れた観測が2点以上無ければ「未測定」とし、0 とは書かない。
- 履歴表がまだ無い本番に向けると measurement-failed になる。これは正しい結果で、0MiB と読まない。
- 200/256MiB は #564 10/14 コメントの比較案で、承認された値ではない。`--warn-mib` `--limit-mib` `--database-limit-mib` で差し替えられる。
- 1,024MiB は Neon project の `branch_logical_size_limit`（2026-10-21 に project 設定を読んで確認）。上限の判定と届く見込み日は `branchLogicalBytes`（Neon API の `logical_size`）だけで出す。
- `pg_database_size` では上限の判定をしない。2026-10-21 15:37 JST の本番読取で、neondb は 9,609,216 B、template 以外の 4 DB の和は 35,176,448 B、branch の論理容量は 50,782,208 B だった。全 DB の和でも 15,605,760 B（論理容量の 31%）足りない。`databaseBytes` と `allDatabasesBytes` は参考として出力に残す。
- `pg_total_relation_size` は削除済みで未回収の行（dead tuple）も含む。保存直後は詰めた後の約2倍になり得る（#574 の計測）。

### 超えたとき

監視は知らせるだけで、何も自動で実行しない（出力の `automaticAction` は常に `none`）。

- 保持期間の短縮・版の削除・全 DB の復元はしない。本人の承認なしにこれらを行う手順は、このリポジトリに無い。
- 本人へ、最新の観測・増え方・届く見込み日と、承認済みの方針（無ければ #575 の推奨案と一問）を渡して判断を仰ぐ。
- 本人の判断を待つ間も保存は止めない。Neon の上限に近づいた場合の扱い（上限を上げる・プランを変える）も本人の判断。

### 始める・止める

監視は読み取りだけの単発コマンドで、常駐しない。止めるときは実行をやめるだけで、保存・履歴・権限には何も残らない。
本番の定期実行には、読取専用の role（SELECT だけ、`default_transaction_read_only=on`）と 監視専用の Neon API キー（branch の `logical_size` を読むだけに使う）を本人の承認のうえで用意する。role とキーはまだ無い。role の作成は `script/sql/install-history-monitor-role.sql`（手順は下の「有効にする」）で行う。定期実行の workflow と届け先は下の「定期実行と届け先」にあり、variable で有効にするまで動かない（#590）。

全版保持に決めたので、本番の定期実行は画面を有効にする前（[document-history.md](document-history.md)「適用ゲート」の手順 4 の前）に始め、全版保持を続ける間は止めない。止まった・届かなくなったと分かったら、その日のうちに直すか、保持方針を決め直す（#575。消す・縮める方針にするなら磯貝さんの承認を近藤か芹沢を通して取る）。

### 定期実行と届け先（#590）

定期実行は `.github/workflows/history-capacity-monitor.yml`（毎日 JST 07:30、schedule だけ）。届け先は磯貝さんで、経路は既存の `CI Failure Slack Notify`（`.github/workflows/ci-failure-notify.yml`）に乗せる。新しい通知の仕組みは作らない。

```text
監視: schedule（毎日 JST 07:30、main の workflow だけが動く）
  → 観測（script/collect-history-capacity-sample.sh）→ 判定（script/history-capacity-monitor.ts）→ 停止間近の確認
  → 0 以外なら job が落ちる
見張り: 翌朝 JST 06:00 の PDF Layout Check（History monitor liveness job）
  → 監視が止まっていたら job が落ちる（7）
どちらも
  → CI Failure Slack Notify が workflow_run で拾う
  → Slack（vars.SLACK_CHANNEL_ID）へ通知 ＋ ci-failure ラベルの追跡 issue を1本切る
  → 次に成功した日に issue が閉じる
```

| 何が起きたか | 終了コード | 届き方 |
| --- | --- | --- |
| exceeded | 3 | job が落ちて Slack と追跡 issue |
| measurement-failed（照会・Neon API・secret の不備も含む） | 4 | 同上。観測に失敗した日は失敗の観測を最新として書くので、前日の正常な値で「正常」とは言わない |
| warning | 5 | 同上 |
| 定期実行が止まりかけている（最後のコミットから 45 日） | 6 | 同上。公開リポジトリは 60 日動きが無いと schedule が止まる（GitHub Docs「Disabling and enabling a workflow」）。止まる 15 日前から毎日落ちるので、その間に main へ何か入れるか、止まる前提で方針を決め直す |
| 定期実行が止まった（workflow の削除、画面や API での無効化、variable を外したことによる skip、cancelled や timed_out での終了、schedule の取りこぼし） | 7（見張りの job） | `PDF Layout Check` にある `History monitor liveness` job が落ちて、同じ経路で Slack と追跡 issue に届く。落ちるのは、skip・cancelled・timed_out・取りこぼしになった JST 07:30 の実行の翌朝 JST 06:00。workflow の削除と無効化は、その後の最初の JST 06:00。通知に出る workflow 名は `PDF Layout Check` なので、ログの job 名とエラー文（`History Capacity Monitor が止まっている`）で見分ける |

観測は actions/cache に直近 60 点を残し、増え方と届く見込み日の計算に使う。公開ログ（Step Summary）に出すのは状態と容量の数字だけで、接続先・本文・title は出さない。手動実行（workflow_dispatch）は置かない。選んだブランチの workflow を動かせるので、ブランチ側で steps を差し替えて本番の secret を読めてしまうため（`real-data-main-check.yml` と同じ理由）。

#### 定期実行が止まったことの見張り

監視は、自分が動かなかった日のことを自分では知らせられない。そこで別の定期実行（`.github/workflows/pdf-layout-check.yml` の `History monitor liveness` job、毎日 JST 06:00）から、監視の workflow と最新の実行を GitHub API で読む。判定は `script/history-monitor-liveness-check.ts`。

- workflow の state が `active` で、最新の完了した schedule 実行が success か failure で、作られてから 30 時間以内なら動いているとみなす。failure は `CI Failure Slack Notify` がその日のうちに届けているので、ここでは通す。
- ふだんの間隔は 22.5 時間（監視の JST 07:30 から翌朝の JST 06:00 まで）。schedule の遅れは 7.5 時間まで許す。1 日落とされると 46.5 時間になるので、翌朝に落ちる。GitHub Docs（Events that trigger workflows の schedule 節、2026-10-22 に確認）には、混雑時に「some queued jobs may be dropped」とある。
- workflow を読めない時（消された時の 404、API の失敗）も落とす。黙って通すより誤報の方がましという判断。
- skip 以外で終わった実行が一度も無い間（本番の secret と variable を入れる前）は「まだ有効にしていない」として通す。一度動いた後に variable を外すと、外した後の最初の JST 07:30 の実行が skip になり、その翌朝の JST 06:00 から毎日落ちる。その skip より前に来る JST 06:00 は、前日 JST 07:30 の成功（22.5 時間前）を見て通る。監視を本当にやめる時は、見張りの job を外す PR を出して、同じ PR で保持方針を決め直す。
- 見張り自身の実行が混雑で落とされた日は、次の朝の実行で見る。

この経路でも届かないもの:

- GitHub Actions がリポジトリごと動かない時（GitHub 側の障害、またはリポジトリ設定で Actions を止めた時）。監視・見張り・通知が同時に止まるので、この仕組みの中からは知らせられない。
- 通知の経路（`CI Failure Slack Notify`）そのものが止まった時。監視以外の CI の失敗も全部届かなくなるので、リポジトリ全体の問題として扱う。
- 監視と見張り（`PDF Layout Check`）を両方とも人が止めた時。片方だけなら、もう片方が動いているので届く。

#### 有効にする（本番の窓で行う。どれも本人の承認が先）

読取専用 role は `script/sql/install-history-monitor-role.sql` で作る。履歴表（`document_versions` / `deleted_documents`）の無い DB では `HISTORY_TABLES_MISSING` で止まるので、履歴の導入（[document-history.md](document-history.md)「適用ゲート」の手順 1〜3）より後に実行する。

1. パスワードを生成し、0600 の私有 wrapper に次の2行を書く。パスワードは psql の引数やシェルの履歴に出さない（install-runtime-role.sql と同じ経路。読取専用でも `document_versions` にはシート本文が入る）。

   ```text
   \set monitor_password '<生成した値>'
   \ir '/absolute/path/to/script/sql/install-history-monitor-role.sql'
   ```

2. 管理接続で実行する。接続文字列は引数に書かず（シェルの履歴とプロセスの引数にパスワードが出る）、0600 の service file に `[skillsheet_admin]` の節（`host` `port` `dbname` `user` `password` `sslmode`）を書いて `PGSERVICE` で指す。macOS の libpq では `sslmode=verify-full` に `sslrootcert=system` が要る環境がある。

   ```sh
   PGSERVICEFILE=<0600 の管理用 service file> PGSERVICE=skillsheet_admin \
     psql -X -v ON_ERROR_STOP=1 \
     -v monitor_role='history_monitor_ro' \
     -f <wrapper のパス>
   ```

   install は冪等で、再実行は属性・membership・権限を宣言した状態（login のみ・membership は下記の自動付与だけ・履歴2表の SELECT だけ・`default_transaction_read_only=on`）へ収束し、パスワードを巻き直す。非 superuser の CREATEROLE 管理接続では、PostgreSQL が作成者へ自動で付ける `ADMIN` だけ・`SET` なし・`INHERIT` なしの membership 1行は剥がせないので例外的に残る。委任された管理 role が付与元の membership は `GRANTED BY` を指定して剥がす。巻き直したら `pg_service.conf` の secret も同じ窓で更新する。superuser など降格できない属性を持つ既存 role や、`skillsheet_private` 側に権限の残る role は、黙って直さず拒否する。

   monitor role は `READ WRITE` を明示できるため、install は large object 関数の `PUBLIC` 実行権をこの DB から剥がそうとする。PostgreSQL の large object には role ごとの DENY が無く、この方法だけが監視資格情報からの永続書込みを完全に止める。アプリ本体と境界関数は large object を使っていない。剥がせるのは superuser の管理接続だけで、ローカル検証（`initdb` の superuser）はこの経路を通る。

   **本番（Neon）には superuser が無いため、この剥がしは実行できない。** pg_catalog の組み込み関数は bootstrap superuser の所有物で、REVOKE は所有者・GRANT OPTION 保持者・実 superuser にしか許されない PostgreSQL の権限モデル上、非 superuser の管理接続では原理的に不可能。install はこれを検出すると、超えられない前提として止めず、NOTICE で残存リスクを出すだけで役目（履歴2表の読取専用 role の作成）を続ける。本番導入の順序は次のとおりで、superuser を使う段取りは無い。

   1. 非 superuser の `CREATEROLE` 管理接続で、この手順どおりに install する。
   2. `PUBLIC` 実行権が残ったままなので、**monitor 資格情報が漏洩し、何者かが明示的な `READ WRITE` transaction でそれを使うと、large object 関数経由で永続データを書ける**残存リスクが残る。履歴2表への直接 DML・他 schema の読取・membership の悪用は、この install の他の収束・検査で引き続き閉じている。
   3. 本番で role を作る前に、リポジトリの持ち主がこのリスクの閉じ方を選ぶか、残存リスクを受け入れるかを決める。閉じ方の候補は、Neon サポートへ一度だけの `REVOKE` 実行を依頼する、監視に SQL ログイン資格情報を渡さず固定の照会結果だけを返す経路に作り直す、資格情報のローテーションと監査だけで引き受ける、のいずれかである。本番・費用の判断が要るため、install の実行はこの決定の後に限る。

   将来 large object が必要になっても PUBLIC へ戻さず、監査したうえで専用 role へだけ GRANT する。

   管理接続が superuser の時は、install が session 内で `log_parameter_max_length` と `log_parameter_max_length_on_error` を 0 に、`auto_explain.log_min_duration` を -1 に、`pg_stat_statements.track` を none にしてからパスワードを読む。実行中に reload されても、session 内の値は戻らない。superuser ではない時はこの予防が効かないので、install の実行中は PostgreSQL の設定ファイルを変えず、`pg_reload_conf()` や server の reload も行わない。設定の再読込が入ると、入力前の判定と実際のログ設定がずれてパスワードがサーバーログへ残る経路が残る。

3. `pg_service.conf`（0600）に `[history-monitor]` の節を作り、作った role で確かめる。確かめること: `SELECT count(*) FROM public.document_versions` が読める、明示的な `READ WRITE` transaction でも `INSERT` が権限不足で失敗する、接続し直して `SHOW transaction_read_only` が `on`。`SELECT lo_create(0)` は、large object 関数の `PUBLIC` 実行権を剥がせた時（ローカルの superuser 検証）だけ権限不足で失敗する。本番（Neon、非 superuser）では上記の残存リスクのとおり成功し得るため、失敗しないこと自体は異常ではない（上記「残存リスクが残る」を参照）。

   ```sh
   PGSERVICEFILE=<0600 の service file> PGSERVICE=history-monitor \
     psql -X -At -c 'SHOW transaction_read_only'
   ```

   この `pg_service.conf` の中身を、そのまま secret `HISTORY_MONITOR_PG_SERVICE_CONF` に登録する。使った wrapper と service file は登録後に消す。

4. 監視専用の Neon API キーは、project スコープで `history-monitor` という名前で発行する。用途は branch の `logical_size` を読むだけなので、アカウント全体のキーは使わない。

| 置き場所 | 名前 | 中身 |
| --- | --- | --- |
| secret | `HISTORY_MONITOR_PG_SERVICE_CONF` | `pg_service.conf` の中身。節の名前は `[history-monitor]`。読取専用 role（SELECT だけ、`default_transaction_read_only=on`）で `host` `port` `dbname` `user` `password` `sslmode=require` を書く |
| secret | `HISTORY_MONITOR_NEON_API_KEY` | 監視専用の Neon API キー。branch の `logical_size` を読むだけに使う |
| variable | `HISTORY_MONITOR_NEON_PROJECT_ID` / `HISTORY_MONITOR_NEON_BRANCH_ID` | 本番の project と branch の ID（秘密ではない） |
| variable | `HISTORY_MONITOR_ENABLED` | `true` で動き出す。これが無いうちは job ごと skip され、何も読まない |

試しの警告は、variable `HISTORY_MONITOR_DATABASE_LIMIT_MIB` を `1` にして次の定期実行を待つ。exceeded（3）で落ちて Slack と追跡 issue に届いたら、その日付と通知・issue へのリンクを [document-history.md](document-history.md)「適用ゲート」に書き、variable を消す。手動実行の口が無いので、試しも本番と同じ schedule の経路を通る。

見張りの試しも同じ窓で行う。監視が一度動いた後、JST 06:00 から 07:30 の間に `HISTORY_MONITOR_ENABLED` を外す。その日の JST 07:30 の実行が skip になり、翌朝 JST 06:00 の `PDF Layout Check` が落ちる。ほかの時間に外した時は、外した後の最初の JST 07:30 が skip になった翌朝まで落ちない（JST 07:30 より後に外すと翌々朝になる）。Slack と追跡 issue に届いたら、日付とリンクを同じ「適用ゲート」に書き、variable を戻す。

届け先: 磯貝さん（Slack と ci-failure の追跡 issue）。試しの警告と見張りの試しを送った日と証拠: 未実施（本番の窓で行う）。

## 回帰検証（隔離環境）

```sh
./script/verify-history-retention.sh            # dry-run（#576）
./script/verify-history-retention.sh regression # 監視と、候補を外した後の復元（#577）
./script/verify-history-monitor-role.sh         # 監視の読取専用 role の install（#590）
```

新規のローカル cluster（TCP 無効・Unix socket のみ）だけを使い、本番・共有 DB・DATABASE_URL には接続しない。`regression` は次を確かめる。

- 合成データで保存・復元・Undo・削除・削除シートの復元を実際の関数で作り、READ ONLY の観測から監視が normal / exceeded / measurement-failed を返す。
- 段階的間引き案の候補を、この使い捨て cluster の中だけで外した後:
  - 一覧に外した版が出ない。外した版の読取と復元は `NOT_FOUND` で、シートの revision は変わらない（成功と見せない）。
  - 復元元・Undo 先として参照で残した版は読めて、復元できる。
  - 削除シートは deleted_documents の指す版が残り、復元できる。
  - 作成時の未知型ブロックは、作成版への復元で欠けずに戻る。
  - 別 owner からは一覧が空で、owner を偽った呼び出しと runtime の表の直読は拒否される。
- 候補を外す処理はこの検証スクリプトの中だけにあり、cluster を作った同じスクリプトの合成データにしか向かない。製品コード・本番用の手順に削除の経路は足していない。

画面側は `app/builder/version-history.test.tsx` の「履歴に無い版（NOT_FOUND）」で、差分の読込・復元の確認・復元の実行が NOT_FOUND のとき、成功の通知を出さず親へ復元済みと伝えないことを確かめる。

## 保持処理を将来入れるときの適用ゲート（未実装・未承認）

削除を実行する処理は今は無い。入れるなら別の作業として磯貝さんの承認（近藤か芹沢を通す）を取り、次をすべて満たしてから実行する。

1. 本人が承認した方針・対象（DB とシートの範囲）・有効期限・plan hash が記録されている（決定者・日付・証拠の欄を埋める）。
2. 実行の直前に、同じ保持案で dry-run をやり直し、plan hash が承認時と一致する。違えば中断して再承認を取る（`assertPlanReusable` が `PLAN_STALE` を返す）。
3. 対象の版ごとに sheet・revision・owner・action・参照（restored_from / restored_before・deleted_documents）を照合し、残す版の参照先が候補に入っていない。
4. 対象シートの保存・復元・削除復元と同時に動かない。シート単位の行ロック（skill_sheets の FOR UPDATE、削除シートは deleted_documents の FOR UPDATE）を取り、取れなければ待たずに中断する。
5. 1 transaction で、件数上限（承認した件数を超えたら全体を rollback）、`lock_timeout`・`statement_timeout` を付ける。失敗・切断・timeout は成功扱いせず、別接続で COMMIT 済みかを確かめてから再試行する。再試行は dry-run からやり直す。
6. 実行前に、対象行の限定バックアップ（本文を含むため私用の場所、0600、Git 対象外）を取り、新規ローカル cluster への復元で中身が一致することを確かめる。
7. 画面の文言を方針に合わせる。次の文言はどれも全版保持の前提で、保持期間を入れるなら期間を書くか、消えた版は戻せないと書く。行番号は 2026-10-21 時点。
   - `app/builder/version-history.tsx:659`「いまの内容も履歴に残ります。」
   - `app/builder/version-history.tsx:709`「いまの内容も履歴に残るので、あとから戻せます。」（あとで戻せると約束する一番強い文言）
   - `app/builder/version-history.tsx:710`「復元前の内容は履歴に残りますが、現在の入力ルールでは戻せません。」
   - `app/builder/version-history.tsx:715`「それらの変更も今の内容から消えます（履歴には残ります）。」
   - `app/builder/builder-client.tsx:881`「保存済みの内容は版の履歴に残ります。」
   - `app/builder/project-editor.tsx:398` `:414` と `app/builder/project-nav.tsx:282`「保存済みの内容は版の履歴で確認できます。」
   - 試験の期待値（`app/builder/version-history.test.tsx` の 139・206・208 行）も合わせて直す。

   直す前に次で数え直し、増えた文言も直す。2026-10-21 時点の出力は上の 8 か所と、コードのコメント（`builder-client.tsx:723`）の 9 行。`history-drawer.tsx:82`「最新 N 件まで残ります」はブラウザ内の入力履歴で、版の履歴ではないので対象外。

   ```sh
   grep -rnE '履歴に残|履歴には残|版の履歴で確認|あとから戻せ' app src --include='*.tsx' --include='*.ts' | grep -v '\.test\.'
   ```
8. 実行後に監視の観測を取り、件数と容量を記録する。削除しても物理容量は VACUUM まで減らず、Neon の論理容量がいつ減るかは保証しない。

## 戻し方（コード・transaction・バックアップは別物）

| 何を戻すか | 方法 | 戻らないもの |
| --- | --- | --- |
| 監視・dry-run のコード | revert するか実行をやめる。データには触れていない | なし |
| 将来の削除処理の transaction | COMMIT 前の失敗は rollback で全部戻る | COMMIT 後の削除。コードを止めても消えた版は戻らない |
| 消えた版 | Neon の復旧地点（PITR）か、実行前に取った限定バックアップから、別 branch・別 cluster へ復元し、該当の版だけを戻す | Neon の復旧期間（`history_retention_seconds` = 21,600 秒 = 6 時間、2026-10-21 に読取）を過ぎた削除は PITR では戻らない。限定バックアップを取っていなければ戻せない |

- 全 DB を古い時点へ戻さない。後から行った編集・認証の更新まで消える。戻すのは対象の版だけにし、今の revision を照合してから入れる。
- 消えた版を戻しても、その間の一覧・Undo の表示は戻らない。戻した区間を記録する。
- 容量が足りないことを理由に、承認なく版を消したり、全 DB を戻したりしない。
