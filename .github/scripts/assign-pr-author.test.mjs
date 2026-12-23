import { createRequire } from 'node:module';
import { describe, expect, test, vi } from 'vitest';
import { missingSparsePaths, readWorkflow, runWorkflow, sparsePaths, triggerTypes } from './workflow-harness.mjs';

const require = createRequire(import.meta.url);
const { run } = require('./assign-pr-author.cjs');

const REPO = 'kouiso/skillsheet-viewer';
function setup({
  user = { login: 'someone', type: 'User' },
  headRepo = REPO,
  response,
  error,
  action = 'opened',
  assignees = [],
  current = assignees,
  getError,
} = {}) {
  const addAssignees = vi.fn(async () => {
    if (error) throw error;
    return response ?? { data: { assignees: [{ login: user.login }] } };
  });
  const get = vi.fn(async () => {
    if (getError) throw getError;
    return { data: { assignees: current } };
  });
  const core = { info: vi.fn(), warning: vi.fn(), setFailed: vi.fn() };
  const context = {
    repo: { owner: 'kouiso', repo: 'skillsheet-viewer' },
    payload: {
      action,
      pull_request: { number: 7, user, assignees, head: { repo: headRepo ? { full_name: headRepo } : null } },
    },
  };
  return { github: { rest: { issues: { addAssignees, get } } }, core, context, addAssignees, get };
}

describe('PR の担当者を作成者にする', () => {
  test('作成者を担当者にする', async () => {
    const s = setup();
    await run(s);
    expect(s.addAssignees).toHaveBeenCalledExactlyOnceWith({
      owner: 'kouiso',
      repo: 'skillsheet-viewer',
      issue_number: 7,
      assignees: ['someone'],
    });
    expect(s.core.warning).not.toHaveBeenCalled();
  });

  test.each([
    ['種類が Bot', { login: 'some-app', type: 'Bot' }],
    ['名前が [bot]', { login: 'renovate[bot]', type: 'User' }],
    ['作成者が無い', null],
  ])('%s なら何もしない', async (_name, user) => {
    const s = setup({ user });
    await run(s);
    expect(s.addAssignees).not.toHaveBeenCalled();
  });

  test.each([
    ['fork', 'stranger/skillsheet-viewer'],
    ['消された fork', null],
  ])('%s の PR は token が読み取り専用なので呼ばない', async (_name, headRepo) => {
    const s = setup({ headRepo });
    await run(s);
    expect(s.addAssignees).not.toHaveBeenCalled();
  });

  test('失敗しても警告だけで、job を止めない', async () => {
    const s = setup({ error: Object.assign(new Error('Forbidden'), { status: 403 }) });
    await expect(run(s)).resolves.toBeUndefined();
    expect(s.core.warning).toHaveBeenCalledOnce();
    expect(s.core.setFailed).not.toHaveBeenCalled();
  });

  // 担当者にできない人を渡すと、GitHub は成功を返して黙って捨てる。
  test('付かなかった時は付いたと言わない', async () => {
    const s = setup({ response: { data: { assignees: [] } } });
    await run(s);
    expect(s.core.warning).toHaveBeenCalledOnce();
  });
});

describe('競合していた PR（push で起動し直す）', () => {
  test('担当者が居なければ作成者を付ける', async () => {
    const s = setup({ action: 'synchronize' });
    await run(s);
    expect(s.addAssignees).toHaveBeenCalledOnce();
  });

  test('担当者が居る PR は push では触らない', async () => {
    const s = setup({ action: 'synchronize', assignees: [{ login: 'reviewer' }] });
    await run(s);
    expect(s.addAssignees).not.toHaveBeenCalled();
  });

  test('push の後、起動までの間に人が付けた担当者が居れば触らない', async () => {
    const s = setup({ action: 'synchronize', assignees: [], current: [{ login: 'reviewer' }] });
    await run(s);
    expect(s.addAssignees).not.toHaveBeenCalled();
  });

  test('担当者を読めなければ、付けずに警告だけ出す', async () => {
    const s = setup({ action: 'synchronize', getError: Object.assign(new Error('Server Error'), { status: 500 }) });
    await expect(run(s)).resolves.toBeUndefined();
    expect(s.addAssignees).not.toHaveBeenCalled();
    expect(s.core.warning).toHaveBeenCalledOnce();
  });

  test.each(['opened', 'reopened'])('%s は別の担当者が居ても作成者を足す', async (action) => {
    const s = setup({ action, assignees: [{ login: 'reviewer' }] });
    await run(s);
    expect(s.addAssignees).toHaveBeenCalledOnce();
  });
});

describe('workflow の配線', () => {
  const yml = readWorkflow('assign-pr-author.yml');
  const SCRIPT = '.github/scripts/assign-pr-author.cjs';
  const WORKFLOW = '.github/workflows/assign-pr-author.yml';

  // 競合中の PR では opened / reopened が起動しないので、synchronize が要る。
  test('開いた時・開き直した時・push で起動する', () => {
    expect(triggerTypes(yml, 'pull_request')).toEqual(['opened', 'reopened', 'synchronize']);
  });

  // 起動直後の push で opened の実行が取り消されると、手で付けた担当者が居る PR に作成者が足されない。
  test('先に始まった実行を取り消さない', () => {
    expect(yml).toContain('cancel-in-progress: false');
  });

  // 待機中の実行は同じ group の次の実行に置き換わるので、再オープンと push は group を分ける。
  test('待機中の再オープンを push の実行に置き換えさせない', () => {
    expect(yml).toContain('group: assign-pr-author-${{ github.event.pull_request.number }}-${{ github.event.action }}\n');
  });

  test('checkout に書いたパスがすべて在る', () => {
    expect(missingSparsePaths(yml)).toEqual([]);
    expect(sparsePaths(yml)).toContain(SCRIPT);
  });

  test('取り出したファイルだけで作成者を担当者にする', async () => {
    const s = setup();
    await runWorkflow(yml, s);
    expect(s.addAssignees).toHaveBeenCalledOnce();
  });

  test('この workflow を足す PR（既定ブランチにどちらも無い）は飛ばす', async () => {
    const s = setup();
    const { log } = await runWorkflow(yml, { ...s, omit: [SCRIPT, WORKFLOW] });
    expect(log).toContain('::notice::');
    expect(s.addAssignees).not.toHaveBeenCalled();
  });

  test('workflow は在るのにスクリプトが無ければ赤にする', async () => {
    const s = setup();
    await expect(runWorkflow(yml, { ...s, omit: [SCRIPT] })).rejects.toMatchObject({
      status: 1,
      stdout: expect.stringContaining('::error::'),
    });
    expect(s.addAssignees).not.toHaveBeenCalled();
  });
});
