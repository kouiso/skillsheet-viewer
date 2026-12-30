// issue フォームで作った本文は見出しが1段深くなるので、作成直後に ###→##・####→### へ戻す（#615）。
// 書き手の文を壊さないことを優先し、フォームの出力だと言い切れない本文には手を付けない。
const fs = require('node:fs');
const path = require('node:path');

const FORM_DIR = path.join(__dirname, '..', 'ISSUE_TEMPLATE');

// 各フォームの最初の項目名。フォームで作った本文は必ず「### 項目名」から始まる。
// yml から読むのは、項目名を変えた時にここだけ古くならないようにするため。
function formLabels(dir = FORM_DIR) {
  const labels = fs
    .readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8').match(/^ +label: *(["']?)(.*?)\1 *$/m)?.[2]);
  return new Set(labels.filter(Boolean));
}

function planHeadingFix(body, labels) {
  const original = body ?? '';
  const keep = (reason) => ({ changed: false, body: original, reason });
  const lines = original.split('\n');
  const first = lines.find((line) => line.trim())?.trimEnd();
  if (!first?.startsWith('### ') || !labels.has(first.slice(4))) return keep('フォームの項目名で始まらない本文です');

  let fence = null;
  let comment = false;
  let html = false;
  let previous = '';
  const fixed = [];
  for (const line of lines) {
    const text = line.replace(/\r$/, '');
    const paragraph = previous.trim() !== '';
    previous = text;
    if (!text.trim()) html = false;
    if (fence) {
      const indent = text.match(/^ */)[0].length;
      const close = text.match(/^ *(`{3,}|~{3,})[ \t]*$/)?.[1].startsWith(fence.marker);
      // 字下げした囲いは、箇条書きの中かどうかで閉じ方と終わる場所が変わり、1行では決められない。
      if (fence.indent && text.trim() && (indent < fence.indent || (close && indent > 3 && !fence.list))) {
        return keep('終わりを決められないコード囲いがあります');
      }
      if (close && indent <= fence.indent + 3) fence = null;
      fixed.push(line);
      continue;
    }
    if (!comment) {
      // HTML のブロックは空行まで Markdown として読まれない。中の ### や ``` を見出しや囲いと取り違えない。
      if (/^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)/.test(text)) html = true;
      if (html && /^ *(?:(?:[-*+]|\d{1,9}[.)]) +)?(?:#{3,4}[ \t]|`{3,}|~{3,})/.test(text)) {
        return keep('HTML の中かもしれない見出しかコード囲いがあります');
      }
      const open = text.match(/^( *(?:(?:[-*+]|\d{1,9}[.)]) +)?)(`{3,}|~{3,})(.*)$/);
      if (open && !(open[2].startsWith('`') && open[3].includes('`'))) {
        // 字下げだけが深い ``` は、コード例の中身か箇条書きの続きかを1行では決められない。
        if (/^ {4,}$/.test(open[1])) return keep('字下げの深いコード囲いがあります');
        // 1 以外の番号は段落を切れないので、直前に文があると、箇条書きか段落の続きかを決められない。
        const number = open[1].match(/\d+/)?.[0];
        if (number && Number(number) !== 1 && paragraph) return keep('箇条書きか分からないコード囲いがあります');
        fence = { marker: open[2], indent: open[1].length, list: /\S/.test(open[1]) };
        fixed.push(line);
        continue;
      }
      if (/<pre\b/i.test(text)) return keep('<pre> があります');
      // # と ## はフォームが出さない。書き手が自分で段を組んだ本文は、ずらすと構成が崩れる。
      if (/^ {0,3}#{1,2}([ \t]|$)/.test(text)) return keep('書き手の # か ## の見出しがあります');
    }
    fixed.push(comment ? line : line.replace(/^( {0,3})#(#{2,3})(?=[ \t])/, '$1$2'));
    const opened = text.lastIndexOf('<!--');
    // 行の途中の <!-- は、インラインコードの中の文字か本物のコメントかを1行では決められない。
    if (opened >= 0 && (comment || !/^ {0,3}<!--/.test(text) || opened !== text.indexOf('<!--'))) {
      return keep('行の途中にコメントの始まりがあります');
    }
    if (opened >= 0) comment = true;
    if (text.includes('-->')) comment = false;
  }
  if (fence || comment) return keep('閉じていないコード囲いかコメントがあります');

  const result = fixed.join('\n');
  return result === original ? keep('直す見出しがありません') : { changed: true, body: result };
}

async function run({ github, core, context, formDir = FORM_DIR }) {
  const { action, issue } = context.payload;
  if (action !== 'opened' || !issue) return;
  if (issue.user?.type === 'Bot' || issue.user?.login?.endsWith('[bot]')) {
    core.info('ボットが作った issue は直しません。');
    return;
  }
  const plan = planHeadingFix(issue.body, formLabels(formDir));
  if (!plan.changed) {
    core.info(`直しません: ${plan.reason}`);
    return;
  }
  const target = { owner: context.repo.owner, repo: context.repo.repo, issue_number: issue.number };
  // payload は作成時点の写し。起動までの間に書き手が直していたら、古い本文で上書きしない。
  // GitHub の PATCH は条件付きの更新に対応していないので、この確認と更新の間の編集だけは防げない。
  const { data } = await github.rest.issues.get(target);
  if (data.body !== issue.body) {
    core.info('作成後に本文が変わったので、直しません。');
    return;
  }
  await github.rest.issues.update({ ...target, body: plan.body });
  core.info(`issue #${issue.number} の見出しを1段浅くしました。`);
}

module.exports = { formLabels, planHeadingFix, run };
