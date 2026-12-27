// Issue #468 (Child of Parent #464): aggregate recomputation for a mapped Parent. Pure, deterministic, read-only.
//
// One question, one function: given the Parent's verified Child mapping and the LIVE facts about each Child and every PR that mentions one, which Children are
// VERIFIED (closed as completed with a verified merged result), HELD (and why), ELIGIBLE (prerequisites verified, nothing holding it), and OUTSTANDING (everything
// else not verified)? A fresh reader that reads the same GitHub state gets exactly the same sets and the same `digest`, whatever order the facts arrive in.
//
// This builds no second allocator and no new authority. It reuses `verifiedResult`, `childStates` and the slot PR classification already shipped (#252, #364) and only
// adds the part #364 left to the coordinator: recomputing the sets after every event and naming partial or inconsistent Parent state. Nothing here releases, dispatches,
// reviews, merges or closes anything; it reports, and unknown or unreadable evidence is never passing.
import { createHash } from 'node:crypto';
import { verifiedResult, childStates, prChild, assignmentDigest, parseChildField, branchIds, leavesIn, branchesAt } from './parent-map.mjs';
import { execFileSync } from 'node:child_process';
import { prImplements } from './child-slots.mjs';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const uniq = (a) => [...new Set(a)].sort((x, y) => x - y);

// items: the verified mapping `[{issue, digest, after:[...]}]` (as recorded on the Parent's released checkpoint).
// facts: `{[child]: {state, state_reason, digest|null}}` — digest is the live assignment digest (null = unreadable); the whole entry null/absent = unreadable.
// prs:   every PR (any state) that may mention a mapped Child, REST shape `{number, state, merged_at, merge_commit_sha, body, head:{sha,ref}, base:{ref}, comments?}`.
// base:  the intended base branch name (null = unreadable). parentOpen: whether the Parent Issue is open and its plan still maps these Children.
export function aggregateParent({ parent, items, facts = {}, prs = [], base = null, parentOpen = true } = {}) {
  const by = new Map((items || []).map((x) => [x.issue, x]));
  const per = new Map();
  const note = (n, kind, why) => { const e = per.get(n); e.holds.push({ kind, why }); };
  for (const x of items || []) per.set(x.issue, { child: x.issue, after: [...x.after].sort((a, b) => a - b), closedCompleted: false, result: null, holds: [], pending: null });

  // 1. per-Child live facts: unreadable, assignment drift, state.
  for (const x of items || []) {
    const f = facts[x.issue], e = per.get(x.issue);
    if (!f) { note(x.issue, 'UNREADABLE', 'the Child could not be read (unknown is not passing)'); continue; }
    if (f.digest == null) note(x.issue, 'UNREADABLE', 'the Child assignment block is missing or unreadable');
    else if (f.digest !== x.digest) note(x.issue, 'STALE_ASSIGNMENT', 'the live assignment differs from the one the released plan mapped');
    e.closedCompleted = f.state === 'closed' && f.state_reason === 'completed';
    if (f.state === 'closed' && f.state_reason !== 'completed') note(x.issue, 'CLOSED_UNFIT', `closed as ${f.state_reason ?? 'unknown'}, not as completed`);
  }

  // 2. PRs: which Child each implements; duplicates; verified merged results.
  const open = [], mergedBy = new Map();
  for (const p of prs) {
    const c = prChild({ body: p.body, items: items || [] });
    if (c.mapped && c.child == null) { for (const n of prImplements(p)) if (per.has(n)) note(n, 'SHARED_PR', `PR #${p.number}: ${c.reasons[0]}`); continue; }
    if (c.child == null) continue;
    if (p.merged_at) { mergedBy.set(c.child, [...(mergedBy.get(c.child) || []), p]); continue; }
    if (p.state === 'open') open.push({ child: c.child, p });
  }
  for (const n of per.keys()) {
    const mine = open.filter((o) => o.child === n).map((o) => o.p).sort((a, b) => a.number - b.number);
    if (mine.length > 1) note(n, 'DUPLICATE_PR', `${mine.length} open PRs (${mine.map((p) => `#${p.number}`).join(', ')}); the earliest, #${mine[0].number}, is canonical and the rest are not dispatched or landed`);
    const rows = mergedBy.get(n) || [];
    if (rows.length) {
      const r = verifiedResult({ child: n, prs: rows, base });
      if (r.verified) per.get(n).result = { pr: r.pr, head: r.head, merge: r.merge };
      else note(n, 'MERGED_NOT_VERIFIED', r.reasons.join(' | '));
    }
  }

  // 3. verified = closed as completed AND a verified merged result. A merged verified result on a still-open Child is closure-pending (not verified, not a hold).
  const done = new Set();
  for (const e of per.values()) {
    if (e.result && e.closedCompleted && !e.holds.some((h) => ['UNREADABLE', 'STALE_ASSIGNMENT'].includes(h.kind))) done.add(e.child);
    else if (e.result && !e.closedCompleted) e.pending = 'merged with verified result; the Child is still open (closure pending)';
    else if (e.closedCompleted && !e.result) note(e.child, 'CLOSED_WITHOUT_RESULT', 'closed as completed but no verified merged result exists (partial Parent update: it does not satisfy a dependent)');
  }

  // A branch prerequisite (Issue #506): every leaf under it verified, and the branch closed as completed at its reviewed digest.
  const branches = branchIds(items || []), ready = new Set(done);
  const pins = new Map((items || []).flatMap((x) => x.path || []).map((p) => [p.issue, p.digest]));
  const closed = (b) => facts[b]?.state === 'closed' && facts[b].state_reason === 'completed' && facts[b].digest === pins.get(b);
  for (const b of branches) if (leavesIn(items, b).every((l) => done.has(l)) && branchesAt(items, b).every(closed)) ready.add(b);

  // 4. a Child waits on any prerequisite that is not verified; a held or changed prerequisite holds only its dependents; independent siblings continue.
  const states = new Map(childStates(items || [], ready).map((s) => [s.issue, s]));
  for (const e of per.values()) {
    const st = states.get(e.child);
    if (!st.done && st.waiting.length) note(e.child, 'WAITING', `waits on ${st.waiting.map((n) => `#${n}`).join(', ')} (not verified)`);
  }

  // 5. Parent-level consistency: partial updates and edges that no longer make sense.
  const reasons = [];
  if (!parentOpen) reasons.push('the Parent is not open or no longer maps these Children');
  for (const e of per.values()) for (const a of e.after) if (!by.has(a) && !branches.has(a)) reasons.push(`#${e.child} names prerequisite #${a} outside the mapping`);
  for (const e of per.values()) if (e.closedCompleted && e.after.some((a) => !ready.has(a)) && !e.holds.some((h) => h.kind === 'CLOSED_WITHOUT_RESULT')) reasons.push(`#${e.child} is closed as completed while a prerequisite is not verified (out-of-order completion is held, not credited)`);

  const hard = new Set(['UNREADABLE', 'STALE_ASSIGNMENT', 'CLOSED_UNFIT', 'SHARED_PR', 'DUPLICATE_PR', 'MERGED_NOT_VERIFIED', 'CLOSED_WITHOUT_RESULT']);
  const verified = uniq([...done]);
  const held = uniq([...per.values()].filter((e) => !done.has(e.child) && e.holds.some((h) => hard.has(h.kind) || h.kind === 'WAITING')).map((e) => e.child));
  const eligible = uniq([...per.values()].filter((e) => !done.has(e.child) && !e.holds.length && !e.pending).map((e) => e.child));
  const outstanding = uniq([...per.values()].filter((e) => !done.has(e.child)).map((e) => e.child));
  const closurePending = uniq([...per.values()].filter((e) => e.pending && !done.has(e.child)).map((e) => e.child));
  const complete = !reasons.length && outstanding.length === 0 && (items || []).length > 0;
  const children = [...per.values()].sort((a, b) => a.child - b.child).map((e) => ({ child: e.child, after: e.after, verified: done.has(e.child), result: e.result, pending: e.pending, holds: e.holds.map((h) => `${h.kind}: ${h.why}`).sort() }));
  const out = { parent: Number(parent), verified, held, eligible, outstanding, closurePending, children, reasons: reasons.sort(), complete };
  // The digest covers only the decision-relevant sets, so the same live state yields the same digest for every reader, whatever order facts arrive in.
  out.digest = sha(JSON.stringify({ p: out.parent, v: verified, h: held, e: eligible, o: outstanding, c: closurePending, r: out.reasons, k: children.map((c) => [c.child, c.holds]) }));
  return out;
}

// ---- read-only live reader (gh REST only; writes nothing) ---------------------------------------------------------------------------------------------------
// `node lib/parent-aggregate.mjs <parent> [--repo owner/name]` prints the aggregate for a Parent. The mapping is read from the Parent's own live plan field
// (`**Child assignments.**`); whether that plan is the released one is `slot <Parent> --status` / `enter`, not decided here. Writes nothing to GitHub or the repository.
export async function readLive({ parent, items, gh }) {
  const nums = [...items.map((x) => x.issue), ...branchIds(items)], facts = {};
  for (const n of nums) {
    try { const i = gh(`issues/${n}`); facts[n] = i && !i.pull_request ? { state: i.state, state_reason: i.state_reason ?? null, digest: assignmentDigest(i.body || '').digest } : null; } catch { facts[n] = null; }
  }
  let prs = [], base = null, parentOpen = true;
  try { base = gh('')?.default_branch ?? null; } catch { base = null; }
  try { parentOpen = gh(`issues/${parent}`)?.state === 'open'; } catch { parentOpen = false; }
  const want = new Set(items.map((x) => x.issue));
  for (const state of ['open', 'closed']) {
    for (let page = 1; page < 30; page++) {
      let rows; try { rows = gh(`pulls?state=${state}&per_page=100&page=${page}`); } catch { rows = null; }
      if (!rows) { prs = null; break; }
      for (const p of rows) if ([...want].some((n) => new RegExp(`(?:Implements|Closes|Fixes|Resolves)\\s+#${n}\\b`, 'i').test(p.body || ''))) {
        let comments; try { comments = p.merged_at ? gh(`issues/${p.number}/comments?per_page=100`) : undefined; } catch { comments = undefined; }
        prs.push({ ...p, comments });
      }
      if (rows.length < 100) break;
    }
    if (prs === null) break;
  }
  return { facts, prs: prs ?? [], base, parentOpen, prsReadable: prs !== null };
}

const ghRest = (repo) => (path) => JSON.parse(execFileSync('gh', ['api', `repos/${repo}${path ? `/${path}` : ''}`], { encoding: 'utf8', maxBuffer: 1 << 28 }));
export async function runCli(argv) {
  const parent = Number(argv[0]);
  if (!Number.isInteger(parent) || parent < 1) { console.error('usage: node lib/parent-aggregate.mjs <parent> [--repo owner/name]'); return 2; }
  const ri = argv.indexOf('--repo');
  const repo = ri > 0 ? argv[ri + 1] : (/github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()) || [])[1];
  const gh = ghRest(repo);
  const body = gh(`issues/${parent}`).body || '';
  const plan = body.slice(body.indexOf('## Engineering plan')).split(/\n## (?!Engineering plan)/)[0];
  const field = parseChildField(plan);
  if (field.state !== 'valid') { console.log(JSON.stringify({ parent, unmapped: true, why: field.why || 'the Parent plan carries no Child assignments field' })); return 9; }
  const live = await readLive({ parent, items: field.items, gh });
  const agg = aggregateParent({ parent, items: field.items, facts: live.facts, prs: live.prs, base: live.base, parentOpen: live.parentOpen });
  if (!live.prsReadable) { agg.reasons.push('the PR list could not be read completely (unknown is not passing)'); agg.complete = false; }
  console.log(JSON.stringify(agg, null, 1));
  return 0;
}
if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await runCli(process.argv.slice(2));
