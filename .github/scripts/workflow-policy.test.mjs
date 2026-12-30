// issue・PR を扱う workflow の決まりごと（#615）。起動しない・権限が足りない壊れ方は
// GitHub 上でしか見えないので、分かった原因を yml の形として固定しておく。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const DIR = path.resolve(import.meta.dirname, '../workflows');
const read = (name) => readFileSync(path.join(DIR, name), 'utf8');
const permissionsOf = (yml) => yml.match(/^permissions:\n((?: {2}[^\n]+\n)+)/m)?.[1] ?? '';
// 配列や文字列の書き方でも同じく止まるので、形を選ばず、コメント以外に名前があれば使っていると数える。
const usesPrTarget = (yml) => /\bpull_request_target\b/.test(yml.replace(/(^|\s)#.*$/gm, '$1'));
const AUTOMATION = ['text-checks.yml', 'labeler.yml', 'assign-pr-author.yml', 'fix-issue-headings.yml'];

describe('起動できるトリガー', () => {
  // 公開リポは GitHub の既定の方針で pull_request_target が止まり、job が1つも無い startup_failure になる。
  test.each(readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)))('%s は pull_request_target を使わない', (name) => {
    expect(usesPrTarget(read(name))).toBe(false);
  });

  test.each([
    ['マッピング', 'on:\n  pull_request_target:\n    types: [opened]\n'],
    ['配列', 'on: [push, pull_request_target]\n'],
    ['文字列', 'on: pull_request_target\n'],
    ['並び', 'on:\n  - pull_request_target\n'],
    ['波括弧', 'on: { pull_request_target: {} }\n'],
    ['引用符つき', 'on:\n  "pull_request_target":\n'],
  ])('%s の書き方も見つける', (_name, yml) => {
    expect(usesPrTarget(yml)).toBe(true);
  });

  test('コメントに名前があるだけなら数えない', () => {
    expect(
      usesPrTarget('# pull_request_target は使わない\non:\n  pull_request: # pull_request_target ではない\n'),
    ).toBe(false);
  });

  test.each(['text-checks.yml', 'labeler.yml', 'assign-pr-author.yml'])('%s は pull_request で起動する', (name) => {
    expect(read(name)).toMatch(/^ {2}pull_request:$/m);
  });

  // pull_request の結果は PR の先頭コミットに付く。push で検査が消えると赤が見えなくなる。
  test('本文の検査は push のたびにも走る', () => {
    expect(read('text-checks.yml')).toMatch(/^ {2}pull_request:\n {4}types: \[[^\]]*\bsynchronize\b/m);
  });

  test('issue の見出し直しは作成時だけ起動する（自分の編集で回り続けない）', () => {
    expect(read('fix-issue-headings.yml')).toMatch(/^on:\n {2}issues:\n {4}types: \[opened\]\n\n/m);
  });
});

describe('権限', () => {
  // PR へのコメントは issues: write だけだと 403 になる。
  test('text-checks は PR にコメントできる権限を持つ', () => {
    expect(permissionsOf(read('text-checks.yml'))).toBe('  contents: read\n  issues: write\n  pull-requests: write\n');
  });

  test('担当者の付与と見出し直しは要る書き込みだけ', () => {
    expect(permissionsOf(read('assign-pr-author.yml'))).toBe('  contents: read\n  pull-requests: write\n');
    expect(permissionsOf(read('fix-issue-headings.yml'))).toBe('  contents: read\n  issues: write\n');
  });

  // fork の pull_request は token が読み取り専用なので、書くだけの job は赤くせず飛ばす。
  test.each(['labeler.yml', 'assign-pr-author.yml'])('%s は fork の PR を飛ばす', (name) => {
    expect(read(name)).toContain('github.event.pull_request.head.repo.full_name == github.repository');
  });
});

describe('外から来た内容を実行しない', () => {
  test.each(AUTOMATION)('%s の action はコミット番号で固定する', (name) => {
    for (const [, ref] of read(name).matchAll(/uses:\s*(\S+)/g)) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  test.each(AUTOMATION)('%s の checkout は既定ブランチを資格情報なしで取り出す', (name) => {
    const yml = read(name);
    const count = (pattern) => [...yml.matchAll(pattern)].length;
    const checkouts = count(/uses: actions\/checkout@/g);
    expect(count(/ref: \$\{\{ github\.event\.repository\.default_branch \}\}/g)).toBe(checkouts);
    expect(count(/persist-credentials: false/g)).toBe(checkouts);
  });

  // run / script の中に式を書くと、本文や件名がそのまま命令になる。値は env か context.payload で渡す。
  test.each(AUTOMATION)('%s は run / script に式を埋め込まない', (name) => {
    const blocks = [...read(name).matchAll(/^( +)(?:- )?(?:run|script): \|\n((?:\1 {2}.*\n|\n)+)/gm)];
    for (const block of blocks) expect(block[2]).not.toContain('${{');
  });
});
