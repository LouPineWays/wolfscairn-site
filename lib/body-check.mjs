// Deterministic check that an Issue body's current-state text does not still claim work is unfinished when the repository says it
// is done. Pure core (staleClaims) + a small CLI that reads GitHub state with `gh`. It detects stale *references* (a block that says
// "not yet merged / no PR opened / awaiting review" while naming a PR, Issue, branch or SHA that GitHub shows merged or closed).
// It also flags "Remaining:" / "stays open until" / "before closing" next to finished references, or anywhere in a closed Issue.
// It does not detect all semantic staleness (only the listed phrasings next to finished references), and a flag is a prompt to reconcile the body, not an automatic rewrite.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const UNFINISHED = /\b(?:not yet (?:merged|opened|released|reviewed|installed|done|landed)|unmerged|awaiting (?:review|merge)|pending (?:review|merge)|(?:a )?PR is not (?:yet )?opened|no PR (?:is )?(?:yet )?(?:opened|exists)|review and merge of)\b/i;
// Narrow "work remains / this Issue stays open" phrases (#198). Matched only outside quotes/backticks so a body that quotes them is not flagged.
const OPEN_WORK = /\b(?:remaining(?:\s*,\s*[^:.\n]{0,40})?\s*:(?!\s*(?:none|nothing)\b)|stays? open until|before closing)/i;
// Lifecycle wordings (#254): "not merged", "still open", "STOPPED AT"/"WAITING ON". Same sentence rule as OPEN_WORK, but never flagged
// on a closed Issue merely for appearing (only next to a finished reference).
const LIFECYCLE = /\b(?:not (?:audited|reviewed|merged)|still open|STOPPED AT|WAITING ON)\b/;
const anyOpen = (t) => OPEN_WORK.test(t) || LIFECYCLE.test(t);
const openMatch = (t) => t.match(OPEN_WORK) || t.match(LIFECYCLE);
const unquote = (l) => l.replace(/`[^`]*`|"[^"]*"|\u201c[^\u201d]*\u201d/g, ' ');
const REF = /(?:#|\/(?:pull|issues)\/|\bPR\s+)(\d{1,6})\b/g;
const SHA = /\b([0-9a-f]{7,40})\b/g;
const TOKEN = /[`'"\s(,;]([A-Za-z0-9][\w./-]{5,})(?=[`'")\s,;.:]|$)/g;

// states = { prs: [{number, merged, state, headRef, headSha, mergeSha}], issues: { [n]: 'open'|'closed' } }
export function staleClaims(body, states = {}, self = {}) { // self.state: this Issue's own state ('open'|'closed')
  const prs = states.prs || []; const issues = states.issues || {}; const out = [];
  const done = new Map(); // reference text -> evidence string for things GitHub shows finished
  for (const p of prs) {
    if (!(p.merged || p.state === 'closed')) continue;
    const ev = p.merged ? `PR #${p.number} merged${p.mergeSha ? ` as ${String(p.mergeSha).slice(0, 7)}` : ''}` : `PR #${p.number} closed unmerged`;
    done.set(`#${p.number}`, ev);
    if (p.headRef) done.set(p.headRef, ev);
    if (p.headSha) done.set(String(p.headSha).slice(0, 7), ev);
  }
  for (const [n, s] of Object.entries(issues)) if (s === 'closed' && !done.has(`#${n}`)) done.set(`#${n}`, `#${n} closed`);
  const blocks = String(body || '').split(/\n\s*\n/);
  for (const block of blocks) {
    const hits = [];
    for (const m of block.matchAll(REF)) if (done.has(`#${m[1]}`)) hits.push(done.get(`#${m[1]}`));
    for (const m of block.matchAll(TOKEN)) if (done.has(m[1]) || done.has(m[1].slice(0, 7))) hits.push(done.get(m[1]) ?? done.get(m[1].slice(0, 7)));
    const blockLines = block.split('\n');
    for (const [li, line] of blockLines.entries()) {
      const c = hits.length && unquote(line).match(UNFINISHED);
      if (c) { out.push({ claim: c[0], line: line.trim().slice(0, 200), evidence: [...new Set(hits)] }); continue; }
      if (!anyOpen(unquote(line))) continue; // quotes are removed before splitting so a quoted "..." cannot break a sentence
      const sent = line.split(/(?<=[.!?])\s+/).find((x) => anyOpen(unquote(x))) || line;
      const o = openMatch(unquote(sent)) || openMatch(unquote(line));
      // The sentence's own references decide: only unfinished ones => about an open item (quiet); a finished one => stale.
      // A list lead ("Remaining, none started:") takes its references from the list items that follow it in the block.
      const items = /:\W*$/.test(sent.trim()) ? blockLines.slice(li + 1).filter((l) => /^\s*(?:\d+\.|[-*])\s/.test(l)).join('\n') : '';
      const refText = `${sent}\n${items}`;
      const refs = [...refText.matchAll(REF)].map((m) => `#${m[1]}`).concat([...refText.matchAll(SHA)].map((m) => m[1].slice(0, 7)));
      const fin = refs.filter((r) => done.has(r)).map((r) => done.get(r));
      if (fin.length) out.push({ claim: o[0], line: line.trim().slice(0, 200), evidence: [...new Set(fin)] });
      else if (refs.length) continue;
      else if (hits.length) out.push({ claim: o[0], line: line.trim().slice(0, 200), evidence: [...new Set(hits)] });
      else if (self.state === 'closed' && OPEN_WORK.test(o[0])) out.push({ claim: o[0], line: line.trim().slice(0, 200), evidence: ['this Issue is closed'] });
    }
  }
  return out;
}

export function report(results) {
  const lines = []; let stale = 0;
  for (const { issue, claims, error } of results) {
    if (error) { lines.push(`#${issue}: CANNOT CHECK (${error}); the body is unverified and the discrepancy stays outstanding`); continue; }
    if (!claims.length) { lines.push(`#${issue}: no stale unfinished claim detected`); continue; }
    stale += claims.length;
    for (const c of claims) lines.push(`#${issue}: STALE "${c.claim}" while ${c.evidence.join(', ')} :: ${c.line}`);
  }
  return { text: lines.join('\n'), stale, unchecked: results.filter((r) => r.error).length };
}

const gh = (...a) => JSON.parse(execFileSync('gh', ['api', ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }));
function repoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const u = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  const m = u.match(/github\.com[:/]+([^/]+\/[^/.\s]+?)(?:\.git)?$/) || u.match(/\/git\/([^/]+\/[^/.\s]+?)(?:\.git)?$/);
  if (!m) throw new Error(`cannot derive repository from ${u}`); return m[1];
}
// Explicit page=N paging, not `gh --paginate`: --paginate follows a Link URL of the form repositories/{id}/..., which the cloud proxy rejects (#224).
export function pagedGet(path, get = gh, perPage = 100) {
  const all = [];
  for (let page = 1; ; page++) {
    const rows = get(`${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`);
    all.push(...rows);
    if (rows.length < perPage) return all;
  }
}
export function fetchStates(repo, body, get = gh) {
  const prs = pagedGet(`repos/${repo}/pulls?state=closed`, get).map((p) => ({ number: p.number, state: p.state, merged: !!p.merged_at, headRef: p.head?.ref, headSha: p.head?.sha, mergeSha: p.merge_commit_sha }));
  const issues = {};
  for (const n of new Set([...String(body).matchAll(REF)].map((m) => m[1]))) {
    if (prs.some((p) => String(p.number) === n)) continue;
    try { issues[n] = get(`repos/${repo}/issues/${n}`).state; } catch { /* unreadable reference: ignored */ }
  }
  return { prs, issues };
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) { // node lib/body-check.mjs <issue>...   exit 0 clean | 1 stale claim found | 2 could not check
  const nums = process.argv.slice(2).filter((a) => /^\d+$/.test(a));
  if (!nums.length) { console.error('usage: node lib/body-check.mjs <issue-number>...'); process.exit(2); }
  const results = [];
  for (const n of nums) {
    try { const repo = repoSlug(); const iss = gh(`repos/${repo}/issues/${n}`); const body = iss.body || ''; results.push({ issue: n, claims: staleClaims(body, fetchStates(repo, body), { state: iss.state }) }); }
    catch (e) { results.push({ issue: n, error: String(e.message || e).split('\n')[0] }); }
  }
  const r = report(results); console.log(r.text);
  process.exit(r.unchecked ? 2 : r.stale ? 1 : 0);
}
