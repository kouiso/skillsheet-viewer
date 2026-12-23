// text-checks のテスト（#615）。判定の本体は brain #110 の写し（Python）で、ここでは
// ①写しが元のコミットから一字もずれていないこと、②写しが本体と同じ結果を返すこと（本体の examples）、
// ③呼び出し側（text-checks-caller.cjs）が規則名だけを返し、当たった文字や追加の語を出さないことを確かめる。
// 秘密の形の例は、検査ツールに本物と間違われないよう文字をつないで作る（どれも作り物）。
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';

const require = createRequire(import.meta.url);
const caller = require('./text-checks-caller.cjs');
const config = require('../text-checks.config.json');
const source = require('../text-checks.source.json');

const ROOT = path.resolve(import.meta.dirname, '../..');
const EXAMPLES = path.join(caller.CHECKS_DIR, 'examples');
const example = (name) => readFileSync(path.join(EXAMPLES, name), 'utf8');
const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/text-checks.yml'), 'utf8');
const PR_TEMPLATE = readFileSync(path.join(ROOT, '.github/pull_request_template.md'), 'utf8');
const join = (...parts) => parts.join('');

describe('workflow の権限', () => {
  test('issue コメントの upsert に必要な最小限にする', () => {
    const permissions = WORKFLOW.match(/permissions:\n((?: {2}[^\n]+\n)+)/);
    expect(permissions).not.toBeNull();
    expect(permissions[1]).toMatch(/contents: read/);
    expect(permissions[1]).toMatch(/issues: write/);
    expect(permissions[1]).toMatch(/pull-requests: write/);
  });
});

describe('workflow の checkout 隔離', () => {
  test('既定ブランチの検査ファイルだけを資格情報なしで取り出す', () => {
    expect(WORKFLOW).toMatch(/actions\/checkout@[0-9a-f]{40} # v/);
    expect(WORKFLOW).toContain('ref: $' + '{{ github.event.repository.default_branch }}');
    expect(WORKFLOW).toContain('persist-credentials: false');
    expect(WORKFLOW).not.toContain('github.event.pull_request.head.sha');
    expect(WORKFLOW).not.toContain('github.event.pull_request.head.ref');
  });
});

function listFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

describe('写しのずれ検査（brain #110 の本体）', () => {
  test('元のリポと固定したコミットが書いてある', () => {
    expect(source.status).toBe('vendored');
    expect(source.repo).toBe('kouiso/brain');
    expect(source.issue).toBe(110);
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  test.each(source.files.map((f) => [f.path, f]))('%s が写したときの中身と一致する', (_p, f) => {
    const actual = createHash('sha256')
      .update(readFileSync(path.join(ROOT, f.path)))
      .digest('hex');
    expect(actual).toBe(f.sha256);
  });

  test('写しの置き場所には、記録にないファイルが無い', () => {
    const listed = source.files.map((f) => f.path).sort();
    const present = listFiles(caller.CHECKS_DIR)
      .map((p) => path.relative(ROOT, p))
      .filter((p) => !p.includes('__pycache__'))
      .sort();
    expect(present).toEqual(listed);
  });
});

const CORE = { configFile: null };

describe('写しが本体と同じ結果を返す（本体の examples）', () => {
  test('issue_ok は緑、issue_ng は本体と同じ3件で赤', () => {
    expect(caller.runFormatCheck(example('issue_ok.md'), 'issue', CORE)).toEqual({ ok: true, problems: [] });
    expect(caller.runFormatCheck(example('issue_ng.md'), 'issue', CORE)).toEqual({
      ok: false,
      problems: ['「今どこまで」が未記入です', '「次にやること」が未記入です', '見出し「誰の判断待ち」がありません'],
    });
  });

  test('pr_ok は緑、pr_ng は本体と同じ2件で赤', () => {
    expect(caller.runFormatCheck(example('pr_ok.md'), 'pr', CORE)).toEqual({ ok: true, problems: [] });
    expect(caller.runFormatCheck(example('pr_ng.md'), 'pr', CORE)).toEqual({
      ok: false,
      problems: ['見出し「変更内容」がありません', '「関連Issue」に #番号 か issue の URL がありません'],
    });
  });

  test('public_ok は緑（コミット番号は注意だけで止めない）', () => {
    const r = caller.runPublicCheck(example('public_ok.md'));
    expect(r.ok).toBe(true);
    expect(r.hits).toEqual([]);
  });

  test('直すと赤から緑に変わる', () => {
    const fixed = example('issue_ng.md')
      .replace('### 今どこまで\n-', '### 今どこまで\n- 作った')
      .replace('<!-- ここに書く -->', '- 呼ぶ側を作る\n\n## 誰の判断待ち\n- 副長');
    expect(caller.runFormatCheck(fixed, 'issue', CORE).ok).toBe(true);
  });

  test('このリポの見出しの例は、設定なしでは赤、設定ありでは緑（本体の examples）', () => {
    for (const [name, kind] of [
      ['issue_skillsheet_example.md', 'issue'],
      ['issue_skillsheet_task_example.md', 'issue'],
      ['pr_skillsheet_example.md', 'pr'],
    ]) {
      expect(caller.runFormatCheck(example(name), kind, CORE).ok).toBe(false);
      expect(caller.runFormatCheck(example(name), kind)).toEqual({ ok: true, problems: [] });
    }
  });

  test('設定ありでも、別名の見出しが空なら赤', () => {
    expect(caller.runFormatCheck(example('issue_skillsheet_empty.md'), 'issue').ok).toBe(false);
  });
});

describe('このリポの見出しの設定', () => {
  test('設定は本体の examples に、このリポのバグ報告の子見出しだけを足した中身', () => {
    const base = JSON.parse(example('config_skillsheet_example.json'));
    base.issue.aliases.背景.push('発生した事象の説明');
    expect(JSON.parse(readFileSync(caller.HEADINGS_CONFIG, 'utf8'))).toEqual(base);
  });

  test('フォームの形（### 見出し）の本文でも通る', () => {
    const issue =
      '### (Why?)なぜ、このタスクをやるのか？\n分かりやすくする。\n\n### (Complete!) 完成の定義(箇条書き)\n- 画面が直る\n';
    expect(caller.runFormatCheck(issue, 'issue')).toEqual({ ok: true, problems: [] });
    const pr =
      '## Issue リンク / Link to Issue\nCloses #615\n\n## 概要\n直した。\n\n## 見て欲しいポイント\n- 呼び出し側\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });
});

describe('写しの回帰（brain 側で直した判定）', () => {
  test('バグ報告の子見出しに書いた本文は背景欄の記入として残る', () => {
    const issue =
      '### (Why?)なぜ、このタスクをやるのか？\n\n### 発生した事象の説明\n- 期待される挙動：保存できる\n- 実際の挙動：保存できない\n\n### (Complete!) 完成の定義(箇条書き)\n- 保存できる\n';
    expect(caller.runFormatCheck(issue, 'issue')).toEqual({ ok: true, problems: [] });
  });

  test('初期値の空チェックボックスだけでは記入済みにしない', () => {
    const issue = '### (Why?)なぜ、このタスクをやるのか？\n直す。\n\n### (Complete!) 完成の定義(箇条書き)\n- [ ]\n';
    const r = caller.runFormatCheck(issue, 'issue');
    expect(r.ok).toBe(false);
    expect(r.problems).toContain('「完了条件」が未記入です');
  });

  test('関連Issueの参照が HTMLコメントにだけある時は通さない', () => {
    const pr =
      '## Issue リンク / Link to Issue\n\nあとで書く\n<!-- Refs #615 -->\n\n## 概要\n直した。\n\n## 見て欲しいポイント\n- 呼び出し側\n';
    const r = caller.runFormatCheck(pr, 'pr');
    expect(r.ok).toBe(false);
    expect(r.problems).toContain('「関連Issue」に #番号 か issue の URL がありません');
  });

  test('空の完全一致の別名欄が、記入済みの概要欄を隠さない', () => {
    const pr =
      '## 背景\nなし\n\n## 概要（必須）\n書いた\n\n## 見て欲しいポイント\n直した\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト内の字下げフェンスの中のコメント開始記号は本文を消さない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n    ```md\n    code\n\n    <!--\n    ```\n    直した\n## Issue リンク / Link to Issue\nRefs #615\n-->\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('閉じないリスト内フェンスはリストの終わりで閉じる', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n    ```md\n    閉じない例\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('タブで字下げしたリスト内フェンスの参照は本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n   \t```md\n\t## Issue リンク / Link to Issue\n\tRefs #615\n\t```\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('前のフェンス内の箇条書きを次のフェンスの親にしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n    ```md\n    - inner\n    ```\n    ```md\n   ## Issue リンク / Link to Issue\n   Refs #615\n   ```\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('タブで字下げした例の見出しは本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n\t```md\n\t## Issue リンク / Link to Issue\n\tRefs #615\n\t```\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('浅いリスト内フェンスは字下げの無い行で終わる', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n  ```md\n  inside\ncode\n  ## Issue リンク / Link to Issue\n  Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('水平線でリストが終わり、その後の字下げ例をフェンスにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n---\n    ```md\n   ## Issue リンク / Link to Issue\n   Refs #615\n   ```\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('行頭のインラインコードを閉じないフェンスにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n```inline```\n- 例\n    ```md\n   ## Issue リンク / Link to Issue\n   Refs #615\n    ```\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('HTMLコメント内の箇条書きを字下げ例の親にしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n<!--\n- inner\n-->\n    ```md\n  <!--\n    ```\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('リスト内でタブ字下げした見出しは本文に数える', () => {
    const pr = '## 概要\n書いた\n\n## 見て欲しいポイント\n- 例\n\t## Issue リンク / Link to Issue\n\tRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('箇条書きの行で始まるフェンスの中の見出しは本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n\n- ```md\n  ## Issue リンク / Link to Issue\n  Refs #615\n  ```\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('リスト内フェンスの後に書いた参照は本文に残る', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n\n- item\n  ## Issue リンク / Link to Issue\n    ```md\n    例\n    ```\n    Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('字下げコードの中の見出しと参照は本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n\n    - 例\n    ## Issue リンク / Link to Issue\n    Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('リスト外のHTMLコメントの後の字下げコードは本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n\n- item\n<!--\n-->\n    ## Issue リンク / Link to Issue\n    Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('リスト内で折り返した関連Issue参照は本文に残る', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- item\n  ## Issue リンク / Link to Issue\n  段落の始まり\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('字下げコード内のバッククート列を切り出し後のフェンスにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- item\n  ## Issue リンク / Link to Issue\n      ```md\n      code\n    Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト内HTMLコメントの中のフェンスは開かない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n- <!--\n  ```md\n  -->\n  ## Issue リンク / Link to Issue\n  Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('箇条書き行の字下げコードはフェンスを開かない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n-     ```md\n  ## Issue リンク / Link to Issue\n  Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト内HTMLコメントの中の参照は本文に数えない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n- ## Issue リンク / Link to Issue\n- <!--\n  Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('字下げして折り返した関連Issue参照は本文に残る', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n段落の始まり\n    Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト内の小見出しの本文は親欄の内容に数える', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- ## API\n  変えた\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト項目の外の引用にある参照は関連Issue欄に数えない', () => {
    const pr = '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n- ## Issue リンク / Link to Issue\n> Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('箇条書き行の字下げコードは欄の内容に数える', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n    - ## 動作確認\n    変えた\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('インラインコメントの後の文字は見出しにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n- <!-- note --> ## Issue リンク / Link to Issue\n  Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('インラインコメントの後のIssue参照は本文に残る', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs <!-- 確認済み -->#615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('連続するコメントだけでは欄を記入済みにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<!-- a --><!-- b -->\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「関連Issue」が未記入です');
  });

  test('空の引用は字下げコードへ段落を続けない', () => {
    const pr = '## 概要\n書いた\n\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n>\n    Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('関連Issue');
  });

  test('番号付きリストの桁が増えても兄弟項目を入れ子にしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n9. ## API\n   変えた\n10. ## Issue リンク / Link to Issue\n    Refs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('複数行コメントを閉じた後の文字を見出しにしない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<!-- メモ\nとじる --> ## 補足\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('複数行コメントの中の見出しを見出しにしない', () => {
    const pr = '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<!--\n## Issue リンク / Link to Issue\n-->\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('コメント内のUnicode行区切りで行番号がずれない', () => {
    const pr =
      '<!--\u2028 メモ -->\n## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('複数行コメントの中で閉じた見出し印を見出しにしない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<!--\n## Issue リンク / Link to Issue --> tail\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('段落内コメントを見出しが切る時は見出しを飲み込まない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\nfoo <!--\n## Issue リンク / Link to Issue --> tail\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('details内のコメント例で関連Issueを記入済みにしない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\nfoo <!--\n## Issue リンク / Link to Issue\nRefs #615\n-->\n</details>\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('details内の見出し例で関連Issueを記入済みにしない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n## Issue リンク / Link to Issue\nRefs #615\n</details>\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('閉じたdetailsの後の見出しは表示本文として扱う', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n例\n</details>\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('インラインコード内のdetailsタグで後続の見出しを隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n` <details> ` 例\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('HTMLコメント内のdetailsタグで後続の見出しを隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<!-- <details> -->\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('detailsと同じ行のタグの外の本文を表示本文として数える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615 <details>\n例\n</details>\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('入れ子の空チェックボックスだけでは必須欄を記入済みにしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n- [ ] TODO\n    - [ ]\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('インラインコード内の偽の入れ子detailsで後続の見出しを隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\nfoo <details>\n` <details> `\n</details>\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('複数行のdetailsタグでも行番号を保つ', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details\nopen>\n例\n</details>\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('HTMLブロック内のsummaryのバッククォートでdetailsの閉じを隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n<summary>`例</summary>\n</details>\n後続 `code`\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リンク先の山括弧内のdetailsを折りたたみにしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n[x](<details>)\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('HTML属性内のdetailsを折りたたみにしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<div data-x="<details>">\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('トップレベルの見出しでリスト内HTMLブロックを終える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n- item\n  <div>\n  x\n## Issue リンク / Link to Issue\n` <details> `\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('閉じていないタグ風の文字列で後続の見出しを消さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\ncat <input\n## Issue リンク / Link to Issue\nRefs #615\n<!-- > -->\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('brタグの前後でIssue参照の境界を保つ', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615<br>対応済み\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('HTMLリンクのhrefをIssue参照として数える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615">link</a>\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('details内のHTMLリンクで関連Issueを記入済みにしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615">link</a>\n</details>\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('属性値に山括弧があるdetailsでも内側の記入例を隠す', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details data-x="</>">\n## Issue リンク / Link to Issue\nRefs #615\n</details>\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('チェックボックス風の字下げコードを表示本文として数える', () => {
    const body = '## 概要\n書いた\n## 見て欲しいポイント\n    [x]\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('details内のpreのバッククォートで閉じタグを隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n\n<pre>\n`log\n</pre>\n</details>\n後 `code`\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('preを閉じた後のインラインコードのdetailsで後続を隠さない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<pre>\nlog\n</pre>\n` <details> `\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('data-hrefはIssueのリンク先にしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a data-href="https://github.com/kouiso/skillsheet-viewer/issues/615" href="https://example.com/">link</a>\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「関連Issue」に #番号 か issue の URL がありません');
  });

  test('HTMLリンク先だけでは概要を記入済みにしない', () => {
    const body =
      '## 概要\n<a href="https://example.com/">N/A</a>\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「概要」が未記入です');
  });

  test('summary内のhashでHTMLブロックを終えない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n<summary>abc # def</summary>\n`example\n</details>\n`\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('details内divの見出し例で閉じタグをコードへ入れない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n<details>\n<div>\n## 例\n`x\n</div>\n</details>\n`\n\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('リスト内見出しの空チェックボックスを字下げコードにしない', () => {
    const body = '## 概要\n書いた\n- ## 見て欲しいポイント\n    - [ ]\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(body, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('箇条書き形の字下げコードを表示本文として数える', () => {
    const body = '## 概要\n書いた\n## 見て欲しいポイント\n    - [ ]\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('Issueへリンクする画像を関連Issueの参照として数える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615"><img src="x.png"></a>\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('preの出力例を表示本文として数える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n<pre><code>\n    N/A\n</code></pre>\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('空のIssueリンクは関連Issueの参照にしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615"></a>\n';
    expect(caller.runFormatCheck(body, 'pr').problems).toContain('「関連Issue」が未記入です');
  });

  test('字下げしたpreの閉じタグの後の見出しを見る', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n<pre><code>\n\n    </pre></code>\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr').problems).toEqual(['「変更内容」が未記入です']);
  });

  test('コメントの中のIssueリンク画像は参照にしない', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615">\n\n<!--\n<img src="x.png">\n</a>\n-->\n';
    expect(caller.runFormatCheck(body, 'pr').problems).toEqual(['「関連Issue」が未記入です']);
  });

  test('閉じていないコメント印はinlineリンクの表示文字として残す', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615"><!--x</a>\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('空行の後にあるIssueリンク画像を参照として数える', () => {
    const body =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\n<a href="https://github.com/kouiso/skillsheet-viewer/issues/615">\n\n<img src="x.png">\n</a>\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('同名欄をまたぐ字下げコードの境界を保つ', () => {
    const body =
      '## 概要\nN/A\n## 概要\n    N/A\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('字下げしたN/Aの出力例を表示本文として扱う', () => {
    const pr = '## 概要\n書いた\n## 見て欲しいポイント\n    N/A  N/A\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('見出し印の後のUnicode行区切りを空白にしない', () => {
    const pr = '## 概要\n書いた\n## 見て欲しいポイント\n直した\n##\u2028Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「関連Issue」がありません');
  });

  test('Unicode空白で区切った未記入の印だけの欄を記入済みにしない', () => {
    const pr = '## 概要\n書いた\n## 見て欲しいポイント\nなし\u2028未記入\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('複数行コメントの後の未記入の印だけの欄を記入済みにしない', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n<!--\n## fake --> なし\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('見出し印の空白の後にあるコメントがあっても有効な見出しとして認識する', () => {
    const pr =
      '## 概要\n書いた\n## 見て欲しいポイント\n直した\n## <!-- メモ --> Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('見出し印の後のコメントを消して見出しを作らない', () => {
    const pr =
      '##<!-- メモ --> 概要\n書いた\n## 見て欲しいポイント\n直した\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('見出し「概要」がありません');
  });

  test('番号付きリストの桁が増えても同じ項目の後続見出しを入れ子にしない', () => {
    for (const [marker, pad] of [
      ['9.', '   '],
      ['10.', '    '],
    ]) {
      const pr = `## 概要\n書いた\n${marker} ## 見て欲しいポイント\n${pad}## Issue リンク / Link to Issue\n${pad}Refs #615\n`;
      const result = caller.runFormatCheck(pr, 'pr');
      expect(result.ok).toBe(false);
      expect(result.problems).toContain('「変更内容」が未記入です');
    }
  });

  test('番号付きリストの空白が広くても同じ項目の後続見出しを入れ子にしない', () => {
    const pr =
      '## 概要\n書いた\n10.    ## 見て欲しいポイント\n       ## Issue リンク / Link to Issue\n       Refs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('エスケープしたバッククォートで非表示コメントが見えたことにしない', () => {
    const pr =
      '## 概要\n\\` escaped\n## 見て欲しいポイント\n<!-- `例` -->\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('閉じていないバッククォートは見出しをまたがない', () => {
    const pr = '## 概要\n` code\n## 見て欲しいポイント\n<!-- `例` -->\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('字下げコードのHTMLコメント例は表示される本文として数える', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- [ ]\n  ### 例\n      <!-- 例 -->\n## Issue リンク / Link to Issue\nRefs #615\n';
    expect(caller.runFormatCheck(pr, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('入れ子の小見出しだけでは必須欄を記入済みにしない', () => {
    const pr =
      '## 概要\n書いた\n\n## 見て欲しいポイント\n- \n    - ## API\n## Issue リンク / Link to Issue\nRefs #615\n';
    const result = caller.runFormatCheck(pr, 'pr');
    expect(result.ok).toBe(false);
    expect(result.problems).toContain('「変更内容」が未記入です');
  });

  test('ダッシュですぐ続くメールアドレスを見落とさない', () => {
    const r = caller.runPublicCheck('連絡先は user@example.com----');
    expect(r.ok).toBe(false);
    expect(r.hits).toContainEqual({ rule: 'メールアドレス', line: 1, count: 1 });
  });
});

test('PR テンプレートは任意ではなく Issue リンクを求める', () => {
  expect(PR_TEMPLATE).toContain('Issue へのリンクを記載します');
  expect(PR_TEMPLATE).not.toContain('Issue へのリンク（あれば）を記載します');
});

describe('上流の表示内容判定の回帰', () => {
  test('details open と画像は見える本文として数える', () => {
    const details =
      '## 概要\n書いた\n## 変更内容\n<details open>読み込み失敗時の再試行を追加</details>\n\n## 関連Issue\nRefs #615\n';
    expect(caller.runFormatCheck(details, 'pr')).toEqual({ ok: true, problems: [] });
    const image =
      '## 概要\n書いた\n## 変更内容\n<img width="640" alt="修正後" src="https://github.com/user-attachments/assets/x" />\n## 関連Issue\nRefs #615\n';
    expect(caller.runFormatCheck(image, 'pr')).toEqual({ ok: true, problems: [] });
  });

  test('数字入りの必須見出しは数字が違う物で埋まらない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2 系の動作確認', '3 系の動作確認'],
          },
        }),
      );
      const onlyTwo = '## 2 系の動作確認\n書いた\n';
      expect(caller.runFormatCheck(onlyTwo, 'issue', { configFile }).problems).toContain(
        '見出し「3 系の動作確認」がありません',
      );
      const both = `${onlyTwo}## 3 系の動作確認\n書いた\n`;
      expect(caller.runFormatCheck(both, 'issue', { configFile })).toEqual({ ok: true, problems: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('順番の番号では数字入り完全一致の別名を埋めない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          pr: { aliases: { 変更内容: [{ text: '2 系の動作確認', match: 'exact' }] } },
        }),
      );
      const body = '## 概要\n書いた\n\n## 1、2 系の動作確認\n直した\n\n## 関連Issue\nRefs #615\n';
      expect(caller.runFormatCheck(body, 'pr', { configFile }).problems).toContain('見出し「変更内容」がありません');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数字入りの必須見出しは別の数字や順番の番号で埋まらない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2 系の動作確認'],
          },
        }),
      );
      for (const body of ['## 12 系の動作確認\n書いた\n', '## 1、2 系の動作確認\n書いた\n']) {
        expect(caller.runFormatCheck(body, 'issue', { configFile }).problems).toContain(
          '見出し「2 系の動作確認」がありません',
        );
      }
      expect(caller.runFormatCheck('## 2 系の動作確認（実機）\n書いた\n', 'issue', { configFile })).toEqual({
        ok: true,
        problems: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数字入りの必須見出しは数字以外の飾りを許す', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2 系の動作確認'],
          },
        }),
      );
      for (const body of ['## 🔍 2 系の動作確認\n書いた\n', '## （2 系の動作確認）\n書いた\n']) {
        expect(caller.runFormatCheck(body, 'issue', { configFile })).toEqual({ ok: true, problems: [] });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数字入りの必須見出しは飾りの後の別数字や連番で埋まらない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2 系の動作確認'],
          },
        }),
      );
      for (const body of [
        '## 🔍 12 系の動作確認\n書いた\n',
        '## （12 系の動作確認）\n書いた\n',
        '## 🔍 1、2 系の動作確認\n書いた\n',
      ]) {
        expect(caller.runFormatCheck(body, 'issue', { configFile }).problems).toContain(
          '見出し「2 系の動作確認」がありません',
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数字入りの必須見出しは全角数字を半角と同じに見る', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2 系の動作確認'],
          },
        }),
      );
      expect(caller.runFormatCheck('## ２ 系の動作確認\n書いた\n', 'issue', { configFile })).toEqual({
        ok: true,
        problems: [],
      });
      for (const body of ['## １２ 系の動作確認\n書いた\n', '## １、２ 系の動作確認\n書いた\n']) {
        expect(caller.runFormatCheck(body, 'issue', { configFile }).problems).toContain(
          '見出し「2 系の動作確認」がありません',
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('区切りの無い数字入り必須見出しは別の数字で埋まらない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          issue: {
            optional: ['背景', '今どこまで', '次にやること', '誰の判断待ち', '完了条件'],
            extra_sections: ['2系の動作確認'],
          },
        }),
      );
      expect(caller.runFormatCheck('## １２系の動作確認\n書いた\n', 'issue', { configFile }).problems).toContain(
        '見出し「2系の動作確認」がありません',
      );
      expect(caller.runFormatCheck('## ２系の動作確認\n書いた\n', 'issue', { configFile })).toEqual({
        ok: true,
        problems: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数字始まりの完全一致は桁区切りを順番の番号にしない', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-headings-'));
    try {
      const configFile = path.join(dir, 'headings.json');
      writeFileSync(
        configFile,
        JSON.stringify({
          pr: { aliases: { 変更内容: [{ text: '234 件の確認', match: 'exact' }] } },
        }),
      );
      for (const body of [
        '## 概要\n書いた\n\n## 1,234 件の確認\n直した\n\n## 関連Issue\nRefs #615\n',
        '## 概要\n書いた\n\n## 1、234 件の確認\n直した\n\n## 関連Issue\nRefs #615\n',
      ]) {
        expect(caller.runFormatCheck(body, 'pr', { configFile }).problems).toContain('見出し「変更内容」がありません');
      }
      const body = '## 概要\n書いた\n\n## 234 件の確認\n直した\n\n## 関連Issue\nRefs #615\n';
      expect(caller.runFormatCheck(body, 'pr', { configFile })).toEqual({ ok: true, problems: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('別名の親見出しの下の関連Issue小見出しにある参照を読む', () => {
    const body =
      '## 概要\n書いた\n## 変更内容\n直した\n## 3, Issue リンク\n説明\n### 関連Issue（実装）\nRefs #615\n\n## スクリーンショット\nなし\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
    const unrelated = '## 概要\n書いた\n## 変更内容\n直した\n## 3, Issue リンク\n説明\n### メモ\nRefs #615\n';
    expect(caller.runFormatCheck(unrelated, 'pr').problems).toContain(
      '「関連Issue」に #番号 か issue の URL がありません',
    );
  });

  test('引用符なしの href を拾い、別属性の中の href= は拾わない', () => {
    const unquoted =
      '## 概要\n書いた\n## 変更内容\n直した\n## 関連Issue\n<a href=https://github.com/kouiso/skillsheet-viewer/issues/615>関連チケット</a>\n';
    expect(caller.runFormatCheck(unquoted, 'pr')).toEqual({ ok: true, problems: [] });
    const fake =
      '## 概要\n書いた\n## 変更内容\n直した\n## 関連Issue\n<a title="href=https://github.com/kouiso/skillsheet-viewer/issues/615">関連チケット</a>\n';
    expect(caller.runFormatCheck(fake, 'pr').problems).toContain('「関連Issue」に #番号 か issue の URL がありません');
  });

  test('箇条書きの兄弟項目は前の必須欄を埋めない', () => {
    const body = '## 関連Issue\nRefs #615\n- ## 概要\n- ### 変更内容\n  読み込みを修正した。\n';
    expect(caller.runFormatCheck(body, 'pr').problems).toContain('「概要」が未記入です');
  });

  test('リスト境界で終わる HTML ブロックの後の details コード例は実タグにしない', () => {
    const body = '## 概要\n書いた\n## 変更内容\n- 例\n  <div>\n- ```\n  <details>\n  ```\n## 関連Issue\nRefs #615\n';
    expect(caller.runFormatCheck(body, 'pr')).toEqual({ ok: true, problems: [] });
  });
});

describe('公開内容チェック（呼び出し側）', () => {
  const FAKE = {
    '秘密の値(よくある鍵の形)': join('これを使う: ', 'gh', 'p_', 'EXAMPLEONLY0000'),
    'DBの名前・接続先': join('接続先は ', 'postgres', '://example/test'),
    メールアドレス: join('連絡先は someone', '@', 'example.com'),
    金額: join('見積もりは 120,000', '円'),
  };

  test.each(Object.entries(FAKE))('作り物の例で赤になる: %s', (rule, text) => {
    const r = caller.runPublicCheck(`ふつうの1行目\n${text}`);
    expect(r.ok).toBe(false);
    expect(r.hits).toContainEqual({ rule, line: 2, count: 1 });
  });

  test('知らせる文には規則の名前と行だけを書き、当たった文字は書かない', () => {
    const text = FAKE.メールアドレス;
    const report = caller.formatReport('public', caller.runPublicCheck(text), config);
    expect(report.startsWith(`${config.marker}:public\n`)).toBe(true);
    expect(report).toContain('- メールアドレス: 1件、1行目');
    expect(report).not.toContain('example.com');
  });

  test('注意だけで通す形は結果の文に規則名と行番号だけで出る', () => {
    const r = caller.runPublicCheck('作業場は /Users/example/work にある');
    expect(r.ok).toBe(true);
    expect(r.notices).toContainEqual({ rule: '注意: パス', line: 1, count: 1 });
    const report = caller.formatReport('public', r, config, 'public-body');
    expect(report).toContain('- 注意: パス: 1件、1行目');
    expect(report).not.toContain('/Users/example/work');
  });

  test('多数の行に当たっても結果の行番号は20件までにまとめる', () => {
    const notices = Array.from({ length: 25 }, (_, i) => ({ rule: '注意: パス', line: i + 1, count: 1 }));
    const report = caller.formatReport('public', { ok: true, hits: [], notices }, config, 'public-body');
    expect(report).toContain(
      '注意: パス: 25件、1・2・3・4・5・6・7・8・9・10・11・12・13・14・15・16・17・18・19・20行目（ほか5行）',
    );
    expect(report).not.toContain('21行目');
  });

  test('鍵の行と値の行に分かれた secret も規則名と行番号だけで止める', () => {
    const text = join('api_key:', '\n', 'abcdef0123456789');
    const r = caller.runPublicCheck(text);
    expect(r.ok).toBe(false);
    expect(r.hits).toContainEqual({ rule: '秘密の値(秘密の言葉のすぐ後ろの長い並び)', line: 1, count: 1 });
    const report = caller.formatReport('public', r, config, 'public-body');
    expect(report).toContain('秘密の値(秘密の言葉のすぐ後ろの長い並び)');
    expect(report).not.toContain('abcdef0123456789');
  });

  test('コロンを含む複数行 secret は YAML の次項目と取り違えず止める', () => {
    const secret = caller.runPublicCheck(join('api_key:', '\n', 'abcdef0123456789:abcdef'));
    expect(secret.hits).toContainEqual({ rule: '秘密の値(秘密の言葉のすぐ後ろの長い並び)', line: 1, count: 1 });
    const yamlKey = caller.runPublicCheck(join('api_key:', '\n', 'artifact_v2_digest: sample'));
    expect(yamlKey.hits).toEqual([]);
  });

  test('引用符付き YAML の項目名は秘密値と取り違えず、引用符付き秘密値は止める', () => {
    const yamlKey = caller.runPublicCheck(join('key:', '\n', '"python3.12:linux-x86_64": enabled'));
    expect(yamlKey.hits).toEqual([]);
    const secret = caller.runPublicCheck(join('key:', '\n', '"abcdef0123456789:abcdef"'));
    expect(secret.hits).toContainEqual({ rule: '秘密の値(秘密の言葉のすぐ後ろの長い並び)', line: 1, count: 1 });
  });

  test('本文が空なら公開内容は OK（本体の終了コード 2）', () => {
    expect(caller.runPublicCheck('').ok).toBe(true);
    expect(caller.runPublicCheck('  \n').ok).toBe(true);
  });
});

describe('追加の禁止語（secret から一時ファイルで渡す）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'text-checks-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('未設定なら一時ファイルを作らず、一般の規則だけで判定する', () => {
    expect(caller.writeExtraFile(undefined, dir)).toBeNull();
    expect(caller.writeExtraFile('  \n', dir)).toBeNull();
    expect(caller.runPublicCheck('サンプル商事さんの件', { extraFile: null }).ok).toBe(true);
  });

  test('語が当たると赤、知らせる文に語は出ない（規則名は番号だけ）', () => {
    const file = caller.writeExtraFile('# 注釈\nサンプル商事', dir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const r = caller.runPublicCheck('サンプル商事さんの件', { extraFile: file });
    expect(r.hits).toEqual([{ rule: '追加の禁止語 1 番目', line: 1, count: 1 }]);
    const report = caller.formatReport('public', r, config, 'public-body');
    expect(report.startsWith(`${config.marker}:public-body\n`)).toBe(true);
    expect(report).not.toContain('サンプル商事');
  });
});

describe('イベントと公式コメントの判定', () => {
  test('edited で本文の変更が無ければ飛ばし、作成・再オープンと本文編集は検査する', () => {
    expect(caller.hasBodyChange('opened', undefined)).toBe(true);
    expect(caller.hasBodyChange('reopened', undefined)).toBe(true);
    expect(caller.hasBodyChange('edited', { body: { from: 'old' } })).toBe(true);
    expect(caller.hasBodyChange('edited', { title: { from: 'old' } })).toBe(false);
    expect(caller.hasBodyChange('edited', undefined)).toBe(false);
  });

  test('目印を真似した利用者のコメントは更新対象にしない', () => {
    const marker = `${config.marker}:public-body`;
    const userCopy = { id: 1, user: { login: 'someone' }, body: `${marker}\n利用者が写した文` };
    const own = { id: 2, user: { login: 'github-actions[bot]' }, body: `${marker}\n公式の文` };
    expect(caller.findMarkedComment([userCopy], marker)).toBeUndefined();
    expect(caller.findMarkedComment([userCopy, own], marker)).toBe(own);
  });
});

describe('コメント検査と通知の書き込み判定', () => {
  test('issue コメントと PR レビューコメントは本文・対象番号・コメントIDへ振り分ける', () => {
    const issueComment = caller.eventTarget({
      action: 'created',
      comment: { id: 11, body: '本文', html_url: 'https://example.test/c11', user: { login: 'someone' } },
      issue: { number: 615 },
    });
    expect(issueComment).toMatchObject({ kind: 'comment', commentKind: 'issue', number: 615, commentId: 11 });
    const reviewComment = caller.eventTarget({
      action: 'created',
      comment: { id: 12, body: '本文', html_url: 'https://example.test/c12', user: { login: 'someone' } },
      pull_request: { number: 621 },
    });
    expect(reviewComment).toMatchObject({
      kind: 'comment',
      commentKind: 'pull_request_review',
      number: 621,
      commentId: 12,
    });
  });

  test('注意だけの結果は人のコメントでは新規通知を作り、bot では作らない', () => {
    const result = { ok: true, hits: [], notices: [{ rule: '注意: パス', line: 1, count: 1 }] };
    expect(caller.needsNewComment(result, { author: 'someone', config })).toBe(true);
    expect(caller.needsNewComment(result, { author: 'github-actions[bot]', config })).toBe(false);
    expect(caller.needsNewComment({ ok: true, hits: [], notices: [] }, { author: 'someone', config })).toBe(false);
  });

  test('planUpsert は公式コメントだけを更新し、同じ文と通知不要は書かない', () => {
    const marker = `${config.marker}:public-body`;
    const own = { id: 2, user: { login: 'github-actions[bot]' }, body: `${marker}\n古い文` };
    expect(caller.planUpsert([own], marker, `${marker}\n新しい文`, true)).toEqual({
      action: 'update',
      commentId: 2,
      body: `${marker}\n新しい文`,
    });
    expect(caller.planUpsert([], marker, `${marker}\n新しい文`, true).action).toBe('create');
    expect(caller.planUpsert([], marker, `${marker}\n新しい文`, false).action).toBe('none');
  });

  test('通知の書き込み失敗は規則名と行番号だけを warning に残して false を返す', async () => {
    const warnings = [];
    const core = { warning: (message) => warnings.push(message) };
    const written = await caller.executePlan({
      execute: async () => {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      },
      plan: { action: 'create', body: 'x' },
      core,
      report: `${config.marker}:public-comment-1\n公開内容チェック: 要確認\n- メールアドレス: 1件、2行目`,
    });
    expect(written).toBe(false);
    expect(warnings[0]).toContain('通知コメントを書けませんでした（403）');
    expect(warnings[0]).toContain('メールアドレス');
  });
});

describe('workflow', () => {
  test('件名だけの編集は本文の検査と別の concurrency group に分かれる', () => {
    expect(WORKFLOW).toContain("github.event.changes.body) && 'title' || 'body'");
    expect(WORKFLOW).toContain('cancel-in-progress: true');
  });

  test('コメントイベントを受け、導入直後だけ bootstrap を省き、通知失敗を fail-closed にする', () => {
    expect(WORKFLOW).toContain('issue_comment:');
    expect(WORKFLOW).toContain('pull_request_review_comment:');
    expect(WORKFLOW).toContain('types: [created, edited]');
    expect(WORKFLOW).toContain('Detect first-run bootstrap');
    expect(WORKFLOW).toContain('text checks の workflow は既定ブランチにあるのに caller がありません');
    expect(WORKFLOW).toContain('checks.executePlan');
    expect(WORKFLOW).toContain('通知コメントを書けません');
  });
});

describe('対象外と知らせる文', () => {
  test('ボット・下書き PR・アラート系ラベルは書き方チェックを飛ばす', () => {
    expect(caller.shouldSkipFormat({ kind: 'issue', author: 'github-actions[bot]' }, config)).toBe(true);
    expect(caller.shouldSkipFormat({ kind: 'pull_request', author: 'someone', draft: true }, config)).toBe(true);
    expect(caller.shouldSkipFormat({ kind: 'issue', author: 'someone', labels: ['ci-failure'] }, config)).toBe(true);
    expect(caller.shouldSkipFormat({ kind: 'issue', author: 'someone', labels: ['bug'] }, config)).toBe(false);
    expect(caller.shouldSkipFormat({ kind: 'pull_request', author: 'someone', draft: false }, config)).toBe(false);
  });

  test('書き方の結果の文は目印で始まり、足りないものを本体の文のまま並べる', () => {
    const r = caller.runFormatCheck(example('pr_ng.md'), 'pr');
    const report = caller.formatReport('format', r, config);
    expect(report.split('\n')[0]).toBe(`${config.marker}:format`);
    expect(report).toContain('- 見出し「変更内容」がありません');
    expect(caller.formatReport('format', { ok: true, problems: [] }, config)).toBe(
      `${config.marker}:format\n書き方チェック: OK`,
    );
  });
});

test('upstream の HTML と同名小見出しの回帰を写しでも防ぐ', () => {
  const summary =
    '## 概要\n<details>\n<summary>画面の違いを直した</summary>\n詳細\n</details>\n\n' +
    '## 変更内容\n直した\n\n## 関連Issue\nRefs #615\n';
  expect(caller.runFormatCheck(summary, 'pr')).toEqual({ ok: true, problems: [] });

  const pre = '## 概要\n書いた\n\n## 変更内容\n<pre>\n```\nexample\n</pre>\n' + '## 関連Issue\nRefs #615\n';
  expect(caller.runFormatCheck(pre, 'pr')).toEqual({ ok: true, problems: [] });

  const fencedPre = '## 概要\n書いた\n\n## 変更内容\n```html\n<pre>\n```\n' + '## 関連Issue\nRefs #615\n';
  expect(caller.runFormatCheck(fencedPre, 'pr')).toEqual({ ok: true, problems: [] });

  const nestedClosed =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '<details>\n<summary>外</summary>\n<details>\n<summary>Refs #615</summary>\n内側\n</details>\n</details>\n';
  expect(caller.runFormatCheck(nestedClosed, 'pr').problems).toContain(
    '「関連Issue」に #番号 か issue の URL がありません',
  );

  const listPre =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' + '- item\n\n<pre>\ncode\n</pre>\n    Refs #615\n';
  expect(caller.runFormatCheck(listPre, 'pr').problems).toContain('「関連Issue」に #番号 か issue の URL がありません');

  const valid =
    '## 概要\n書いた\n\n## 変更内容\n直した\n' +
    '## 関連Issue\n説明\n### 関連Issue（実装）\nRefs #615\n' +
    '## 補足\n### 関連Issue（実装）\n関連メモ\n';
  expect(caller.runFormatCheck(valid, 'pr')).toEqual({ ok: true, problems: [] });

  const outsideOnly =
    '## 概要\n書いた\n\n## 変更内容\n直した\n' +
    '## 関連Issue\n説明\n### 関連Issue（実装）\n関連メモ\n' +
    '## 補足\n### 関連Issue（実装）\nRefs #615\n';
  expect(caller.runFormatCheck(outsideOnly, 'pr').problems).toContain(
    '「関連Issue」に #番号 か issue の URL がありません',
  );

  const openDetailsPre =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '<details open>\n<summary>例</summary>\n<pre>\nRefs #615\n</pre>\n</details>\n';
  expect(caller.runFormatCheck(openDetailsPre, 'pr').problems).toContain(
    '「関連Issue」に #番号 か issue の URL がありません',
  );

  const openDetailsPreReal =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '<details open>\n<summary>例</summary>\n<pre>\nabc\n\n## 関連Issue\nRefs #999\n</pre>\n</details>\nRefs #615\n';
  expect(caller.runFormatCheck(openDetailsPreReal, 'pr')).toEqual({ ok: true, problems: [] });

  const commentedPre =
    '## 概要\n書いた\n\n## 変更内容\n' +
    '<div>\n説明 <!-- HTMLで転記する際のタグ：\n<pre>\n-->\n</div>\n\n```md\n## 関連Issue\nRefs #999\n```\n';
  expect(caller.runFormatCheck(commentedPre, 'pr').problems).toContain('見出し「関連Issue」がありません');

  const detailsPreClose =
    '## 概要\n書いた\n\n## 変更内容\n' + '<details open>\n<pre>\nx\n</pre>\n## 関連Issue\nRefs #999\n</details>\n';
  expect(caller.runFormatCheck(detailsPreClose, 'pr').problems).toContain('見出し「関連Issue」がありません');

  const detailsPreBlankOpen =
    '## 概要\n書いた\n\n## 変更内容\n' + '<details open>\n<pre>\nx\n\ny\n</pre>\n## 関連Issue\nRefs #615\n';
  expect(caller.runFormatCheck(detailsPreBlankOpen, 'pr')).toEqual({ ok: true, problems: [] });

  const fullwidthAfterPreClose =
    '## 概要\n書いた\n\n## 変更内容\n' + '<details open>\n<pre>\nx\n\n</pre>　\n## 関連Issue\nRefs #615\n</details>\n';
  expect(caller.runFormatCheck(fullwidthAfterPreClose, 'pr')).toEqual({ ok: true, problems: [] });
  const asciiAfterPreClose = fullwidthAfterPreClose.replace('</pre>　\n', '</pre> \n');
  expect(caller.runFormatCheck(asciiAfterPreClose, 'pr').problems).toContain('見出し「関連Issue」がありません');

  const listPreFence =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '- 例\n  <pre>\n  abc\n\n  ```html\n  a ``` b\n  </pre>\n\n  Refs #615\n';
  expect(caller.runFormatCheck(listPreFence, 'pr')).toEqual({ ok: true, problems: [] });

  const detailsInsidePre =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '- 例\n  <pre>\n  abc\n\n  ```html\n  a ``` b\n  <details>\n  ```\n  </pre>\n\n  Refs #615\n';
  expect(caller.runFormatCheck(detailsInsidePre, 'pr')).toEqual({ ok: true, problems: [] });

  const htmlAttributeComment =
    '## 概要\n書いた\n\n## 変更内容\n直した\n\n## 関連Issue\n' +
    '<div>\n<span title="<!--">HTML の例</span>\n</div>\n\n```md\n## 関連Issue\nRefs #999\n```\n';
  expect(caller.runFormatCheck(htmlAttributeComment, 'pr').problems).toContain(
    '「関連Issue」に #番号 か issue の URL がありません',
  );

  const commentInPreFence =
    '## 概要\n書いた\n\n## 変更内容\n直した\n' +
    '<details>\n<pre>\nx\n\n```\n<!--\n```\n</pre>\n</details>\n\n## 関連Issue\nRefs #615\n';
  expect(caller.runFormatCheck(commentInPreFence, 'pr')).toEqual({ ok: true, problems: [] });

  const headingInsideClosedPreHtmlBlock =
    '## 概要\n書いた\n\n## 変更内容\n直した\n' +
    '<details open>\n<pre>\nx\n\n</pre>\n## 関連Issue\nRefs #615\n</details>\n';
  expect(caller.runFormatCheck(headingInsideClosedPreHtmlBlock, 'pr').problems).toContain(
    '見出し「関連Issue」がありません',
  );
});
