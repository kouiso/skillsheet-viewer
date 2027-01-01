---
name: pr-self-comment
description: PR を作った後、レビューに出す前に、差分の「なぜそう書いたか」をインラインに1行ずつ書き、1回の Comment レビューとして投稿する。PR を作る時・Ready にする時・push で行を足した時や消した時に使う。問題探しではない（それはレビューの手順でする）。
---
<!-- generated-by: script/sync-agent-config.mjs from .agents/skills/pr-self-comment/SKILL.md. Edit the source, then run the script. -->

# pr-self-comment

読む人の「なぜ？」を先に消して、往復を減らす。ここでは問題を探さない。

## いつ

PR を作った後、Ready にする前に1回。push で差分が変わったら、足した行と消した行のうち、今の PR の差分に載っている分だけ書く。

## 書く行と書かない行

- 書く: 読む人が「なぜ？」と思う行。遠回りに見える書き方、消した物、順番に意味がある所、数字や上限の出どころ、わざと直さなかった所、ほかの案を選ばなかった理由。
- 書かない: 名前や型を見れば分かる行、整形だけの行、生成物。
- 1件は1行で、頭に `なぜ（自己説明）:` を付ける。「なぜ」だけを書く。2行要るなら、先にコードを分かりやすくする。
- コードに残すコメントは、ずっと効く「なぜ」だけ。レビューのための説明はここに書く。
- 指摘ではないので、`[MUST]` などの印は付けない。この説明のスレッドも未解決の数に入るので、作者は読み戻しの後に、自分の説明のスレッドを resolve する。返信が付いた物は、答えてから resolve する。
- 公開リポジトリでは、社内の事情・人の名前・秘密を書かない。

例: `なぜ（自己説明）: 通知は届く順番が決まっていないので、作成時刻を見て古い物を捨てる`

## 投稿

全部を1回の呼び出しにまとめる。`{owner}/{repo}` は今いるリポジトリに置き換わる。

```bash
gh api 'repos/{owner}/{repo}/pulls/<番号>/reviews' -X POST --input /tmp/pr-<番号>-body.json
# /tmp/pr-<番号>-body.json: {"commit_id":"<head の SHA 40桁>","event":"COMMENT","body":"","comments":[{"path":"src/a.ts","line":42,"side":"RIGHT","body":"なぜ（自己説明）: <1行>"}]}
```

- `event` は必ず `COMMENT`。下書きのまま残さない。
- `line` は差分に載っている行だけにする。差分の外が1件でもあると、全体が 422 で失敗する。
- 消した行に付ける時は、`side` を `LEFT` にし、`line` に変更前の行番号を書く。足した行は `side: RIGHT` と変更後の行番号を使う。
- `body.json` は作業ツリーの外に置く。
- 投稿した後に `gh api --paginate 'repos/{owner}/{repo}/pulls/<番号>/comments' --jq '.[] | select(.pull_request_review_id == <投稿の応答の id>)'` で読み戻し、件数と中身を確かめる。
