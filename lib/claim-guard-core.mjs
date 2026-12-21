import { guardEntry } from './implementation-entry.mjs';
// The decision logic of the Claude Code / Codex hook (the registered command is the launcher lib/claim-guard.mjs, which loads this file). Issue #297: one implementation owner per Issue.
//   PreToolUse (create_pull_request, Bash `gh pr create`): acquire or check the claim for the calling session; DENY when another PR already
//     implements the Issue or another session is actively implementing a different branch. Fails closed (deny with a retry message) when live state cannot be read.
//   PostToolUse (same tools): best-effort, for ANY session, records the new PR in the Issue's current-state block (Issue #301: a successor finds it there or by live PR listing).
//   UserPromptSubmit: a prompt containing `Please work on #N` is READ-ONLY (Issue #301): it reports what already exists and writes no claim, so a planning or status
//     session can never make a successor wait. Only naming a branch (`claim N --branch`, the PR-create guard) writes an execution claim.
// Issue #339: main dispatch also gates the covered implementation tools (Bash, Edit, Write, MultiEdit, NotebookEdit) through implementation-entry.mjs.
// Protects Claude Code sessions that load this repository's .claude/settings.json only; see README "Honest limits". Reads no Issue body.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { acquireClaim, peekClaim, createdPrTarget, promptIssues, sessionId, claimTip } from './claim.mjs';
import { withStatus } from './checkpoint.mjs';
import { mentionedRefs, explicitRepoRefs, resolveRef, describeRef, slugOf } from './reference.mjs';

const ctxLine = (d) => d.outcome === 'EXISTING_PR' || d.outcome === 'HELD' ? `#${d.issue}: ${d.outcome}${d.pr ? ` PR #${d.pr} (${d.branch})` : ''}${d.owner && d.outcome === 'HELD' ? ` active by ${d.owner}` : ''}. ${d.next}`
  : `#${d.issue}: no open PR${d.adopted ? `; existing branch ${d.adopted} (continue it)` : '; no active branch'}. Nothing is claimed by this prompt and nothing blocks you; continue the authorized work.`;

// Issues this session was told to work on (`Please work on #N`), kept locally so a PR whose text names no Issue is still checked against them. A PR that
// names an Issue is checked against that Issue only. With neither, the PR is unrelated to any Issue the session was assigned and is allowed (it cannot be
// landed anyway: `land` refuses a PR that references no Issue, Issue #255). Local file, no network; a missing or unreadable file means "none known".
const stateFile = (me, dir = join(tmpdir(), 'ldl-claim-sessions')) => join(dir, `${String(me).replace(/[^\w.-]/g, '_')}.json`);
// Issue #329: a hint recorded with a repository applies only in that repository (a number is repository-local); a legacy bare number stays as before.
export function rememberIssues(me, issues, dir, repo = null) {
  try { const f = stateFile(me, dir); mkdirSync(join(f, '..'), { recursive: true }); const keep = readEntries(me, dir), add = issues.map((n) => (repo ? { n, repo } : n));
    writeFileSync(f, JSON.stringify([...new Map([...keep, ...add].map((e) => [`${e.repo || ''}#${e.n ?? e}`, e])).values()].slice(-20))); } catch { /* best effort */ }
}
const readEntries = (me, dir) => { try { const a = JSON.parse(readFileSync(stateFile(me, dir), 'utf8')); return Array.isArray(a) ? a.filter((e) => Number.isInteger(Number(e?.n ?? e))) : []; } catch { return []; } };
// `repo` undefined = legacy callers (every hint). Any other value (including null = "workspace repository unresolved") fails closed: only hints recorded
// in exactly that repository are returned, a bare legacy number and a hint from another repository never are, and an unresolved repository yields none.
export function recalledIssues(me, dir, repo) {
  const all = readEntries(me, dir); if (repo === undefined) return all.map((e) => Number(e?.n ?? e));
  return repo ? all.filter((e) => typeof e === 'object' && e.repo && e.repo.toLowerCase() === repo.toLowerCase()).map((e) => Number(e.n)) : [];
}
// Later or contradicting context revokes a local hint (a hint is never authority); every recorded entry for these numbers is dropped.
export function forgetIssues(me, nums, dir) {
  try { const drop = new Set(nums.map(Number)); writeFileSync(stateFile(me, dir), JSON.stringify(readEntries(me, dir).filter((e) => !drop.has(Number(e?.n ?? e))))); } catch { /* best effort */ }
}
const workspaceRepo = (cwd) => { try { return slugOf(execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; } };

// Pure: payload + injected acquire -> hook output object (or null for "no opinion").
export function handle(payload, { acquire = acquireClaim, peek = peekClaim, cwd = process.cwd(), now = Date.now(), stateDir, refs = null } = {}) {
  const ev = payload?.hook_event_name, me = sessionId(payload?.session_id);
  if (ev === 'UserPromptSubmit') {
    const issues = promptIssues(payload.prompt), lines = [];
    // Issue #329 (opt-in `refs`, supplied by the real hook): resolve each numbered reference from live evidence in the workspace repository, and name any other repository.
    const repo = refs ? workspaceRepo(cwd) : null, bound = repo || null; // identity = owner/repo for GitHub, else the origin URL itself (a local or other-host origin is still a stable identity); only an unreadable origin is unresolved
    if (refs) {
      for (const x of explicitRepoRefs(payload.prompt)) if (repo && x.repo.toLowerCase() !== repo.toLowerCase()) lines.push(`${x.repo}#${x.n} names a repository other than this workspace (${repo}): it is evidence only here; no authority, claim or implementation in this repository follows from it`);
      for (const n of issues.length ? [] : mentionedRefs(payload.prompt)) lines.push(describeRef(refs(n, { repo, cwd })));
    }
    // Hook mode fails closed (Issue #329): with the workspace repository unresolved, or the same number also named in another repository, no hint is recorded
    // (and a contradicting reference, even in a later prompt, revokes the local hint for that number); a hint is local context only and the entry guard still decides every action.
    const clash = new Set(refs && bound ? explicitRepoRefs(payload.prompt).filter((x) => x.repo.toLowerCase() !== bound.toLowerCase()).map((x) => x.n) : []);
    if (clash.size) forgetIssues(me, [...clash], stateDir);
    if (!issues.length) return lines.length ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `LDL numbered references (live, read-only): ${lines.join(' | ')}` } } : null;
    const held = new Set(issues.filter((n) => refs && (!bound || clash.has(n))));
    if (!refs) rememberIssues(me, issues, stateDir, null); else if (bound) rememberIssues(me, issues.filter((n) => !held.has(n)), stateDir, bound);
    for (const n of issues) {
      if (held.has(n)) { lines.push(`#${n}: NOT BOUND to a repository (${bound ? `this prompt also names another repository's #${n}` : 'the workspace repository could not be established'}); no hint, claim or authority is recorded and implementation stays held until the repository is established; ask which repository is meant`); continue; }
      if (refs) { const d = refs(n, { repo, cwd }); if (d.kind === 'unresolved' || d.kind === 'pr') { lines.push(describeRef(d, { instruction: true })); } }
      try { lines.push(ctxLine(peek(n, { me, cwd, now }))); } catch (e) { lines.push(`#${n}: could not read live state (${String(e.message || e).split('\n')[0]}); run \`node reboot.mjs claim ${n}\` before opening any PR`); }
    }
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `LDL claim (live repository state, not the Issue body): ${lines.join(' | ')}` } };
  }
  if (ev === 'PreToolUse') {
    const t = createdPrTarget(payload.tool_name, payload.tool_input); if (!t) return null;
    if (!t.branch) t.branch = currentBranch(cwd);
    const inferred = !t.issues.length, issues = inferred ? [...new Set([...recalledIssues(me, stateDir, refs ? workspaceRepo(cwd) : undefined), ...issuesOnBranch(t.branch, cwd)])] : t.issues; // A4: also by head branch, not only a session-local file
    if (!issues.length) return null;
    for (const n of issues) {
      let d;
      try { d = acquire(n, { me, branch: t.branch, cwd, now }); }
      catch (e) { return deny(`LDL claim: live state for #${n} could not be read (${String(e.message || e).split('\n')[0]}). Unknown is not allowed through: retry in a moment; no PR was created.`); }
      const why = inferred ? ` This PR names no Issue, and you were told to work on #${n}; if it implements a different Issue, say so in its body ("Implements #M").` : '';
      if (d.outcome === 'EXISTING_PR') return deny(`LDL claim: PR #${d.pr} (branch ${d.branch}) already implements #${n}. Continue that PR instead of opening another.${why} No PR was created.`);
      if (d.outcome === 'HELD' && d.adopt) return deny(`LDL claim: ${d.next}.${why} No PR was created.`);
      if (d.outcome === 'HELD') return deny(`LDL claim: ${d.owner} is actively implementing #${n} on branch ${d.branch} (idle after ${d.until}). Continue that branch; do not open a competing PR.${why} No PR was created.`);
    }
    return null;
  }
  return null;
}
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

const currentBranch = (cwd) => { try { return execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^HEAD$/, '') || null; } catch { return null; } };
// Issues whose claim chain names this head branch (live remote state, no session-local file). Best effort: unreadable means none.
function issuesOnBranch(branch, cwd) {
  if (!branch) return [];
  try {
    const refs = execFileSync('git', ['-C', cwd, 'ls-remote', '--heads', 'origin', 'refs/heads/claim/issue-*'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').filter(Boolean);
    const out = [];
    for (const l of refs) {
      const n = Number(/claim\/issue-(\d+)$/.exec(l)?.[1]); if (!n) continue;
      const { tip } = claimTip(n, cwd); if (tip?.branch === branch) out.push(n);
    }
    return out;
  } catch { return []; }
}

// PostToolUse (Issue #301): record the created PR in the Issue's current-state block, for any session, best effort. Successors rely on live PR listing, not on this.
export function recordPr(payload, { cwd = process.cwd(), now = Date.now(), stateDir, note = noteIssue, strict = false } = {}) {
  const t = createdPrTarget(payload?.tool_name, payload?.tool_input); if (!t) return false;
  const me = sessionId(payload?.session_id), issues = t.issues.length ? t.issues : recalledIssues(me, stateDir, strict ? workspaceRepo(cwd) : undefined); if (!issues.length) return false;
  const out = JSON.stringify(payload?.tool_response ?? '');
  const num = Number((/pull\/(\d+)/.exec(out) || /"number"\s*:\s*(\d+)/.exec(out) || [])[1]); if (!num) return false;
  for (const n of issues) { try { note(n, `Implementation PR: #${num}${t.branch ? ` (branch ${t.branch})` : ''}, as of ${new Date(now).toISOString().slice(0, 16)}Z. Live PR listing, not this line, decides.`); } catch { /* best effort */ } }
  return true;
}
function noteIssue(n, text) {
  if (process.env.LDL_CLAIM_PRS_FILE) return; // test seam: never write to GitHub from tests
  const slug = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim().replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
  const cur = JSON.parse(execFileSync('gh', ['api', `repos/${slug}/issues/${n}`], { encoding: 'utf8' }));
  execFileSync('gh', ['api', `repos/${slug}/issues/${n}`, '-X', 'PATCH', '-F', 'body=@-'], { encoding: 'utf8', input: withStatus(cur.body || '', text) });
}

// One hook decision. Defects THROW: the launcher (claim-guard.mjs) owns what happens next (a hold of the operation), so this module never
// converts its own failure into permission (Issue #381).
export function decide(payload, { cwd = process.cwd() } = {}) {
  if (payload.hook_event_name === 'PostToolUse') { try { recordPr(payload, { cwd, strict: true }); } catch { /* best effort */ } return null; }
  // Ownership/duplicate denials stay first (and need no extra entry reads).
  const ownership = handle(payload, { cwd, refs: resolveRef });
  return ownership || (payload.hook_event_name === 'PreToolUse' ? guardEntry(payload, { cwd, session: sessionId(payload.session_id), hints: recalledIssues(sessionId(payload.session_id), undefined, workspaceRepo(cwd)) }) : null);
}
