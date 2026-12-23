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
    // push での起動は、競合中で付けられなかった PR の拾い直し。担当者が居れば人が決めた状態なので足さない。
    // payload は push した時点の写しなので、起動までの間に人が付けた担当者は取り直さないと見えない。
    if (context.payload.action === 'synchronize') {
      const { data: latest } = await github.rest.issues.get({ owner, repo, issue_number: pull.number });
      if (latest.assignees?.length) {
        core.info('担当者が居るので、push では変えません。');
        return;
      }
    }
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
