---
name: self-review
description: 作りが終わった head で、自分の PR を直す所が無くなるまで回す。「セルフレビュー」「レビューして直して」「LGTM まで回して」と言われた時、PR を Ready にする前に使う。報告だけが欲しい時は、そのリポジトリのレビューの手順だけを使う。
---
<!-- generated-by: script/sync-agent-config.mjs from .agents/skills/self-review/SKILL.md. Edit the source, then run the script. -->

# self-review

## 始める前に読む物

次の3つを、`AGENTS.md` の「共通 skill の読み替え」か「レビュー」の節から取る。どちらの節にも無ければ、そのリポジトリのレビューの skill（`review-pr`、無ければ `code-review`）の `SKILL.md` の先頭を見る。

- レビューの手順: 基準の正本。全部読み、差分の見方と重さの決め方を適用する。
- 手元の検査: 最後の head で流すコマンド。
- PR の base: 差分を取る相手のブランチ。

どれかが見つからない時は、止まって依頼者に1行で聞く。

## 対象と投稿の扱い

- 対象は今の PR に決まっている。draft でも見る。draft・判定済み・課題の状態などで対象を外す段は当てない。
- 投稿を人の役とする決まり（投稿や Submit は人がする、引数が無い時は投稿しない、下書きで止める、頼まれた時だけ投稿するなど）があるリポジトリでは、依頼者がこの PR への投稿をその場ではっきり頼んだ時だけ投稿する。この skill が呼ばれた事や自分で起動した事は、頼まれた事に数えない。頼まれていなければ、報告を依頼者に渡し、投稿は「未実施」として Ready にしない。決まりどうしが食い違う時は、止める方に合わせる。そういう決まりが無いリポジトリでは、下の流れどおりに投稿する。
- 差分を見ていない時（途中で終わった、別の agent を立てられないなど）と、投稿できない時は、0件と数えない。「未実施」と理由を依頼者に伝えて止まり、Ready にしない。

## 役

見る人と直す人は、作った本人とは別の agent に立てる。1つの agent に両方をさせない。

| 役 | モデルの重さ | やること |
|---|---|---|
| 見る人 | 重め | レビューの手順の基準で差分を見て、報告を出し、PR に投稿して読み返す |
| 直す人 | 中くらい | 見る人が「直す」とした物だけを直す。指摘は足さない |

## 流れ

1. 見る人が、見始めた時の head の SHA と、入れ先のブランチ名と SHA を控え、差分の報告を出す。指摘は「直す」と「直さない（理由つき）」に分ける。2回目からは、前回の指摘・返信・直しと、前に見た head から今の head までの全差分を見る。
2. 見る人が報告を PR に投稿し、返ってきた URL で投稿の種類と対象の commit を確かめる。判定は、本文を次の2行にした Comment レビューで残す（自分の名義の PR には Approve が付かない）。1行目は `判定: 直す N件（head: <見た head の SHA 40桁>・base: <入れ先のブランチ名> <見始めた時の入れ先の SHA 40桁>）`、2行目は `must N件・反証: 済み`。投稿の直前に head と入れ先を控えた物と比べ、head が動いた時、入れ先が別のブランチに替わった時、控えた SHA が入れ先の履歴から消えた時は見直す。反証（別の agent が結論を崩しにかかる確かめ）をしていなければ、判定を投稿しない。レビューの手順が本文の形を決めている時は、この2行だけの1件を別に投稿する。投稿の返り値の `user.login` が見る人の名義なので、PR 本文に `見る人の名義: <login>` の1行を書く（あれば書き換える）。判定の後に、同じ名義で本文つきのレビューを出したら、判定を出し直す。
3. must は必ず PR のレビューのスレッドに付ける。行を指せない must は、中身を submit する時のレビューの本文に番号を付けて書く。同じレビューで、一番関わりの深い変更ファイルにファイル単位のスレッド（`subject_type=file`）を1件につき1つ付け、`must: 本文の N 件目` とだけ書く（N は本文で付けた番号）。本文や会話欄だけに書いて、スレッドを付けないままにしない。既にそうなっている must には、印のスレッドを足す。
   - 付け方: REST のレビュー作成の `comments[]` はファイル単位を受け取らない。`event` を省いて下書きのレビューを作り、GraphQL の `addPullRequestReviewThread` に `pullRequestReviewId`（下書きの返り値の `node_id`）・`path`・`subjectType: FILE`・`body` を渡して足し、`POST /repos/{owner}/{repo}/pulls/<番号>/reviews/<id>/events` に `event` と本文（`body`）を渡して submit する（`<id>` は返り値の数字の `id`）。`event` を省くと 422 になり、下書きが残る。下書きのまま残さない。ただし、Submit を人の役とする決まりのリポジトリでは submit せず、下書きと本文の文を依頼者に渡す。
4. 「直す」が1件以上なら、直す人が直して検査し、その回の分を1回だけ push する。スレッドごとに「直した（SHA）」か「反論（根拠）」を返す。
5. 見る人がもう一度見て、認めた物と、理由を返した「直さない」のスレッドを resolve する。resolve するのは、直した commit の SHA か、直さない理由を返信してから。人が書いた指摘は、その人が同意した後だけ resolve する。見直したら、今の head に2の判定を投稿し直す。
6. 「直す」が0件で「判断が必要」が残っていなければ、最後の head で手元の検査を全部流し、結果を PR に書き、下の「Ready とマージの前の確かめ」を通して Ready にする。

- 前回「直さない」とした物や好みの指摘を、新しい事実なしに「直す」へ上げない。
- 同じ指摘で2往復して割れたら、別の agent を1つ立て、根拠で決めさせる。
- スレッドの解決の印を読む・resolve・Ready には、普通は GraphQL を使う。使えない時は、その環境が案内する別の口を使う。それも無ければ、残ったスレッドの件数を PR に書いて依頼者に頼む。済んだ事や0件にしない。

## Ready とマージの前の確かめ

Ready にする直前と、マージする直前の両方で、次の3つがそろう事を確かめる。

1. 次の命令の出力が `true`。命令は、条件がそろわない時も `gh` が失敗した時も `false` を出す。確かめる条件は4つ。
   - (a) PR 本文にある見る人の名義が、今の head に2行の判定を付けている。1行目は `判定: 直す 0件（head: <今の head の SHA>・base: <入れ先のブランチ名> <入れ先の SHA>）`、2行目は `must 0件・反証: 済み`。その名義の、本文が空でないレビューのうち最新の1件だけを見る。その1件が Comment でない、取り消されている、この2行と違う（後ろに文が続く物を含む）のどれかなら `false` になる。古い判定には戻らない。
   - (b) `CHANGES_REQUESTED` が残っていない。人ごとに、全部の head のレビューから `APPROVED`・`CHANGES_REQUESTED`・`DISMISSED` の最新の1件で見る。
   - (c) 未解決のスレッドが0件。書いた人・重さ・head を問わず、全ページを数える。must が残っているかは、文の中の語ではなく、この解決の印で見る。
   - (d) 判定に書いた base のブランチ名が今の入れ先と同じで、書いた SHA が今の入れ先の履歴に残っている。入れ先に commit が足されて進んだだけなら、判定はそのまま使える。入れ先を別のブランチに替えた時と、入れ先の履歴が書き換わって SHA が消えた時は `false` になり、見直して判定を出し直す。

   (a) の1件と (b) で見る物は、`OWNER`・`MEMBER`・`COLLABORATOR` の物に限る。承認（Approve）が付いているかは見ない。

   命令で拾えない物は、判定の後に書き換えられた文（レビューの本文・会話欄・スレッド）、本文や会話欄だけに書かれた must、返信の無いまま解決されたスレッド。見る人が読んで確かめる。

   命令は PR の head と base を後から取るので、途中で push されると `false` になる。確かめた後の push に備えて、マージは `gh pr merge --match-head-commit <判定の head の SHA>` で行う。このオプションは入れ先の変更を止めないので、命令はマージの直前に流す。

   ```bash
   (
     R='{owner}/{repo}'; N=<番号>; ok=false
     q='query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $endCursor) { totalCount nodes { isResolved } pageInfo { hasNextPage endCursor } } } } }'
     reviews="$(gh api --paginate --slurp "repos/$R/pulls/$N/reviews")" &&
     threads="$(gh api graphql --paginate --slurp -F owner="${R%%/*}" -F name="${R#*/}" -F number="$N" -f query="$q")" &&
     pr="$(gh api "repos/$R/pulls/$N")" &&
     base="$(printf '%s\n' "$reviews" "$threads" "$pr" | jq -ers '
       def trusted: .author_association | IN("OWNER", "MEMBER", "COLLABORATOR");
       def lines: (.body // "") | sub("[\r\n]+$"; "") | split("\n") | map(rtrimstr("\r"));
       .[0] as $rs | .[1] as $ts | .[2] as $pr
       | (($pr.body // "") | [split("\n")[] | rtrimstr("\r") | select(startswith("見る人の名義: ")) | ltrimstr("見る人の名義: ")] | last) as $who
       | $pr.head.sha as $head
       | [$rs[][] | select(trusted)] as $r
       | [$ts[].data.repository.pullRequest.reviewThreads] as $t
       | ([$rs[][] | select(.user.login == $who and (.body // "") != "")] | max_by([.submitted_at, .id])) as $v
       | ($v | lines) as $l
       | ([$l[0] // "" | capture("^判定: 直す 0件（head: (?<head>[0-9a-f]{40})・base: (?<ref>[^ ]+) (?<sha>[0-9a-f]{40})）$")] | first) as $j
       | if ($who // "") != "" and ($head // "") != ""
           and $v.state == "COMMENTED" and $v.commit_id == $head and ($v | trusted)
           and $j.head == $head and $j.ref == $pr.base.ref and $l[1:] == ["must 0件・反証: 済み"]
           and ([$r[] | select(.state | IN("APPROVED", "CHANGES_REQUESTED", "DISMISSED"))] | group_by(.user.login // .id) | all(.[]; max_by([.submitted_at, .id]).state != "CHANGES_REQUESTED"))
           and $t[-1].pageInfo.hasNextPage == false
           and ([$t[].nodes[]] | length == $t[-1].totalCount and all(.[]; .isResolved == true))
         then "\($j.sha)...\($j.ref | @uri)" else false end')" &&
     compare="$(gh api "repos/$R/compare/$base" --jq .status)" &&
     case "$compare" in identical | ahead) ok=true ;; esac
     echo "$ok"
   )
   ```

2. 解決済みを含む指摘の全スレッドに、直した commit の SHA か、直さない理由の返信がある（bot の指摘も同じ）。
3. 「判断が必要」が残っていない。

## 直す人の決まり

1. 重い順に直す。次に移る前にファイルを読み直す。
2. 指摘を解決できる最小の変更にする。
3. テストの指摘は、実際にテストを足す・直す・消す。
4. 依頼者にしか決められない物（破壊的な変更、製品としての選択）は直さず、「判断が必要」に書いてスレッドに理由を返す。1件でも残る間は Ready にせず、依頼者に聞く。
5. 検査が落ちたら原因を直す。黙って戻さない。検査を飛ばす指定、強制 push、履歴の書き換えはしない。
6. push で head が動いたら、PR 本文の証拠と記載を今の head に合わせる。

## 出力

空の節は省き、最後に検査の結果を書く。

```
### 直した
- #N (file:line): 何を変えたか

### 判断が必要（直していない）
- #N (file:line): 理由

### 直さない
- #N: 理由
```
