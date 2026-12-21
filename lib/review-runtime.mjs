// One Git-local selection for the ordinary session-led review lifecycle.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
const aliasPrefix = '!f() { case "$1" in review-marker|review-state|land) ;; *) echo "usage: git ldl review-marker|review-state|land ..." >&2; return 2;; esac; d=$(git rev-parse --path-format=absolute --git-common-dir) && cd "./${GIT_PREFIX:-}" && exec node "$d/ldl-review/';
const aliasSuffix = '/reboot.mjs" "$@"; }; f';
const ownedAlias = (value) => value.startsWith(aliasPrefix) && value.endsWith(aliasSuffix)
  && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.slice(aliasPrefix.length, -aliasSuffix.length));

function readAlias(...options) {
  try { return git('config', ...options, 'alias.ldl').toString().trimEnd(); }
  catch (e) { if (e.status !== 1) throw e; return null; }
}

export function installReviewRuntime(revision = 'HEAD') {
  const scope = readAlias('--show-scope', '--get')?.split('\t')[0];
  if (scope === 'worktree' || scope === 'command') throw new Error(`git ldl has a ${scope} override in this invocation; register the shared runtime from a checkout without that override`);
  const alias = readAlias('--local', '--get-all');
  if (alias !== null && !ownedAlias(alias)) throw new Error('repository already defines a different git ldl alias');
  const commit = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).toString().trim();

  const files = git('ls-tree', '-r', '-z', commit, '--', 'reboot.mjs', 'lib').toString().split('\0')
    .map((row) => /^(100644|100755) blob ([0-9a-f]+)\t(reboot\.mjs|lib\/[\w-]+\.mjs)$/.exec(row))
    .filter(Boolean);
  for (const required of ['reboot.mjs', 'lib/review-runtime.mjs', 'lib/land.mjs']) {
    if (!files.some((file) => file[3] === required)) throw new Error(`${commit} does not contain the shared review runtime (${required} missing)`);
  }
  const parent = join(git('rev-parse', '--path-format=absolute', '--git-common-dir').toString().trim(), 'ldl-review');
  const target = join(parent, commit);
  mkdirSync(parent, { recursive: true });
  const staged = mkdtempSync(join(parent, 'stage-'));
  try {
    mkdirSync(join(staged, 'lib'));
    for (const [, , blob, path] of files) writeFileSync(join(staged, path), git('cat-file', 'blob', blob));
    try { renameSync(staged, target); }
    catch (error) {
      // Another setup may already have installed this commit. Reuse only the same bytes.
      if (!existsSync(target) || files.some(([, , , path]) => !readFileSync(join(staged, path)).equals(readFileSync(join(target, path))))) throw error;
    }
    const selected = aliasPrefix + commit + aliasSuffix;
    if (alias === null) git('config', '--local', 'alias.ldl', selected);
    else git('config', '--local', '--fixed-value', 'alias.ldl', selected, alias);
    if (readAlias('--get') !== selected) throw new Error('the shared git ldl alias is configured, but another setting supplies the effective command in this checkout');
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return commit;
}
