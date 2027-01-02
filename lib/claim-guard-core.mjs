import { guardEntry, entryIO, gatherEntry, checkEntry, localContext } from './implementation-entry.mjs';
import { reassessStartup, startupDrift, undoesDrift } from './startup.mjs';
import { actionGuidance, guidanceLine, affectedPaths, mergedFor } from './action-guidance.mjs';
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
import { createHash } from 'node:crypto';
import { livePrs, acquireClaim, peekClaim, createdPrTarget, promptIssues, sessionId, claimTip } from './claim.mjs';
import { issueRefs, withStatus, planState, advancement, cpState } from './checkpoint.mjs';
import { attemptRecord, keepAttempt, readEntries as chainEntries, gitIn, unappliedHint, openAdvancement, markDelivery, noteSession, sessionIssues, keepTurn } from './presentation.mjs';
import { mentionedRefs, explicitRepoRefs, resolveRef, describeRef, slugOf } from './reference.mjs';

const ctxLine = (d) => d.outcome === 'EXISTING_PR' || d.outcome === 'HELD' ? `#${d.issue}: ${d.outcome}${d.pr ? ` PR #${d.pr} (${d.branch})` : ''}${d.owner && d.outcome === 'HELD' ? ` active by ${d.owner}` : ''}. ${d.next}`
  : `#${d.issue}: no open PR${d.adopted ? `; existing branch ${d.adopted} (continue it)` : '; no active branch'}. Nothing is claimed by this prompt and no claim blocks you; continue the authorized work.`;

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
export function handle(payload, { acquire = acquireClaim, peek = peekClaim, plan = null, cwd = process.cwd(), now = Date.now(), stateDir, refs = null } = {}) {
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
      try { if (plan) { const p = plan(n, { cwd, prompt: payload.prompt, session: me }); if (p) lines.push(p); } } catch { lines.push(`#${n}: the plan checkpoint could not be read; unknown is never ready for approval (\`node reboot.mjs status ${n}\`)`); }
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

const workingOn = (session, cwd) => [...new Set([...recalledIssues(sessionId(session), undefined, workspaceRepo(cwd)), ...sessionIssues(session, gitIn(cwd))])];

// Issue #357: the founder's own turn is captured where the host delivers it, releasing nothing: it is the only record that shows WHEN the words were given. Every closed
// advancement is kept while the plan is unreleased (named Issue, else the Issues this session is working on), so a bare `Proceed` is not lost.
function captureInstruction({ prompt, session_id }, { cwd }) {
  const out = new Map(), adv = advancement(prompt);
  if (!adv || adv.kind === 'merge' || process.env.REBOOT_OWNER) return out;
  const found = [], unread = [], others = [], session = adv.issue !== null ? [adv.issue] : workingOn(session_id, cwd);
  for (const n of session) {
    try {
      const git = gitIn(cwd), records = chainEntries(n, git).entries.map((e) => e.record).filter(Boolean), cp = cpState(records, 1);
      if (!cp.rec || cp.rec.campaign) continue;
      const body = entryIO(cwd).api(`repos/${workspaceRepo(cwd)}/issues/${n}`).body, d = planState({ issue: n, body, records });
      if (d.state !== 'released') found.push({ n, git, body, d });
    } catch { unread.push(n); out.set(n, false); }
  }
  // A bare word also answers a pull request review: another Issue of this session with an open PR is a candidate too (unreadable counts as one).
  const rest = adv.issue === null ? session.filter((n) => !found.some((f) => f.n === n) && !unread.includes(n)) : [];
  if (rest.length) { try { const linked = new Set(livePrs({ cwd }).flatMap((p) => issueRefs(p.body))); others.push(...rest.filter((n) => linked.has(n))); } catch { others.push(...rest); } }
  // Words naming no Issue that could mean several unreleased plans are kept, marked so they are never applied to any of them.
  const open = [...found.map((f) => f.n), ...unread, ...others], ambiguous = adv.issue === null && open.length > 1 ? open : null;
  for (const { n, git, body, d } of found) {
    try {
      keepAttempt(attemptRecord({ issue: n, body, by: prompt, session: session_id, source: 'prompt', reasons: [d.summary], ambiguous }), git);
      noteSession(session_id, n, git);
      out.set(n, true);
    } catch { out.set(n, false); }
  }
  return out;
}

// The prompt reports the same Checkpoint 1 diagnosis `enter`, `release`, `checkpoint` and `status` report. Silent for an Issue with no record and no plan.
function promptPlanState(n, { cwd, session, kept: captured }) {
  const io = entryIO(cwd), s = gatherEntry(n, { io, branch: 'HEAD', root: cwd, session, discover: false });
  if (s.parentAuth) return null;
  const d = planState({ issue: n, body: s.issue.body, records: s.checkpoints });
  if (d.state === 'released' || (d.recorded === null && d.plan === null && !/^## Engineering plan/im.test(s.issue.body))) return null;
  const kept = captured.get(n) === true ? ' This instruction is kept (it releases nothing by itself).'
    : captured.get(n) === false ? ' This instruction could NOT be captured; if it cannot be applied now, ask the founder to send it again.' : '';
  let hint = null;
  try { if (['stale', 'invalid'].includes(d.state)) hint = unappliedHint(n, chainEntries(n, gitIn(cwd)).entries.map((e) => e.record)); } catch { /* the diagnosis stands without it */ }
  return `#${n} Checkpoint 1: ${d.summary}. Next: ${d.next}${hint ? `; ${hint}` : ''}.${kept}`;
}

// A closed set of whole messages that only ask to go on or to be told the state: neither a different instruction nor contrary direction. Anything added holds.
const NEUTRAL = /^(?:please[ ,]+)?(?:(?:carry on|continue|resume|keep going)(?: with)?(?: (?:issue #?|#)\d+)?|(?:what(?:'s|\u2019s| is) the )?status(?: of| on)?(?: (?:issue #?|#)\d+)?|where (?:does|is) (?:it|(?:issue )?#?\d+) (?:stand|at)|thanks|thank you)(?:[ ,]+please)?[ .!?]*$/i;
// Issue #357: any later founder turn that is not an advancement or one of those, naming an Issue or given in a session working on it, is marked beside an unapplied advancement, so those
// words are never applied over it (applicability then holds). No wording outside the closed set is interpreted. Only a digest is stored, never the message.
// Host envelopes (notifications, agent messages) are not the founder's turn. Releases nothing.
const HOST_ENVELOPE = /^\s*(?:<(?:task-notification|agent-message|wake|webhook-payload|system-reminder)\b|\[SYSTEM NOTIFICATION|Another Claude session sent a message:)/;
function keepDirection({ prompt, session_id }, { cwd }) {
  const text = String(prompt || ''), failed = [];
  if (!text.trim() || HOST_ENVELOPE.test(text) || advancement(text) || NEUTRAL.test(text.trim()) || process.env.REBOOT_OWNER) return failed;
  const named = [...text.matchAll(/(?:(?<![\w/])#|\bissue )(\d+)/gi)].map((m) => Number(m[1]));
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 12), by = `later founder direction (sha256 ${digest})`;
  for (const n of [...new Set([...named, ...workingOn(session_id, cwd)])].slice(0, 8)) {
    try {
      const git = gitIn(cwd), chain = chainEntries(n, git), records = chain.entries.map((e) => e.record).filter(Boolean), beside = openAdvancement(records);
      if (beside) keepAttempt(attemptRecord({ issue: n, body: entryIO(cwd).api(`repos/${workspaceRepo(cwd)}/issues/${n}`).body, by, session: session_id, source: 'prompt', reasons: ['later direction'] }), git);
      if (cpState(records, 1).state !== 'none') keepTurn(n, digest, session_id, git, beside ? {} : { tip: chain.tip }); // Issue #535: an independent review and its landing wait until these words were given to the reviewer
    } catch { failed.push(n); }
  }
  return failed;
}

// One hook decision. Defects THROW: the launcher (claim-guard.mjs) owns what happens next (a hold of the operation), so this module never
// converts its own failure into permission (Issue #381).
export function decide(payload, { cwd = process.cwd() } = {}) {
  if (payload.hook_event_name === 'Stop') { if (!process.env.REBOOT_OWNER) { try { markDelivery(payload, { cwd }); } catch { /* no mark: recovery holds */ } } return null; } // never blocks
  if (payload.hook_event_name === 'PostToolUse') {
    try { recordPr(payload, { cwd, strict: true }); } catch { /* best effort */ }
    return say('PostToolUse', drifted(payload, cwd));
  }
  // Ownership/duplicate denials stay first (and need no extra entry reads).
  let kept = new Map();
  if (payload.hook_event_name === 'UserPromptSubmit') { try { kept = captureInstruction(payload, { cwd }); } catch { /* not captured: recovery holds */ } }
  const ownership = handle(payload, { cwd, refs: resolveRef, plan: (n, o) => promptPlanState(n, { ...o, kept }) });
  if (payload.hook_event_name === 'UserPromptSubmit') {
    const failed = keepDirection(payload, { cwd });
    if (failed.length) return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `${ownership?.hookSpecificOutput.additionalContext ?? ''} | This later direction could NOT be recorded; do not apply an earlier instruction on ${failed.map((n) => `#${n}`).join(', ')}, and give these words to its independent review with \`--direction\` (no hold reminds you).` } };
  }
  // First look: what later changes are compared with. A change found here happened since the last operation (a command whose own report never ran, or the user editing between turns), and is said, not swallowed.
  if (payload.hook_event_name === 'UserPromptSubmit') { const since = drifted(payload, cwd), out = withGuidance(ownership, payload, cwd); return since ? added(out, `Found at this prompt, before any further work (if your user made the change between turns, it is theirs: do not undo it). ${since}`) : out; }
  if (payload.hook_event_name !== 'PreToolUse') return ownership;
  const changed = drifted(payload, cwd); // before this operation: what an earlier one changed, a failed command included
  const undone = !ownership && undoing(payload, cwd);
  if (undone) return noted(say('PreToolUse', undone), changed);
  const held = ownership || guardEntry(payload, { cwd, session: sessionId(payload.session_id), hints: recalledIssues(sessionId(payload.session_id), undefined, workspaceRepo(cwd)) });
  if (held?.hookSpecificOutput?.permissionDecision === 'deny') return noted(held, changed);
  // Issue #544: startup files are reassessed before they change; only after every other hold has had its say.
  const startup = reassessStartup(payload, { root: cwd, cwd: payload.cwd || cwd, session: sessionId(payload.session_id) });
  return noted(startup || held, changed);
}

const drifted = (payload, cwd) => { try { return startupDrift(cwd, { session: sessionId(payload.session_id) }); } catch { return null; } };
const undoing = (payload, cwd) => { try { return undoesDrift(payload, { root: cwd, cwd: payload.cwd || cwd, session: sessionId(payload.session_id) }); } catch { return null; } };
const say = (event, text) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : null);
const added = (out, text) => ({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [out?.hookSpecificOutput.additionalContext, text].filter(Boolean).join(' | ') } });
function noted(out, text) {
  if (!text) return out;
  const h = out?.hookSpecificOutput;
  if (!h) return say('PreToolUse', text);
  const key = h.permissionDecision === 'deny' ? 'permissionDecisionReason' : 'additionalContext';
  return { hookSpecificOutput: { ...h, [key]: [h[key], text].filter(Boolean).join(' | ') } };
}

// Issue #544: a kickoff is answered with the action the current records allow, so the session needs no lifecycle knowledge to start. Best effort: a failure says nothing and holds nothing.
function withGuidance(out, payload, cwd) {
  const lines = [];
  try {
    for (const n of promptIssues(payload.prompt).slice(0, 3)) {
      const io = entryIO(cwd), local = localContext(io, { detached: true });
      const d = checkEntry(n, { io, root: local.root, branch: local.branch || 'HEAD', sourceBranch: local.branch || 'HEAD', session: sessionId(payload.session_id), discover: !!local.branch });
      if (d.unavailable || d.owners) continue;
      const merged = !d.pr && d.preCodeAuthorized && mergedFor(io, d.repo, n);
      lines.push(guidanceLine(actionGuidance(d, { root: local.root, merged, paths: affectedPaths(local.root) }), n));
    }
  } catch { /* the claim lines above stand; `enter` gives the same guidance */ }
  if (!lines.length) return out;
  const before = out?.hookSpecificOutput.additionalContext;
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [before, ...lines].filter(Boolean).join(' | ') } };
}
