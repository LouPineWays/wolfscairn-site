// Read-only check (Issue #217): lists open PRs that GitHub/the driver show to be finished, so routine administrative records do not
// stay open after their disposition. Pure core (staleRecords) + a small CLI that reads GitHub state with `gh` and `reboot.mjs report`.
// It flags (Issue #297: also) any Issue with more than one open PR referencing it. It flags: (1) an open Campaign PR (head `campaign/<id>`) whose Campaign has a terminal phase (ACCEPTED, REJECTED, CONCLUDED,
// FAILED_AFTER_ACCEPTANCE); (2) an open `work N` PR (head `reboot/issue-N`) whose Issue N is closed (superseded, e.g. completed another way).
// It changes no repository content or GitHub state (`reboot.mjs report` refreshes remote-tracking refs), decides nothing, and cannot see a founder disposition that is recorded only in a comment: that case is the
// procedure line "execute the matching accept/reject/conclude with the recorded decision as --by" (docs/session-procedures.md).
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pagedGet } from './body-check.mjs';
import { findDuplicates, liveDuplicates, duplicateText } from './claim.mjs';

export const TERMINAL = new Set(['ACCEPTED', 'REJECTED', 'CONCLUDED', 'FAILED_AFTER_ACCEPTANCE']);

// prs: [{number, headRef}] open PRs; phases: { [campaignId]: phase|null }; issues: { [n]: 'open'|'closed' }
export function staleRecords({ prs = [], phases = {}, issues = {}, duplicates = null } = {}) {
  const out = [];
  for (const p of prs) {
    const c = /^campaign\/(.+)$/.exec(p.headRef || '');
    if (c && TERMINAL.has(phases[c[1]])) { out.push({ pr: p.number, reason: `Campaign ${c[1]} is ${phases[c[1]]} but PR #${p.number} is open`, next: 'close the PR with the recorded reason (the driver does this on conclude/accept; otherwise a session with the recorded decision)' }); continue; }
    const w = /^reboot\/issue-(\d+)$/.exec(p.headRef || '');
    if (w && issues[w[1]] === 'closed') out.push({ pr: p.number, reason: `Issue #${w[1]} is closed but its work PR #${p.number} is open (superseded)`, next: 'verify nothing unique is lost, then close unmerged with a recorded reason' });
  }
  for (const d of duplicates ?? findDuplicates(prs)) for (const x of d.duplicates) out.push({ pr: x.number, reason: duplicateText(d), next: 'a session or the founder decides which PR to keep; nothing is closed automatically (Issue #297)' });
  return out;
}

export function report(stale, unchecked = []) {
  const lines = stale.map((s) => `STALE PR #${s.pr}: ${s.reason}. Next: ${s.next}`);
  for (const u of unchecked) lines.push(`CANNOT CHECK ${u}; unverified, stays outstanding`);
  if (!lines.length) lines.push('no stale open record detected');
  return { text: lines.join('\n'), stale: stale.length, unchecked: unchecked.length };
}

const ghJson = (...a) => JSON.parse(execFileSync('gh', ['api', ...a], { encoding: 'utf8', maxBuffer: 64 << 20 }));
function repoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const u = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  const m = u.match(/github\.com[:/]+([^/]+\/[^/.\s]+?)(?:\.git)?$/) || u.match(/\/git\/([^/]+\/[^/.\s]+?)(?:\.git)?$/);
  if (!m) throw new Error(`cannot derive repository from ${u}`); return m[1];
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) { // node lib/stale-records.mjs   exit 0 quiet | 1 stale record found | 2 could not check
  let r;
  try {
    const repo = repoSlug();
    const prs = pagedGet(`repos/${repo}/pulls?state=open`, ghJson).map((p) => ({ number: p.number, headRef: p.head?.ref, head: p.head?.sha, createdAt: p.created_at, body: p.body || '' }));
    const phases = {}, issues = {}, unchecked = [];
    for (const p of prs) {
      const c = /^campaign\/(.+)$/.exec(p.headRef || '');
      if (c && !(c[1] in phases)) {
        try { phases[c[1]] = JSON.parse(execFileSync(process.execPath, ['reboot.mjs', 'report', c[1]], { encoding: 'utf8', maxBuffer: 64 << 20 })).phase; }
        catch (e) { phases[c[1]] = null; unchecked.push(`campaign ${c[1]} (${String(e.message || e).split('\n')[0]})`); }
      }
      const w = /^reboot\/issue-(\d+)$/.exec(p.headRef || '');
      if (w) { try { issues[w[1]] = ghJson(`repos/${repo}/issues/${w[1]}`).state; } catch (e) { unchecked.push(`Issue #${w[1]} (${String(e.message || e).split('\n')[0]})`); } }
    }
    let duplicates = null; try { duplicates = liveDuplicates({ prs }); } catch (e) { unchecked.push(`duplicate-PR multi-PR declarations (${String(e.message || e).split('\n')[0]})`); }
    r = report(staleRecords({ prs, phases, issues, duplicates }), unchecked);
  } catch (e) { r = report([], [String(e.message || e).split('\n')[0]]); }
  console.log(r.text);
  process.exit(r.unchecked ? 2 : r.stale ? 1 : 0);
}
