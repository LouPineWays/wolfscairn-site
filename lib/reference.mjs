// Issue #329: numbered references (`#N` or bare `N`) are repository-local and Issues and PRs share one sequence. Resolve the artifact from live evidence in the
// workspace's own repository before any action; a hint or a status question never grants or revokes authority. Pure helpers + one injectable live read.
import { execFileSync } from 'node:child_process';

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
  return `${loc}: ${what} "${String(d.title || '').slice(0, 80)}" (live, this workspace's repository; numbers are repository-local and confer no authority elsewhere).${instruction ? '' : ' A status question authorizes reading only: read the linked implementation, reviews, head and checkpoint records the judgment needs; it releases and revokes nothing.'}`;
}
