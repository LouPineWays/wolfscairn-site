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
// Nested work (Issue #506) stays under that ONE release. The plan lists every executable leaf in `**Child assignments.**` (the count stays one PR per line) and every
// intermediate outcome in a second closed field, each with its own assignment digest; `in #B` states where each sits:
//   **Child assignments.** Two.
//   - #7 `<sha256>` in #3
//   - #9 `<sha256>` after #3
//   **Branch assignments.**
//   - #3 `<sha256>`
// A mapped item then carries `path: [{issue, digest}]` (root side first) and the `after` of every branch above it. `after #B` means the whole branch outcome. Nothing is
// read from descent: a descendant the released plan does not list by number and digest has no scope. A plan with no `in` behaves exactly as before.
//
// Nothing here grants authority: a mapping only makes a Parent release apply to exactly the work the founder saw, and only while that work is unchanged.
import { createHash } from 'node:crypto';
import { issueRefs, cpState, parsePlan, planHash, readScopeParagraph } from './checkpoint.mjs';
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
const BRANCH_LABEL = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)[ \t]*branch assignments?[ \t]*[.:]?[ \t]*(?:\*\*|__)[ \t]*[.:]?[ \t]*(.*)$/i;
const ITEM = /^[ \t]*[-*+][ \t]+#(\d+)[ \t]+(?:v\d+[ \t]+)?`?(?:sha256:)?([0-9a-f]{64})`?(?:[ \t]+in[ \t]+#(\d+))?(?:[ \t]+after[ \t]+(#\d+(?:[ \t]*(?:,|and|, and)[ \t]*#\d+)*))?[ \t]*\.?[ \t]*$/i;
// One labelled list: {state: 'none'|'valid'|'invalid', items:[{issue, digest, up, after}], count, line, why}
function parseList(lines, label, name) {
  const none = { state: 'none', items: [], count: null, line: null, why: null }, bad = (why, line = null) => ({ state: 'invalid', items: [], count: null, line, why });
  const at = lines.map((l, i) => (label.test(l) ? i : -1)).filter((i) => i >= 0);
  if (!at.length) return none;
  if (at.length > 1) return bad(`the "${name}s" field appears ${at.length} times; exactly one is allowed`);
  const first = at[0], tail = label.exec(lines[first])[1].replace(/(?:\*\*|__|\*|_)/g, '').replace(/[.\s]+$/, '').trim();
  let stated = null;
  if (tail) {
    const w = tail.toLowerCase(); stated = COUNTS[w] ?? (/^\d{1,3}$/.test(w) ? Number(w) : null);
    if (stated === null) return bad(`the text after the "${name}s" label must be only the Child count (for example "Three."), not "${tail.slice(0, 60)}"`, lines[first].trim().slice(0, 160));
  }
  const items = [];
  let i = first + 1;
  while (i < lines.length && !lines[i].trim()) i++; // a blank line between the label and its list
  for (; i < lines.length && lines[i].trim(); i++) {
    const m = ITEM.exec(lines[i]);
    if (!m) return bad(`"${lines[i].trim().slice(0, 100)}" is not a ${name} line (\`- #N <64-hex assignment digest> [in #B] [after #A, #B]\`)`, lines[i].trim().slice(0, 160));
    items.push({ issue: Number(m[1]), digest: m[2].toLowerCase(), up: m[3] ? Number(m[3]) : null, after: m[4] ? [...m[4].matchAll(/#(\d+)/g)].map((x) => Number(x[1])) : [] });
  }
  if (!items.length) return bad(`the "${name}s" field lists no Child`);
  if (stated !== null && stated !== items.length) return bad(`the field states ${stated} ${name}(s) but lists ${items.length}`, lines[first].trim().slice(0, 160));
  return { state: 'valid', items, count: items.length, line: lines[first].trim().slice(0, 160), why: null };
}
// Leaves with their resolved branch path and inherited prerequisites. Refuses a place it cannot resolve; never interprets.
export function parseChildField(planText) {
  const lines = String(planText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const f = parseList(lines, LABEL, 'Child assignment'), b = parseList(lines, BRANCH_LABEL, 'Branch assignment');
  const bad = (why) => ({ state: 'invalid', items: [], count: null, line: null, why });
  if (f.state === 'invalid') return f;
  if (b.state === 'invalid') return b;
  if (f.state === 'none') return b.state === 'none' ? f : bad('"Branch assignments" is listed without any "Child assignments"');
  const by = new Map(b.items.map((x) => [x.issue, x])), used = new Set(), items = [];
  if (by.size !== b.items.length) return bad('a branch is listed more than once');
  for (const x of f.items) {
    if (by.has(x.issue)) return bad(`#${x.issue} is listed both as an executable Child and as a branch`);
    const path = [], after = [...x.after];
    for (let up = x.up; up !== null; up = by.get(up).up) {
      const br = by.get(up);
      if (!br) return bad(`#${x.issue} sits "in #${up}", which "Branch assignments" does not list`);
      if (path.some((p) => p.issue === up)) return bad(`the branches above #${x.issue} form a cycle`);
      used.add(up); path.unshift({ issue: br.issue, digest: br.digest }); after.push(...br.after);
    }
    items.push({ issue: x.issue, digest: x.digest, after: path.length ? [...new Set(after)] : after, ...(path.length ? { path } : {}) });
  }
  const empty = b.items.filter((x) => !used.has(x.issue));
  if (empty.length) return bad(`branch ${empty.map((x) => `#${x.issue}`).join(', ')} holds no executable Child (no component-only or empty outcomes)`);
  return { ...f, items };
}
// Branch helpers over mapped items. A branch exists only as an entry on some leaf's path.
export const pathIds = (x) => (x.path || []).map((p) => p.issue);
export const branchIds = (items) => new Set(items.flatMap(pathIds));
export const leavesIn = (items, b) => items.filter((x) => pathIds(x).includes(b)).map((x) => x.issue);
// A branch and every branch below it.
export const branchesAt = (items, b) => [...new Set([b, ...items.flatMap((x) => { const ids = pathIds(x), at = ids.indexOf(b); return at < 0 ? [] : ids.slice(at + 1); })])];
// The immediate members of one node of a mapping (`n` = the root or a branch): direct leaves and next-level branches, each with its reviewed digest.
export function membersOf(items, parent, n) {
  const out = new Map();
  for (const x of items) {
    const chain = [Number(parent), ...pathIds(x), x.issue], at = chain.indexOf(Number(n));
    if (at < 0 || at === chain.length - 1) continue;
    const c = chain[at + 1], leaf = at + 1 === chain.length - 1;
    out.set(c, leaf ? { issue: c, digest: x.digest, after: [...x.after] } : { issue: c, digest: x.path[at].digest, after: [] });
  }
  return [...out.values()];
}

// ---- structure: unique repository-local ids, edges inside the set, no cycles.
export function structureReasons(items, parent = null) {
  const why = [], ids = items.map((x) => x.issue), set = new Set(ids), branches = branchIds(items), places = new Map();
  if (set.size !== ids.length) why.push(`Child id(s) listed more than once: ${[...new Set(ids.filter((x, k) => ids.indexOf(x) !== k))].map((x) => `#${x}`).join(', ')}`);
  if (parent !== null && (set.has(Number(parent)) || branches.has(Number(parent)))) why.push(`the Parent #${parent} cannot be its own Child`);
  for (const x of items) {
    if (!SHA.test(String(x.digest))) why.push(`#${x.issue}: the assignment digest is not 64 hex characters`);
    for (const [k, p] of (x.path || []).entries()) { // one Issue, one place, one reviewed revision
      if (!SHA.test(String(p.digest))) why.push(`#${p.issue}: the assignment digest is not 64 hex characters`);
      const place = JSON.stringify([p.digest, pathIds(x).slice(0, k)]);
      if (set.has(p.issue)) why.push(`#${p.issue} is listed both as an executable Child and as a branch`);
      if (places.has(p.issue) && places.get(p.issue) !== place) why.push(`branch #${p.issue} is placed or pinned two different ways`);
      places.set(p.issue, place);
    }
    for (const a of x.after) { if (a === x.issue) why.push(`#${x.issue} lists itself as a prerequisite`); else if (!set.has(a) && !branches.has(a)) why.push(`#${x.issue} names prerequisite #${a}, which is not a mapped Child`); }
  }
  if (!why.length) { // Kahn: whatever cannot be ordered is on, or behind, a cycle. A branch prerequisite stands for every leaf under it.
    const left = new Map(items.map((x) => [x.issue, new Set(x.after.flatMap((a) => (set.has(a) ? [a] : leavesIn(items, a))))]));
    for (let moved = true; moved && left.size;) { moved = false; for (const [k, need] of [...left]) if (![...need].some((a) => left.has(a))) { left.delete(k); moved = true; } }
    if (left.size) why.push(`prerequisite cycle among ${[...left.keys()].map((x) => `#${x}`).join(', ')}`);
  }
  return why;
}
const rows = (items) => [...items].sort((a, b) => a.issue - b.issue).map((x) => [x.issue, x.digest, [...x.after].sort((a, b) => a - b), ...(x.path?.length ? [x.path.map((p) => [p.issue, p.digest])] : [])]);
export const mapDigest = (items) => sha(JSON.stringify(rows(items)));
// `declarations: true` (Issue #514) = every item's reviewed `Replaces result of` was read at presentation, so a `replaces` list (or none) is the released answer.
export const mappingOf = (parent, items, terms = null) => ({ version: 1, parent: Number(parent), count: items.length, items: items.map((x) => ({ issue: x.issue, digest: x.digest, after: [...x.after], ...(x.path?.length ? { path: x.path.map((p) => ({ ...p })) } : {}), ...(x.replaces?.length ? { replaces: [...x.replaces] } : {}) })), digest: mapDigest(items), ...(terms ? { terms } : {}), ...(items.every((x) => Array.isArray(x.replaces)) ? { declarations: true } : {}) });

// ---- amendments (Issue #506, #485 section 4). A nested release also records the digest of the plan's SHARED TERMS: the plan without the two assignment lists and the closed
// PR-count field. An amendment that leaves those terms unchanged carries the earlier release to every leaf whose own line, branch path and prerequisites read exactly as
// released; it covers nothing it adds or changes. Any other edit of the plan holds everything, as before. Flat mappings record no terms and are unchanged.
export function planTerms(planText) {
  const lines = String(planText ?? '').replace(/\r\n?/g, '\n').split('\n'), drop = new Set();
  lines.forEach((l, at) => {
    if (!LABEL.test(l) && !BRANCH_LABEL.test(l)) return;
    drop.add(at);
    let i = at + 1;
    while (i < lines.length && !lines[i].trim()) i++;
    for (; i < lines.length && ITEM.test(lines[i]); i++) drop.add(i);
  });
  let text = lines.filter((_, i) => !drop.has(i)).join('\n');
  const scope = readScopeParagraph(planText); // only an exact closed field is set aside; anything else stays part of the terms
  if (scope.count != null) { // the one paragraph (or heading and count paragraph) that IS the field, and nothing that merely reads like part of it
    const paras = text.split(/\n[ \t]*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const at = paras.findIndex((p, i) => p === scope.line || `${p} ${paras[i + 1]}` === scope.line);
    if (at >= 0) paras.splice(at, paras[at] === scope.line ? 1 : 2);
    text = paras.join('\n\n');
  }
  return planHash(text);
}
// The release that governs a root right now: its newest Checkpoint 1 record when released; while an amendment of a nested plan is awaiting, the release before it.
export function rootRelease(records) {
  const cp = cpState(records, 1);
  if (cp.state !== 'awaiting') return cp;
  const prior = [...(records || [])].reverse().find((r) => r && r.type === 'checkpoint' && r.n === 1 && r.state === 'released');
  return prior?.mapping?.terms ? { state: 'released', rec: prior, amending: true } : cp;
}
// What the released record `rec` still covers under the plan as it reads now. {ok, reasons, amended, covered:Set, held:[{issue, why}], added:[issue]}
export function coverage(rec, plan) {
  const items = rec?.mapping?.items ?? [], all = new Set(items.map((x) => x.issue));
  const no = (why) => ({ ok: false, reasons: [why], amended: true, covered: new Set(), held: [...all].map((issue) => ({ issue, why })), added: [] });
  if (plan?.ok && plan.hash === rec?.plan) return { ok: true, reasons: [], amended: false, covered: all, held: [], added: [] };
  const changed = `the plan changed after its release (released ${String(rec?.plan).slice(0, 12)}, now ${plan?.ok ? plan.hash : 'unreadable or invalid'})`;
  if (!plan?.ok || !rec?.mapping?.terms) return no(changed);
  if (planTerms(plan.text) !== rec.mapping.terms) return no(`${changed}: its shared terms differ, not only its assignment lines, so no released leaf is carried`);
  const live = parseChildField(plan.text);
  if (live.state !== 'valid') return no(`${changed}: the amended assignment lines do not parse (${live.why || 'no list'})`);
  const bad = structureReasons(live.items, rec.mapping.parent);
  if (bad.length) return no(`${changed}: the amended assignment lines are inconsistent (${bad[0]})`);
  const row = (x) => JSON.stringify(rows([x])[0]), was = new Map(items.map((x) => [x.issue, row(x)])), now = new Map(live.items.map((x) => [x.issue, row(x)]));
  const same = new Set([...now.keys()].filter((n) => was.get(n) === now.get(n)));
  const covered = new Set(), held = [];
  for (const n of all) {
    // a leaf is affected by its own line and by every prerequisite it has under the AMENDED plan (a leaf added under an awaited branch holds those waiting on the branch)
    const hit = !now.has(n) ? [n] : dependsOn(live.items, n).filter((d) => !same.has(d));
    if (hit.length) held.push({ issue: n, why: `the awaiting or changed plan alters ${hit.map((d) => `#${d}`).join(', ')}, which #${n} is or depends on; it is held until that revision is released (was ${String(rec.plan).slice(0, 12)}, now ${plan.hash})` });
    else covered.add(n);
  }
  return { ok: true, reasons: [], amended: true, covered, held, added: [...now.keys()].filter((n) => !was.has(n)) };
}
// What one leaf is bound to under a nested release: the shared terms plus its own and its prerequisites' released lines. null for a flat mapping (the plan hash binds it, unchanged).
export function leafBinding(mapping, child) {
  if (!mapping?.terms) return null;
  const dep = new Set(dependsOn(mapping.items, child));
  return sha(JSON.stringify([mapping.terms, rows(mapping.items.filter((x) => dep.has(x.issue)))]));
}

// ---- live facts. facts: {sub: [{number,title,state}] (the Parent's native sub-issues), children: {[n]: {number,title,state,state_reason,body}|null}, unreadable?: string[]}
// Every check below is a pure function of facts, so a stale, partial or unreadable read can only refuse.
// Each finding is {why, unreadable}: `unreadable` means the fact could not be read (a retryable unknown), anything else means the live fact was read and differs or is unfit (stale).
// `local` (a released NESTED mapping only): a discovery holds only work that depends on the completeness of the outcome it was found under. `settled`: verified-complete
// leaves and branches carried unchanged from an earlier release, which an amendment may list although they are closed.
export function liveFindings({ parent, items, facts, requireOpen = false, only = null, local = false, settled = new Set() }) {
  const out = [], seen = new Set(), add = (why, unreadable = false) => { if (!seen.has(why)) { seen.add(why); out.push({ why, unreadable }); } };
  const sub = Array.isArray(facts?.sub) ? facts.sub : null, branches = branchIds(items), nested = branches.size > 0;
  const listed = new Set([...items.map((x) => x.issue), ...branches]);
  const subOf = (n) => (n === Number(parent) ? sub : Array.isArray(facts?.subs?.[n]) ? facts.subs[n] : null);
  // count drift under one node: an open Engineering Child that is a native sub-issue but is not in the reviewed set
  const drift = (n) => { for (const s of subOf(n) || []) if (s.state === 'open' && CHILD_TITLE.test(s.title || '') && !listed.has(Number(s.number))) add(`#${s.number} is an open Engineering Child of #${n} that the reviewed plan does not list (count drift)`); };
  const check = (issue, digest, up) => {
    const c = facts?.children?.[issue], links = subOf(up);
    if (!c) { add(`#${issue}: could not be read (unknown is not passing)`, true); return; }
    if (!links) add(`the native sub-issues of #${up} could not be read (unknown is not passing)`, true);
    else if (!links.some((s) => Number(s.number) === issue)) add(`#${issue} is not a native sub-issue of #${up}`);
    if (nested && c.up != null && c.up !== up) add(`#${issue} is not a native sub-issue of #${up} (it reports #${c.up})`);
    if (!CHILD_TITLE.test(c.title || '')) add(`#${issue} is not an Engineering Child (its title must begin "[Engineering Child"); record-only Children are never executable`);
    if (requireOpen && c.state !== 'open' && !settled.has(issue)) add(`#${issue} is ${c.state}, not an open assignment`);
    if (c.state === 'closed' && c.state_reason && c.state_reason !== 'completed') add(`#${issue} was closed as ${c.state_reason}, not completed`);
    const d = assignmentDigest(c.body);
    if (!d.ok) add(`#${issue}: ${d.why}`);
    else if (d.digest !== digest) add(`#${issue}: the assignment changed after it was reviewed (reviewed ${digest.slice(0, 12)}, now ${d.digest.slice(0, 12)}); it is re-presented, not carried`);
  };
  if (!sub) add(`the native sub-issues of #${parent} could not be read (unknown is not passing)`, true);
  for (const x of items) {
    if (only && !only.includes(x.issue)) continue;
    let up = Number(parent);
    // Unlocalized, branch drift holds that branch. Localized, it holds only leaves that wait on that branch's whole outcome.
    const waits = new Set(x.after);
    for (const p of x.path || []) { check(p.issue, p.digest, up); up = p.issue; if (!local) drift(up); }
    if (local) for (const b of waits) if (branches.has(b)) for (const inner of branchesAt(items, b)) drift(inner);
    check(x.issue, x.digest, up);
    if (nested) { // a discovery under a leaf holds that leaf only: it may no longer be one bounded slice
      if (!subOf(x.issue)) add(`the native sub-issues of #${x.issue} could not be read (unknown is not passing)`, true);
      else drift(x.issue);
    }
  }
  if (!local) drift(Number(parent)); // whole-Parent, never narrowed by `only`
  return out;
}
export const liveReasons = (a) => liveFindings(a).map((f) => f.why);

// Presentation: the plan text, its recorded scope count and the live facts -> {state, ok, reasons, mapping}. state 'none' = the plan maps nothing (unchanged behavior).
export function checkMapping({ parent, planText, scopeCount, facts, settled = new Set(), prior = [] }) {
  const f = parseChildField(planText);
  if (f.state === 'none') return { state: 'none', ok: true, reasons: [], mapping: null };
  if (f.state === 'invalid') return { state: 'invalid', ok: false, reasons: [f.why], mapping: null };
  const reasons = [...structureReasons(f.items, parent)];
  if (scopeCount == null) reasons.push('the plan states no closed "Expected implementation PRs" count, so the Child count cannot be compared with it');
  else if (scopeCount !== f.count) reasons.push(`the plan expects ${scopeCount} implementation PR(s) but maps ${f.count} Child assignment(s); each Child owns exactly one implementation PR`);
  reasons.push(...liveReasons({ parent, items: f.items, facts, requireOpen: true, settled }));
  if (!reasons.length) reasons.push(...nestedReasons(parent, f.items, facts, prior));
  if (!reasons.length) reasons.push(...replacementReasons(f.items, facts, settled));
  const declared = () => f.items.map((x) => ({ ...x, replaces: replacesField(facts.children[x.issue]?.body).ids }));
  return { state: 'valid', ok: !reasons.length, reasons, mapping: reasons.length ? null : mappingOf(parent, declared(), branchIds(f.items).size ? planTerms(planText) : null) };
}
// A closed one-line field of reviewed text. {present, ids|null}; ids null = present but not in the closed shape (refused, never interpreted). A line that looks like the field
// (bulleted, quoted, numbered, in a table, other emphasis, or bold mid-line outside a code span) counts as present, so it is refused and never silently dropped.
export function idField(text, label) {
  const words = label.split(' ').join('\\s+').replace('results', 'results?');
  const opens = new RegExp(`^(?:[\\s>*_~\\x60#|+-]|\\d+[.)]|\\[[ xX]?\\])*${words}\\b`, 'i'), bold = new RegExp(`(?:\\*\\*|__)\\s*${words}\\b`, 'i');
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').filter((l) => opens.test(l) || bold.test(l.replace(/`[^`]*`/g, '')));
  if (!lines.length) return { present: false, ids: [] };
  const m = lines.length === 1 && new RegExp(`^\\s*\\*\\*${label}\\.\\*\\*\\s*(#\\d+(?:\\s*,\\s*#\\d+)*)\\.?\\s*$`, 'i').exec(lines[0]);
  return { present: true, ids: m ? [...new Set([...m[1].matchAll(/\d+/g)].map((x) => Number(x[0])))].sort((a, b) => a - b) : null };
}
// Nested plans only, at presentation (the digests then pin the text): the plan's edges must carry every reviewed prerequisite, a branch's own Child list must agree
// with the plan, and a branch another leaf waits on must name the leaf that shows it works as a whole.
function nestedReasons(parent, items, facts, prior = []) {
  const released = new Map(prior.flatMap((x) => x.path || []).map((p) => [p.issue, p.digest])), pinned = new Map(items.flatMap((x) => x.path || []).map((p) => [p.issue, p.digest]));
  const branches = branchIds(items), why = [];
  if (!branches.size) return why;
  const block = (n) => assignmentBlock(facts.children[n]?.body).block?.replace(ASSIGNMENT_END, '') ?? '';
  const leafSet = (ids) => new Set(ids.flatMap((a) => (branches.has(a) ? leavesIn(items, a) : [a])));
  const before = (leaf, seen = new Set()) => { for (const d of leafSet(items.find((x) => x.issue === leaf).after)) if (!seen.has(d)) { seen.add(d); before(d, seen); } return seen; };
  for (const x of items) {
    const have = leafSet(x.after);
    for (const n of [...pathIds(x), x.issue]) {
      const f = idField(block(n), 'Needs results of');
      if (f.ids === null) why.push(`#${n}: "Needs results of" is not the closed form \`**Needs results of.** #N, #M\``);
      else for (const d of f.ids) if (!x.after.includes(d) && ![...leafSet([d])].every((l) => have.has(l))) why.push(`#${x.issue}: #${n} needs the result of #${d}, which the plan's \`after\` edges do not carry`);
    }
  }
  const awaited = new Set([...branches].filter((b) => items.some((x) => x.after.includes(b))).flatMap((b) => branchesAt(items, b)));
  for (const b of branches) {
    const named = parseChildField(block(b));
    const members = membersOf(items, parent, b), key = (l) => l.map((x) => `${x.issue}:${x.digest}`).sort().join();
    // An UNCHANGED released branch's own list may trail an amendment (editing that text would hold every leaf under it): it must still name only current members; the plan's lines bind.
    const extended = released.get(b) === pinned.get(b) && named.items.every((x) => members.some((m) => m.issue === x.issue));
    if (named.state === 'invalid') why.push(`#${b}: ${named.why}`);
    else if (named.state === 'valid' && !extended && key(named.items) !== key(members)) why.push(`#${b}: its own "Child assignments" list disagrees with the plan's Children of #${b}`);
    if (!awaited.has(b)) continue;
    const f = idField(block(b), 'Integration leaf'), leaves = leavesIn(items, b), leaf = f.ids?.length === 1 ? f.ids[0] : null;
    const uncovered = leaf === null ? [] : leaves.filter((l) => l !== leaf && !before(leaf).has(l));
    if (!leaves.includes(leaf) || uncovered.length) why.push(`#${b} is part of a whole-branch prerequisite but its reviewed text names no "Integration leaf" under it that comes after every other leaf, so the edge could never honestly be satisfied`);
  }
  return why;
}
// Issue #514: a listed assignment that says `**Replaces result of.** #N` corrects a closed result. #N is never a listed open assignment, and a listed leaf still to be
// delivered that waits on #N must wait on the replacement too, or `slot` would hand it the replaced result.
const replacesField = (body) => idField(assignmentBlock(body).block?.replace(ASSIGNMENT_END, '') ?? '', 'Replaces result of');
function replacementReasons(items, facts, settled) {
  const why = [], after = (x) => new Set(x.after.flatMap((a) => (branchIds(items).has(a) ? leavesIn(items, a) : [a])));
  for (const x of items) {
    const f = replacesField(facts.children[x.issue]?.body);
    if (f.ids === null) why.push(`#${x.issue}: "Replaces result of" is not the closed form \`**Replaces result of.** #N\``);
    for (const n of f.ids || []) {
      if (n === x.issue || items.some((y) => y.issue === n && !settled.has(n))) why.push(`#${x.issue} replaces the result of #${n}, which is listed as an open assignment; only a closed result is replaced`);
      for (const y of items) if (y !== x && !settled.has(y.issue) && !(f.ids || []).includes(y.issue) && after(y).has(n) && !after(y).has(x.issue)) why.push(`#${y.issue} waits on #${n}, whose result #${x.issue} replaces; it must also come \`after #${x.issue}\``);
    }
  }
  return why;
}
// The Children a decision about `child` depends on: itself and, transitively, its prerequisites. A change to an unrelated sibling never touches this set.
export function dependsOn(items, child) {
  const by = new Map(items.map((x) => [x.issue, x])), seen = new Set(), walk = (n) => { if (seen.has(n) || !by.has(n)) return; seen.add(n); by.get(n).after.forEach((a) => (by.has(a) ? walk(a) : leavesIn(items, a).forEach(walk))); };
  walk(Number(child)); return [...seen];
}
// Anything after presentation: does the RECORDED mapping still hold in live state? Same reasons, same facts; `only` limits it to the Children a decision depends on.
export function recheckMapping({ recorded, facts, only = null, released = false }) {
  if (!recorded || !Array.isArray(recorded.items) || !recorded.items.length) { const r = ['the checkpoint record carries no verified Child mapping (an older record lacking proof is reconciled by re-presenting the plan; no approval is inferred)']; return { ok: false, reasons: r, stale: r, unreadable: [] }; }
  const stale = [...structureReasons(recorded.items, recorded.parent)];
  if (recorded.digest !== mapDigest(recorded.items)) stale.push('the recorded mapping does not match its own digest');
  if (recorded.count !== recorded.items.length) stale.push('the recorded Child count does not match the recorded Children');
  const found = liveFindings({ parent: recorded.parent, items: recorded.items, facts, requireOpen: false, only, local: released && branchIds(recorded.items).size > 0 });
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
  const children = {}, subs = {};
  const links = (n) => { const l = attempt(() => io.list(`issues/${n}/sub_issues`)); return l ? l.map((s) => ({ number: s.number, title: s.title, state: s.state })) : null; };
  const read = (n) => {
    if (n in children) return;
    children[n] = attempt(() => { const i = io.get(`issues/${n}`); return i && !i.pull_request ? { number: i.number, title: i.title, state: i.state, state_reason: i.state_reason ?? null, body: i.body ?? '', up: Number(/\/issues\/(\d+)$/.exec(i.parent_issue_url || '')?.[1]) || null } : null; });
    subs[n] = links(n);
    // Issue #506: a nested Child's branches are reached through its native Parent links; the recorded path is then compared with what was read.
    const up = children[n]?.up;
    if (up && up !== Number(parent)) read(up);
  };
  const sub = links(parent);
  numbers.forEach(read);
  return { sub, subs, children };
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
  // A branch named in `after` is complete only when every mapped leaf under it is verified AND it and every branch below it are closed as completed (Issue #506).
  const closed = (b) => { const i = attempt(() => io.get(`issues/${b}`)); return i?.state === 'closed' && i.state_reason === 'completed'; };
  const branches = () => { for (const b of branchIds(items)) if (items.some((x) => x.after.includes(b)) && leavesIn(items, b).every((l) => done.has(l)) && branchesAt(items, b).every(closed)) done.add(b); return done; };
  if (!want.length) return done;
  const base = attempt(() => (io.base ? io.base() : null)), merged = attempt(() => io.list('pulls?state=closed')) || [];
  const rows = new Map();
  for (const n of want) {
    const cands = merged.filter((p) => p.merged_at && issueRefs(p.body).includes(n));
    for (const p of cands) if (!rows.has(p.number)) rows.set(p.number, { ...p, comments: attempt(() => io.list(`issues/${p.number}/comments`)) ?? undefined });
    if (verifiedResult({ child: n, prs: cands.map((p) => rows.get(p.number)), base }).verified) done.add(n);
  }
  return branches();
}

// Issue #514: replacement-result prerequisites, for ADVANCEMENT (`slot`, `enter`, Checkpoint 2 waves, `land`), not only the hierarchy view. A released leaf saying
// `**Replaces result of.** #N` means: what needs #N now needs the replacement, and a result merged before the replacement was delivered did not build on it, so it
// does not count either. Read over every release of this Parent, so finished leaves a later revision stops listing keep their place. No declaration = no change.
// Which leaf replaces which is taken from the released records, so only the leaf asked about, what it builds on and their replacements are read: an unreadable
// leaf elsewhere holds nothing. A leaf whose newest release recorded no declarations (an earlier runtime) still has to be read, and unread it holds.
const releases = (records, parent) => [...(records || [])].reverse().filter((r) => r?.type === 'checkpoint' && r.n === 1 && r.state === 'released' && Number(r.mapping?.parent) === Number(parent));
// {leaf: ids | null (not recorded)} from the newest release naming each leaf; `first` (the mapping being decided) outranks the records.
export function releasedReplacements(records, parent, first = null) {
  const out = new Map();
  for (const m of [...(first ? [first] : []), ...releases(records, parent).map((r) => r.mapping)]) for (const x of m.items || []) if (!out.has(x.issue)) out.set(x.issue, m.declarations ? x.replaces ?? [] : null);
  return out;
}
// Which declared replacements of one result still count. One closed as abandoned (not planned or duplicate) gives way to another; alone it keeps counting, so the
// consumers stay held until a successor is listed. An open one dropped from the plan is already held as count drift.
export function standingReplacers(ids, issueOf) {
  if (ids.length < 2) return ids;
  const live = ids.filter((n) => { const i = issueOf(n); return !(i.state === 'closed' && ['not_planned', 'duplicate'].includes(i.reason)); });
  return live.length ? live : ids;
}
// {waits: {[child]: [leaf or branch]}, uses: {[child]: [leaf]}, unreadable: [issue]}; a child absent from `waits` has no replacement to respect.
export function replacementStanding(io, mapping, only = null) {
  const out = { waits: {}, uses: {}, unreadable: [] }, P = Number(mapping.parent), want = mapping.items.filter((x) => (!only || only.includes(x.issue)));
  const records = attempt(() => io.records(P));
  // What could not be read holds the leaves it could matter to (every wanted leaf with a prerequisite), never one that builds on nothing.
  const holdAll = (lost, edged) => ({ ...out, unreadable: edged.length ? lost : [], waits: Object.fromEntries(edged.map((x) => [x.issue, lost])) });
  if (!records) return holdAll([P], want.filter((x) => x.after.length));
  const expand = (ids, under) => ids.flatMap((a) => { const l = leavesIn(under, a); return l.length ? l : [a]; });
  const known = new Map(); // leaf -> {item (newest naming it), under, edges (every release: a later revision may rewrite a finished leaf's line without what it was built on)}
  for (const items of [mapping.items, ...releases(records, P).map((r) => r.mapping.items || [])]) for (const x of items) {
    if (!known.has(x.issue)) known.set(x.issue, { item: x, under: items, edges: new Set() });
    expand(x.after, items).forEach((d) => known.get(x.issue).edges.add(d));
  }
  const issues = new Map(), issue = (n) => { if (!issues.has(n)) issues.set(n, attempt(() => io.get(`issues/${n}`))); return issues.get(n); };
  class Unread { constructor(n) { this.n = n; } }
  const need = (n) => { const i = issue(n); if (!i) throw new Unread(n); return i; };
  const text = (n) => { const x = known.get(n), i = need(n); return assignmentDigest(i.body).digest === x.item.digest ? assignmentBlock(i.body).block.replace(ASSIGNMENT_END, '') : ''; }; // reviewed text only
  const recorded = releasedReplacements(records, P, mapping), declared = new Map(), lost = [];
  for (const n of known.keys()) {
    let ids = recorded.get(n);
    if (!ids) { if (!issue(n)) { lost.push(n); continue; } ids = idField(text(n), 'Replaces result of').ids || []; }
    for (const d of ids) if (d !== n && known.has(d)) declared.set(d, [...(declared.get(d) || []), n]);
  }
  if (lost.length) return holdAll(lost, want.filter((x) => known.get(x.issue).edges.size));
  if (!declared.size) return out;
  const closed = (b) => { const i = need(b); return i.state === 'closed' && i.state_reason === 'completed'; };
  const stateOf = (n) => { const i = need(n); return { state: i.state, reason: i.state_reason }; };
  const replacers = (d) => (declared.has(d) && closed(d) ? standingReplacers(declared.get(d), stateOf) : []); // an open leaf is corrected on itself
  const end = (d) => { const seen = [d]; for (let r = replacers(d)[0]; r && !seen.includes(r); r = replacers(r)[0]) seen.push(r); return seen.at(-1); };
  const two = (d) => replacers(d).length > 1;
  const needs = (n) => idField(text(n), 'Needs results of').ids || [];
  const deps = (n) => { const x = known.get(n); return [...new Set([...x.edges, ...expand(needs(n), x.under)])].filter((d) => d !== n && known.has(d) && !(declared.get(d)?.includes(n) && closed(d))); };
  const after = (n, on, seen = new Set()) => deps(n).some((d) => d === on || (!seen.has(d) && seen.add(d) && after(d, on, seen))); // the replacement itself builds on `on`
  // Is anything `n` builds on, at any distance, replaced?
  const touched = (n, seen = new Set()) => deps(n).some((d) => replacers(d).length || (!seen.has(d) && seen.add(d) && touched(d, seen)));
  const base = attempt(() => io.base()), merged = attempt(() => io.list('pulls?state=closed'));
  const delivered = new Map();
  const delivery = (n) => {
    if (!delivered.has(n)) {
      if (!merged) throw new Unread(P);
      const rows = merged.filter((p) => p.merged_at && issueRefs(p.body).includes(n)).map((p) => ({ ...p, comments: attempt(() => io.list(`issues/${p.number}/comments`)) ?? undefined }));
      const r = verifiedResult({ child: n, prs: rows, base }), i = need(n);
      const ok = r.verified && i.state === 'closed' && i.state_reason === 'completed' && assignmentDigest(i.body).digest === known.get(n).item.digest;
      const times = rows.filter((p) => verifiedResult({ child: n, prs: [p], base }).verified).map((p) => Date.parse(p.merged_at));
      delivered.set(n, ok ? { at: Date.parse(rows.find((p) => p.number === r.pr).merged_at), first: Math.min(...times) } : null);
    }
    return delivered.get(n);
  };
  // Is n's delivered result built on a replaced one? (merged before the replacement was first delivered, or a prerequisite is itself like that and unreplaced)
  const memo = new Map();
  const outdated = (n) => {
    if (memo.has(n)) return memo.get(n);
    memo.set(n, false); // cycle guard; removed again when a read fails, so no other leaf reuses it
    let v;
    try { v = deps(n).some((d) => {
      const e = end(d);
      if (e === n || after(e, n)) return false;
      if (two(d)) return true;
      if (e !== d) return !delivery(e) || !(delivery(n)?.at >= delivery(e).first) || outdated(e);
      return outdated(d);
    }); } catch (e) { memo.delete(n); throw e; }
    memo.set(n, v);
    return v;
  };
  const unread = new Set();
  for (const y of want) try {
    if (!touched(y.issue)) continue;
    const n = y.issue, waits = [], uses = [], unmet = (d) => { const e = end(d); if (e === n || after(e, n)) return null; uses.push(e); return two(d) || !delivery(e) || outdated(e) ? e : null; };
    for (const a of y.after) {
      const under = leavesIn(mapping.items, a);
      for (const d of under.length ? under : [a]) { const w = unmet(d); if (w) waits.push(w); }
      if (under.length && !branchesAt(mapping.items, a).every(closed)) waits.push(a);
    }
    // A prerequisite outside the current edges (a `Needs results of` line, or an edge to a finished leaf a flat revision can no longer write) waits only where a replacement is involved.
    for (const d of deps(n).filter((d) => !expand(y.after, mapping.items).includes(d))) if (end(d) !== d || outdated(d)) { const w = unmet(d); if (w) waits.push(w); }
    out.waits[n] = [...new Set(waits)];
    out.uses[n] = [...new Set(uses)];
  } catch (e) {
    if (!(e instanceof Unread)) throw e;
    if (e.n === y.issue && !known.get(y.issue).edges.size) continue; // its own unreadable Issue already holds it elsewhere
    unread.add(e.n); out.waits[y.issue] = [e.n];
  }
  out.unreadable = [...unread];
  return out;
}
// `childStates` with the replacement rule applied. What could not be read is already in that Child's `waits`; `failed` (the whole read threw) holds every Child with a prerequisite.
export function standingStates(items, done, standing) {
  return childStates(items, done).map((s) => {
    const x = items.find((i) => i.issue === s.issue), waiting = standing.waits[s.issue] ?? (standing.failed && x.after.length ? standing.failed : s.waiting);
    return { ...s, waiting, ready: !s.done && !waiting.length };
  });
}

// A branch that carries its own Checkpoint 1 has its own lifecycle: two releases would cover the same leaf, so the root's covers none of it.
export function branchHolds(io, items) {
  const stale = [], unreadable = [];
  for (const b of branchIds(items)) {
    const c = attempt(() => cpState(io.records(b), 1));
    if (!c) unreadable.push(`the Checkpoint 1 records of branch #${b} could not be read (unknown is not passing)`);
    else if (c.state !== 'none') stale.push(`branch #${b} has its own Checkpoint 1 (${c.state}); one lifecycle only, so nothing is taken from the root release`);
  }
  return { stale, unreadable };
}
// The other direction of the same rule: a Parent that is a branch of a released ancestor admits nothing of its own, or one leaf would have two lifecycles and two slot chains.
// [] = no ancestor's released plan names it as a branch. An unreadable Issue or record above it is never read as "none".
export function governedBranch(io, branch) {
  const seen = new Set([Number(branch)]);
  for (let n = Number(branch); seen.size < 16;) {
    const i = attempt(() => io.get(`issues/${n}`));
    if (!i) return [`#${n} could not be read, so whether #${branch} is a branch of a released root plan is unknown (unknown is not passing)`];
    const up = Number(/\/issues\/(\d+)$/.exec(i.parent_issue_url || '')?.[1]) || attempt(() => io.get(`issues/${n}/parent`))?.number;
    if (!Number.isInteger(up) || seen.has(up)) return [];
    const cp = attempt(() => rootRelease(io.records(up)));
    if (!cp) return [`the Checkpoint 1 records of #${up} could not be read (unknown is not passing)`];
    if (cp.state !== 'none' && branchIds(cp.rec.mapping?.items || []).has(Number(branch))) return [`#${branch} is a branch of the nested plan of #${up}; one lifecycle only, so nothing is taken from a release of #${branch} itself`];
    seen.add(up); n = up;
  }
  return [];
}
// The nearest ancestor with a Checkpoint 1 record that lists `child` at exactly this native chain; null = only the immediate Parent decides. No link or descent is enough by itself.
function nestedHolder(io, child, parent) {
  const chain = [parent];
  for (let n = parent; chain.length < 16; n = chain.at(-1)) {
    const up = attempt(() => io.get(`issues/${n}/parent`))?.number;
    if (!Number.isInteger(up) || chain.includes(up) || up === Number(child)) return null;
    const cp = attempt(() => rootRelease(io.records(up)));
    if (!cp) return null;
    if (cp.state !== 'none') return pathIds(cp.rec.mapping?.items?.find((x) => x.issue === Number(child)) || {}).join() === [...chain].reverse().join() ? { parent: up, cp } : null;
    chain.push(up);
  }
  return null;
}
// Is Child `child` covered by its Parent's released Checkpoint 1, right now? The one decision session entry, PR discovery and landing share.
// {applies, ok, reasons, parent, plan, mapping, waiting}. `applies:false` = the Issue has no native Parent (nothing here); a Child with its own live lifecycle never inherits.
export function parentAuthority({ child, io, requireOpen = true }) {
  const out = (o) => ({ applies: true, ok: false, reasons: [], parent: null, plan: null, mapping: null, waiting: [], ...o });
  const own = attempt(() => cpState(io.records(child), 1));
  if (own && own.state !== 'none') return out({ applies: false, own: own.state, reasons: [`#${child} has its own Checkpoint 1 (${own.state}); that lifecycle is retained and nothing is inherited`] });
  const par = attempt(() => io.get(`issues/${child}/parent`));
  if (!par || !Number.isInteger(par.number)) return { applies: false, ok: false, reasons: [], parent: null, plan: null, mapping: null, waiting: [] };
  let parent = par.number, pcp = attempt(() => rootRelease(io.records(parent)));
  if (pcp?.state === 'none') ({ parent, cp: pcp } = nestedHolder(io, child, parent) ?? { parent, cp: pcp });
  if (!pcp) return out({ parent, reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out({ parent, reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released; a Child inherits only a released Parent plan`] });
  const above = governedBranch(io, parent);
  if (above.length) return out({ parent, reasons: above });
  const pi = attempt(() => io.get(`issues/${parent}`)), plan = pi ? parsePlan(pi.body) : null;
  const cov = coverage(pcp.rec, plan);
  if (!cov.ok) return out({ parent, reasons: [`Parent #${parent}: ${cov.reasons[0]}`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.some((x) => x.issue === Number(child))) return out({ parent, plan: pcp.rec.plan, reasons: [`Parent #${parent}'s released plan does not map #${child}${mapping ? '' : ' (the release carries no verified mapping)'}; there is no delegated Child scope`] });
  if (!cov.covered.has(Number(child))) return out({ parent, plan: pcp.rec.plan, mapping, reasons: [`Parent #${parent}: ${cov.held.find((h) => h.issue === Number(child)).why}`] });
  const dep = dependsOn(mapping.items, child), facts = readFacts(io, parent, mapping.items.map((x) => x.issue)), live = recheckMapping({ recorded: mapping, facts, only: dep, released: true });
  const held = branchHolds(io, mapping.items.filter((x) => dep.includes(x.issue)));
  const reasons = [...live.reasons, ...held.stale, ...held.unreadable];
  const target = facts.children[Number(child)];
  if (requireOpen && target && target.state !== 'open') reasons.push(`#${child} is ${target.state}, not an open assignment`);
  const done = readDone(io, mapping.items), standing = replacementStanding(io, mapping, [Number(child)]), st = standingStates(mapping.items, done, standing).find((s) => s.issue === Number(child));
  if (standing.unreadable.length) reasons.push(`whether a prerequisite of #${child} was replaced could not be read (${standing.unreadable.map((x) => `#${x}`).join(', ')}; unknown is not passing)`);
  if (st?.waiting.length) reasons.push(`#${child} waits on verified results of ${st.waiting.map((x) => `#${x}`).join(', ')} (a prerequisite counts only when it is closed as completed with a merged implementing PR)`);
  return out({ ok: !reasons.length, parent, plan: pcp.rec.plan, mapping, reasons, waiting: st?.waiting ?? [] });
}

// Is Parent `parent`'s released mapped plan still exactly what the founder saw, right now? (Issue #364: what a coordinator reserves a Child under.) Same reads and reasons as the Child side.
// {ok, reasons, parent, plan, mapping, facts, done}. A Parent whose release carries no mapping is a legacy single-integration Parent: ok=false, legacy=true (never an error, never a slot).
export function parentReleaseAuthority({ parent, io }) {
  const out = (o) => ({ ok: false, legacy: false, reasons: [], parent: Number(parent), plan: null, mapping: null, facts: null, done: new Set(), ...o });
  const pcp = attempt(() => rootRelease(io.records(parent)));
  if (!pcp) return out({ reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out({ reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released`] });
  const above = governedBranch(io, parent);
  if (above.length) return out({ reasons: above });
  const pi = attempt(() => io.get(`issues/${parent}`)), plan = pi ? parsePlan(pi.body) : null;
  const cov = coverage(pcp.rec, plan);
  if (!cov.ok) return out({ reasons: [`Parent #${parent}: ${cov.reasons[0]}`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.length) return out({ legacy: true, plan: plan.hash, reasons: [`Parent #${parent}'s release carries no verified Child mapping: the legacy single-integration route applies and no Child slot exists`] });
  if (Number(mapping.parent) !== Number(parent)) return out({ plan: plan.hash, reasons: [`the recorded mapping belongs to Parent #${mapping.parent}, not #${parent}`] });
  const facts = readFacts(io, parent, mapping.items.map((x) => x.issue)), covered = [...cov.covered], live = recheckMapping({ recorded: mapping, facts, released: true, only: cov.amended ? covered : null }), held = branchHolds(io, mapping.items.filter((x) => cov.covered.has(x.issue)));
  const amendment = cov.amended ? { held: cov.held.map((h) => h.issue), added: cov.added } : null;
  return out({ ok: live.ok && !held.stale.length && !held.unreadable.length, reasons: [...live.reasons, ...held.stale, ...held.unreadable], plan: pcp.rec.plan, mapping, facts, done: readDone(io, mapping.items), ...(amendment ? { amendment } : {}) });
}

// The live authority behind ONE Child of a released mapped Parent (Issue #364, correcting the whole-mapping read): only this Child and its prerequisites decide, so an unrelated sibling that
// changed or cannot be read never holds it, while a changed Parent plan, count drift and any change to this Child or a prerequisite still do. Three states, and unknown is never a pass or a loss:
//   current    every fact was read and matches the released plan and mapping; `plan` and `digest` (this Child's live assignment) are what a result is compared with
//   stale      a fact was read and differs or is unfit (plan edited, checkpoint not released, Child unmapped, assignment or prerequisite changed or closed unfit, count drift): reject, never carry
//   unreadable no definite change was found but a needed fact could not be read: retry later; record nothing and reject nothing
// {state, ok, legacy, reasons, parent, child, plan, digest, mapping, facts, done}
export function childAuthority({ parent, child, io }) {
  const C = Number(child), out = (state, o = {}) => ({ state, ok: state === 'current', legacy: false, reasons: [], parent: Number(parent), child: C, plan: null, digest: null, mapping: null, facts: null, done: new Set(), ...o });
  const pcp = attempt(() => rootRelease(io.records(parent)));
  if (!pcp) return out('unreadable', { reasons: [`the Checkpoint 1 records of Parent #${parent} could not be read (unknown is not passing)`] });
  if (pcp.state !== 'released') return out('stale', { reasons: [`Parent #${parent}: Checkpoint 1 is ${pcp.state}, not released`] });
  const above = governedBranch(io, parent);
  if (above.length) return out(above[0].includes('could not be read') ? 'unreadable' : 'stale', { reasons: above });
  const pi = attempt(() => io.get(`issues/${parent}`));
  if (!pi) return out('unreadable', { reasons: [`the plan of Parent #${parent} could not be read (unknown is not passing)`] });
  const plan = parsePlan(pi.body);
  const cov = coverage(pcp.rec, plan);
  if (!cov.ok) return out('stale', { reasons: [`Parent #${parent}: ${cov.reasons[0]}`] });
  const mapping = pcp.rec.mapping;
  if (!mapping?.items?.length) return out('stale', { legacy: true, plan: plan.hash, reasons: [`Parent #${parent}'s release carries no verified Child mapping: the legacy single-integration route applies and no Child slot exists`] });
  if (Number(mapping.parent) !== Number(parent)) return out('stale', { plan: plan.hash, reasons: [`the recorded mapping belongs to Parent #${mapping.parent}, not #${parent}`] });
  if (!mapping.items.some((x) => x.issue === C)) return out('stale', { plan: plan.hash, mapping, reasons: [`#${C} is not mapped by Parent #${parent}'s released plan; there is no delegated Child scope`] });
  if (!cov.covered.has(C)) return out('stale', { plan: pcp.rec.plan, mapping, reasons: [`Parent #${parent}: ${cov.held.find((h) => h.issue === C).why}`] });
  const dep = dependsOn(mapping.items, C), facts = readFacts(io, parent, dep), live = recheckMapping({ recorded: mapping, facts, only: dep, released: true });
  const own = facts.children[C], d = own ? assignmentDigest(own.body) : null;
  const done = readDone(io, mapping.items.filter((x) => dep.includes(x.issue)));
  const held = branchHolds(io, mapping.items.filter((x) => dep.includes(x.issue)));
  const standing = replacementStanding(io, mapping, [C]);
  const unknown = standing.unreadable.length ? [`whether a prerequisite of #${C} was replaced could not be read (${standing.unreadable.map((x) => `#${x}`).join(', ')}; unknown is not passing)`] : [];
  const state = live.stale.length || held.stale.length ? 'stale' : live.unreadable.length || held.unreadable.length || unknown.length ? 'unreadable' : 'current';
  return out(state, { reasons: [...live.reasons, ...held.stale, ...held.unreadable, ...unknown], plan: pcp.rec.plan, binding: leafBinding(mapping, C), digest: d?.ok ? d.digest : null, mapping, facts, done, waits: standing.waits[C] ?? null, uses: standing.uses[C] ?? null });
}
