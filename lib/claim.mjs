// One implementation owner per Issue (Issue #297). Two parts:
//   1. A claim record on the ref chain `claim/issue-<n>` (same fast-forward pattern as `lock/<key>` and `ckpt/issue-<n>`): creating the first commit,
//      or appending to the tip, is accepted by the remote for exactly one of several simultaneous pushes, so a race has one winner.
//   2. A deterministic duplicate detector over the open PRs.
// `decideClaim` / `findDuplicates` are pure and take LIVE state only (claim tip, open PRs, remote branches). They never read an Issue body or its
// current-state block, so a stale body cannot make existing work look nonexistent. I/O (`acquireClaim`, `livePrs`) is at the bottom.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { issueRefs } from './checkpoint.mjs';
import { ghPages } from './gh-pages.mjs';

export const CLAIM_PREFIX = 'claim/issue-';
export const CLAIM_TTL = 45 * 60e3; // recorded in `exp` for compatibility; since Issue #301 it no longer decides anything (a lease never makes a successor wait)
// Issue #301: the claim tracks the WORK, not the session. Only an execution claim (one that names a branch) can exclude anyone, and only while that branch
// shows recent activity (the newer of the remote branch tip's commit time and the claim's own `at`) AND the requester wants a different branch.
export const CLAIM_WINDOW = 10 * 60e3;
export const EXIT_EXISTING = 9; // existing work is held elsewhere: a recorded, truthful outcome (not a failure)

// Issues a PR text says it implements. A superset of checkpoint.mjs `issueRefs` (which `land` still uses unchanged): every GitHub closing keyword in any
// form (close/closes/closed, fix/fixes/fixed, resolve/resolves/resolved), implement/implements/implemented/implementing, an optional colon, and `#n`,
// `owner/repo#n` or an Issue URL. Wider here so a PR worded differently is still seen by the guard and the detector (Issue #297, review of PR #298).
export const claimRefs = (text) => {
  const re = /\b(?:implement(?:s|ed|ing)?|clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))\b:?\s+(?:[\w.-]+\/[\w.-]+#|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/|#)(\d+)/gi;
  return [...new Set([...String(text || '').matchAll(re)].map((m) => Number(m[1])).concat(issueRefs(text)))];
};

// Open PRs that implement Issue n: the body references it (`claimRefs`) or the head is the driver's `reboot/issue-n`.
export const prsFor = (prs, n) => (prs || []).filter((p) => claimRefs(p.body).includes(Number(n)) || p.headRef === `reboot/issue-${n}`)
  .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || a.number - b.number);

// tip: newest claim record or null. {state:'held'|'released', owner, branch, pr, exp, at, previous}
// Outcomes: GRANTED | RENEWED | TAKEOVER (write a record) and EXISTING_PR | HELD (write nothing; HELD+adopt = a branch that ignores the idle claimed branch; stop or continue the named work).
// multi: the Issue is deliberately implemented by several PRs. It is an ALLOWANCE, not an exemption: the number of PRs that may be open at once for the Issue,
// recorded in the claim chain (live state, not the body) by `claim N --multi K` (K = the expected PR count of the released plan) or, bare, "one more than are open now".
// Inherited by a later claimant. PRs beyond the allowance are existing work (the guard denies) and are named by the detector. Within the allowance a second PR
// cannot be told from a legitimate sibling by any mechanical rule; that residual is disclosed, not hidden.
export const multiAllowance = (v, openCount = 0) => (v === true ? openCount + 1 : Number.isInteger(v) && v >= 2 ? v : 0);
// adopts: whether the requester's branch contains the claimed branch's pushed tip (live git evidence; null = not computed/unknown).
// integrated (Issue #424): true only when live evidence shows the claimed branch's pushed tip IS the head of a merged PR (exact head, squash or not). That work is
// finished, so the historical claim neither excludes a competing branch nor demands adoption of the old branch. Unknown, unreadable or a moved tip is false (still held).
export function decideClaim({ n, me, now, tip, prs = [], branch = null, multi = false, branchAt = null, adopts = null, integrated = false }) {
  const open = prsFor(prs, n);
  const allowance = multi ? multiAllowance(multi, open.length) : multiAllowance(tip?.multi === true ? 2 : tip?.multi, open.length);
  if (open.length && open.length >= Math.max(1, allowance)) {
    const first = open[0];
    return { outcome: 'EXISTING_PR', issue: Number(n), pr: first.number, branch: first.headRef, head: first.head ?? null, mine: !!tip && tip.owner === me, open: open.map((p) => p.number),
      next: `continue PR #${first.number} on branch ${first.headRef}; do not open another PR for #${n}${allowance ? ` (${open.length} open, allowance ${allowance}; raise it only for a distinct planned part: \`claim ${n} --multi <count>\`)` : ''}`, write: false };
  }
  const held = !!tip && tip.state === 'held';
  const rec = (outcome, extra = {}) => ({ outcome, issue: Number(n), owner: me, branch: branch ?? tip?.branch ?? null, mine: true, write: true, record: { type: 'claim', state: 'held', issue: Number(n), owner: me, pr: null, multi: allowance || undefined, exp: now + CLAIM_TTL, at: now, branch: branch ?? tip?.branch ?? null, ...extra } });
  if (held && integrated && tip.branch) {
    // Historical integrated claim (Issue #424): continue as a fresh execution claim for the requester's own branch; nothing to adopt or wait for.
    return { ...rec('TAKEOVER', { previous: tip.owner, branch: branch ?? null, pr: null }), branch: branch ?? null, adopted: null, previous: tip.owner, integrated: tip.branch,
      next: `branch ${tip.branch} was already integrated (its tip is a merged PR head); the claim is released to ${me}. Implement #${n} on ${branch ?? 'your branch'} and open at most one PR` };
  }
  if (held && tip.owner === me) return rec('RENEWED', { pr: tip.pr ?? null });
  if (held && tip.owner !== me) {
    // Another session's record. An intake claim (no branch) is advisory and never blocks. An execution claim excludes only a competing branch while it is active.
    const last = Math.max(Number(tip.at) || 0, Number(branchAt) || 0), active = !!tip.branch && now - last < CLAIM_WINDOW;
    if (active && branch && branch !== tip.branch) {
      return { outcome: 'HELD', issue: Number(n), owner: tip.owner, branch: tip.branch, until: new Date(last + CLAIM_WINDOW).toISOString(), mine: false,
        next: `another session is actively implementing #${n} on branch ${tip.branch} (activity ${new Date(last).toISOString()}); continue that branch instead of starting ${branch}, or retry after ${new Date(last + CLAIM_WINDOW).toISOString()} if it stays idle`, write: false };
    }
    const adopted = tip.branch ?? null, other = !!branch && !!adopted && branch !== adopted;
    // Takeover is adoption of the WORK, not permission for a parallel branch: a different branch is admitted only when it contains the claimed branch's pushed tip
    // (a fresh session may name it anything, so no waiting and no founder step). Otherwise nothing is written and the successor is told how to continue the work.
    if (other && Number(branchAt) > 0 && adopts !== true) {
      return { outcome: 'HELD', adopt: true, issue: Number(n), owner: tip.owner, branch: adopted, mine: false, write: false,
        next: `branch ${adopted} (${tip.owner}'s idle work, tip ${new Date(Number(branchAt)).toISOString()}) already holds work for #${n}; continue it now with the sequence the guard allows: \`node reboot.mjs enter ${n} --session <your session id> --branch ${adopted}\`, then \`git fetch origin ${adopted}:${adopted}\`, then \`git switch --no-guess ${adopted}\` (docs/session-entry.md; a new branch started from it is denied). No waiting is involved; a parallel branch that ignores it would be a competing implementation` };
    }
    const taken = other ? branch : adopted ?? branch; // the claim then names the branch that will carry the PR, so a resumed original is held to it
    return { ...rec('TAKEOVER', { previous: tip.owner, branch: taken }), branch: taken, adopted, previous: tip.owner,
      next: adopted ? `continue branch ${adopted} (${tip.owner}'s ${active ? 'recent' : 'idle'} work); do not start a parallel one` : `${tip.owner} only recorded intake or planning for #${n} (no branch, no PR); continue the work, nothing to wait for` };
  }
  return rec('GRANTED');
}

// Any Issue with more open PRs referencing it than its allowance (one, or the declared multi-PR allowance in `allowances`: Map issue -> count).
// The earliest-created PRs up to the allowance are canonical; the rest are named as duplicates. Nothing is closed.
export function findDuplicates(prs, allowances = new Map()) {
  const by = new Map();
  for (const p of prs || []) {
    const ns = new Set(claimRefs(p.body)); const w = /^reboot\/issue-(\d+)$/.exec(p.headRef || ''); if (w) ns.add(Number(w[1]));
    for (const n of ns) by.set(n, [...(by.get(n) || []), p]);
  }
  const out = [];
  for (const [n, list] of [...by].sort((a, b) => a[0] - b[0])) {
    const allowed = Math.max(1, allowances.get?.(n) ?? 1), s = prsFor(list, n);
    if (list.length <= allowed) continue; // within the allowance declared in the claim chain: a planned multi-PR Issue
    out.push({ issue: n, allowed, canonical: pick(s[0]), duplicates: s.slice(allowed).map(pick) });
  }
  return out;
}
const pick = (p) => ({ number: p.number, head: p.head ?? null, headRef: p.headRef ?? null, createdAt: p.createdAt ?? null });
export const duplicateText = (d) => `Duplicate implementation PRs for #${d.issue}${d.allowed > 1 ? ` (more than the ${d.allowed} declared)` : ''}: canonical (earliest) PR #${d.canonical.number} (${d.canonical.headRef}); duplicate(s) ${d.duplicates.map((x) => `PR #${x.number} (${x.headRef}, head ${String(x.head || '').slice(0, 8)})`).join(', ')}. Nothing was closed; a session or the founder decides which to keep.`;
// `land` refuses a PR that is not the canonical one for an Issue it implements.
export function landDuplicateReasons(prNumber, dups) {
  return (dups || []).filter((d) => d.duplicates.some((x) => x.number === prNumber)).map((d) => `PR #${prNumber} duplicates PR #${d.canonical.number} for #${d.issue} (the earliest PR(s) up to the allowance are canonical); land the canonical PR or resolve the duplicate first`);
}

// ---- claim-guard helpers (pure) ----
// Issue numbers a PR-creating tool call would reference, and its head branch. Input is the PreToolUse payload.
export function createdPrTarget(tool, input, readFile = (p) => readFileSync(p, 'utf8')) {
  const name = String(tool || ''), i = input || {};
  if (/(?:^|__)create_pull_request$/.test(name)) return { issues: claimRefs(`${i.title ?? ''}\n${i.body ?? ''}`), branch: i.head || null };
  if (name === 'Bash') {
    const cmd = String(i.command ?? '');
    // `gh pr create` with any global flags before it (`gh -R o/r pr create`), or a REST creation (`gh api repos/o/r/pulls` with fields or -X POST).
    const viaApi = /\bgh\s+api\b[^\n]*\/pulls(?:\s|$|["'])/.test(cmd) && /(?:-X|--method)[\s=]+POST\b|\s(?:-f|-F|--field|--raw-field|--input)\b/.test(cmd) && !/(?:-X|--method)[\s=]+(?:GET|PATCH|PUT|DELETE)\b/.test(cmd);
    // Only where `gh` is a command (start of a command, after ; & | ( $( or a newline, optionally after VAR=x, command, exec or sudo), so text that merely
    // mentions it (grep, echo, a commit message, markdown backticks, a quoted string) is not treated as creating a PR. Residual: a creation hidden in
    // backtick command substitution is not recognised.
    // Wrappers that still run `gh` (env, timeout N, nohup, time, xargs, sudo, VAR=x, `then`/`do`/`else`) and `sh|bash -c '...'` are command positions too.
    // Heredoc bodies are data, not commands (`cat > f <<EOF ... gh pr create ... EOF`), so they are dropped for recognition only; issue references are still read from the full text.
    const START = String.raw`(?:^|[;&|(\n]|\$\(|\b(?:ba|z|da)?sh\s+-\w*c\s+["'])\s*(?:(?:\w+=\S*|command|exec|sudo|env|nohup|time|then|do|else|xargs|timeout(?:\s+-\S+)*\s+\S+)\s+)*gh\b`;
    const code = cmd.replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/g, '$1');
    const isGh = new RegExp(`${START}[^|;&\\n]*?\\bpr\\s+create\\b`).test(code);
    const api = viaApi && new RegExp(`${START}\\s+api\\b`).test(code);
    if (!isGh && !api) return null;
    let text = cmd; const f = /--body-file[\s=]+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
    if (f) { try { text += '\n' + readFile(f[1] || f[2] || f[3]); } catch { /* unreadable body file: the inline text stands */ } }
    const h = /(?:--head|-H)[\s=]+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
    return { issues: claimRefs(text), branch: h ? (h[1] || h[2] || h[3]).replace(/^[^:]+:/, '') : null };
  }
  return null;
}
// A prompt issues `Please work on #N` only when the phrase IS the instruction (Issue #300): alone on a line, optional final punctuation. Quoted ("..." or curly),
// code (fence or span), blockquoted and descriptive-sentence uses are described, not issued, and do not count. Conservative: a genuine instruction written in
// those forms or after other words on its line is missed (loses only the local hint and hook context; no claim or safeguard depends on it).
export const promptIssues = (prompt) => {
  const text = String(prompt || '').replace(/```[\s\S]*?(```|$)/g, '\n').replace(/~~~[\s\S]*?(~~~|$)/g, '\n').replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"]*"/g, ' ').replace(/\u201c[^\u201d]*\u201d/g, ' ');
  const out = [];
  for (const line of text.split(/\r?\n/)) { const m = /^\s*please\s+work\s+on\s+#?(\d+)\s*[.!]?\s*$/i.exec(line); if (m) out.push(Number(m[1])); }
  return [...new Set(out)];
};

// ---- I/O ----
const run = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 << 20, timeout: 20000, ...o }).trim();
const IDENT = ['-c', 'user.name=reboot', '-c', 'user.email=reboot@users.noreply.github.com'];
export const sessionId = (flag) => flag || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID || process.env.CLAUDE_CODE_REMOTE_SESSION_ID || `local:${process.pid}`;

// Generic one-ref chain (Issue #364): `claimTip`/`claimPush` and the Child slot chains (lib/child-slots.mjs) share the same fast-forward pattern.
export function refTip(ref, cwd) {
  const g = (...a) => run('git', ['-C', cwd, ...a]);
  const line = g('ls-remote', '--heads', 'origin', `refs/heads/${ref}`);
  if (!line) return { sha: null, tip: null };
  g('fetch', '--quiet', 'origin', `+refs/heads/${ref}:refs/remotes/origin/${ref}`);
  const sha = g('rev-parse', `origin/${ref}`);
  let tip = null; try { tip = JSON.parse(g('log', '-1', '--format=%B', sha)); } catch { /* unreadable tip: treated as no live claim, a visible choice below */ }
  return { sha, tip };
}
export function refPush(ref, parent, record, cwd) { // fast-forward only: the remote accepts exactly one of several simultaneous pushes
  const tree = run('git', ['-C', cwd, 'mktree'], { input: '' });
  const sha = run('git', ['-C', cwd, ...IDENT, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', JSON.stringify(record)]);
  run('git', ['-C', cwd, 'push', '-q', 'origin', `${sha}:refs/heads/${ref}`]);
  return sha;
}
export const claimTip = (n, cwd) => refTip(`${CLAIM_PREFIX}${n}`, cwd);
// Commit time (ms) of the remote branch tip, or null when the branch is not on the remote (an unpushed branch is not durable work).
export function branchTipTime(branch, cwd) {
  if (!branch) return null;
  try {
    const g = (...a) => run('git', ['-C', cwd, ...a]);
    if (!g('ls-remote', '--heads', 'origin', `refs/heads/${branch}`)) return null;
    g('fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    return Number(g('log', '-1', '--format=%ct', `origin/${branch}`)) * 1000 || null;
  } catch { return null; }
}
// True when the requester's branch (remote, else local) contains the claimed branch's remote tip; false when it does not or cannot be resolved (unknown is not adoption).
export function branchAdopts(mine, claimed, cwd) {
  if (!mine || !claimed) return false;
  try {
    const g = (...a) => run('git', ['-C', cwd, ...a]);
    const ref = (b) => { for (const r of [`refs/remotes/origin/${b}`, `refs/heads/${b}`]) { try { return g('rev-parse', '--verify', '-q', r); } catch { /* next */ } } return null; };
    const theirs = ref(claimed), ours = ref(mine); if (!theirs || !ours) return false;
    try { g('merge-base', '--is-ancestor', theirs, ours); return true; } catch { return false; }
  } catch { return false; }
}
export const claimPush = (n, parent, record, cwd) => refPush(`${CLAIM_PREFIX}${n}`, parent, record, cwd);

// Live open PRs [{number, createdAt, headRef, head, body}]. `LDL_CLAIM_PRS_FILE` is a test seam (a JSON file in the same shape); never set in production.
export function livePrs({ repo, cwd = process.cwd() } = {}) {
  if (process.env.LDL_CLAIM_PRS_FILE) return JSON.parse(readFileSync(process.env.LDL_CLAIM_PRS_FILE, 'utf8'));
  const slug = repo || run('git', ['-C', cwd, 'remote', 'get-url', 'origin']).replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
  const rows = ghPages((p, ...a) => run('gh', ['api', p, ...a]), `repos/${slug}/pulls?state=open&per_page=100`);
  return rows.map((p) => ({ number: p.number, createdAt: p.created_at, headRef: p.head?.ref, head: p.head?.sha, body: p.body || '' }));
}

// A closed-PR row counts as the claimed work's integration only when it was merged INTO the repository's default branch, from this repository's own branch of that name, at exactly the pushed tip.
export const isMergedHead = (p, { branch, tipSha, slug, base }) => !!(p?.merged_at && p.merge_commit_sha && p.head?.ref === branch && p.head?.sha === tipSha && p.base?.ref === base && p.head?.repo?.full_name?.toLowerCase() === String(slug).toLowerCase());
// True when the claimed branch's remote tip is exactly the head of a PR merged into the default branch (Issue #424). Any failure to read is false: unknown stays held.
// `LDL_CLAIM_MERGED_FILE` is a test seam (JSON array of merged-PR heads); never set in production.
export function branchIntegrated(branch, cwd, { repo } = {}) {
  if (!branch) return false;
  try {
    const g = (...a) => run('git', ['-C', cwd, ...a]);
    const tipSha = g('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).split(/\s+/)[0];
    if (!tipSha) return false;
    if (process.env.LDL_CLAIM_MERGED_FILE) return JSON.parse(readFileSync(process.env.LDL_CLAIM_MERGED_FILE, 'utf8')).includes(tipSha);
    const slug = repo || g('remote', 'get-url', 'origin').replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
    const base = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(g('ls-remote', '--symref', 'origin', 'HEAD'))?.[1];
    if (!base) return false;
    const rows = ghPages((p, ...a) => run('gh', ['api', p, ...a]), `repos/${slug}/pulls?state=closed&per_page=100&sort=updated&direction=desc`);
    return rows.some((p) => isMergedHead(p, { branch, tipSha, slug, base }));
  } catch { return false; }
}
function decideWithGit({ cwd, ...a }) {
  const branchAt = branchTipTime(a.tip?.branch, cwd);
  const integrated = !!branchAt && a.tip?.state === 'held' && a.tip.owner !== a.me && branchIntegrated(a.tip.branch, cwd);
  return decideClaim({ ...a, branchAt, integrated, adopts: a.branch && a.tip?.branch && branchAt ? branchAdopts(a.branch, a.tip.branch, cwd) : null });
}
// Reads live state, decides and (when a record is needed) appends it. A lost push is re-decided against the new tip, so the loser of a race for different branches sees HELD.
// Throws when live state cannot be read (unknown is never allowed through).
export function acquireClaim(n, { me, branch = null, now = Date.now(), cwd = process.cwd(), prs = null, pr = undefined, multi = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const { sha, tip } = claimTip(n, cwd);
    const d = decideWithGit({ n, me, now, tip, prs: prs ?? livePrs({ cwd }), branch, multi, cwd });
    if (!d.write) return d;
    if (pr !== undefined) d.record.pr = pr;
    try { claimPush(n, sha, d.record, cwd); return d; } catch (e) { if (attempt >= 3) throw e; }
  }
}
// Read-only: the decision a claim would get, writing nothing.
export function peekClaim(n, { me, branch = null, now = Date.now(), cwd = process.cwd(), prs = null, multi = false } = {}) {
  const { tip } = claimTip(n, cwd);
  return decideWithGit({ n, me, now, tip, prs: prs ?? livePrs({ cwd }), branch, multi, cwd });
}

// Duplicates among the live PRs, with each Issue's declared multi-PR allowance read from its claim chain. An unreadable chain keeps the Issue flagged at one.
export function liveDuplicates({ prs, cwd = process.cwd() } = {}) {
  const all = prs ?? livePrs({ cwd }), allowances = new Map();
  for (const d of findDuplicates(all)) { try { const m = claimTip(d.issue, cwd).tip?.multi; const a = multiAllowance(m === true ? 2 : m); if (a) allowances.set(d.issue, a); } catch { /* stays flagged */ } }
  return findDuplicates(all, allowances);
}
