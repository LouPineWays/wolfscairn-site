// Mapped Child delivery slots (Issue #364). One reservation per (Parent, Child) on its own fast-forward ref chain `claim/slot-<parent>-<child>`, so racing coordinators have exactly
// one winner and a fresh session can recover the owner, session, attempt, revision, pinned inputs and output from durable records alone. A slot is reserved BEFORE dispatch and
// every decision is a pure function of LIVE facts (the Parent claim, the released mapping read now, all PR states under both identities, verified results), never of an Issue body.
//
// What this adds to the #297 claim: that claim limits how many PRs an Issue may have open and names the owner of one Issue. It cannot tell a legitimate sibling (another Child) from a
// duplicate (a second owner of the same Child), and it never looks at closed or merged PRs. A slot is the missing identity: the Child, and the attempt at it.
// Nothing here grants authority: a slot only records who is doing a Child the Parent's released plan already covers, and refuses everything the evidence cannot establish.
import { claimRefs, refTip, refPush, CLAIM_WINDOW } from './claim.mjs';
import { verifiedResult, leavesIn } from './parent-map.mjs';

export const SLOT_PREFIX = 'claim/slot-';
export const slotRef = (parent, child) => `${SLOT_PREFIX}${Number(parent)}-${Number(child)}`;
export const EXIT_SLOT_HELD = 9; // same convention as `claim`: existing work or ownership is held elsewhere, a recorded truthful outcome
const OPEN_STATES = new Set(['reserved']);
// Is the attempt's revision superseded? Under a nested release the leaf's own binding decides (Issue #506: an amendment that leaves this leaf alone keeps its attempt); otherwise the plan hash.
const revised = (tip, auth) => (tip.binding && auth.binding ? tip.binding !== auth.binding : !!(tip.plan && auth.plan && tip.plan !== auth.plan));
// Issue #506: an open PR for the root or a branch above a leaf of a NESTED mapping holds that leaf at landing, as `slot` and the view already do. Flat mappings are unchanged.
export function ancestorPrHolds({ mapping, parent, child, pr, open = [] }) {
  const path = mapping?.items?.find((x) => x.issue === Number(child))?.path;
  if (!mapping?.terms) return []; // only a nested release records terms
  const up = [Number(parent), ...(path || []).map((x) => x.issue)];
  return open.map(slotPr).filter((p) => p.number !== Number(pr) && !prImplements(p).includes(Number(child)) && up.some((n) => prImplements(p).includes(n)))
    .map((p) => `PR #${p.number} implements #${up.find((n) => prImplements(p).includes(n))} above #${child} while the released plan maps its leaves; reconcile it before landing`);
}

// Issues a PR implements: the claim detector's reading (every closing/implementing form) plus the driver's own branch name.
export const prImplements = (p) => { const ns = new Set(claimRefs(p?.body)); const w = /^reboot\/issue-(\d+)$/.exec(p?.headRef || p?.head?.ref || ''); if (w) ns.add(Number(w[1])); return [...ns]; };
// Normalise a REST PR row (open or closed) to the shape the pure decisions use.
export const slotPr = (p) => ({ number: p.number, state: p.state === 'open' ? 'open' : 'closed', merged: !!p.merged_at, headRef: p.head?.ref ?? p.headRef ?? null, head: p.head?.sha ?? p.head ?? null, base: p.base?.ref ?? p.baseRef ?? null,
  body: p.body || '', createdAt: p.created_at ?? p.createdAt ?? '', raw: p });
const byAge = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.number - b.number;

// The decision. Inputs are all live facts:
//   parent, child, me, now, branch (the branch the requester will use, or null)
//   parentTip: the Parent's #297 claim tip; the coordinator must hold it
//   authority: {ok, reasons, mapping, plan} for the Parent right now (released plan unchanged, mapping re-read, `parentReleaseState`)
//   done: Set of Children with a verified merged result (parent-map readDone); results: {[child]: verifiedResult} for the reasons
//   tip: this slot's newest record or null; branchAt: ms commit time of the slot's pushed branch tip or null
//   prs: ALL PRs (open, closed, merged) as slotPr rows; base: the intended base branch; replace: the coordinator names the attempt as lost
// Outcomes that write: RESERVED (new attempt), RENEWED (same owner, same attempt), ADOPTED (exact existing work recorded once), TAKEOVER (an idle attempt's pushed work continued by a
// new owner), REPLACED (new attempt superseding a stale, failed or abandoned one). Outcomes that write nothing: INTEGRATED, RETURNED, HELD, REFUSED.
export function decideSlot({ parent, child, me, now, branch = null, session = null, parentTip, authority, done = new Set(), tip = null, branchAt = null, prs = [], base = null, replace = false, paths = [], inputs = [], digest = null }) {
  const P = Number(parent), C = Number(child);
  const out = (outcome, extra = {}) => ({ outcome, parent: P, child: C, write: false, ...extra });
  const refuse = (reasons, extra = {}) => out('REFUSED', { reasons, next: `nothing was dispatched or recorded: ${reasons[0]}`, ...extra });
  const hold = (reasons, next, extra = {}) => out('HELD', { reasons, next, ...extra });
  // 1. Authority: the coordinator holds the Parent claim; the released plan, mapping and this Child's assignment read as reviewed now.
  if (!(parentTip && parentTip.state === 'held' && parentTip.owner === me)) return refuse([`this session does not hold the Parent #${P} claim (${parentTip ? `${parentTip.state}, owner ${parentTip.owner}` : 'none'}); run \`claim ${P}\` first. Only the Parent coordinator reserves Children`]);
  if (!authority?.ok) return refuse(authority?.reasons?.length ? authority.reasons : [`Parent #${P}'s released mapping could not be verified (unknown is not passing)`]);
  const item = authority.mapping?.items?.find((x) => x.issue === C);
  if (!item) return refuse([`#${C} is not mapped by Parent #${P}'s released plan; there is no delegated Child scope (a legacy single-integration Parent never uses a slot)`]);
  if (digest && digest !== item.digest) return refuse([`the assignment of #${C} changed after it was reviewed; it is re-presented, not carried`]);
  // 2. A verified merged result already exists: nothing to dispatch.
  if (done.has(C)) return out('INTEGRATED', { next: `#${C} has a verified merged result; nothing is dispatched. Dependents may proceed. To correct it, a plan amendment lists a new Engineering Child whose assignment says \`**Replaces result of.** #${C}\`; #${C} stays closed`, tip: tip ?? null });
  // 3. Prerequisites: each must have a verified merged result (closed as completed, merged into the intended base, independently approved at its final head).
  const waiting = authority.waits ?? item.after.filter((a) => !done.has(a)); // `waits`: the replacement-aware prerequisites (Issue #514)
  if (waiting.length) return refuse([`#${C} waits on verified results of ${waiting.map((x) => `#${x}`).join(', ')} (merged into ${base ?? 'the intended base'}, approved at the final head)`], { waiting });
  // 4. Every PR state under BOTH identities. The Child's own PRs: open ones are existing work; a merged PR that is not a verified result is unreconciled; closed unmerged ones are history.
  const mine = prs.filter((p) => prImplements(p).includes(C)).sort(byAge);
  const open = mine.filter((p) => p.state === 'open'), merged = mine.filter((p) => p.merged);
  const up = [P, ...(item.path || []).map((x) => x.issue)], upOf = (p) => up.find((n) => prImplements(p).includes(n)); // the Parent and every branch above this Child
  const parentOpen = prs.filter((p) => p.state === 'open' && upOf(p) !== undefined && !prImplements(p).includes(C));
  if (parentOpen.length) return hold([`PR #${parentOpen[0].number} implements Parent #${upOf(parentOpen[0])} while its plan maps Children; a mapped Child is never delivered through a Parent integration PR. Reconcile it first`], `reconcile PR #${parentOpen[0].number} (continue it as the legacy single integration route, or close it) before reserving a Child; no second owner was created`);
  const stray = merged.filter((p) => !p.verified);
  if (stray.length) return hold([`PR #${stray[0].number} for #${C} is merged but is not a verified result (${stray[0].why || 'review or base evidence missing'}); dispatching again could duplicate integrated work`], `reconcile merged PR #${stray[0].number} against #${C} first; no slot was written`);
  if (open.length > 1) return hold([`${open.length} open PRs implement #${C} (${open.map((p) => `#${p.number}`).join(', ')}); the earliest, PR #${open[0].number}, is canonical`], `continue PR #${open[0].number} on ${open[0].headRef}; the others are duplicate siblings of the same Child and are not dispatched, adopted or landed`, { canonical: open[0].number, duplicates: open.slice(1).map((p) => p.number) });
  const canon = open[0] ?? null;
  // 5. Slot state.
  // Issue #514: a NEW attempt records the verified prerequisite results it is given (a branch = every leaf under it). An attempt that continues keeps what it recorded;
  // adopted or unrecorded work gets nothing added afterwards, so an absent entry means "not recorded", never "unused".
  const given = () => (authority.uses ?? [...new Set(item.after.flatMap((a) => { const under = leavesIn(authority.mapping.items, a); return under.length ? under : [a]; }))])
    .flatMap((a) => prs.filter((p) => p.verified && p.merged && prImplements(p).includes(a)).map((p) => `#${a} ${p.raw?.merge_commit_sha ?? ''} ${p.head ?? ''}`.trim()));
  const inputsFor = (attempt, adopted) => [...new Set([...inputs, ...(tip && attempt === tip.attempt ? tip.inputs ?? [] : adopted ? [] : given())])];
  const rec = (state, extra = {}) => ({ type: 'slot', state, parent: P, child: C, attempt: extra.attempt ?? tip?.attempt ?? 1, owner: me, session: session ?? me, branch: extra.branch ?? branch ?? tip?.branch ?? null, pr: extra.pr ?? null,
    plan: authority.plan ?? null, ...(authority.binding ? { binding: authority.binding } : {}), digest: item.digest, after: item.after, paths: paths.length ? paths : tip?.paths ?? [], inputs: inputsFor(extra.attempt ?? tip?.attempt ?? 1, extra.adopted), at: now, ...extra });
  const last = Math.max(Number(tip?.at) || 0, Number(branchAt) || 0);
  const active = !!tip && OPEN_STATES.has(tip.state) && now - last < CLAIM_WINDOW;
  if (tip?.state === 'returned' && !replace) {
    return out('RETURNED', { attempt: tip.attempt, owner: tip.owner, pr: tip.pr ?? canon?.number ?? null, next: `attempt ${tip.attempt} already returned its result${tip.output ? ` (${String(tip.output.head || tip.output.ref || '').slice(0, 12)})` : ''}; integrate it once, do not dispatch again. Only a failed or superseded attempt is replaced` });
  }
  if (canon) { // exact existing work, recorded once
    if (tip && OPEN_STATES.has(tip.state) && tip.owner === me && tip.pr === canon.number) return out('RENEWED', { attempt: tip.attempt, pr: canon.number, branch: canon.headRef, next: `continue PR #${canon.number} on ${canon.headRef}` });
    if (tip && OPEN_STATES.has(tip.state) && tip.owner !== me && active) return hold([`attempt ${tip.attempt} of #${C} is held by ${tip.owner}, active ${new Date(last).toISOString()}, with PR #${canon.number} open`], `continue PR #${canon.number} on ${canon.headRef}; do not dispatch a second owner for #${C}`, { owner: tip.owner, attempt: tip.attempt, pr: canon.number });
    const attempt = tip && OPEN_STATES.has(tip.state) ? tip.attempt : (tip?.attempt ?? 0) + 1;
    return out('ADOPTED', { write: true, attempt, pr: canon.number, branch: canon.headRef, record: rec('reserved', { attempt, pr: canon.number, branch: canon.headRef, adopted: true, ...(tip && OPEN_STATES.has(tip.state) ? { previous: tip.owner } : {}) }), next: `PR #${canon.number} on ${canon.headRef} is the existing work for #${C}; it is recorded as attempt ${attempt} (adopted once). Continue it, do not start another` });
  }
  if (!tip) return out('RESERVED', { write: true, attempt: 1, record: rec('reserved', { attempt: 1 }), next: `#${C} is reserved for ${me} (attempt 1); dispatch now, recording the session and output` });
  if (OPEN_STATES.has(tip.state)) {
    const drifted = tip.digest !== item.digest || revised(tip, authority);
    if (tip.owner === me && !drifted) return out('RENEWED', { write: true, attempt: tip.attempt, record: rec('reserved', { attempt: tip.attempt }), next: `you hold attempt ${tip.attempt} of #${C}; continue` });
    if (tip.owner !== me && active && !drifted) return hold([`attempt ${tip.attempt} of #${C} is held by ${tip.owner} (active ${new Date(last).toISOString()})`], `an active attempt exists; wait for its handback or continue its work. No second owner was created`, { owner: tip.owner, attempt: tip.attempt, branch: tip.branch ?? null });
    if (tip.owner !== me && !drifted && branchAt && tip.branch && !replace) // idle, but its pushed work exists: continue that work (adoption), never a parallel branch
      return out('TAKEOVER', { write: true, attempt: tip.attempt, branch: tip.branch, previous: tip.owner, record: rec('reserved', { attempt: tip.attempt, branch: tip.branch, previous: tip.owner }), next: `attempt ${tip.attempt} of #${C} by ${tip.owner} is idle with pushed work on ${tip.branch}; it now continues under ${me}. Do not start another branch` });
    if (tip.owner !== me && !drifted && !replace && !branchAt) return hold([`attempt ${tip.attempt} of #${C} (${tip.owner}) is idle but its effects cannot be established (no pushed branch, no PR); replace it explicitly with \`--replace\` once it is known lost`], 'reconcile the unreachable attempt first; independent Children continue', { owner: tip.owner, attempt: tip.attempt });
    const why = drifted ? 'its revision (plan or assignment) changed, so its return would be stale' : 'it is idle with no recoverable output';
    return out('REPLACED', { write: true, attempt: tip.attempt + 1, supersedes: tip.attempt, record: rec('reserved', { attempt: tip.attempt + 1, supersedes: tip.attempt, previous: tip.owner, branch }), next: `attempt ${tip.attempt} of #${C} was superseded (${why}); attempt ${tip.attempt + 1} is yours. A return from the old attempt is rejected` });
  }
  // failed | superseded | released | returned+replace: a new attempt
  return out('REPLACED', { write: true, attempt: tip.attempt + 1, supersedes: tip.attempt, record: rec('reserved', { attempt: tip.attempt + 1, supersedes: tip.attempt, previous: tip.owner, branch }), next: `attempt ${tip.attempt} of #${C} ended ${tip.state}; attempt ${tip.attempt + 1} is yours` });
}

// Close or hand back the active attempt. Only the ACTIVE attempt (same owner, session, attempt) is accepted; everything else is a stale return and is rejected, never merged. `returned` carries the
// pinned output (immutable pointer); `failed` frees the slot for a replacement; a repeated identical return is idempotent.
//   `failed` needs only the active attempt and its owner, whatever the mapping state: it records no result, and replacement stays gated by live authority, so freeing never authorizes dispatch.
//   `returned` also needs the live authority of exactly this Child (`childAuthority`; an object or a function that reads it, called only when the attempt checks pass): `current` and equal to the reserved
//   plan and assignment records once; `stale` is REJECTED naming the change (the pushed output is not lost: a replacement attempt adopts it once the plan is re-presented); `unreadable` (or no
//   authority at all) writes nothing and answers UNVERIFIED, which is retryable and neither a record nor a rejection.
export function decideReturn({ tip, me, attempt, state, authority = null, output = null, now }) {
  if (!tip) return { outcome: 'REJECTED', write: false, reasons: ['no slot record exists for this Child; nothing can be handed back'] };
  const why = [];
  if (!['returned', 'failed'].includes(state)) why.push(`state must be "returned" or "failed", not "${state}"`);
  if (Number(attempt) !== tip.attempt) why.push(`attempt ${attempt} is not the active attempt ${tip.attempt} (a superseded attempt's result is stale)`);
  if (tip.owner !== me) why.push(`attempt ${tip.attempt} is owned by ${tip.owner}, not ${me}`);
  if (state === 'returned' && !(output && (output.head || output.ref))) why.push('a returned result must name its pinned output (head or ref)');
  if (tip.state === 'returned' && state === 'returned' && why.length === 0 && JSON.stringify(tip.output ?? null) === JSON.stringify(output ?? null)) return { outcome: 'RECORDED', write: false, attempt: tip.attempt, next: 'this exact return is already recorded (idempotent)' };
  if (tip.state !== 'reserved') why.push(`attempt ${tip.attempt} is already ${tip.state}`);
  if (why.length) return { outcome: 'REJECTED', write: false, attempt: tip.attempt, reasons: why, next: `rejected: ${why[0]}` };
  if (state === 'failed') return { outcome: 'RECORDED', write: true, attempt: tip.attempt, record: { ...tip, state, output: tip.output ?? null, at: now, previous: tip.owner }, next: 'attempt closed as failed; a replacement may be reserved' };
  const auth = typeof authority === 'function' ? authority() : authority;
  if (!auth || auth.state === 'unreadable' || !['current', 'stale'].includes(auth.state)) {
    const reasons = auth?.reasons?.length ? auth.reasons : ['the live Parent plan and this Child\'s assignment could not be read (unknown is not passing)'];
    return { outcome: 'UNVERIFIED', write: false, attempt: tip.attempt, reasons, next: `nothing was recorded or rejected: ${reasons[0]}. The output stays pinned on its branch or PR; run the same command again when GitHub is readable` };
  }
  const stale = auth.state === 'stale' ? [...auth.reasons] : [];
  if (auth.state === 'current') {
    if (!tip.plan || !tip.digest) stale.push('the reserved plan or assignment revision was not recorded, so currency cannot be shown');
    if (revised(tip, auth)) stale.push(`the Parent plan changed what this attempt was reserved under (reserved ${String(tip.plan).slice(0, 12)}, now ${String(auth.plan ?? 'unreadable').slice(0, 12)})`);
    if (tip.digest && auth.digest !== tip.digest) stale.push(`this Child's assignment changed since the reservation (reserved ${String(tip.digest).slice(0, 12)}, now ${String(auth.digest ?? 'unreadable').slice(0, 12)})`);
  }
  if (stale.length) return { outcome: 'REJECTED', write: false, attempt: tip.attempt, reasons: stale, next: `rejected as stale: ${stale[0]}. The pushed output is not lost: once the Parent plan is re-presented and released, reserve a replacement attempt, which adopts the existing branch or PR for re-evaluation against the new assignment` };
  return { outcome: 'RECORDED', write: true, attempt: tip.attempt, record: { ...tip, state, output, at: now, previous: tip.owner }, next: 'result recorded once; integrate it, do not dispatch again' };
}

// Rows for the Parent's durable per-Child record: one compact line per mapped Child from live slot tips (never from a body).
export function slotSummary({ items, tips = {}, done = new Set() }) {
  return items.map((x) => { const t = tips[x.issue] ?? null; return { child: x.issue, after: x.after, state: done.has(x.issue) ? 'integrated' : t ? t.state : 'unreserved', attempt: t?.attempt ?? null, owner: t?.owner ?? null, session: t?.session ?? null, branch: t?.branch ?? null, pr: t?.pr ?? null, output: t?.output ?? null }; });
}

// ---- I/O (same pattern as `acquireClaim`; a lost push is re-decided against the new tip, so the loser of a race sees HELD)
// Closed-PR rows -> slotPr rows with the verified-result evidence attached (a merged PR that is not a verified result carries `why`). `comments(n)` reads a PR's comments; unreadable stays unverified.
export function slotPrs({ open = [], closed = [], base, comments = () => undefined }) {
  const rows = open.map(slotPr);
  for (const p of closed) {
    const r = slotPr(p);
    if (r.merged) { const ev = verifiedResult({ child: prImplements(r)[0] ?? -1, prs: [{ ...p, comments: comments(p.number) }], base }); Object.assign(r, { verified: ev.verified, why: ev.reasons[0] ?? null }); }
    rows.push(r);
  }
  return rows;
}
export const slotTip = (parent, child, cwd) => refTip(slotRef(parent, child), cwd);
export function reserveSlot(input, { cwd = process.cwd(), read }) { // read(tipInfo) -> the complete decideSlot input for the current tip (live facts re-read per attempt)
  for (let attempt = 0; ; attempt++) {
    const { sha, tip } = slotTip(input.parent, input.child, cwd);
    const d = decideSlot({ ...input, ...read({ sha, tip }), tip });
    if (!d.write) return d;
    try { refPush(slotRef(input.parent, input.child), sha, d.record, cwd); return d; } catch (e) { if (attempt >= 3) throw e; }
  }
}
export function closeSlot(input, { cwd = process.cwd() }) {
  for (let attempt = 0; ; attempt++) {
    const { sha, tip } = slotTip(input.parent, input.child, cwd);
    const d = decideReturn({ ...input, tip });
    if (!d.write) return d;
    try { refPush(slotRef(input.parent, input.child), sha, d.record, cwd); return d; } catch (e) { if (attempt >= 3) throw e; }
  }
}
export { verifiedResult };
