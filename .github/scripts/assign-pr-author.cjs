// PR を作った人を担当者にする（#615）。失敗は警告にとどめ、job を赤くしない。
async function run({ github, core, context }) {
  const pull = context.payload.pull_request;
  const author = pull?.user?.login;
  if (!author || pull.user.type === 'Bot' || author.endsWith('[bot]')) {
    core.info('ボットの PR には担当者を付けません。');
    return;
  }
  const { owner, repo } = context.repo;
  // fork の pull_request は token が読み取り専用で、呼んでも必ず失敗する。
  if (pull.head?.repo?.full_name !== `${owner}/${repo}`) {
    core.info('fork の PR には担当者を付けられません。');
    return;
  }
  try {
    const { data } = await github.rest.issues.addAssignees({
      owner,
      repo,
      issue_number: pull.number,
      assignees: [author],
    });
    // 担当者にできない人を渡すと、GitHub はエラーにせず黙って捨てる。
    if (!data.assignees?.some((user) => user.login === author)) core.warning('作成者を担当者にできませんでした。');
  } catch (error) {
    core.warning(`作成者を担当者にできませんでした（${error.status ?? 'error'}）。`);
  }
}

module.exports = { run };
