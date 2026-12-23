import { createRequire } from 'node:module';
import { describe, expect, test, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { run } = require('./assign-pr-author.cjs');

const REPO = 'kouiso/skillsheet-viewer';
function setup({ user = { login: 'someone', type: 'User' }, headRepo = REPO, response, error } = {}) {
  const addAssignees = vi.fn(async () => {
    if (error) throw error;
    return response ?? { data: { assignees: [{ login: user.login }] } };
  });
  const core = { info: vi.fn(), warning: vi.fn(), setFailed: vi.fn() };
  const context = {
    repo: { owner: 'kouiso', repo: 'skillsheet-viewer' },
    payload: { pull_request: { number: 7, user, head: { repo: headRepo ? { full_name: headRepo } : null } } },
  };
  return { github: { rest: { issues: { addAssignees } } }, core, context, addAssignees };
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
