// Source-only remote capture. Never reads the checkout index or releases checkpoints.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { STORE_DIR, DATA_NOTICE, REPO_MAX_BYTES, SourceDocError, sha256Bytes, parseBlock, renderBlock, storeDocument, isFailureRow, UNKNOWN_SHA } from './source-docs.mjs';

const BUF = 512 * 1024 * 1024; // subprocess output buffers must hold a base64 REST blob / raw blob of an original up to the provider file limit (Issue #452; the former 24 MiB buffers capped readback)

const fail = (message) => { throw new SourceDocError('CAPTURE_REFUSED', message); };
export function github(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('explicit owner/repository required');
  return (method, path, data) => JSON.parse(execFileSync('gh', ['api', `repos/${repo}${path}`, '--method', method, ...(data ? ['--input', '-'] : [])], { input: data ? JSON.stringify(data) : undefined, encoding: 'utf8', maxBuffer: BUF }));
}

// Assessment is a document-specific human judgment, not inferred from authentication/privacy.
export function validateAssessment(a, bytes) {
  if (!a || !/^\d+$/.test(String(a.issue)) || Number(a.issue) < 1) fail('positive owning issue required');
  const fields = ['repo', 'issue', 'name', 'role', 'provenance', 'sha256', 'class', 'permission', 'license', 'neededLater', 'sameRepository', 'authority', 'assignment', 'assessor'];
  if (Object.keys(a).some(k => !fields.includes(k))) fail('unknown assessment field');
  if (!/^[\w.-]+\/[\w.-]+$/.test(a.repo || '')) fail('explicit repository required');
  if (a.class !== 'open' || a.permission !== 'authorized' || a.license !== 'repository-retention-permitted' || a.neededLater !== true || a.sameRepository !== true) fail('open class, permission, license, later need and same-repository assessment required');
  if (!['intake', 'planning', 'implementation'].includes(a.authority)) fail('receiving assignment authority required');
  for (const k of ['assignment', 'assessor', 'provenance', 'role']) if (typeof a[k] !== 'string' || !a[k].trim() || a[k].length > 300 || /[\r\n|]/.test(a[k])) fail(`short ${k} reference required`);
  // Issue #452: the hash is computed once from the exact bytes. An `sha256` in the assessment is an independent pin (a hash the supplier or another source stated) and must match; omitting it is
  // recorded as "no independent pin", never as authentication: a digest computed here cannot authenticate an unknown source.
  if (a.sha256 !== undefined && a.sha256 !== sha256Bytes(bytes)) fail('the supplied independent sha256 pin does not match the document bytes');
  if (bytes.length > REPO_MAX_BYTES) fail(`${bytes.length} bytes exceeds the ${REPO_MAX_BYTES} byte provider file limit`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a.name || '') || a.name === 'MANIFEST.md') fail('plain document name required');
  // Even inert documents must not masquerade as active repository configuration.
  if (/^(?:CLAUDE\.md|AGENTS\.md|package(?:-lock)?\.json)$/i.test(a.name) || /\.(?:mjs|cjs|js|sh|exe|bat|ya?ml)$/i.test(a.name)) fail('executable/configuration name refused');
}

// Replace only the table of the `## Source documents` section; any other text in or around the section is kept. No section: append one.
export function replaceBlock(body, block) {
  const lines = String(body).split('\n'), table = block.replace(/\n+$/, '').split('\n').slice(1);
  const at = lines.findIndex(l => l.trim() === '## Source documents');
  if (at < 0) return `${String(body).replace(/\s+$/, '')}${body ? '\n\n' : ''}${block}`;
  let end = lines.length; for (let i = at + 1; i < lines.length; i++) if (/^#{1,6}\s/.test(lines[i])) { end = i; break; }
  const rows = []; for (let i = at + 1; i < end; i++) if (lines[i].trim().startsWith('|')) rows.push(i);
  if (!rows.length) return [...lines.slice(0, at + 1), ...table, ...lines.slice(at + 1)].join('\n');
  const between = lines.slice(rows[0], rows.at(-1) + 1).filter(l => !l.trim().startsWith('|')); // text interleaved with the rows is kept, after the table
  return [...lines.slice(0, rows[0]), ...table, ...between, ...lines.slice(rows.at(-1) + 1)].join('\n');
}
const gitError = (e) => String(e?.stderr || e?.message || e).trim().split('\n').slice(0, 3).join(' / ').slice(0, 400);
// Tree must equal base plus exactly the allowlisted blobs, and those blobs must hold the original bytes.
function verifyTree(git, treeSha, expected, blobs, where) {
  const listed = git(['ls-tree', '-r', '-z', treeSha]).split('\0').filter(Boolean).map(l => { const [meta, path] = l.split('\t'); const [mode, type, sha] = meta.split(' '); return { path, key: `${mode}:${type}:${sha}` }; });
  if (listed.length !== expected.size || listed.some(e => expected.get(e.path) !== e.key)) fail(`publication tree differs outside source allowlist (${where})`);
  for (const b of blobs) if (!git(['cat-file', 'blob', b.sha], { raw: true }).equals(b.bytes)) fail(`remote byte readback failed (${where})`);
}

export function capture({ assessment: a, bytes, api = github(a.repo), remote = `https://github.com/${a.repo}.git` }) {
  validateAssessment(a, bytes); // no remote writes before all checks and tree validation
  const metadata = api('GET', '');
  if (metadata.private !== true || metadata.full_name?.toLowerCase() !== a.repo.toLowerCase() || !metadata.default_branch) fail('verified private matching repository required');
  const issue = api('GET', `/issues/${a.issue}`);
  if (issue.state !== 'open' || issue.pull_request) fail('open owning issue required');
  // Issue #452: a truthful failure row for this very name (NOT PRESERVED / HELD BY FOUNDER ONLY) does not block capture; it is replaced after the remote bytes are verified. A verified row, or a failure row whose
  // recorded hash conflicts with these bytes, stops the capture (ambiguity is never resolved by guessing).
  const prior = parseBlock(issue.body || '').filter(e => e.name === a.name);
  if (prior.length > 1 || prior.some(e => !isFailureRow(e))) fail('owning issue already names this source');
  if (prior.some(e => e.sha256 !== UNKNOWN_SHA && e.sha256 !== sha256Bytes(bytes))) fail('the prior failure row records a different hash for this name; reconcile manually');
  const base = api('GET', `/git/ref/heads/${encodeURIComponent(metadata.default_branch)}`).object.sha;
  const parent = api('GET', `/git/commits/${base}`);
  const tree = api('GET', `/git/trees/${parent.tree.sha}?recursive=1`);
  if (tree.truncated || !Array.isArray(tree.tree)) fail('complete base tree required');
  const dir = `${STORE_DIR}/${a.issue}`;
  const manifestPath = `${dir}/MANIFEST.md`;
  const target = `${dir}/${a.name}`;
  const existing = tree.tree.filter(e => e.path === dir || e.path.startsWith(`${dir}/`));
  if (existing.some(e => e.type !== 'tree' && (e.type !== 'blob' || e.mode !== '100644'))) fail('unsafe existing source tree');
  if (existing.some(e => e.path === target)) fail('existing original cannot be overwritten; use a new version name');
  let entries = [];
  const old = existing.find(e => e.path === manifestPath);
  if (old) entries = parseBlock(Buffer.from(api('GET', `/git/blobs/${old.sha}`).content, 'base64').toString('utf8'));
  if (entries.some(e => e.name === a.name)) fail('existing manifest entry cannot be overwritten');
  // Validate old manifest/bytes before carrying it forward.
  for (const e of entries) {
    const blob = existing.find(b => b.path === `${dir}/${e.name}`);
    if (!blob || e.status !== 'STORED' || e.class !== 'open' || e.locator !== `repo:${dir}/${e.name}`) fail('invalid prior source entry');
    const content = Buffer.from(api('GET', `/git/blobs/${blob.sha}`).content, 'base64');
    if (sha256Bytes(content) !== e.sha256 || content.length !== Number(e.size)) fail('prior source integrity failure');
  }
  const temp = mkdtempSync(join(tmpdir(), 'ldl-capture-'));
  let entry;
  try {
    const file = join(temp, 'original'); writeFileSync(file, bytes);
    entry = storeDocument({ root: temp, issue: a.issue, file, name: a.name, role: a.role, provenance: a.provenance, cls: a.class });
  } finally { rmSync(temp, { recursive: true, force: true }); }
  // Assessment travels with the original as bounded reference metadata in the inert manifest.
  const manifest = `# Source documents for Issue #${a.issue}\n\n${DATA_NOTICE}\n\n` + renderBlock([...entries, entry]) + `\nCapture assessment: ${JSON.stringify({ ...a, sha256: entry.sha256, independentPin: a.sha256 === undefined ? 'none' : 'supplied-and-matched' })}\n`;
  const paths = [{ path: target, bytes }, { path: manifestPath, bytes: Buffer.from(manifest) }];
  // Publication is plain git only (Issue #337): the REST git-data writes (blobs/trees/commits/refs) are
  // denied in Cloud proxies and are never attempted. Objects are built in a temporary bare repository,
  // verified locally, then ONE new-branch `git push` publishes them (no force, delete or tag). Not retried.
  const blobs = paths.map(p => ({ path: p.path, mode: '100644', type: 'blob', bytes: p.bytes }));
  const expected = new Map(tree.tree.filter(e => e.type !== 'tree').map(e => [e.path, `${e.mode}:${e.type}:${e.sha}`]));
  const temp2 = mkdtempSync(join(tmpdir(), 'ldl-capture-git-'));
  let commit, branch;
  try {
    const gitDir = join(temp2, 'build.git');
    const git = (args, o = {}) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: o.raw ? 'buffer' : 'utf8', input: o.input, maxBuffer: BUF, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(o.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    git(['init', '--bare', '-q']);
    try { git(['fetch', '-q', '--depth', '1', remote, base]); } catch (e) { fail(`base commit fetch failed before any write: ${gitError(e)}`); }
    if (git(['rev-parse', `${base}^{tree}`]).trim() !== parent.tree.sha) fail('fetched base tree differs from the REST-read base tree');
    for (const b of blobs) { b.sha = git(['hash-object', '-w', '--stdin'], { input: b.bytes }).trim(); expected.set(b.path, `${b.mode}:blob:${b.sha}`); }
    const index = { GIT_INDEX_FILE: join(temp2, 'index') };
    git(['read-tree', base], { env: index });
    for (const b of blobs) git(['update-index', '--add', '--cacheinfo', `${b.mode},${b.sha},${b.path}`], { env: index });
    const newTree = git(['write-tree'], { env: index }).trim();
    const ident = { GIT_AUTHOR_NAME: 'LDL source capture', GIT_AUTHOR_EMAIL: 'noreply@users.noreply.github.com', GIT_COMMITTER_NAME: 'LDL source capture', GIT_COMMITTER_EMAIL: 'noreply@users.noreply.github.com' };
    commit = { sha: git(['commit-tree', newTree, '-p', base, '-m', `Capture source data for #${a.issue}; PENDING, no implementation authority`], { env: ident }).trim() };
    verifyTree(git, newTree, expected, blobs, 'local');
    branch = `source-preservation/issue-${a.issue}/${commit.sha}`;
    try { git(['push', '-q', remote, `${commit.sha}:refs/heads/${branch}`]); } // the only remote write; never retried or rerouted
    catch (e) { throw new SourceDocError('NOT_PRESERVED', `NOT PRESERVED: push of ${branch} refused or failed (${gitError(e)}). Nothing was retried or rerouted; if the server accepted the ref before the error, that branch exists and must be reconciled, not re-pushed. Consequence: the original exists only with its supplier, and a fresh session cannot recover it without re-supply.`); }
    // After publication every failure reports the immutable locator.
    try {
      const fresh = join(temp2, 'fresh.git');
      execFileSync('git', ['init', '--bare', '-q', fresh]);
      const fgit = (args, o) => execFileSync('git', ['--git-dir', fresh, ...args], { encoding: o?.raw ? 'buffer' : 'utf8', maxBuffer: BUF, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
      fgit(['fetch', '-q', '--depth', '1', remote, commit.sha]);
      if (fgit(['rev-parse', `${commit.sha}^{tree}`]).trim() !== newTree || !new RegExp(`^parent ${base}$`, 'm').test(fgit(['cat-file', 'commit', commit.sha]))) fail('remote commit tree/parent differs from the built commit');
      verifyTree(fgit, newTree, expected, blobs, 'remote');
      if (api('GET', `/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`).object.sha !== commit.sha) fail('remote ref does not name the built commit');
    } catch (e) { throw new Error(`Durable capture pushed at ${a.repo} ${commit.sha} ${branch}; remote readback NOT confirmed (status stays unconfirmed, Issue row not written): ${gitError(e)}`); }
  } finally { rmSync(temp2, { recursive: true, force: true }); }
  const result = { status: 'PENDING', repo: a.repo, issue: a.issue, branch, commit: commit.sha, base, entry: { ...entry, status: 'PENDING', locator: `commit:${commit.sha}:${target}` }, assessment: a };
  // A failure after this point leaves durable bytes, and returns the locator in the error.
  try {
    const current = api('GET', `/issues/${a.issue}`);
    const rows = parseBlock(current.body || '');
    const same = rows.filter(e => e.name === a.name);
    if (same.length > 1 || same.some(e => !isFailureRow(e))) fail('owning issue already names this source; reconcile manually');
    const block = renderBlock([...rows.filter(e => e.name !== a.name), result.entry]); // only the matching failure row is replaced; unrelated rows and text are retained
    const body = replaceBlock(current.body || '', block);
    api('PATCH', `/issues/${a.issue}`, { body });
    const confirmed = parseBlock(api('GET', `/issues/${a.issue}`).body).find(e => e.name === a.name);
    if (confirmed?.locator !== result.entry.locator || confirmed?.sha256 !== entry.sha256) fail('issue discovery readback failed');
  } catch (e) { throw new Error(`Durable capture PENDING at ${a.repo} ${commit.sha} ${branch}; Issue discovery NOT confirmed: ${e.message}`); }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const [assessmentFile, original] = process.argv.slice(2);
    if (!assessmentFile || !original) fail('usage: node lib/source-capture.mjs <assessment.json> <original>');
    const assessment = JSON.parse(readFileSync(assessmentFile, 'utf8'));
    console.log(JSON.stringify(capture({ assessment, bytes: readFileSync(original) }), null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
