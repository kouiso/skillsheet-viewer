// workflow の step を、checkout が取り出すファイルだけを置いた作業場で実際に動かす（#615）。
// 呼び出しの行や sparse-checkout の漏れは、スクリプト単体のテストでは分からないため。
// yml の読み方はこのリポの workflow の字下げ（step は6字、block は `|`）に合わせた最小限のもの。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const AsyncFunction = (async () => {}).constructor;

export const readWorkflow = (name) => readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8');

export function triggerTypes(yml, event) {
  const lines = yml.split('\n');
  const types = lines[lines.indexOf(`  ${event}:`) + 1]?.match(/^ {4}types: \[([^\]]*)\]/);
  return types?.[1].split(/,\s*/) ?? [];
}

// `key: |` の下の、より深く字下げした行を取り出す。
function blockOf(text, key) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trimStart() === `${key}: |` && line.startsWith(' '));
  if (start < 0) return undefined;
  const indent = lines[start].length - lines[start].trimStart().length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line !== '' && !line.startsWith(' '.repeat(indent + 1)));
  return rest
    .slice(0, end < 0 ? rest.length : end)
    .map((line) => line.slice(indent + 2))
    .join('\n');
}

export const sparsePaths = (yml) =>
  blockOf(yml, 'sparse-checkout')
    ?.split('\n')
    .map((line) => line.trim())
    .filter(Boolean) ?? [];

export const missingSparsePaths = (yml) => sparsePaths(yml).filter((entry) => !existsSync(path.join(ROOT, entry)));

// omit は「既定ブランチにまだ無いファイル」。無いパスは git の sparse-checkout と同じく黙って飛ばす。
export async function runWorkflow(yml, { github, core, context, omit = [] }) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'workflow-'));
  const previous = process.cwd();
  const outputs = {};
  const log = [];
  try {
    for (const step of yml.split(/^ {6}- /m).slice(1)) {
      const condition = step.match(/^ {8}if: (.+)$/m)?.[1];
      if (condition) {
        const skip = condition.match(/^steps\.([\w-]+)\.outputs\.skip != 'true'$/);
        if (!skip) throw new Error(`この形の if は動かせません: ${condition}`);
        if (outputs[skip[1]]?.includes('skip=true')) continue;
      }
      if (step.includes('uses: actions/checkout@')) {
        for (const entry of sparsePaths(step).filter((p) => !omit.includes(p) && existsSync(path.join(ROOT, p)))) {
          cpSync(path.join(ROOT, entry), path.join(workspace, entry), { recursive: true });
        }
        continue;
      }
      const run = blockOf(step, 'run');
      if (run) {
        const output = path.join(workspace, 'step-output');
        writeFileSync(output, '');
        log.push(
          execFileSync('bash', ['-c', run], {
            cwd: workspace,
            env: { ...process.env, GITHUB_OUTPUT: output },
            encoding: 'utf8',
            stdio: 'pipe',
          }),
        );
        const id = step.match(/^ {8}id: (\S+)$/m)?.[1];
        if (id) outputs[id] = readFileSync(output, 'utf8');
        continue;
      }
      const script = blockOf(step, 'script');
      if (!script) throw new Error('run も script も無い step は動かせません');
      // github-script は作業場を起点に require するので、同じ起点にする。
      process.chdir(workspace);
      const require = createRequire(path.join(workspace, 'script.js'));
      await new AsyncFunction('github', 'core', 'context', 'require', script)(github, core, context, require);
    }
    return { log: log.join('') };
  } finally {
    process.chdir(previous);
    rmSync(workspace, { recursive: true, force: true });
  }
}
