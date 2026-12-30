import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { missingSparsePaths, readWorkflow, runWorkflow } from './workflow-harness.mjs';

const require = createRequire(import.meta.url);
const { formLabels, planHeadingFix, run } = require('./fix-issue-headings.cjs');
const checks = require('./text-checks-caller.cjs');

const FORM_DIR = path.resolve(import.meta.dirname, '../ISSUE_TEMPLATE');
const WHY = '(Why?)なぜ、このタスクをやるのか？';
const DONE = '(Complete!) 完成の定義(箇条書き)';
const labels = formLabels(FORM_DIR);
const lines = (...l) => l.join('\n');
const form = (...rest) => lines(`### ${WHY}`, '', ...rest);
const fix = (body) => planHeadingFix(body, labels);
const untouched = (body) => expect(fix(body)).toMatchObject({ changed: false, body });

describe('フォームの見出し', () => {
  test('各フォームの最初の項目名を読み取る', () => {
    expect([...labels].sort()).toEqual([WHY, '親PBI'].sort());
  });

  test('### を ## へ、#### を ### へ直し、ほかの文字は変えない', () => {
    const body = form(
      '### 背景・目的',
      '本文 ### はそのまま',
      '',
      '#### 細かい話',
      '- [ ] a',
      '',
      `### ${DONE}`,
      '_No response_',
      '',
    );
    expect(fix(body)).toMatchObject({
      changed: true,
      body: lines(
        `## ${WHY}`,
        '',
        '## 背景・目的',
        '本文 ### はそのまま',
        '',
        '### 細かい話',
        '- [ ] a',
        '',
        `## ${DONE}`,
        '_No response_',
        '',
      ),
    });
  });

  test('CRLF の行末はそのまま残る', () => {
    expect(fix('### 親PBI\r\n\r\n#626\r\n\r\n### タスク概要\r\n直す\r\n').body).toBe(
      '## 親PBI\r\n\r\n#626\r\n\r\n## タスク概要\r\n直す\r\n',
    );
  });

  test('直した本文をもう一度渡しても変わらない', () => {
    untouched(fix(form('x')).body);
  });

  test('見出しを直しても書き方チェックの結果は変わらない', () => {
    const body = form('直す。', '', '### 発生した事象の説明', '- 失敗する', '', `### ${DONE}`, '- [ ] 直る', '');
    expect(checks.runFormatCheck(fix(body).body, 'issue')).toEqual(checks.runFormatCheck(body, 'issue'));
  });

  test.each([
    ['``` の中', ['```md', '### 例', '```']],
    ['~~~ の中', ['~~~', '```', '### 例', '~~~']],
    ['長い囲いの中', ['````', '```', '### 例', '````']],
    ['箇条書きの囲いの中', ['- ```', '  ### 例', '  ```']],
    ['複数行のコメントの中', ['<!--', '### 例', '-->']],
    ['1行のコメントの後', ['<!-- 補足 -->', '本文']],
    ['字下げした囲いの中', ['  ```', '  ### 例', '   ```']],
    ['見出しでない行', ['    ### 字下げのコード', '###空白なし', '##### 5段', '> ### 引用']],
  ])('%s は書き換えない', (_name, rest) => {
    const result = fix(form(...rest, '', `### ${DONE}`));
    expect(result.body).toBe(lines(`## ${WHY}`, '', ...rest, '', `## ${DONE}`));
  });

  test.each([
    ['空', ''],
    ['フォームの項目名で始まらない', '### 自分で書いた見出し\n本文'],
    ['前に文がある', `はじめに\n### ${WHY}\n本文`],
    ['書き手の ## がある', form('## 自分の章', '### 中')],
    ['書き手の # がある', form('# 題', '### 中')],
    ['囲いが閉じていない', form('```', '### 中')],
    ['コメントが閉じていない', form('<!--', '### 中')],
    ['pre がある', form('<pre>', '### 中', '</pre>')],
    ['深い字下げの囲いがある', form('    ```', '### 中')],
    ['字下げした囲いの閉じ方が深すぎる', form('   ```', '      ```', '### 中')],
    ['箇条書きの囲いの途中で字下げが戻る', form('- ```', 'x', '```', '### 中')],
    [
      'コードの中の <!-- と --> の間に書き手の ## がある',
      form('`<!--` と書く', '## 自分の章', '`-->` と書く', '### 中'),
    ],
    ['コメントの終わりの行に次の始まりがある', form('<!--', '--> `<!--`', '### 中')],
  ])('判断できない本文（%s）は何もしない', (_name, body) => {
    untouched(body);
  });

  test('段落の続きの番号付き行は、コード囲いの始まりと決めない', () => {
    untouched(lines('### 親PBI', '', '説明', '2. ```', '   ## 自分の章', '   ```', '### タスク概要'));
  });

  test('空行の後の番号付きのコード囲いは、中を残して外を直す', () => {
    const body = lines('### 親PBI', '', '説明', '', '2. ```', '   ### 例', '   ```', '', '### タスク概要');
    expect(fix(body).body).toBe(
      lines('## 親PBI', '', '説明', '', '2. ```', '   ### 例', '   ```', '', '## タスク概要'),
    );
  });

  test('HTML のブロックの中の ### は書き換えない', () => {
    untouched(lines('### 親PBI', '', '<div>', '### literal', '</div>'));
    untouched(lines('### 親PBI', '', '<details>', '```', '', '### 例', '```'));
  });

  test('HTML の後に空行があれば、続きの見出しは直す', () => {
    const body = lines(
      '### 親PBI',
      '',
      '<details>',
      '<summary>a</summary>',
      '',
      '### 中',
      '',
      '</details>',
      '',
      '### タスク概要',
    );
    expect(fix(body).body).toBe(
      lines('## 親PBI', '', '<details>', '<summary>a</summary>', '', '## 中', '', '</details>', '', '## タスク概要'),
    );
  });

  test('本文が null でも落ちない', () => {
    expect(fix(null).changed).toBe(false);
  });
});

describe('workflow から呼ぶ処理', () => {
  const body = form('直す。');
  function setup({
    user = { login: 'someone', type: 'User' },
    opened = body,
    current = opened,
    action = 'opened',
  } = {}) {
    const get = vi.fn(async () => ({ data: { body: current } }));
    const update = vi.fn(async () => ({}));
    const core = { info: vi.fn() };
    const context = {
      repo: { owner: 'o', repo: 'r' },
      payload: { action, issue: { number: 3, body: opened, user } },
    };
    return { github: { rest: { issues: { get, update } } }, core, context, formDir: FORM_DIR, get, update };
  }

  test('本文だけを1回更新する', async () => {
    const s = setup();
    await run(s);
    expect(s.update).toHaveBeenCalledExactlyOnceWith({ owner: 'o', repo: 'r', issue_number: 3, body: fix(body).body });
  });

  test.each([
    ['ボットの issue', { user: { login: 'devin-ai-integration[bot]', type: 'Bot' } }],
    ['作成以外の操作', { action: 'edited' }],
    ['作成後に本文が変わった', { current: `${body}\n追記` }],
    ['直す所が無い', { opened: '本文だけ' }],
  ])('%s なら更新しない', async (_name, options) => {
    const s = setup(options);
    await run(s);
    expect(s.update).not.toHaveBeenCalled();
  });
});

describe('workflow の配線', () => {
  const yml = readWorkflow('fix-issue-headings.yml');

  test('checkout に書いたパスがすべて在る', () => {
    expect(missingSparsePaths(yml)).toEqual([]);
  });

  // 取り出すファイルだけで動かすので、呼び出しの行や ISSUE_TEMPLATE の取り出しが消えると落ちる。
  test('取り出したファイルだけで、作成された issue の見出しを直す', async () => {
    const body = form('直す。');
    const update = vi.fn(async () => ({}));
    const get = vi.fn(async () => ({ data: { body } }));
    await runWorkflow(yml, {
      github: { rest: { issues: { get, update } } },
      core: { info: vi.fn() },
      context: {
        repo: { owner: 'o', repo: 'r' },
        payload: { action: 'opened', issue: { number: 3, body, user: { login: 'someone', type: 'User' } } },
      },
    });
    expect(update).toHaveBeenCalledExactlyOnceWith({ owner: 'o', repo: 'r', issue_number: 3, body: fix(body).body });
  });
});
