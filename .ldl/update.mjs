#!/usr/bin/env node
// Keeps an installed LDL current from qualified PUBLIC releases (Issue #495). Installed as .ldl/update.mjs; needs only Node >= 22, git and the public GitHub API.
//   node .ldl/update.mjs status | check | apply [--manual] | run [--manual] | land --report F --patch F | land --expect DIGEST --base SHA   [--dest DIR] [--report F] [--patch F] [--outputs F]
// Modes: off, check, apply (propose one pull request), auto (land on the default branch, only under a recorded grant and through a separate landing job).
// Design: the downloaded bundle is never executed. A release bundle is DATA: its bytes are checked (pinned release/asset ids, SHA-256, and equality with the
// reviewed public tag tree), parsed as JSON, and handed to the installer ALREADY INSTALLED in this repository (same planner, conflict rules and rollback as
// `install`). Checking a staged install then loads the new reboot.mjs, so that happens only where no write credential is held. Policy lives in .ldl/update-policy.json (consumer-owned, never written here): absent or "off" does nothing at all.
// Exit: 0 off/current/none | 10 update available (check) or staged/landed (apply) | 2 conflicts, deferred | 3 refused or unavailable | 4 failed verification (rolled back)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// In an LDL checkout the installer is dist/installer.mjs; installed it is .ldl/ldl.mjs, next to this file.
const { install, readManifest, verify, codexOwed, registerCodexHooks } = await import(existsSync(new URL('./installer.mjs', import.meta.url)) ? './installer.mjs' : './ldl.mjs');

export const MANIFEST = '.ldl/manifest.json';
export const POLICY = '.ldl/update-policy.json';
export const DEFAULT_REPO = 'LouPineWays/Loop-Dee-Loup-Public';
export const BRANCH_PREFIX = 'ldl-update/';
const TAG = /^ldl-(\d{8})-([0-9a-f]{8})$/;
const MAX_ASSET = 64 << 20;
const PATCH_PATHS = /^(?:reboot\.mjs|lib\/[\w-]+\.mjs|\.ldl\/(?!update-policy\.json$|config\.json$)[\w.-]+|CLAUDE\.md|AGENTS\.md|\.claude\/settings\.json|\.codex\/hooks\.json)$/;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const gitBlob = (b) => createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).trim();
const dirty = (root) => new Set(execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).map((l) => l.slice(3)));
const collect = (fn) => { const out = []; const code = fn((s) => out.push(s)); return Promise.resolve(code).then((c) => ({ code: c, text: out.join('') })); };

// ---------------------------------------------------------------- the installer step (moved from update-consumer.mjs; unchanged behaviour)
// Report fields that can carry consumer-side text (stray = consumer files; why = OS/git messages). Marked so evidence guidance can exclude them from anything shared.
const SENSITIVE = ['stray', 'why'];
export async function updateConsumer(args) {
  const r = await updateConsumerRaw(args);
  return { ...r, report: { ...r.report, mayNameConsumerFiles: SENSITIVE.filter((k) => r.report[k] != null && r.report[k].length !== 0) } };
}

async function updateConsumerRaw({ bundle, root, apply, execute = true }) {
  const meta = bundle.meta;
  const to = { version: meta.version, revision: meta.sourceRevision };
  const text = existsSync(join(root, MANIFEST)) ? readFileSync(join(root, MANIFEST), 'utf8') : null;
  const m = readManifest(text);
  if (m.kind !== 'reboot') return { code: 3, report: { result: 'REFUSED', why: `installed manifest is ${m.kind}; a first or legacy install is a reviewed manual act (node <bundle> install --retire-legacy)`, to } };
  const rec = JSON.parse(text);
  const from = { version: rec.version, revision: rec.sourceRevision };
  if (rec.sourceRevision === meta.sourceRevision) {
    // Issue #544: an update is applied by the installer already installed, so one that introduces Codex hooks cannot register them itself. The installed version finishes that here, once.
    if (!codexOwed?.(root)) return { code: 0, report: { result: 'CURRENT', from, to } };
    const changed = ['add:.codex/hooks.json'];
    if (!apply) return { code: 10, report: { result: 'UPDATE_READY', note: 'Codex hook registration is missing; re-run with --apply', from, to, changed } };
    const done = registerCodexHooks({ root, apply: true });
    if (!done.wrote) return { code: 0, report: { result: 'CURRENT', from, to, why: done.result } };
    return { code: 10, report: { result: 'UPDATED', note: 'Codex hooks registered; working tree changed, not committed', from, to, changed, codex: done } };
  }
  const had = Date.parse(rec.sourceDate); const want = Date.parse(meta.sourceDate);
  if (!(had <= want)) return { code: 3, report: { result: 'REFUSED', why: `target ${meta.sourceDate} is not newer than installed ${rec.sourceDate} (or a date is unreadable); not downgrading`, from, to } };

  const before = dirty(root);
  let ran; try { ran = await collect((out) => install({ bundle, root, apply, retireLegacy: false, out })); } catch (e) { return { code: 3, report: { result: 'REFUSED', why: e.message, from, to } }; }
  let step; try { step = JSON.parse(ran.text); } catch { return { code: 3, report: { result: 'REFUSED', why: ran.text.trim() || 'installer produced no report', from, to } }; }
  const changed = (step.actions || []).filter((a) => a.op !== 'unchanged' && a.dest !== MANIFEST).map((a) => `${a.op}:${a.dest}`);
  const base = { from, to, changed, orphaned: step.orphaned || [], settings: step.settings };
  if (ran.code === 2) return { code: 2, report: { result: 'CONFLICTS', conflicts: step.conflicts, ...base } };
  if (ran.code !== 0) return { code: 3, report: { result: 'REFUSED', why: ran.text.trim(), ...base } };
  if (!apply) return { code: 10, report: { result: 'UPDATE_READY', note: 'nothing written; re-run with --apply', ...base } };

  const allowed = new Set([...Object.keys(bundle.files), MANIFEST, 'CLAUDE.md', 'AGENTS.md', '.claude/settings.json', '.codex/hooks.json']);
  const stray = [...dirty(root)].filter((p) => !before.has(p) && !allowed.has(p));
  // verify() loads the newly installed reboot.mjs; a caller that holds a write credential passes execute: false and gets files only.
  const v = execute ? await collect((out) => verify({ root, out })) : { code: 0, text: '{}' };
  const vr = (() => { try { return JSON.parse(v.text); } catch { return {}; } })();
  if (stray.length || v.code !== 0) {
    const paths = [...allowed];
    const tracked = git(root, 'ls-files', '--', ...paths).split('\n').filter(Boolean);
    if (tracked.length) git(root, 'checkout', '--', ...tracked);
    git(root, 'clean', '-fdq', '--', ...paths);
    return { code: 4, report: { result: 'VERIFICATION_FAILED', stray, verify: vr.result, modifiedOrMissing: vr.modifiedOrMissing, rolledBack: true, ...base } };
  }
  return { code: 10, report: { result: 'UPDATED', verify: vr.result, note: 'working tree changed, not committed; review, commit on a branch and open a pull request', ...base } };
}

// ---------------------------------------------------------------- policy (consumer-owned)
export function readPolicy(root) {
  const f = join(root, POLICY);
  if (!existsSync(f)) return { mode: 'off', repo: DEFAULT_REPO, prerelease: false, absent: true, digest: null };
  const bytes = readFileSync(f); let p;
  try { p = JSON.parse(bytes.toString('utf8')); } catch { return { problem: `${POLICY} is not valid JSON`, mode: 'off' }; }
  const bad = (w) => ({ problem: `${POLICY}: ${w}`, mode: 'off' });
  if (!p || typeof p !== 'object' || Array.isArray(p)) return bad('must be an object');
  if (!['off', 'check', 'apply', 'auto'].includes(p.mode)) return bad('mode must be off, check, apply or auto');
  const repo = p.repo ?? DEFAULT_REPO; if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return bad('repo must be owner/name');
  if (p.prerelease !== undefined && typeof p.prerelease !== 'boolean') return bad('prerelease must be true or false');
  if (p.migrateFrom !== undefined && typeof p.migrateFrom !== 'string') return bad('migrateFrom must be a version string');
  const g = p.grant;
  if (g !== undefined) {
    const name = (x) => typeof x === 'string' && /^[\w.-]+\/[\w.-]+$/.test(x);
    if (!g || typeof g !== 'object' || Array.isArray(g) || !name(g.repository) || !name(g.source) || !['prerelease', 'stable'].includes(g.channel)) return bad('grant needs repository (owner/name), source (owner/name) and channel ("prerelease" or "stable")');
    if (g.suspended !== undefined && typeof g.suspended !== 'boolean') return bad('grant.suspended must be true or false');
  }
  return { mode: p.mode, repo, prerelease: p.prerelease === true, ...(g ? { grant: g } : {}), ...(p.migrateFrom ? { migrateFrom: p.migrateFrom } : {}), digest: sha256(bytes) };
}

export function installedState(root) {
  const text = existsSync(join(root, MANIFEST)) ? readFileSync(join(root, MANIFEST), 'utf8') : null;
  const m = readManifest(text);
  if (m.kind !== 'reboot') return { kind: m.kind };
  const rec = JSON.parse(text);
  return { kind: 'reboot', version: rec.version, revision: rec.sourceRevision, sourceDate: rec.sourceDate };
}

// Why automatic landing is not authorized here, or null. The grant names this repository, this release source and one channel; nothing else is inferred.
export function grantProblem(policy, repository) {
  const g = policy.grant; const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  if (!g) return { code: 'NO_GRANT', why: `mode "auto" needs a "grant" in ${POLICY}` };
  if (!repository) return { code: 'REPOSITORY_UNKNOWN', why: 'this repository could not be identified (GITHUB_REPOSITORY or an origin remote), so the grant cannot be matched' };
  if (!same(g.repository, repository)) return { code: 'GRANT_MISMATCH', why: `the grant names ${g.repository}, not this repository (${repository})` };
  if (!same(g.source, policy.repo)) return { code: 'GRANT_MISMATCH', why: `the grant names release source ${g.source}, not ${policy.repo}` };
  if ((g.channel === 'prerelease') !== policy.prerelease) return { code: 'GRANT_MISMATCH', why: 'grant.channel and "prerelease" disagree: the "prerelease" channel needs "prerelease": true, the "stable" channel needs it false or absent' };
  return null;
}
export function repositoryName(root, env = process.env) {
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  try { return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(git(root, 'remote', 'get-url', 'origin'))?.[1] ?? null; } catch { return null; }
}
// What a staged working tree holds, independent of when it was staged (the manifest's installedAt is wall clock): the separate jobs compare this.
export function contentDigest(root) {
  const h = createHash('sha256');
  for (const p of [...dirty(root)].sort()) {
    let b = existsSync(join(root, p)) ? readFileSync(join(root, p)) : null;
    if (b && p === MANIFEST) { const j = JSON.parse(b.toString('utf8')); delete j.installedAt; b = Buffer.from(JSON.stringify(j)); }
    h.update(`${p}\0${b ? sha256(b) : 'deleted'}\n`);
  }
  return h.digest('hex');
}

// ---------------------------------------------------------------- the public GitHub API (read-only; the token, if any, goes only to api.github.com)
export function githubApi({ token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN, fetchImpl = globalThis.fetch, base = 'https://api.github.com' } = {}) {
  const headers = (accept) => ({ 'User-Agent': 'ldl-update', 'X-GitHub-Api-Version': '2022-11-28', Accept: accept, ...(token && base === 'https://api.github.com' ? { Authorization: `Bearer ${token}` } : {}) });
  const call = async (path, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) => {
    const res = await fetchImpl(`${base}${path}`, { method, headers: { ...headers(accept), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'follow' });
    return res;
  };
  return {
    async json(path, opts) { const r = await call(path, opts); if (!r.ok) throw new Error(`GitHub ${r.status} for ${path.split('?')[0]}`); return r.json(); },
    async bytes(path, max = MAX_ASSET) { const r = await call(path, { accept: 'application/octet-stream' }); if (!r.ok) throw new Error(`GitHub ${r.status} for ${path}`); const b = Buffer.from(await r.arrayBuffer()); if (b.length > max) throw new Error(`asset larger than ${max} bytes`); return b; },
  };
}

// ---------------------------------------------------------------- discovery: which public release, if any, may be applied
const stamp = (t) => Date.parse(t);
// Qualified = published (not a draft), prerelease only on explicit opt-in, a version-named tag, and exactly the two assets of the runbook (bundle + its .sha256).
export async function discover({ policy, installed, api }) {
  const all = [];
  for (let page = 1; page <= 5; page++) { const batch = await api.json(`/repos/${policy.repo}/releases?per_page=100&page=${page}`); all.push(...batch); if (batch.length < 100) break; }
  const published = all.filter((r) => r && !r.draft && TAG.test(r.tag_name || ''));
  const skipped = []; const cands = [];
  for (const r of published) {
    if (r.prerelease && !policy.prerelease) { skipped.push({ tag: r.tag_name, why: 'prerelease (opt in with "prerelease": true)' }); continue; }
    const bundle = (r.assets || []).filter((a) => a.name === `${r.tag_name}.mjs`); const sum = (r.assets || []).filter((a) => a.name === `${r.tag_name}.mjs.sha256`);
    if (bundle.length !== 1 || sum.length !== 1 || bundle[0].state !== 'uploaded' || sum[0].state !== 'uploaded') { skipped.push({ tag: r.tag_name, why: 'does not carry exactly one bundle and one .sha256 asset' }); continue; }
    if (!(stamp(r.published_at) > 0)) { skipped.push({ tag: r.tag_name, why: 'no publication time' }); continue; }
    cands.push({ releaseId: r.id, tag: r.tag_name, date: r.tag_name.slice(4, 12), publishedAt: r.published_at, prerelease: !!r.prerelease, bundleAssetId: bundle[0].id, sumAssetId: sum[0].id });
  }
  const tags = new Map(); for (const c of cands) tags.set(c.tag, (tags.get(c.tag) || 0) + 1);
  if ([...tags.values()].some((n) => n > 1)) return { state: 'REFUSED', code: 'AMBIGUOUS_ORDER', why: 'two public releases carry the same version tag' };
  cands.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : stamp(a.publishedAt) - stamp(b.publishedAt)));
  for (let i = 1; i < cands.length; i++) if (stamp(cands[i].publishedAt) <= stamp(cands[i - 1].publishedAt)) return { state: 'REFUSED', code: 'AMBIGUOUS_ORDER', why: `version order and publication order disagree between ${cands[i - 1].tag} and ${cands[i].tag}`, skipped };
  const known = new Set(published.map((r) => r.tag_name));
  if (installed.kind !== 'reboot') return { state: 'REFUSED', code: 'NOT_INSTALLED', why: `installed manifest is ${installed.kind}; a first or legacy install is a reviewed manual act`, skipped };
  const migrating = policy.migrateFrom === installed.version;
  if (!known.has(installed.version) && !migrating) return { state: 'REFUSED', code: 'UNKNOWN_LINEAGE', why: `installed ${installed.version} is not a public release of ${policy.repo}; moving onto the public line is an explicit migration (set "migrateFrom": "${installed.version}" in ${POLICY} in a reviewed change)`, skipped };
  if (!cands.length) return { state: 'NONE', why: 'no qualified public release', skipped };
  const latest = cands[cands.length - 1];
  if (latest.tag === installed.version) return { state: 'CURRENT', candidate: latest, skipped };
  const mine = TAG.test(installed.version) ? cands.find((c) => c.tag === installed.version) ?? published.map((r) => ({ tag: r.tag_name, date: r.tag_name.slice(4, 12), publishedAt: r.published_at })).find((c) => c.tag === installed.version) : null;
  if (mine && (mine.date > latest.date || (mine.date === latest.date && stamp(mine.publishedAt) >= stamp(latest.publishedAt)))) return { state: 'NOT_NEWER', candidate: latest, why: `installed ${installed.version} is not older than ${latest.tag}; not downgrading`, skipped };
  return { state: 'UPDATE', candidate: latest, skipped, ...(migrating && !known.has(installed.version) ? { migration: true } : {}) };
}

// Pins the chosen release again, then verifies the bundle without executing it: asset ids unchanged, SHA-256 from the .sha256 asset and (when GitHub reports it)
// the API digest, tag reachable from the default branch, and every reboot.mjs / lib/*.mjs byte equal to the reviewed public tree at that tag.
export async function fetchVerified({ policy, candidate, api }) {
  const repo = policy.repo;
  const rel = await api.json(`/repos/${repo}/releases/${candidate.releaseId}`);
  const find = (n) => (rel.assets || []).filter((a) => a.name === n);
  const [b, s] = [find(`${candidate.tag}.mjs`), find(`${candidate.tag}.mjs.sha256`)];
  if (rel.draft || rel.tag_name !== candidate.tag || b.length !== 1 || s.length !== 1 || b[0].id !== candidate.bundleAssetId || s[0].id !== candidate.sumAssetId) return { ok: false, code: 'RELEASE_CHANGED', why: 'the release or its assets changed after selection; nothing was applied' };
  const sumText = (await api.bytes(`/repos/${repo}/releases/assets/${s[0].id}`, 4096)).toString('utf8');
  const m = new RegExp(`^([0-9a-f]{64})  ${candidate.tag}\\.mjs\\n?$`).exec(sumText);
  if (!m) return { ok: false, code: 'BAD_CHECKSUM_FILE', why: `${candidate.tag}.mjs.sha256 is not "<sha256>  ${candidate.tag}.mjs"` };
  const bytes = await api.bytes(`/repos/${repo}/releases/assets/${b[0].id}`);
  const digest = sha256(bytes); const checked = ['sha256-asset'];
  if (digest !== m[1]) return { ok: false, code: 'DIGEST_MISMATCH', why: 'bundle bytes do not match the published .sha256' };
  if (b[0].digest) { if (b[0].digest !== `sha256:${digest}`) return { ok: false, code: 'DIGEST_MISMATCH', why: 'bundle bytes do not match the digest GitHub recorded for the asset' }; checked.push('github-digest'); }
  const text = bytes.toString('utf8'); const mm = /^const BUNDLE = (\{.*\});$/m.exec(text); let bundle;
  try { bundle = JSON.parse(mm[1]); } catch { return { ok: false, code: 'NOT_A_BUNDLE', why: 'the asset is not an LDL bundle' }; }
  const meta = bundle?.meta;
  if (!meta || meta.version !== candidate.tag || !String(meta.sourceRevision).startsWith(candidate.tag.slice(13)) || !bundle.files || typeof bundle.files !== 'object') return { ok: false, code: 'NOT_A_BUNDLE', why: 'bundle metadata does not name the release version' };
  const source = ['reboot.mjs', ...Object.keys(bundle.files).filter((p) => /^lib\/[\w-]+\.mjs$/.test(p))];
  if (!bundle.files['reboot.mjs'] || source.length < 2) return { ok: false, code: 'NOT_A_BUNDLE', why: 'bundle has no reboot.mjs and lib/*.mjs' };
  const dflt = (await api.json(`/repos/${repo}`)).default_branch;
  const commit = await api.json(`/repos/${repo}/commits/${candidate.tag}`);
  const cmp = await api.json(`/repos/${repo}/compare/${dflt}...${commit.sha}`);
  if (!['identical', 'behind'].includes(cmp.status)) return { ok: false, code: 'TAG_NOT_ON_DEFAULT_BRANCH', why: `tag commit is not in the history of ${dflt}`, tagCommit: commit.sha };
  const tree = await api.json(`/repos/${repo}/git/trees/${commit.commit.tree.sha}?recursive=1`);
  if (tree.truncated) return { ok: false, code: 'TREE_TOO_LARGE', why: 'public tree listing was truncated' };
  const blobs = new Map(tree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
  const inTree = [...blobs.keys()].filter((p) => /^source\/(?:reboot\.mjs|lib\/[\w-]+\.mjs)$/.test(p)).sort();
  if (inTree.join() !== source.map((p) => `source/${p}`).sort().join()) return { ok: false, code: 'TREE_MISMATCH', why: 'bundle and public tag tree list different source files' };
  for (const p of source) if (blobs.get(`source/${p}`) !== gitBlob(Buffer.from(bundle.files[p], 'base64'))) return { ok: false, code: 'TREE_MISMATCH', why: `${p} in the bundle differs from the reviewed public tag tree` };
  // Full coverage: the tag tree the publisher reviewed holds these exact bundle bytes and the installer and updater sources, so no shipped
  // executable rests on the release checksum alone. A listed file that differs is refused outright; an absent one only lowers coverage.
  const covered = [[`release/${candidate.tag}.mjs`, bytes], ['source/dist/installer.mjs', bundle.files['.ldl/ldl.mjs']], ['source/dist/release-update.mjs', bundle.files['.ldl/update.mjs']]];
  let coverage = 'full';
  for (const [path, content] of covered) {
    if (!blobs.has(path) || content === undefined) { coverage = 'partial'; continue; }
    if (blobs.get(path) !== gitBlob(Buffer.isBuffer(content) ? content : Buffer.from(content, 'base64'))) return { ok: false, code: 'TREE_MISMATCH', why: `${path} in the public tag tree differs from the release asset` };
  }
  return { ok: true, bundle, pin: { coverage, repo, releaseId: rel.id, tag: candidate.tag, bundleAssetId: b[0].id, sumAssetId: s[0].id, sha256: digest, tagCommit: commit.sha, defaultBranch: dflt, verifiedBy: [...checked, 'public-tag-tree', 'default-branch-history'] } };
}

// ---------------------------------------------------------------- the operations
const refuse = (d, extra = {}) => ({ code: 3, report: { disposition: 'REFUSED', reason: d.code, why: d.why, ...extra } });

export async function run({ root, command, manual = false, api = githubApi(), repository = repositoryName(root), execute = true }) {
  const policy = readPolicy(root); const installed = installedState(root);
  const head = { command, policy: { mode: policy.mode, repo: policy.repo, prerelease: !!policy.prerelease, digest: policy.digest ?? null }, installed: installed.kind === 'reboot' ? { version: installed.version, revision: installed.revision } : { kind: installed.kind } };
  const done = (r) => ({ code: r.code, report: { ...head, ...r.report } });
  if (policy.problem) return done({ code: 3, report: { disposition: 'REFUSED', reason: 'POLICY_INVALID', why: policy.problem } });
  if (policy.mode === 'off') return done({ code: 0, report: { disposition: 'OFF', why: policy.absent ? 'no update policy: nothing was checked' : 'update policy is off: nothing was checked' } });
  const wantApply = command === 'apply' || (command === 'run' && (policy.mode === 'apply' || policy.mode === 'auto' || manual));
  const auto = wantApply && policy.mode === 'auto' && !manual;
  if (auto) {
    const no = grantProblem(policy, repository); if (no) return done(refuse(no));
    if (policy.grant.suspended) return done({ code: 0, report: { disposition: 'SUSPENDED', why: 'the grant is suspended: nothing was checked or changed' } });
  }
  if (wantApply && policy.mode === 'check' && !manual) return done({ code: 0, report: { disposition: 'CHECK_ONLY', why: 'policy is "check": reporting only; pass --manual to apply on a person\'s instruction' } });
  let found; try { found = await discover({ policy, installed, api }); } catch (e) { return done({ code: 3, report: { disposition: 'UNAVAILABLE', reason: 'DISCOVERY_FAILED', why: e.message } }); }
  if (found.state === 'REFUSED') return done(refuse(found, { skipped: found.skipped }));
  if (found.state === 'NONE') return done({ code: 0, report: { disposition: 'NO_QUALIFIED_RELEASE', why: found.why, skipped: found.skipped } });
  if (found.state === 'CURRENT' && !codexOwed?.(root)) return done({ code: 0, report: { disposition: 'CURRENT', release: found.candidate.tag } });
  if (found.state === 'NOT_NEWER') return done({ code: 0, report: { disposition: 'NOT_NEWER', why: found.why } });
  let got; try { got = await fetchVerified({ policy, candidate: found.candidate, api }); } catch (e) { return done({ code: 3, report: { disposition: 'UNAVAILABLE', reason: 'DOWNLOAD_FAILED', why: e.message } }); }
  if (!got.ok) return done(refuse(got, { release: found.candidate.tag }));
  if (auto && got.pin.coverage !== 'full') return done(refuse({ code: 'INCOMPLETE_PROVENANCE', why: 'the public tag tree does not cover every shipped executable of this release, so it is not applied automatically' }, { release: found.candidate.tag }));
  const base = { release: found.candidate.tag, prerelease: found.candidate.prerelease, pin: got.pin, ...(found.migration ? { migration: true } : {}) };
  const baseSha = (() => { try { return git(root, 'rev-parse', 'HEAD'); } catch { return null; } })();
  const res = await updateConsumer({ bundle: got.bundle, root, apply: wantApply, execute });
  const r = res.report;
  const map = { UPDATE_READY: 'UPDATE_AVAILABLE', UPDATED: 'UPDATE_STAGED', CONFLICTS: 'DEFERRED_CONFLICTS', VERIFICATION_FAILED: 'VERIFICATION_FAILED_ROLLED_BACK', CURRENT: 'CURRENT', REFUSED: 'REFUSED' }[r.result] ?? r.result;
  return done({ code: res.code, report: { disposition: map, ...base, ...(map === 'UPDATE_STAGED' ? { digest: contentDigest(root) } : {}), baseSha, changed: r.changed, conflicts: r.conflicts?.map((c) => c.dest), verify: r.verify, rolledBack: r.rolledBack, why: r.why, recovery: recoveryNote(map), mayNameConsumerFiles: res.report.mayNameConsumerFiles } });
}
const recoveryNote = (d) => ({
  DEFERRED_CONFLICTS: 'nothing was written; reconcile the locally modified managed files (or restore them), then the next run retries',
  VERIFICATION_FAILED_ROLLED_BACK: 'managed files were restored; the previous install is intact and usable; the next run retries once a fixed release is published',
  REFUSED: 'nothing was written; the installed version is unchanged',
  UPDATE_STAGED: 'nothing is committed; discard the checkout to abandon, or land the change through review',
}[d]);

// A patch (managed paths only) of what `apply` staged, for a separately credentialed step to land. Staging never commits.
export function stagePatch(root, report) {
  const paths = [...new Set([MANIFEST, 'CLAUDE.md', 'AGENTS.md', '.claude/settings.json', '.codex/hooks.json', 'reboot.mjs', ...(report.changed || []).map((c) => c.slice(c.indexOf(':') + 1))])];
  const exists = paths.filter((p) => existsSync(join(root, p)) || git(root, 'ls-files', '--', p));
  if (!exists.length) return Buffer.alloc(0);
  git(root, 'add', '-A', '--', ...exists);
  const patch = execFileSync('git', ['diff', '--cached', '--binary', '--full-index'], { cwd: root, maxBuffer: 1 << 28 });
  git(root, 'reset', '-q');
  return patch;
}

// Every path a patch touches, and refusal of anything but plain managed files (no symlinks, submodules, renames, other modes or paths).
export const patchPaths = (patch) => [...new Set([...patch.toString('utf8').matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map((m) => m[1]))];
export function patchProblems(patch) {
  const t = patch.toString('utf8'); const bad = [];
  for (const line of t.split('\n')) {
    let m;
    if ((m = /^diff --git a\/(.+) b\/(.+)$/.exec(line))) { if (m[1] !== m[2] || !PATCH_PATHS.test(m[2])) bad.push(`path ${m[2]}`); }
    else if ((m = /^(?:new|deleted|old|new) (?:file )?mode (\d+)$/.exec(line))) { if (!['100644', '100755'].includes(m[1])) bad.push(`mode ${m[1]}`); }
    else if (/^(?:rename|copy|similarity) /.test(line)) bad.push('rename or copy');
  }
  return [...new Set(bad)];
}

const authArgs = (token) => (token ? ['-c', `http.extraheader=Authorization: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`] : []);
const remoteGit = (cwd, token, ...a) => execFileSync('git', [...authArgs(token), ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Lands a staged patch: re-reads base and policy and applies it to a clean checkout. In "apply" mode it pushes a branch and opens (or reuses) ONE pull request and
// never merges. In "auto" mode, only for a patch this process derived itself (landDerived), it re-verifies the release and fast-forwards the default branch.
// Runs only the already-installed updater; the downloaded bundle is never executed.
export async function land({ root, report, patch, token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN, api, repository = process.env.GITHUB_REPOSITORY, remote = 'origin' }) {
  const out = (disposition, extra = {}) => ({ disposition, ...extra });
  if (report.disposition !== 'UPDATE_STAGED') return out('NOTHING_TO_LAND', { why: `report disposition is ${report.disposition}` });
  const problems = patchProblems(patch); if (problems.length) return out('REFUSED', { reason: 'PATCH_OUT_OF_SCOPE', why: problems.join(', ') });
  const pol = readPolicy(root);
  if (!['apply', 'auto'].includes(pol.mode) && !report.manual) return out('REFUSED', { reason: 'POLICY_CHANGED', why: 'policy no longer authorizes apply' });
  if (pol.digest !== report.policy.digest) return out('REFUSED', { reason: 'POLICY_CHANGED', why: 'policy changed since staging; the next run decides again' });
  const auto = pol.mode === 'auto' && !report.manual;
  if (auto) {
    if (!report.derived) return out('REFUSED', { reason: 'AUTO_NEEDS_SEPARATE_LANDING', why: 'automatic landing only runs as `land --expect` in its own job; update .github/workflows/ldl-update.yml from .ldl/ldl-update.workflow.yml' });
    const no = grantProblem(pol, repository); if (no) return out('REFUSED', { reason: no.code, why: no.why });
    if (pol.grant.suspended) return out('REFUSED', { reason: 'SUSPENDED', why: 'the grant is suspended' });
  }
  const dflt = report.pin.defaultBranch;
  if (git(root, 'symbolic-ref', '--short', 'HEAD') !== dflt) return out('REFUSED', { reason: 'NOT_ON_DEFAULT_BRANCH', why: `land runs on a clean checkout of ${dflt}` });
  const live = remoteGit(root, token, 'ls-remote', remote, `refs/heads/${dflt}`).split(/\s/)[0];
  if (live !== report.baseSha || git(root, 'rev-parse', 'HEAD') !== report.baseSha) return out('DEFERRED_STALE_BASE', { why: `${dflt} moved after staging; the next run stages again`, expected: report.baseSha, live });
  const [owner, name] = (repository || '').split('/');
  const open = !auto && api && owner ? (await api.json(`/repos/${owner}/${name}/pulls?state=open&per_page=100`)).filter((p) => p.head?.ref?.startsWith(BRANCH_PREFIX)) : [];
  const branch = `${BRANCH_PREFIX}${report.release}`;
  const mine = open.find((p) => p.head.ref === branch);
  if (!mine && open.length) return out('PENDING_OTHER', { why: `an update proposal for another version is still open (${open[0].head.ref}); at most one is kept`, pr: open[0].number });
  // The staging step left its (identical) changes in this working tree; discard exactly those paths so the patch is applied to the clean base.
  const paths = patchPaths(patch); const tracked = git(root, 'ls-files', '--', ...paths).split('\n').filter(Boolean);
  const extra = [...dirty(root)].filter((p) => !paths.includes(p)); if (extra.length) return out('REFUSED', { reason: 'WORKTREE_NOT_CLEAN', why: 'the checkout holds changes outside the staged paths' });
  git(root, 'reset', '-q'); if (tracked.length) git(root, 'checkout', '-q', '--', ...tracked); git(root, 'clean', '-fdq', '--', ...paths);
  if (!auto) git(root, 'switch', '-q', '-c', branch);
  const tmp = mkdtempSync(join(tmpdir(), 'ldl-patch-')); const pf = join(tmp, 'p.patch'); writeFileSync(pf, patch);
  try { git(root, 'apply', '--index', '--whitespace=nowarn', pf); } catch (e) { if (!auto) git(root, 'switch', '-q', dflt); return out('REFUSED', { reason: 'PATCH_DOES_NOT_APPLY', why: 'the staged patch does not apply to the current base' }); } finally { rmSync(tmp, { recursive: true, force: true }); }
  git(root, '-c', 'user.name=ldl-update', '-c', 'user.email=ldl-update@users.noreply.github.com', 'commit', '-q', '-m', `LDL update ${report.installed.version} to ${report.release}\n\nManaged files only, from public release ${report.release} (asset sha256 ${report.pin.sha256}, tag commit ${report.pin.tagCommit}). ${auto ? `Applied automatically under the grant in ${POLICY}. To undo: git revert this commit, and set the policy mode to "off" or suspend the grant.` : 'Not merged by the updater.'}`);
  if (auto) return integrate({ root, report, token, api, remote, dflt });
  const remoteTip = remoteGit(root, token, 'ls-remote', remote, `refs/heads/${branch}`).split(/\s/)[0];
  let unchanged = false;
  if (remoteTip) { try { remoteGit(root, token, 'fetch', '-q', remote, branch); unchanged = git(root, 'rev-parse', 'FETCH_HEAD^') === report.baseSha && paths.every((p) => sameContent(root, 'FETCH_HEAD', 'HEAD', p)); } catch { /* push decides */ } }
  if (!unchanged) remoteGit(root, token, 'push', '-q', remote, `${branch}:${branch}`, ...(remoteTip ? [`--force-with-lease=${branch}:${remoteTip}`] : []));
  let pr = mine?.number ?? null;
  if (!mine && api && owner) {
    const created = await api.json(`/repos/${owner}/${name}/pulls`, { method: 'POST', body: { title: `LDL update ${report.installed.version} to ${report.release}`, head: branch, base: dflt, body: prBody(report) } });
    pr = created.number;
  }
  return out(unchanged && mine ? 'NO_CHANGE' : 'PROPOSED', { branch, pr, commit: git(root, 'rev-parse', 'HEAD') });
}
// The one external write of automatic mode: a non-forced push of one commit whose parent is the verified base. It either happens completely or not at all.
async function integrate({ root, report, token, api, remote, dflt }) {
  const undo = (disposition, extra) => { git(root, 'reset', '-q', '--hard', report.baseSha); return { disposition, ...extra }; };
  const rel = await api.json(`/repos/${report.pin.repo}/releases/${report.pin.releaseId}`).catch(() => null);
  if (!rel || rel.draft || rel.tag_name !== report.pin.tag || !(rel.assets || []).some((a) => a.id === report.pin.bundleAssetId && (!a.digest || a.digest === `sha256:${report.pin.sha256}`))) return undo('REFUSED', { reason: 'RELEASE_CHANGED', why: 'the release changed or could not be read before landing; nothing was pushed' });
  const commit = git(root, 'rev-parse', 'HEAD');
  try { remoteGit(root, token, 'push', '-q', remote, `${commit}:refs/heads/${dflt}`); } catch (e) {
    const tip = remoteGit(root, token, 'ls-remote', remote, `refs/heads/${dflt}`).split(/\s/)[0];
    if (tip !== commit) return tip === report.baseSha
      ? undo('HELD_PUSH_REJECTED', { why: `${dflt} refused the push (branch protection, a ruleset or missing write permission); nothing changed. Allow this workflow to push, or use mode "apply" for pull requests.`, detail: String(e.stderr || '').trim().split('\n').slice(-2).join(' ') })
      : undo('DEFERRED_STALE_BASE', { why: `${dflt} moved during landing; the next run stages again` });
  }
  return { disposition: 'LANDED', branch: dflt, commit, previous: report.baseSha, release: report.release, recovery: `git revert ${commit}` };
}

// The separately credentialed step: derive the update again from the verified release without executing anything it ships, require the same content
// the staging and review jobs produced from the same base, then land it.
export async function landDerived({ root, expect, base, manual = false, token, api = githubApi(), repository = repositoryName(root), remote = 'origin' }) {
  if (git(root, 'rev-parse', 'HEAD') !== base) return { disposition: 'DEFERRED_STALE_BASE', why: 'the default branch moved after staging; the next run stages again' };
  const { report } = await run({ root, command: 'run', manual, api, repository, execute: false });
  if (report.disposition !== 'UPDATE_STAGED') return { disposition: 'REFUSED', reason: report.reason ?? report.disposition, why: report.why ?? 'there is no staged update to land any more' };
  if (report.digest !== expect) return { disposition: 'REFUSED', reason: 'DIGEST_DIFFERS', why: 'this job derived different files from the staged and reviewed ones; nothing was written' };
  report.derived = true; if (manual) report.manual = true;
  return land({ root, report, patch: stagePatch(root, report), ...(token === undefined ? {} : { token }), api, repository, remote });
}

// The manifest records installedAt (wall clock); two stagings of the same release are the same proposal, so that one field is not compared.
function sameContent(root, a, b, path) {
  const read = (ref) => { try { const t = execFileSync('git', ['show', `${ref}:${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); if (path !== MANIFEST) return t; const j = JSON.parse(t); delete j.installedAt; return JSON.stringify(j); } catch { return null; } };
  return read(a) === read(b);
}
export const prBody = (r) => [
  `Updates the managed LDL files from public release \`${r.release}\` (from \`${r.installed.version}\`).`, '',
  `- Verified: asset SHA-256 \`${r.pin.sha256}\` (${r.pin.verifiedBy.join(', ')}); tag commit \`${r.pin.tagCommit}\`.`,
  `- Changed: ${(r.changed || []).join(', ') || 'metadata only'}.`,
  ...(r.pin.coverage !== 'full' && (r.changed || []).some((c) => /:\.ldl\/(?:ldl|update)\.mjs$/.test(c)) ? ['- **Review `.ldl/ldl.mjs` and `.ldl/update.mjs` in this diff.** The public tag tree of this release does not cover them; they are trusted on the release checksum alone and were not executed to produce this proposal.'] : []),
  '- Only LDL-managed paths; your instructions, config, project files and work state are untouched. The downloaded bundle was never executed; the landing job runs nothing the release ships.',
  '- Not merged by the updater. Review and merge under your own rules; to roll back, revert the merge commit.',
].join('\n');

export function status(root) {
  const policy = readPolicy(root); const installed = installedState(root);
  return { installed: installed.kind === 'reboot' ? { version: installed.version, revision: installed.revision, sourceDate: installed.sourceDate } : { kind: installed.kind }, policy: { mode: policy.mode, repo: policy.repo, prerelease: !!policy.prerelease, ...(policy.grant ? { grant: policy.grant } : {}), ...(policy.problem ? { problem: policy.problem } : {}) }, note: 'offline; run `node .ldl/ldl.mjs verify` to check the files, `check` to look for a release' };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2); const cmd = a[0];
  const flag = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : null);
  (async () => {
    const known = new Set(['--dest', '--report', '--patch', '--manual', '--expect', '--base', '--outputs']);
    const bad = a.slice(1).filter((x) => x.startsWith('--') && !known.has(x)); if (bad.length) throw new Error(`unknown option ${bad[0]}`);
    const root = resolve(flag('--dest') || '.');
    const top = git(root, 'rev-parse', '--show-toplevel'); if (resolve(top) !== root) throw new Error(`--dest must be the repository root (${top})`);
    if (cmd === 'status') { console.log(JSON.stringify(status(root), null, 1)); return; }
    if (cmd === 'land') {
      const r = a.includes('--expect')
        ? await landDerived({ root, expect: flag('--expect'), base: flag('--base'), manual: a.includes('--manual') })
        : await land({ root, report: { ...JSON.parse(readFileSync(flag('--report'), 'utf8')), derived: false }, patch: readFileSync(flag('--patch')), api: githubApi() });
      console.log(JSON.stringify(r, null, 1)); process.exitCode = ['LANDED', 'PROPOSED', 'NO_CHANGE', 'NOTHING_TO_LAND', 'PENDING_OTHER'].includes(r.disposition) ? 0 : r.disposition.startsWith('DEFERRED') ? 2 : 3; return;
    }
    if (!['check', 'apply', 'run'].includes(cmd)) throw new Error('usage: node .ldl/update.mjs status | check | apply [--manual] | run [--manual] | land (--report F --patch F | --expect DIGEST --base SHA)   [--dest DIR] [--report F] [--patch F] [--outputs F]');
    const { code, report } = await run({ root, command: cmd, manual: a.includes('--manual') });
    if (a.includes('--manual')) report.manual = true;
    if (report.disposition === 'UPDATE_STAGED' && flag('--patch')) writeFileSync(flag('--patch'), stagePatch(root, report));
    if (flag('--outputs')) appendFileSync(flag('--outputs'), `disposition=${report.disposition}\ndigest=${report.digest ?? ''}\nbase=${report.baseSha ?? ''}\n`);
    if (flag('--report')) writeFileSync(flag('--report'), JSON.stringify(report, null, 1) + '\n');
    console.log(JSON.stringify(report, null, 1)); process.exitCode = code;
  })().catch((e) => { console.error(`[ldl-update] ${e.message}`); process.exitCode = 3; });
}
