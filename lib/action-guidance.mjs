// Issue #544: the next lifecycle action, and the rules it needs, selected from the decision `enter` already makes. Read-only; grants nothing; stores nothing.
import { startupGraph } from './startup.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseIndex } from './guidance.mjs';
import { claimRefs } from './claim.mjs';

// The commands each phase needs, so that the step can be taken without reading the procedures document.
const R = 'node reboot.mjs';
const PR_OPEN = `gh pr create --head BRANCH --title T --body "Implements #{n}" (add <!-- ldl-author <your-session-id> --> to the body)`;
const EVIDENCE = '"C1: <evidence>" (one line per completion criterion, numbered C1:, C2:, ...)';
const HOLD_PR = `${R} checkpoint --pr P (exit status 7 means held, as it should)`;
// Which branch command applies is a fact of the repository, so it is delivered decided: a session told "only if none" still tried to create a branch that existed.
const hasBranch = (root, name) => [`refs/heads/${name}`, `refs/remotes/origin/${name}`].some((ref) => { try { execFileSync('git', ['rev-parse', '-q', '--verify', ref], { cwd: root, stdio: 'ignore', timeout: 20000 }); return true; } catch { return false; } });
const CREATE = 'work on the branch that claim names, never a second one; only if it names none: git switch -c reboot/issue-{n}';
const CONTINUE = 'reboot/issue-{n} already exists: git switch reboot/issue-{n} and check what it holds against the plan before adding anything (never git switch -c; if claim names a different branch, switch to that one instead)';
const COMMANDS = {
  recover: [`${R} enter {n}`],
  plan: [`${R} claim {n}`, 'write "## Engineering plan" in the Issue body', `${R} checkpoint {n}`],
  'plan-held': [`${R} release {n} --by "<the founder's message, unchanged>"`, `${R} enter {n}`],
  'plan-changed': [`${R} checkpoint {n}`],
  implement: [`${R} claim {n}`, CREATE, 'commit exact files and push', PR_OPEN, HOLD_PR],
  'hold-pr': ['git fetch origin BRANCH:BRANCH, then git switch --no-guess BRANCH', HOLD_PR],
  'pr-held': [`only on a release from the founder: ${R} release P --by "<the message, unchanged>"`, `${R} enter {n}`],
  'review-land': [`${R} review-state P (open blocking findings: fix each on a new head before asking for review)`, `then start a reviewer that did not write the change and tell it to judge the head and publish its own verdict on the PR, with the line printed by ${R} review-marker P --head SHA --verdict approve|blocking --reviewer NAME (never write, relay or edit a verdict yourself; if it cannot publish, report that and stop)`, `${R} land P`, `${R} land P --verified ${EVIDENCE}`],
  'verify-close': [`${R} land P --verified ${EVIDENCE} (P is the merged PR)`],
  done: [],
};

// `semantic` starts a reviewer only where the default branch adopts delegated review (as reboot.mjs reads it); elsewhere it can only answer that it is inactive.
const adopted = (root) => { try { return JSON.parse(execFileSync('git', ['show', 'origin/HEAD:.ldl/delegated-review.json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 })).adopted === true; } catch { return false; } };
const REVIEWS = { plan: `${R} semantic {n}`, 'plan-changed': `${R} semantic {n}`, implement: `${R} semantic --pr P`, 'hold-pr': `${R} semantic --pr P` };

// A finished assignment's limit left in an automatically loaded file. Only a line that calls itself the current assignment and names some other Issue is quoted: a rule that
// merely cites the Issue that established it, a standing prohibition and another repository's number are not assignment limits, and nothing here is said about them.
const CURRENT = /\b(?:(?:current|active|this)\s+(?:assignment|slice|phase|task)|for now)\b/i;
export function otherAssignmentLimits(root, issue) {
  const out = [];
  for (const f of startupGraph(root).files) for (const line of String(f.text || '').split('\n')) {
    if (!CURRENT.test(line) || !/\bonly\b/i.test(line)) continue;
    const named = [...line.matchAll(/(?<![\w\/])#(\d+)\b/g)].map((m) => Number(m[1]));
    if (named.length && !named.includes(Number(issue))) out.push({ path: f.path, line: line.trim().slice(0, 240), issues: [...new Set(named)] });
  }
  return out.slice(0, 3);
}
const limitRule = (l, issue) => `${l.path} says "${l.line}". It names ${l.issues.map((n) => `#${n}`).join(', ')}, not #${issue}. Read ${l.issues.map((n) => `\`gh issue view ${n}\``).join(', ')}: only if each reads as closed is that limit finished history; then do the released #${issue} work, say so in your report for removal, and do not ask the founder about it. If any is open, not found or unreadable, or the line states a standing rule, it holds for what it names.`;

// [action, rules, verify, record, procedure section (this repository), procedure section (installed repository)]
const PHASES = {
  recover: ['Hold the dependent action and recover: the authority could not be read.', ['Uncertainty is not permission. Retry the read; continue work that does not depend on it.'], 'The same entry command returns a readable decision.', 'Nothing, unless a write was attempted.', 'Recovering state', 'Recoverable intake and planning handoffs'],
  plan: ['Prepare the engineering plan and record Checkpoint 1. Do not implement.', ['Search for existing work and claim the Issue first.', 'Plan sections: Intended outcome, Approach, Binding constraints, Observable completion criteria, Risks and assumptions.', 'No implementation branch or commit before release.'], 'The checkpoint command reports ready after reading the record back.', 'Report the Issue, the plan hash and whose turn it is.', 'Founder checkpoints', 'Founder checkpoints'],
  'plan-held': ['Stop at Checkpoint 1 for this plan, unless the founder\'s instruction given after it was presented releases it.', ['A bare "Please work on #N" after the presented plan is the release: record it with the release command, quoting it; never ask again.', 'Delegated review clears it only where adopted for this repository.', 'Corrections never release; a revised plan is held again.'], 'The entry command reads released for the current plan hash.', 'If stopping, say what is held and the one founder action.', 'Founder checkpoints', 'Founder checkpoints'],
  'plan-changed': ['The plan text differs from the released plan: restore it, or record and present the changed plan.', ['An earlier release never carries to changed text.'], 'The entry command reads released for the current plan hash.', 'State which text changed and why.', 'Founder checkpoints', 'Founder checkpoints'],
  implement: ['Implement the released plan and open one pull request for it.', ['Stay inside the plan\'s scope; shortfalls against it are yours to fix without asking.', 'Never weaken a test; commit exact files.', 'The pull request says Implements #N and carries your author line.'], 'Check each completion criterion against the diff. For changed code run the tests that exercise it, and the whole suite only for a broad code change; a documentation-only edit needs a test only if a criterion or a repository rule names one. Then hold the PR at Checkpoint 2.', 'PR body: evidence, limits, outstanding obligations.', 'Please work on #N', 'Driving an Issue'],
  'hold-pr': ['Hold the open pull request at Checkpoint 2 and report it.', ['Continue this PR; do not open another.', 'Record the hold at the full head before any audit, review or merge.'], 'The hold reads back at the current head.', 'Report PR, head SHA, verification run, limits.', 'Founder checkpoints', 'Founder checkpoints'],
  'pr-held': ['Checkpoint 2 is awaiting: integration waits. Correct only what review or the plan requires.', ['A bare "Please work on #N" after the reported head releases it: record the release.', 'A moved head is held again.', 'Do not merge while it is awaiting; once the release is recorded, run the entry command again and follow the step it gives.'], 'The entry command reads checkpoint2 released at this head.', 'State the head and the one founder action.', 'Founder checkpoints', 'Founder checkpoints'],
  'review-land': ['Obtain an independent technical review of the final head, then land pinned to that head.', ['You never review your own change.', 'Fix blocking findings and review the new head.', 'A denied merge is reported, never rerouted.'], 'The review marker names the full head; landing confirms the merge.', 'PR comment with the result; then verify each criterion.', 'Merging ordinary engineering PRs', 'Landing a reviewed session PR'],
  'verify-close': ['Merged: verify each completion criterion on the merged result, reconcile the Issue and close it.', ['Do not repeat the implementation or the merge.', 'An unverified criterion is stated as unverified and the Issue stays open.'], 'One piece of evidence per criterion.', 'Evidence on the PR; Issue status block reconciled.', 'Issue structure and records', 'Driving an Issue'],
  done: ['The Issue is closed: there is nothing to implement.', ['A later defect gets a new linked Issue; do not reopen.'], 'Read the closed state.', 'Report the existing record.', 'Issue structure and records', 'Driving an Issue'],
};

export function phaseOf(d, { merged = false } = {}) {
  if (d.unavailable) return 'recover';
  if (d.notes?.some((n) => /owning Issue is not open/.test(n))) return 'done';
  if (!d.preCodeAuthorized) {
    if (d.reasons?.some((r) => /^invalid plan|has no .*Engineering plan|## Engineering plan/i.test(r))) return 'plan';
    return d.checkpoint === 'released' && d.plan !== d.checkpointPlan ? 'plan-changed' : d.checkpoint === 'awaiting' ? 'plan-held' : 'plan';
  }
  if (!d.pr) return merged ? 'verify-close' : 'implement';
  return d.checkpoint2 === 'released' ? 'review-land' : d.checkpoint2 === 'awaiting' ? 'pr-held' : 'hold-pr';
}

// Local obligations are rows of the repository's own index (guidance/INDEX.md) with a fourth column, `when`: `phase:implement` (or several, comma separated) and `path:src/**`.
const glob = (g) => new RegExp('^' + g.split('**').map((s) => s.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$');
export function localObligations(root, { phase, paths = [] } = {}) {
  const f = join(root, 'guidance/INDEX.md');
  if (!existsSync(f)) return [];
  const out = [];
  for (const e of parseIndex(readFileSync(f, 'utf8'))) {
    const cond = String(e.when || '').split(/\s+/).filter(Boolean);
    if (!cond.length) continue;
    const phases = cond.filter((c) => c.startsWith('phase:')).flatMap((c) => c.slice(6).split(','));
    const globs = cond.filter((c) => c.startsWith('path:')).map((c) => c.slice(5));
    if (!phases.length && !globs.length) continue;
    if (phases.length && !phases.includes(phase) && !phases.includes('*')) continue;
    const hit = globs.length ? paths.filter((p) => globs.some((g) => glob(g).test(p))) : [];
    if (globs.length && !hit.length) continue;
    out.push({ read: e.path, why: e.purpose, applies: [...(phases.length ? [`phase ${phase}`] : []), ...hit.slice(0, 3)].join(', ') });
  }
  return out;
}

// Paths the work touches: committed against the default branch, uncommitted, and path-like code spans of the plan.
export function affectedPaths(root, planText = '') {
  const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }); } catch { return ''; } };
  const committed = git('diff', '--name-only', 'origin/HEAD...HEAD'), dirty = git('status', '--porcelain').split('\n').map((l) => l.slice(3));
  const named = [...String(planText).matchAll(/`([\w.@-]+(?:\/[\w.@-]+)+)`/g)].map((m) => m[1]);
  return [...new Set([...committed.split('\n'), ...dirty, ...named].filter(Boolean))];
}

export function mergedFor(io, repo, n) {
  try { return io.api(`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=50`).some((p) => p.merged_at && claimRefs(p.body || '').includes(Number(n))); } catch { return false; }
}

export function actionGuidance(d, { root, merged = false, paths = [] } = {}) {
  const phase = phaseOf(d, { merged });
  const [action, rules, verify, record, ours, theirs] = PHASES[phase];
  const installed = existsSync(join(root, '.ldl/PROCEDURES.md'));
  const fill = (s) => s.replaceAll('#N', `#${d.issue}`);
  const commands = [...(installed && ['plan', 'implement'].includes(phase) ? ['node .ldl/ldl.mjs verify --route session (go on only at operational: YES)'] : []), ...COMMANDS[phase].map((c) => (c === CREATE && hasBranch(root, `reboot/issue-${d.issue}`) ? CONTINUE : c)), ...(REVIEWS[phase] && adopted(root) ? [REVIEWS[phase]] : [])];
  return { phase, action: fill(action), rules: [...rules.map(fill), ...(d.preCodeAuthorized ? otherAssignmentLimits(root, d.issue).map((l) => limitRule(l, d.issue)) : [])], commands: commands.map((c) => c.replaceAll('{n}', d.issue)).map((c) => (d.pr ? c.replace(/(?<= )P(?=[ )]|$)/g, d.pr.number) : c)), verify: fill(verify), record: fill(record), readIfNeeded: `node lib/guidance.mjs section "${installed ? theirs : ours}"`, local: localObligations(root, { phase, paths }) };
}

export const guidanceLine = (g, n) => `Next for #${n} (${g.phase}): ${g.action} ${g.rules.join(' ')}${g.commands.length ? ` Commands, in order, each as its own call (a chained or piped shell command is held until \`enter\` has run): ${g.commands.join('; ')}.` : ''} Verify: ${g.verify} Record: ${g.record} This is enough for the ordinary case: do not read the procedures document. Only if something here does not fit, read that one section: ${g.readIfNeeded}.${g.local.length ? ` This repository also requires: ${g.local.map((l) => `${l.read} (${l.why}; ${l.applies})`).join('; ')}.` : ''}`;
