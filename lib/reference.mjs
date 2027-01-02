// Issue #329: numbered references (`#N` or bare `N`) are repository-local and Issues and PRs share one sequence. Resolve the artifact from live evidence in the
// workspace's own repository before any action; a hint or a status question never grants or revokes authority. Pure helpers + one injectable live read.
import { execFileSync } from 'node:child_process';
import { issueRefs, cpState, parseChain, parsePlan, planHeadingCount } from './checkpoint.mjs';

export const slugOf = (url) => String(url || '').trim().replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
export const validSlug = (s) => /^[\w.-]+\/[\w.-]+$/.test(String(s || ''));

// `#N` mentions outside quotes/code in a prompt that are not the instruction form (those are handled by promptIssues). At most 3, deduplicated.
export function mentionedRefs(prompt) {
  const text = String(prompt || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/"[^"]*"/g, ' ').replace(/“[^”]*”/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ').replace(/[\w.-]+\/[\w.-]+#\d+/g, ' ');
  return [...new Set([...text.matchAll(/(?<![\w&/#])#(\d{1,6})\b/g)].map((m) => Number(m[1])))].slice(0, 3);
}
// An explicit `owner/repo#N` or github.com/owner/repo/(issues|pull)/N in the prompt names a repository: returns [{repo, n}].
export function explicitRepoRefs(prompt) {
  const t = String(prompt || ''), out = [];
  for (const m of t.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b/g)) out.push({ repo: m[1], n: Number(m[2]) });
  for (const m of t.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/g)) out.push({ repo: m[1], n: Number(m[2]) });
  return out;
}

// Live read of repos/<slug>/issues/N -> {repo, number, kind, state, ...} or {repo, number, kind:'unresolved', reason}. Never throws, never guesses a missing artifact.
export function resolveRef(n, { repo, cwd = process.cwd(), api = defaultApi } = {}) {
  let slug = repo;
  try { slug ||= slugOf(execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { /* unresolved below */ }
  if (!validSlug(slug)) return { repo: slug || null, number: n, kind: 'unresolved', reason: 'workspace repository identity could not be established' };
  let r; try { r = api(`repos/${slug}/issues/${n}`); } catch (e) { return { repo: slug, number: n, kind: 'unresolved', reason: `live lookup failed (${String(e.message || e).split('\n')[0].slice(0, 120)})` }; }
  if (!r || r.number !== n) return { repo: slug, number: n, kind: 'unresolved', reason: 'no such Issue or PR in this repository (or it is not accessible)' };
  const base = { repo: slug, number: n, title: r.title, state: r.state };
  if (!r.pull_request) return { ...base, kind: 'issue' };
  let p = {}; try { p = api(`repos/${slug}/pulls/${n}`) || {}; } catch { /* PR kind is still known from the shared sequence */ }
  return { ...base, kind: 'pr', merged: !!p.merged, draft: !!p.draft, head: p.head?.sha || null, branch: p.head?.ref || null, implements: [...new Set([...String(p.body || r.body || '').matchAll(/\b(?:implements|closes|fixes|resolves|refs)\s+#(\d+)/gi)].map((m) => Number(m[1])))] };
}
function defaultApi(path) { return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })); }

export function describeRef(d, { instruction = false } = {}) {
  const loc = d.repo ? `${d.repo}#${d.number}` : `#${d.number}`;
  if (d.kind === 'unresolved') return `${loc}: UNRESOLVED (${d.reason}). Do not assume or invent an artifact and do not act on it; if the conversation means a plan step, treat it as one; ask only if the ambiguity is consequential.`;
  const what = d.kind === 'pr' ? `PR ${d.merged ? 'merged' : d.state}${d.draft ? ' draft' : ''}${d.head ? ` head ${d.head.slice(0, 8)}` : ''}${d.implements?.length ? `, references ${d.implements.map((i) => '#' + i).join(', ')}` : ''}` : `Issue ${d.state}`;
  return `${loc}: ${what} "${String(d.title || '').slice(0, 80)}" (live, this workspace's repository; numbers are repository-local and confer no authority elsewhere).${instruction ? '' : ' A status question authorizes reading only: read the linked implementation, reviews, head and checkpoint records the judgment needs; it releases and revokes nothing. Run each read as its own command: chained or piped shell commands are held.'}`;
}

// Issue #526: the Issues a PR says own it. `local`: this repository's (`Implements|Closes|Fixes|Resolves #N`, or the same written `owner/repo#N` for this
// repository). `foreign`: another repository's, where `Refs` also counts because a closing keyword would close that Issue on merge. A reference alone grants
// nothing: a foreign one is an owner only when that Issue links the PR back (`foreignOwners`).
export function ownerRefs(body, slug) {
  const text = String(body || ''), local = issueRefs(text), foreign = [];
  const re = /\b(implement(?:s|ed|ing)?|clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed)|refs?)\b:?\s+(?:([\w.-]+\/[\w.-]+)#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)(\d+)/gi;
  for (const m of text.matchAll(re)) {
    const repo = m[2] || m[3], n = Number(m[4]);
    if (repo.toLowerCase() === String(slug).toLowerCase()) { if (!/^refs?$/i.test(m[1]) && !local.includes(n)) local.push(n); }
    else if (!foreign.some((f) => f.n === n && f.repo.toLowerCase() === repo.toLowerCase())) foreign.push({ repo, n });
  }
  return { local, foreign };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const linksPr = (body, slug, pr) => new RegExp(`(?:github\\.com/${escapeRe(slug)}/pull/|(?<![\\w./-])${escapeRe(slug)}#)${Number(pr)}(?!\\d)`, 'i').test(String(body || ''));

// The other repository's checkpoint chain for Issue n, read over REST (nothing is fetched into this checkout or written there). No branch means no records.
function foreignChain(repo, n, list) {
  let commits;
  try { commits = list(`repos/${repo}/commits?sha=ckpt/issue-${n}&per_page=100`); } catch (e) { if (/\b(?:404|422)\b|Not Found|No commit found/i.test(String(e.stderr || e.message || e))) return []; throw e; }
  return parseChain(commits.map((c) => c.commit.message.trim()).reverse().join('\0'));
}

// Issue #526: the verified foreign owners of PR `pr` in `slug`: [{repo, n, ok, state, why, plan}]. Verified means the owner is in the same GitHub account, is an
// Issue, and its body links this PR. `ok` means its current plan is released (Checkpoint 1) and no earlier open PR here claims the same owner. Read-only;
// an unreadable owner or PR list throws (unknown is not passing). `get`/`list` take a `repos/...` path; `list` follows pagination.
// A PR with an owner in this repository is judged by that one: its mentions of other repositories are evidence, never read and never able to hold it.
export function foreignOwners({ body, slug, pr, get, list }) {
  const out = [], account = (s) => s.split('/')[0].toLowerCase(), refs = ownerRefs(body, slug);
  let open = null;
  for (const { repo, n } of refs.local.length ? [] : refs.foreign) {
    if (account(repo) !== account(slug)) continue;
    const issue = get(`repos/${repo}/issues/${n}`);
    if (issue.pull_request || !linksPr(issue.body, slug, pr)) continue;
    const plan = parsePlan(issue.body), cp = cpState(foreignChain(repo, n, list), 1);
    open ??= list(`repos/${slug}/pulls?state=open&per_page=100`);
    const rival = open.find((p) => p.number < Number(pr) && linksPr(issue.body, slug, p.number) && ownerRefs(p.body, slug).foreign.some((f) => f.n === n && f.repo.toLowerCase() === repo.toLowerCase()));
    const why = issue.state === 'closed' && issue.state_reason === 'not_planned' ? 'it was closed as not planned'
      : planHeadingCount(issue.body) !== 1 || !plan.ok ? 'it has no single valid `## Engineering plan`'
      : cp.state !== 'released' || cp.rec.plan !== plan.hash ? `Checkpoint 1 is ${cp.state} for ${cp.rec?.plan || 'no plan'}, not released for its current plan ${plan.hash}`
      : rival ? `open PR #${rival.number} here already continues it; continue that PR or close one` : null;
    out.push({ repo, n, ok: !why, why, state: issue.state, plan: plan.hash });
  }
  return out;
}
