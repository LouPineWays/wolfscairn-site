// Parent-owned linked checkpoint mapping (Issue #252). Pure decision logic over facts, plus small live readers over an injected GitHub reader, so every route
// (presentation, release, recovery, session entry, PR discovery, Checkpoint 2 hold, landing) asks the SAME question about the SAME evidence and tests can replay it.
//
// The founder advances engineering on the Parent only. A Parent plan that expects several implementation PRs may carry ONE closed field that maps them to bounded
// Engineering Child assignments:
//
//   **Child assignments.** Three.
//   - #465 `<sha256 of the Child's "### Assignment" ... "<!-- end assignment -->" block>`
//   - #467 `<sha256>`
//   - #468 `<sha256>` after #465, #467
//
// The field lives inside the hashed plan, so the plan hash already binds the Child ids, the count, the assignment digests and the edges. What a hash cannot say is whether
// those Children still exist, are still native Children of the Parent and still hold the assignment the founder's plan named. That is read live and compared, every time.
// Nothing here grants authority: a mapping only makes a Parent release apply to exactly the work the founder saw, and only while that work is unchanged.
import { createHash } from 'node:crypto';
import { issueRefs, cpState, parsePlan } from './checkpoint.mjs';
import { reviewState, authorIds } from './land.mjs';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
export const ASSIGNMENT_END = '<!-- end assignment -->';
const SHA = /^[0-9a-f]{64}$/;
const CHILD_TITLE = /^\s*\[Engineering Child\b/i;

// ---- assignment digest (the contract #464 states: from `### Assignment` through the end marker inclusive, LF, no trailing newline; only progress may sit outside it).
export function assignmentBlock(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  const starts = [...text.matchAll(/^### Assignment[ \t]*$/gm)], ends = [...text.matchAll(/<!-- end assignment -->/g)];
  if (starts.length !== 1 || ends.length !== 1) return { ok: false, block: null, why: `the Child body must hold exactly one "### Assignment" heading and one "${ASSIGNMENT_END}" marker (found ${starts.length} and ${ends.length})` };
  const from = starts[0].index, to = ends[0].index + ASSIGNMENT_END.length;
  if (to <= from) return { ok: false, block: null, why: 'the assignment end marker precedes its heading' };
  return { ok: true, block: text.slice(from, to), why: null };
}
export function assignmentDigest(body) {
  const b = assignmentBlock(body);
  return b.ok ? { ok: true, digest: sha(b.block), why: null } : { ok: false, digest: null, why: b.why };
}

// ---- the plan field. A pure function of the raw plan text; it can only refuse (never interpret).
const LABEL = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)[ \t]*child assignments?[ \t]*[.:]?[ \t]*(?:\*\*|__)[ \t]*[.:]?[ \t]*(.*)$/i;
const COUNTS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ITEM = /^[ \t]*[-*+][ \t]+#(\d+)[ \t]+(?:v\d+[ \t]+)?`?(?:sha256:)?([0-9a-f]{64})`?(?:[ \t]+after[ \t]+(#\d+(?:[ \t]*(?:,|and|, and)[ \t]*#\d+)*))?[ \t]*\.?[ \t]*$/i;
// {state: 'none'|'valid'|'invalid', items:[{issue, digest, after:[]}], count, line, why}
export function parseChildField(planText) {
  const lines = String(planText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const at = lines.map((l, i) => (LABEL.test(l) ? i : -1)).filter((i) => i >= 0);
  if (!at.length) return { state: 'none', items: [], count: null, line: null, why: null };
  if (at.length > 1) return { state: 'invalid', items: [], count: null, line: null, why: `the "Child assignments" field appears ${at.length} times; exactly one is allowed` };
  const first = at[0], tail = LABEL.exec(lines[first])[1].replace(/(?:\*\*|__|\*|_)/g, '').replace(/[.\s]+$/, '').trim();
  let stated = null;
  if (tail) {
    const w = tail.toLowerCase(); stated = COUNTS[w] ?? (/^\d{1,3}$/.test(w) ? Number(w) : null);
    if (stated === null) return { state: 'invalid', items: [], count: null, line: lines[first].trim().slice(0, 160), why: `the text after the "Child assignments" label must be only the Child count (for example "Three."), not "${tail.slice(0, 60)}"` };
  }
  const items = [];
  let i = first + 1;
  while (i < lines.length && !lines[i].trim()) i++; // a blank line between the label and its list
  for (; i < lines.length && lines[i].trim(); i++) {
    const m = ITEM.exec(lines[i]);
    if (!m) return { state: 'invalid', items: [], count: null, line: lines[i].trim().slice(0, 160), why: `"${lines[i].trim().slice(0, 100)}" is not a Child assignment line (\`- #N <64-hex assignment digest> [after #A, #B]\`)` };
    items.push({ issue: Number(m[1]), digest: m[2].toLowerCase(), after: m[3] ? [...m[3].matchAll(/#(\d+)/g)].map((x) => Number(x[1])) : [] });
  }
  if (!items.length) return { state: 'invalid', items: [], count: null, line: null, why: 'the "Child assignments" field lists no Child' };
  if (stated !== null && stated !== items.length) return { state: 'invalid', items: [], count: null, line: lines[first].trim().slice(0, 160), why: `the field states ${stated} Child assignment(s) but lists ${items.length}` };
  return { state: 'valid', items, count: items.length, line: lines[first].trim().slice(0, 160), why: null };
}

// ---- structure: unique repository-local ids, edges inside the set, no cycles.
export function structureReasons(items, parent = null) {
  const why = [], ids = items.map((x) => x.issue), set = new Set(ids);
  if (set.size !== ids.length) why.push(`Child id(s) listed more than once: ${[...new Set(ids.filter((x, k) => ids.indexOf(x) !== k))].map((x) => `#${x}`).join(', ')}`);
  if (parent !== null && set.has(Number(parent))) why.push(`the Parent #${parent} cannot be its own Child`);
  for (const x of items) {
    if (!SHA.test(String(x.digest))) why.push(`#${x.issue}: the assignment digest is not 64 hex characters`);
    for (const a of x.after) { if (a === x.issue) why.push(`#${x.issue} lists itself as a prerequisite`); else if (!set.has(a)) why.push(`#${x.issue} names prerequisite #${a}, which is not a mapped Child`); }
  }
  if (!why.length) { // Kahn: whatever cannot be ordered is on, or behind, a cycle
    const left = new Map(items.map((x) => [x.issue, new Set(x.after)]));
    for (let moved = true; moved && left.size;) { moved = false; for (const [k, need] of [...left]) if (![...need].some((a) => left.has(a))) { left.delete(k); moved = true; } }
    if (left.size) why.push(`prerequisite cycle among ${[...left.keys()].map((x) => `#${x}`).join(', ')}`);
  }
  return why;
}
export const mapDigest = (items) => sha(JSON.stringify([...items].sort((a, b) => a.issue - b.issue).map((x) => [x.issue, x.digest, [...x.after].sort((a, b) => a - b)])));
export const mappingOf = (parent, items) => ({ version: 1, parent: Number(parent), count: items.length, items: items.map((x) => ({ issue: x.issue, digest: x.digest, after: [...x.after] })), digest: mapDigest(items) });

// ---- live facts. facts: {sub: [{number,title,state}] (the Parent's native sub-issues), children: {[n]: {number,title,state,state_reason,body}|null}, unreadable?: string[]}
// Every check below is a pure function of facts, so a stale, partial or unreadable read can only refuse.
// Each finding is {why, unreadable}: `unreadable` means the fact could not be read (a retryable unknown), anything else means the live fact was read and differs or is unfit (stale).
export function liveFindings({ parent, items, facts, requireOpen = false, only = null }) {
  const out = [], add = (why, unreadable = false) => out.push({ why, unreadable }), sub = Array.isArray(facts?.sub) ? facts.sub : null, nums = new Set((sub || []).map((s) => Number(s.number)));
  if (!sub) add(`the native sub-issues of #${parent} could not be read (unknown is not passing)`, true);
  for (const x of items) {
    if (only && !only.includes(x.issue)) continue;
    const c = facts?.children?.[x.issue];
    if (!c) { add(`#${x.issue}: could not be read (unknown is not passing)`, true); continue; }
    if (sub && !nums.has(x.issue)) add(`#${x.issue} is not a native sub-issue of #${parent}`);
    if (!CHILD_TITLE.test(c.title || '')) add(`#${x.issue} is not an Engineering Child (its title must begin "[Engineering Child"); record-only Children are never executable`);
    if (requireOpen && c.state !== 'open') add(`#${x.issue} is ${c.state}, not an open assignment`);
    if (c.state === 'closed' && c.state_reason && c.state_reason !== 'completed') add(`#${x.issue} was closed as ${c.state_reason}, not completed`);
    const d = assignmentDigest(c.body);
    if (!d.ok) add(`#${x.issue}: ${d.why}`);
    else if (d.digest !== x.digest) add(`#${x.issue}: the assignment changed after it was reviewed (reviewed ${x.digest.slice(0, 12)}, now ${d.digest.slice(0, 12)}); it is re-presented, not carried`);
  }
  // count drift (whole-Parent, never narrowed by `only`): an open Engineering Child that is a native sub-issue but is not in the reviewed set
  if (sub) for (const s of sub) if (s.state === 'open' && CHILD_TITLE.test(s.title || '') && !items.some((x) => x.issue === Number(s.number))) add(`#${s.number} is an open Engineering Child of #${parent} that the reviewed plan does not list (count drift)`);
  return out;
}
export const liveReasons = (a) => liveFindings(a).map((f) => f.why);

// Presentation: the plan text, its recorded scope count and the live facts -> {state, ok, reasons, mapping}. state 'none' = the plan maps nothing (unchanged behavior).
export function checkMapping({ parent, planText, scopeCount, facts }) {
  const f = parseChildField(planText);
  if (f.state === 'none') return { state: 'none', ok: true, reasons: [], mapping: null };
  if (f.state === 'invalid') return { state: 'invalid', ok: false, reasons: [f.why], mapping: null };
  const reasons = [...structureReasons(f.items, parent)];
  if (scopeCount == null) reasons.push('the plan states no closed "Expected implementation PRs" count, so the Child count cannot be compared with it');
  else if (scopeCount !== f.count) reasons.push(`the plan expects ${scopeCount} implementation PR(s) but maps ${f.count} Child assignment(s); each Child owns exactly one implementation PR`);
  reasons.push(...liveReasons({ parent, items: f.items, facts, requireOpen: true }));
  return { state: 'valid', ok: !reasons.length, reasons, mapping: reasons.length ? null : mappingOf(parent, f.items) };
}
// The Children a decision about `child` depends on: itself and, transitively, its prerequisites. A change to an unrelated sibling never touches this set.
export function dependsOn(items, child) {
  const by = new Map(items.map((x) => [x.issue, x])), seen = new Set(), walk = (n) => { if (seen.has(n) || !by.has(n)) return; seen.add(n); by.get(n).after.forEach(walk); };
  walk(Number(child)); return [...seen];
}
// Anything after presentation: does the RECORDED mapping still hold in live state? Same reasons, same facts; `only` limits it to the Children a decision depends on.
export function recheckMapping({ recorded, facts, only = null }) {
  if (!recorded || !Array.isArray(recorded.items) || !recorded.items.length) { const r = ['the checkpoint record carries no verified Child mapping (an older record lacking proof is reconciled by re-presenting the plan; no approval is inferred)']; return { ok: false, reasons: r, stale: r, unreadable: [] }; }
  const stale = [...structureReasons(recorded.items, recorded.parent)];
  if (recorded.digest !== mapDigest(recorded.items)) stale.push('the recorded mapping does not match its own digest');
  if (recorded.count !== recorded.items.length) stale.push('the recorded Child count does not match the recorded Children');
  const found = liveFindings({ parent: recorded.parent, items: recorded.items, facts, requireOpen: false, only });
  stale.push(...found.filter((f) => !f.unreadable).map((f) => f.why));
  const unreadable = found.filter((f) => f.unreadable).map((f) => f.why);
  return { ok: !stale.length && !unreadable.length, reasons: [...stale, ...unreadable], stale, unreadable };
}

// ---- dependency state. done: Set of Child numbers whose result is verified (closed as completed, with a merged implementing PR).
export function childStates(items, done) {
  const d = done instanceof Set ? done : new Set(done || []);
  return items.map((x) => ({ issue: x.issue, done: d.has(x.issue), waiting: x.after.filter((a) => !d.has(a)), ready: !d.has(x.issue) && x.after.every((a) => d.has(a)) }));
}
export const eligibleChildren = (items, done) => childStates(items, done).filter((s) => s.ready).map((s) => s.issue);

// A PR is the implementing PR of exactly one mapped Child when its implementing references name that Child and nothing else.
export function prChild({ body, items }) {
  const refs = issueRefs(body), mapped = new Set(items.map((x) => x.issue)), hit = refs.filter((r) => mapped.has(r));
  if (!hit.length) return { child: null, mapped: false, reasons: [] };
  if (refs.length > 1) return { child: null, mapped: true, reasons: [`the PR implements more than one Issue (${refs.map((r) => `#${r}`).join(', ')}); a mapped Child PR implements exactly its own Child`] };
  return { child: hit[0], mapped: true, reasons: [] };
}

// ---- live readers over an injected reader io = {get(path), list(path), records(issue)}: paths are repository-relative (`issues/5`).
const attempt = (fn) => { try { return fn(); } catch { return null; } };
export function readFacts(io, parent, numbers) {
  const sub = attempt(() => io.list(`issues/${parent}/sub_issues`)), children = {};
  for (const n of numbers) children[n] = attempt(() => { const i = io.get(`issues/${n}`); return i && !i.pull_request ? { number: i.number, title: i.title, state: i.state, state_reason: i.state_reason ?? null, body: i.body ?? '' } : null; });
  return { sub: sub ? sub.map((s) => ({ number: s.number, title: s.title, state: s.state })) : null, children };
}
// Verified result of one Child (Issue #364). A merged PR is the Child's result only when ALL hold, read now: it was merged INTO the intended base, from this repository, it implements exactly
// that Child (no other Issue), it carries a recorded independent approval at its exact final head, and no blocking finding is open at that head. A merged PR that is off-base, unreviewed,
// reviewed only at another head, or shared with another Issue is not the result, whatever state the Child is in. `prs` are closed-PR rows (REST shape) each with `comments` (PR comments) attached.
export function verifiedResult({ child, prs, base }) {
  const n = Number(child), reasons = [];
  if (!base) return { verified: false, pr: null, reasons: ['the intended base branch could not be read (unknown is not passing)'] };
  for (const p of prs || []) {
    if (!p?.merged_at) continue;
    const refs = issueRefs(p.body);
    if (!refs.includes(n)) continue;
    const why = [];
    if (p.base?.ref !== base) why.push(`merged into ${p.base?.ref ?? 'an unknown base'}, not the intended base ${base}`);
    if (p.base?.repo?.full_name && p.head?.repo?.full_name && p.base.repo.full_name.toLowerCase() !== p.head.repo.full_name.toLowerCase()) why.push('merged from a different repository');
    if (!p.merge_commit_sha) why.push('records no merge commit');
    if (refs.length > 1) why.push(`implements more than one Issue (${refs.map((r) => `#${r}`).join(', ')})`);
    const head = String(p.head?.sha || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(head)) why.push('its final head is unreadable');
    else {
      const rs = reviewState(head, authorIds(p.body), Array.isArray(p.comments) ? p.comments : []);
      if (!Array.isArray(p.comments)) why.push('its review records could not be read');
      else if (!rs.approvals.length) why.push(`no independent approval is recorded at its final head ${head.slice(0, 8)}${rs.stale ? ` (${rs.stale} marker(s) name another head)` : ''}`);
      else if (rs.openFindings.length) why.push('a blocking finding is open at its final head');
    }
    if (!why.length) return { verified: true, pr: p.number, head, merge: p.merge_commit_sha, reasons: [] };
    reasons.push(`PR #${p.number}: ${why.join('; ')}`);
  }
  if (!reasons.length) reasons.push(`no merged PR implements #${n}`);
  return { verified: false, pr: null, reasons };
}
// Verified completion of Children: closed as completed AND a verified merged result (verifiedResult). The #260 close-only guard needs an independent approving review at the merged head
// for that closure; this re-reads it so a merged PR that is off-base, unreviewed or changed after review cannot satisfy a dependent.
export function readDone(io, items) {
  const done = new Set(), want = items.filter((x) => attempt(() => io.get(`issues/${x.issue}`))?.state_reason === 'completed').map((x) => x.issue);
  if (!want.length) return done;
  const base = attempt(() => (io.base ? io.base() : null)), merged = attempt(() => io.list('pulls?state=closed')) || [];
  const rows = new Map();
  for (const n of want) {
    const cands = merged.filter((p) => p.merged_at && issueRefs(p.body).includes(n));
    for (const p of cands) if (!rows.has(p.number)) rows.set(p.number, { ...p, comments: attempt(() => io.list(`issues/${p.number}/comments`)) ?? undefined });
    if (verifiedResult({ child: n, prs: cands.map((p) => rows.get(p.number)), base }).verified) done.add(n);
  }
  return done;
}

// Is Child `child` covered by its Parent's released Checkpoint 1, right now? The one decision session entry, PR discovery and landing share.
// {applies, ok, reasons, parent, plan, mapping, waiting}. `applies:false` = the Issue has no native Parent (nothing here); a Child with its own live lifecycle never inherits.
export function parentAuthority({ child, io, requireOpen = true }) {
  const out = (o) => ({ applies: true, ok: false, reasons: [], parent: null, plan: null, mapping: null, waiting: [], ...o });
  const own = attempt(() => cpState(io.records(child), 1));
  if (own && own.state !== 'none') return out({ applies: false, own: own.state, reasons: [`#${child} has its own Checkpoint 1 (${own.state}); that lifecycle is retained and nothing is inherited`] });
  const par = attempt(() => io.get(`issues/${child}/parent`));
  if (!par || !Number.isInteger(par.number)) return { applies: false, ok: false, reasons: [], parent: null, plan: null, mapping: null, waiting: [] };
  const parent = par.number, pcp = attempt(() => cpState(io.records(parent), 1));
  if (!pcp) return out({ parent, reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out({ parent, reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released; a Child inherits only a released Parent plan`] });
  const pi = attempt(() => io.get(`issues/${parent}`)), plan = pi ? parsePlan(pi.body) : null;
  if (!plan?.ok || plan.hash !== pcp.rec.plan) return out({ parent, reasons: [`Parent #${parent}: the plan changed after its release (released ${String(pcp.rec.plan).slice(0, 12)}, now ${plan?.ok ? plan.hash : 'unreadable or invalid'})`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.some((x) => x.issue === Number(child))) return out({ parent, plan: plan.hash, reasons: [`Parent #${parent}'s released plan does not map #${child}${mapping ? '' : ' (the release carries no verified mapping)'}; there is no delegated Child scope`] });
  const facts = readFacts(io, parent, mapping.items.map((x) => x.issue)), live = recheckMapping({ recorded: mapping, facts, only: dependsOn(mapping.items, child) });
  const reasons = [...live.reasons];
  const target = facts.children[Number(child)];
  if (requireOpen && target && target.state !== 'open') reasons.push(`#${child} is ${target.state}, not an open assignment`);
  const done = readDone(io, mapping.items), st = childStates(mapping.items, done).find((s) => s.issue === Number(child));
  if (st?.waiting.length) reasons.push(`#${child} waits on verified results of ${st.waiting.map((x) => `#${x}`).join(', ')} (a prerequisite counts only when it is closed as completed with a merged implementing PR)`);
  return out({ ok: !reasons.length, parent, plan: plan.hash, mapping, reasons, waiting: st?.waiting ?? [] });
}

// Is Parent `parent`'s released mapped plan still exactly what the founder saw, right now? (Issue #364: what a coordinator reserves a Child under.) Same reads and reasons as the Child side.
// {ok, reasons, parent, plan, mapping, facts, done}. A Parent whose release carries no mapping is a legacy single-integration Parent: ok=false, legacy=true (never an error, never a slot).
export function parentReleaseAuthority({ parent, io }) {
  const out = (o) => ({ ok: false, legacy: false, reasons: [], parent: Number(parent), plan: null, mapping: null, facts: null, done: new Set(), ...o });
  const pcp = attempt(() => cpState(io.records(parent), 1));
  if (!pcp) return out({ reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out({ reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released`] });
  const pi = attempt(() => io.get(`issues/${parent}`)), plan = pi ? parsePlan(pi.body) : null;
  if (!plan?.ok || plan.hash !== pcp.rec.plan) return out({ reasons: [`Parent #${parent}: the plan changed after its release (released ${String(pcp.rec.plan).slice(0, 12)}, now ${plan?.ok ? plan.hash : 'unreadable or invalid'})`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.length) return out({ legacy: true, plan: plan.hash, reasons: [`Parent #${parent}'s release carries no verified Child mapping: the legacy single-integration route applies and no Child slot exists`] });
  if (Number(mapping.parent) !== Number(parent)) return out({ plan: plan.hash, reasons: [`the recorded mapping belongs to Parent #${mapping.parent}, not #${parent}`] });
  const facts = readFacts(io, parent, mapping.items.map((x) => x.issue)), live = recheckMapping({ recorded: mapping, facts });
  return out({ ok: live.ok, reasons: live.reasons, plan: plan.hash, mapping, facts, done: readDone(io, mapping.items) });
}

// The live authority behind ONE Child of a released mapped Parent (Issue #364, correcting the whole-mapping read): only this Child and its prerequisites decide, so an unrelated sibling that
// changed or cannot be read never holds it, while a changed Parent plan, count drift and any change to this Child or a prerequisite still do. Three states, and unknown is never a pass or a loss:
//   current    every fact was read and matches the released plan and mapping; `plan` and `digest` (this Child's live assignment) are what a result is compared with
//   stale      a fact was read and differs or is unfit (plan edited, checkpoint not released, Child unmapped, assignment or prerequisite changed or closed unfit, count drift): reject, never carry
//   unreadable no definite change was found but a needed fact could not be read: retry later; record nothing and reject nothing
// {state, ok, legacy, reasons, parent, child, plan, digest, mapping, facts, done}
export function childAuthority({ parent, child, io }) {
  const C = Number(child), out = (state, o = {}) => ({ state, ok: state === 'current', legacy: false, reasons: [], parent: Number(parent), child: C, plan: null, digest: null, mapping: null, facts: null, done: new Set(), ...o });
  const pcp = attempt(() => cpState(io.records(parent), 1));
  if (!pcp) return out('unreadable', { reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out('stale', { reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released`] });
  const pi = attempt(() => io.get(`issues/${parent}`));
  if (!pi) return out('unreadable', { reasons: [`the plan of Parent #${parent} could not be read (unknown is not passing)`] });
  const plan = parsePlan(pi.body);
  if (!plan?.ok || plan.hash !== pcp.rec.plan) return out('stale', { reasons: [`Parent #${parent}: the plan changed after its release (released ${String(pcp.rec.plan).slice(0, 12)}, now ${plan?.ok ? plan.hash : 'unreadable or invalid'})`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.length) return out('stale', { legacy: true, plan: plan.hash, reasons: [`Parent #${parent}'s release carries no verified Child mapping: the legacy single-integration route applies and no Child slot exists`] });
  if (Number(mapping.parent) !== Number(parent)) return out('stale', { plan: plan.hash, reasons: [`the recorded mapping belongs to Parent #${mapping.parent}, not #${parent}`] });
  if (!mapping.items.some((x) => x.issue === C)) return out('stale', { plan: plan.hash, mapping, reasons: [`#${C} is not mapped by Parent #${parent}'s released plan; there is no delegated Child scope`] });
  const dep = dependsOn(mapping.items, C), facts = readFacts(io, parent, dep), live = recheckMapping({ recorded: mapping, facts, only: dep });
  const own = facts.children[C], d = own ? assignmentDigest(own.body) : null;
  const done = readDone(io, mapping.items.filter((x) => dep.includes(x.issue)));
  const state = live.stale.length ? 'stale' : live.unreadable.length ? 'unreadable' : 'current';
  return out(state, { reasons: live.reasons, plan: plan.hash, digest: d?.ok ? d.digest : null, mapping, facts, done });
}
