// Issue #505 (Child of Parent #485): recover a mixed-depth plan from the root Issue number alone. Read-only: it writes nothing to GitHub or the repository.
//
// `node lib/outcome-tree.mjs <root> [--repo owner/name]` walks the native sub-issue tree and prints, for every leaf: its ancestor path, the exact reviewed
// assignment, prerequisites (one leaf's result, or a whole branch), verified inputs, claim/slot/PR, holds, remaining checks and who may act next, and why.
//
// It creates no authority. "released" is exactly what the existing checkpoint decisions say (lib/parent-map.mjs childAuthority / parentReleaseAuthority). Below the
// direct Children of a released plan the view can only say "bound": each level's reviewed assignment block names the next level's exact digests, but no existing
// release, slot or entry route admits work at that depth, so it is held. Links, descent and grouping never release anything. Unknown is never passing.
//
// Two optional closed fields, read only from reviewed text (an assignment block, or the root's plan section), so the digest or plan hash binds them:
//   **Needs results of.** #N, #M        prerequisites anywhere in the tree (a leaf = that result only; a branch = the whole branch outcome)
//   **Integration leaf.** #N            the leaf under this branch whose verified result shows the branch outcome works as a whole
// A Child list below the root uses the existing `**Child assignments.**` field inside the Child's assignment block.
//
// Reconciliation and closure (Issue #507): every node also carries `closure`, recomputed bottom-up from the same reads: proven, closable, held or closed-unproven, with
// reasons. `--close-check <N>` answers one closure, adding the checks reported on the merge commits. It refuses; it closes nothing and is not an approval.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseChildField, structureReasons, liveFindings, assignmentBlock, ASSIGNMENT_END, assignmentDigest, childAuthority, parentReleaseAuthority, idField, membersOf, pathIds, branchIds, rootRelease, coverage, verifiedResult } from './parent-map.mjs';
import { aggregateParent } from './parent-aggregate.mjs';
import { prImplements } from './child-slots.mjs';
import { cpState, parsePlan, parseChain, planSection, mergeRecords, correctionOnly, CHAIN_PREFIX } from './checkpoint.mjs';
import { ghPages } from './gh-pages.mjs';
import { uncheckedObligations } from './land.mjs';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const CHILD_TITLE = /^\s*\[Engineering Child\b/i;
const nums = (a) => [...new Set(a)].sort((x, y) => x - y);
const attempt = (fn) => { try { return fn(); } catch { return null; } };

// The text a Child list is read from: the root's plan section, or the assignment block without its end marker (a list may run right up to it).
const reviewedText = (body, isRoot) => (isRoot ? planSection(body) : assignmentBlock(body).block?.replace(ASSIGNMENT_END, ''));

// The reader the existing decisions use, served from one snapshot, so every decision is about the same reads.
function ioOf(s) {
  const need = (v, what) => { if (v === null || v === undefined) throw new Error(`${what} could not be read`); return v; };
  return {
    base: () => need(s.base, 'the default branch'),
    get: (p) => need(s.issues[/^issues\/(\d+)$/.exec(p)?.[1]], p),
    list: (p) => {
      let m;
      if ((m = /^issues\/(\d+)\/sub_issues/.exec(p))) return need(s.sub[m[1]], p);
      if ((m = /^issues\/(\d+)\/comments/.exec(p))) return need(s.prComments[m[1]], p);
      if (p.startsWith('pulls?state=closed')) return need(s.prs, p).filter((x) => x.state === 'closed');
      throw new Error(`unexpected read ${p}`);
    },
    records: (n) => need(s.records[n], `the checkpoint records of #${n}`),
  };
}

// Pure projection of one snapshot: {root, me, base, issues:{n:issue|null}, sub:{n:[rows]|null}, records:{n:[records]|null}, claims:{n:rec|null}, slots:{'p-c':rec|null}
// (absent = no ref; null = ref exists and is unreadable), refsRead, prs:[...]|null, prComments:{pr:[...]|null}, prRecords:{pr:[...]|null}}
export function projectTree(s) {
  const root = Number(s.root), io = ioOf(s), nodes = new Map(), recordOnly = [], reasons = [];
  const hold = (n, kind, why) => { const x = nodes.get(n); if (x && !x.holds.some((h) => h.kind === kind && h.why === why)) x.holds.push({ kind, why }); };

  // A nested root release (Issue #506) lists every leaf with its branch path; it names the members of the root and of each branch.
  const rootCp = s.records[root] ? rootRelease(s.records[root]) : null;
  const nest = rootCp?.state === 'released' && branchIds(rootCp.rec.mapping?.items || []).size ? rootCp.rec.mapping.items : null;
  const leafItem = (n) => nest?.find((x) => x.issue === n) ?? null, isBranch = (n) => !!nest && branchIds(nest).has(n), mapped = (n) => !!leafItem(n) || isBranch(n);
  const coordOf = (node) => (mapped(node.issue) ? root : node.parent); // whose release, claim and slots cover this node

  // 1. The reviewed children each node names: the root's nested release, else its own released mapping, else the field in its reviewed text.
  const namedBy = (n) => {
    const issue = s.issues[n];
    const own = s.records[n] ? rootRelease(s.records[n]) : null;
    if (nest && (n === root || isBranch(n))) return { items: membersOf(nest, root, n), why: null };
    if (own?.state === 'released' && own.rec.mapping?.items?.length) return { items: own.rec.mapping.items, why: null };
    if (!issue) return { items: [], why: null };
    const f = parseChildField(reviewedText(issue.body, n === root));
    const items = f.items.some((x) => x.path) ? membersOf(f.items, n, n) : f.items;
    return { items, why: f.state === 'invalid' ? f.why : null };
  };

  // 2. Walk native links (and reviewed names, so an unlinked Child stays visible). One Issue has one place; a second one is a conflict, a repeat on the path is a cycle.
  const listedUnder = new Map();
  const walk = (n, path) => {
    const issue = s.issues[n] ?? null, named = namedBy(n);
    const node = { issue: n, path: [...path, n], parent: path.at(-1) ?? null, title: issue?.title ?? null, state: issue?.state ?? null, stateReason: issue?.state_reason ?? null, linked: true, children: [], named: named.items, holds: [] };
    nodes.set(n, node);
    if (!issue) hold(n, 'UNREADABLE', 'the Issue could not be read');
    if (named.why) hold(n, 'INVALID_FIELD', named.why);
    const links = s.sub[n];
    if (!links) hold(n, 'UNREADABLE', 'its native sub-issues could not be read');
    for (const x of named.items) listedUnder.set(x.issue, nums([...(listedUnder.get(x.issue) || []), n]));
    const linked = new Map();
    for (const row of [...(links || [])].sort((a, b) => a.number - b.number)) {
      if (CHILD_TITLE.test(row.title || '') || named.items.some((x) => x.issue === row.number)) linked.set(row.number, true);
      else recordOnly.push({ issue: row.number, under: n, title: row.title, state: row.state });
    }
    for (const x of named.items) if (!linked.has(x.issue)) linked.set(x.issue, false);
    for (const [c, isLinked] of [...linked].sort((a, b) => a[0] - b[0])) {
      if (node.path.includes(c)) { hold(n, 'CYCLE', `#${c} is listed under #${n} but is already on the path ${node.path.map((x) => `#${x}`).join(' > ')}`); continue; }
      if (nodes.has(c)) { hold(c, 'CONFLICT', `listed under both #${nodes.get(c).parent} and #${n}`); hold(n, 'CONFLICT', `#${c} already belongs under #${nodes.get(c).parent}`); continue; }
      walk(c, node.path);
      const child = nodes.get(c); child.linked = isLinked; node.children.push(c);
      if (!isLinked) hold(c, 'CHANGED_LINK', `reviewed under #${n} but no longer its native sub-issue`);
      const up = /\/issues\/(\d+)$/.exec(s.issues[c]?.parent_issue_url || '')?.[1];
      if (isLinked && up && Number(up) !== n) hold(c, 'CHANGED_LINK', `listed under #${n} but reports #${up} as its Parent (the links changed during the read)`);
    }
  };
  walk(root, []);
  const above = /\/issues\/(\d+)$/.exec(s.issues[root]?.parent_issue_url || '')?.[1];
  if (above) reasons.push(`#${root} is itself a sub-issue of #${above}; start from the furthest ancestor to see inherited release, prerequisites and attempts`);
  for (const [c, ps] of listedUnder) if (ps.length > 1) hold(c, 'CONFLICT', `named by more than one reviewed Child list (${ps.map((p) => `#${p}`).join(', ')})`);
  const all = nums([...nodes.keys()]);
  const isLeaf = (n) => !nodes.get(n).children.length;
  const leavesUnder = (n) => (isLeaf(n) ? [n] : nodes.get(n).children.flatMap(leavesUnder)).sort((a, b) => a - b);

  // 3. Release, parents before children. `released` = the existing decisions admit it; `bound` = the reviewed digest chain reaches it but no route admits it.
  const release = (n) => {
    const node = nodes.get(n), issue = s.issues[n];
    if (!s.records[n]) return { state: 'unreadable', why: [`the checkpoint records of #${n} could not be read`] };
    const own = rootRelease(s.records[n]);
    if (own.state !== 'none') {
      const plan = issue ? parsePlan(issue.body) : null;
      if (own.state !== 'released') return { state: 'awaiting', by: n, why: [`#${n}: its own Checkpoint 1 is ${own.state}`] };
      const cov = coverage(own.rec, plan);
      if (!cov.ok) return { state: 'stale', by: n, why: [`#${n}: ${cov.reasons[0]}`] };
      if (own.rec.mapping?.items?.length) { const a = parentReleaseAuthority({ parent: n, io }); if (!a.ok) reasons.push(...a.reasons); }
      return { state: 'released', by: n, plan: own.rec.plan, why: [`its own released Checkpoint 1 (instruction: ${own.rec.by ?? 'not recorded'})`] };
    }
    const p = node.parent;
    if (p !== null && leafItem(n)) { // the same decision `slot` reads, under the root
      const a = childAuthority({ parent: root, child: n, io });
      if (a.state !== 'current') return { state: a.state, by: root, why: a.reasons };
      return { state: 'released', by: root, plan: a.plan, why: [`root #${root}'s released plan ${a.plan} lists #${n} with its branch path at this exact assignment`] };
    }
    if (p !== null && isBranch(n)) {
      const want = nodes.get(p).named.find((x) => x.issue === n)?.digest, d = issue ? assignmentDigest(issue.body).digest : null;
      if (nodes.get(root).release.state !== 'released') return { state: 'unreleased', why: [`#${root} is ${nodes.get(root).release.state}`] };
      if (!d || d !== want) return { state: d ? 'stale' : 'unreadable', by: root, why: [`branch #${n}: its assignment does not read as the released plan pinned it`] };
      return { state: 'released', by: root, plan: rootCp.rec.plan, why: [`root #${root}'s released plan pins branch #${n}; it is an outcome, never dispatched`] };
    }
    if (p === null) return { state: 'unreleased', why: [`#${n} has no Checkpoint 1 record`] };
    const up = nodes.get(p).release;
    if (up.state === 'released' && up.by === p) {
      const a = childAuthority({ parent: p, child: n, io });
      if (a.state !== 'current') return { state: a.legacy ? 'legacy' : a.state, by: p, why: a.reasons };
      return { state: 'released', by: p, plan: a.plan, why: [`Parent #${p}'s released plan ${a.plan} maps #${n} at this exact assignment`] };
    }
    if (!['released', 'bound'].includes(up.state)) return { state: up.state === 'unreadable' ? 'unreadable' : 'unreleased', why: [`#${p} is ${up.state}: ${up.why[0] ?? ''}`] };
    const named = nodes.get(p).named;
    if (!named.some((x) => x.issue === n)) return { state: 'unmapped', why: [`#${p}'s reviewed assignment does not name #${n} (a link alone conveys nothing; discovered work needs applicable authority)`] };
    const facts = { sub: s.sub[p], children: Object.fromEntries(named.map((x) => [x.issue, s.issues[x.issue] ?? null])) };
    const found = [...structureReasons(named, p).map((why) => ({ why })), ...liveFindings({ parent: p, items: named, facts, only: [n] })];
    if (found.length) return { state: found.every((f) => f.unreadable) ? 'unreadable' : 'stale', why: found.map((f) => f.why) };
    return { state: 'bound', by: up.by, why: [`the reviewed assignment of #${p} names #${n} at this exact digest, under the release held by #${up.by}`] };
  };
  const order = [...nodes.values()].sort((a, b) => a.path.length - b.path.length || a.issue - b.issue);
  for (const node of order) {
    node.release = release(node.issue);
    const st = node.release.state, why = node.release.why.join('; ');
    if (st === 'unreadable') hold(node.issue, 'UNREADABLE', why);
    else if (st === 'stale') hold(node.issue, 'STALE', why);
    else if (st === 'unmapped' || st === 'unreleased' || st === 'awaiting') hold(node.issue, 'UNRELEASED', why);
    else if (st === 'bound') hold(node.issue, 'NOT_ADMITTED', 'no existing release, slot or entry route admits work at this depth');
    const reviewed = node.parent === null ? null : nodes.get(node.parent).named.find((x) => x.issue === node.issue)?.digest ?? null;
    const own = rootRelease(s.records[node.issue] ?? []);
    const block = s.issues[node.issue] ? assignmentBlock(s.issues[node.issue].body).block : null;
    node.digest = s.issues[node.issue] ? assignmentDigest(s.issues[node.issue].body).digest : null;
    // 'own' stands for an ordinary released Issue that has no assignment block: its own plan hash is the binding.
    node.reviewedDigest = own.state === 'released' ? node.digest ?? 'own' : reviewed;
    node.assignment = node.digest && node.digest === node.reviewedDigest ? block : null;
    node.text = node.parent === null ? planSection(s.issues[node.issue]?.body) : block;
  }

  // 4. Verified results (the one aggregate rule), over every leaf that has a reviewed digest; PR identity conflicts over the whole tree.
  const items = all.filter((n) => n !== root || isLeaf(n)).map((n) => ({ issue: n, digest: nodes.get(n).reviewedDigest, after: [] }));
  const facts = Object.fromEntries(items.map((x) => { const i = s.issues[x.issue]; return [x.issue, i ? { state: i.state, state_reason: i.state_reason ?? null, digest: assignmentDigest(i.body || '').digest ?? (x.digest === 'own' ? 'own' : null) } : null]; }));
  const prs = (s.prs || []).map((p) => ({ ...p, comments: s.prComments[p.number] ?? undefined }));
  const agg = aggregateParent({ parent: root, items, facts, prs, base: s.base, parentOpen: true });
  const results = new Map(agg.children.map((c) => [c.child, c]));
  for (const n of all) {
    const node = nodes.get(n), r = results.get(n);
    node.prs = prs.filter((p) => prImplements(p).includes(n)).sort((a, b) => a.number - b.number);
    if (!s.prs) hold(n, 'UNREADABLE', 'pull requests could not be listed completely');
    node.verified = !!r && isLeaf(n) && r.verified && node.reviewedDigest !== null;
    node.result = r?.result ?? null; node.pending = r?.pending ?? null;
    if (!isLeaf(n)) { if (n !== root && node.prs.some((p) => p.state === 'open' || p.merged_at)) hold(n, 'CONFLICT', `a non-leaf outcome has its own implementation PR (${node.prs.map((p) => `#${p.number}`).join(', ')}); its work belongs to leaves`); continue; }
    for (const h of r?.holds ?? []) { const at = h.indexOf(': '), kind = h.slice(0, at); if (kind !== 'WAITING' && !(kind === 'STALE_ASSIGNMENT' && node.reviewedDigest === null)) hold(n, kind, h.slice(at + 2)); }
    // What `slot` also holds, read with its own PR identity (body references and the driver's branch name), which the aggregate rule (body only) does not see.
    const open = node.prs.filter((p) => p.state === 'open'), merged = node.prs.filter((p) => p.merged_at);
    if (merged.length && !node.result) hold(n, 'MERGED_NOT_VERIFIED', `PR #${merged[0].number} is merged but is not a verified result`);
    if (open.length > 1 && !node.holds.some((h) => h.kind === 'DUPLICATE_PR')) hold(n, 'DUPLICATE_PR', `${open.length} open PRs (${open.map((p) => `#${p.number}`).join(', ')}) implement this leaf`);
    for (const p of open) if (!s.prRecords?.[p.number]) hold(n, 'UNREADABLE', `the checkpoint records of PR #${p.number} could not be read`);
  }
  // An open PR for the root or a leaf's Parent: `slot` holds every mapped Child behind it. A legacy Parent delivers through exactly that PR.
  const openFor = (n) => prs.filter((p) => p.state === 'open' && prImplements(p).includes(n));
  for (const n of all) {
    const node = nodes.get(n);
    if (n === root) { const [p] = openFor(root); if (p && !isLeaf(root) && !node.children.some((c) => nodes.get(c).release.state === 'legacy')) hold(n, 'PARENT_PR', `PR #${p.number} implements #${root} while its plan maps Children`); continue; }
    if (!isLeaf(n) || node.verified || node.release.state === 'legacy') continue;
    for (const up of nums(leafItem(n) ? [root, ...pathIds(leafItem(n))] : [root, node.parent])) { const p = openFor(up).find((x) => !prImplements(x).includes(n)); if (p) hold(n, 'PARENT_PR', `PR #${p.number} implements Parent #${up} while its plan maps Children; reconcile it first`); }
  }

  // 5. Claims and slots.
  for (const n of all) {
    const node = nodes.get(n);
    node.claim = s.claims[n] ?? null; node.slot = null;
    if (!s.refsRead || (n in s.claims && s.claims[n] === null)) hold(n, 'UNREADABLE', 'its claim or slot records could not be read');
    for (const [key, rec] of Object.entries(s.slots).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const [p, c] = key.split('-').map(Number);
      if (c !== n) continue;
      if (rec === null) { hold(n, 'UNREADABLE', `the slot record claim/slot-${key} could not be read`); continue; }
      if (p !== coordOf(node) && !(node.parent === null && above && p === Number(above))) { if (rec.state === 'reserved') hold(n, 'CONFLICT', `an attempt is still reserved under #${p}, which does not coordinate it here`); continue; }
      node.slot = rec;
    }
    const sl = node.slot, open = node.prs.filter((p) => p.state === 'open');
    if (sl && node.reviewedDigest && sl.digest !== node.reviewedDigest && ['reserved', 'returned'].includes(sl.state)) hold(n, 'STALE', `attempt ${sl.attempt} was reserved for a different assignment revision`);
    if (sl?.state === 'reserved' && sl.branch && open.some((p) => p.head?.ref !== sl.branch)) hold(n, 'CONFLICT', `attempt ${sl.attempt} (${sl.owner}) is on ${sl.branch} but an open PR uses another branch`);
  }

  // 6. Prerequisites: `after` edges and the Needs field, inherited from every ancestor. Refuse edges into one's own line and cycles.
  for (const n of all) {
    const node = nodes.get(n), after = node.parent === null ? [] : nodes.get(node.parent).named.find((x) => x.issue === n)?.after ?? [];
    const f = idField(node.text, 'Needs results of');
    if (f.ids === null) hold(n, 'INVALID_FIELD', '"Needs results of" is not the closed form `**Needs results of.** #N, #M`');
    node.direct = [];
    for (const d of nums([...after, ...(f.ids || [])])) {
      if (!nodes.has(d)) hold(n, 'MISSING_PREREQUISITE', `needs #${d}, which is not in this tree`);
      else if (node.path.includes(d) || nodes.get(d).path.includes(n)) hold(n, 'CYCLE', `needs #${d}, which is on its own line of descent`);
      else node.direct.push(d);
    }
  }
  // The existing slot and entry decisions count an `after` prerequisite only with its own merged PR, which a branch never has.
  for (const n of all) { const node = nodes.get(n), by = node.parent === null ? null : nodes.get(node.parent); if (by && !mapped(n) && node.release.state === 'released' && node.release.by === by.issue) for (const d of by.named.find((x) => x.issue === n)?.after ?? []) if (nodes.has(d) && !isLeaf(d)) hold(n, 'NOT_ADMITTED', `its mapping says \`after #${d}\`, a branch with no merged PR of its own, so \`slot\` and \`enter\` can never count it`); }
  for (const n of all) { const node = nodes.get(n); node.needs = node.path.flatMap((a) => nodes.get(a).direct.map((d) => ({ issue: d, via: a }))).filter((x, i, l) => l.findIndex((y) => y.issue === x.issue) === i).sort((a, b) => a.issue - b.issue); }
  const leafEdges = new Map(all.filter(isLeaf).map((n) => [n, nums(nodes.get(n).needs.flatMap((d) => leavesUnder(d.issue)))]));
  const reach = (n, seen = new Set()) => { for (const d of leafEdges.get(n) || []) if (!seen.has(d)) { seen.add(d); reach(d, seen); } return seen; };
  for (const n of leafEdges.keys()) if (reach(n).has(n)) hold(n, 'CYCLE', `prerequisite cycle through ${nums([...reach(n)].filter((d) => reach(d).has(n))).map((x) => `#${x}`).join(', ')}`);

  // A result merged before a prerequisite's result was merged did not build on it, whatever order was declared (Issue #507). Merge times are the evidence.
  const mergedAt = (n) => { const x = nodes.get(n); return x.prs.find((p) => p.number === x.result?.pr)?.merged_at ?? null; };
  // A producer counts from its first verified delivery: a later follow-up PR does not undo what a consumer already built on. The consumer counts from its current result.
  const firstDelivered = (n) => nodes.get(n).prs.filter((p) => p.merged_at && verifiedResult({ child: n, prs: [p], base: s.base }).verified).sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at))[0] ?? null;
  for (const [n, ds] of leafEdges) {
    if (!nodes.get(n).result) continue;
    for (const d of ds) {
      if (!nodes.get(d).result) hold(n, 'OUT_OF_ORDER', `PR #${nodes.get(n).result.pr} merged while its prerequisite #${d} has no verified merged result`);
      else { const first = firstDelivered(d); if (!(Date.parse(mergedAt(n)) >= Date.parse(first?.merged_at))) hold(n, 'OUT_OF_ORDER', `PR #${nodes.get(n).result.pr} merged before its prerequisite #${d} was delivered (PR #${first?.number ?? nodes.get(d).result.pr})`); }
    }
  }
  const early = (n) => nodes.get(n).holds.filter((h) => h.kind === 'OUT_OF_ORDER').map((h) => `#${n} ${h.kind}: ${h.why}`);

  // 7. Holds that flow down, then branch outcomes bottom-up.
  const FLOWS = new Set(['UNREADABLE', 'STALE', 'CONFLICT', 'CHANGED_LINK', 'CYCLE', 'CLOSED_UNFIT', 'STALE_ASSIGNMENT']);
  for (const node of order) if (node.parent !== null) for (const h of nodes.get(node.parent).holds) if (FLOWS.has(h.kind)) hold(node.issue, h.kind, h.why.startsWith('ancestor #') ? h.why : `ancestor #${node.parent}: ${h.why}`);
  const integrationOf = (n, has) => {
    const leaves = leavesUnder(n), f = idField(nodes.get(n).text, 'Integration leaf'), of = (status, why, leaf = null) => ({ status, leaf, why });
    if (f.ids === null || f.ids.length > 1) return of('missing', '"Integration leaf" is not the closed form `**Integration leaf.** #N`');
    if (!f.present) return of('missing', 'no "Integration leaf" is named in its reviewed text, so nothing shows the leaves work together');
    const leaf = f.ids[0], uncovered = leaves.filter((l) => l !== leaf && !(leafEdges.has(leaf) && reach(leaf).has(l)));
    if (!leaves.includes(leaf)) return of('missing', `#${leaf} is not a leaf under #${n}`, leaf);
    if (uncovered.length) return of('missing', `#${leaf} does not come after ${uncovered.map((l) => `#${l}`).join(', ')}, so its result cannot cover them`, leaf);
    const out = [leaf, ...reach(leaf)].flatMap(early);
    if (out.length) return of('missing', out.join('; '), leaf);
    return has(leaf) ? of('verified', `#${leaf} is verified, comes after every other leaf of this branch and was not merged before any of them`, leaf) : of('pending', `#${leaf} has no verified result yet`, leaf);
  };
  for (const node of [...order].reverse()) {
    const n = node.issue;
    if (isLeaf(n)) continue;
    node.integration = integrationOf(n, (l) => nodes.get(l).verified);
    node.outstanding = leavesUnder(n).filter((l) => !nodes.get(l).verified);
  }
  // Completeness follows prerequisites, not tree order: a leaf that waits on a whole branch is not complete before that branch is, and neither are its ancestors.
  const completed = new Map();
  const isComplete = (n) => {
    if (completed.has(n)) return completed.get(n);
    completed.set(n, false); // a cycle never completes
    const node = nodes.get(n);
    const ok = isLeaf(n) ? node.verified && !node.holds.some((h) => FLOWS.has(h.kind) || h.kind === 'OUT_OF_ORDER') && node.needs.every((d) => isLeaf(d.issue) || isComplete(d.issue))
      : !node.outstanding.length && node.integration.status === 'verified' && node.state === 'closed' && node.stateReason === 'completed' && node.children.every(isComplete) && !node.holds.some((h) => h.kind !== 'NOT_ADMITTED');
    completed.set(n, ok);
    return ok;
  };
  for (const n of all) nodes.get(n).complete = isComplete(n);

  // 7b. Closure, bottom-up (Issue #507). `closing` is the one node assumed closed as completed; everything else is as read.
  const doneState = (n) => nodes.get(n).state === 'closed' && nodes.get(n).stateReason === 'completed';
  const resultOf = (n, closing) => { const x = nodes.get(n); return (x.verified || (n === closing && !!x.pending)) && !x.holds.some((h) => FLOWS.has(h.kind)); };
  // Unchecked boxes recorded as progress (outside the reviewed assignment block; the root's plan section): deferred obligations that closure may not drop.
  const boxes = (n) => {
    const body = String(s.issues[n]?.body ?? '').replace(/\r\n?/g, '\n');
    if (n === root) return uncheckedObligations(body);
    const block = assignmentBlock(body).block;
    return (block ? body.replace(block, '') : body).split('\n').filter((l) => /^\s*[-*]\s+\[ \]\s+\S/.test(l)).map((l) => l.trim().slice(0, 160));
  };
  const ownerOf = (n) => { const x = nodes.get(n), sl = x.slot, c = x.claim; return sl ? ` (attempt ${sl.attempt} ${sl.state}, owner ${sl.owner})` : c?.state === 'held' ? ` (claimed by ${c.owner})` : ''; };
  const openPrs = (n) => nodes.get(n).prs.filter((p) => p.state === 'open').map((p) => `#${n}: open PR #${p.number} still implements it`);
  // A whole-branch prerequisite must be complete, or be the very branch now being closed with nothing else missing.
  const branchGaps = (l, closing) => nodes.get(l).needs.filter((d) => !isLeaf(d.issue) && !nodes.get(d.issue).complete && !(d.issue === closing && !missing(d.issue, closing).length))
    .map((d) => `#${l}: prerequisite #${d.issue} is not a complete branch outcome`);
  // What stands between node `n` and a proven outcome, its own closure aside.
  const missing = (n, closing) => {
    const node = nodes.get(n), why = [];
    if (isLeaf(n)) {
      if (!resultOf(n, closing)) why.push(`#${n} has no verified result${ownerOf(n)}${node.holds.length ? `: ${node.holds[0].kind}: ${node.holds[0].why}` : ''}`);
      why.push(...openPrs(n), ...early(n));
      for (const d of node.needs) if (isLeaf(d.issue) && !nodes.get(d.issue).complete) why.push(`#${n}: prerequisite #${d.issue} is not verified`);
      why.push(...branchGaps(n, closing));
    } else {
      for (const l of leavesUnder(n)) {
        if (!resultOf(l, closing)) why.push(`#${l} has no verified result${ownerOf(l)}`);
        why.push(...openPrs(l), ...early(l), ...branchGaps(l, closing));
        for (const d of leafEdges.get(l)) if (!resultOf(d, closing)) why.push(`#${l}: prerequisite #${d} has no verified result`);
      }
      const i = integrationOf(n, (l) => resultOf(l, closing));
      if (i.status !== 'verified') why.push(`#${n} integration ${i.status}: ${i.why}`);
      for (const c of node.children) {
        if (isLeaf(c)) { if (c !== closing && !doneState(c)) why.push(`#${c} is not closed as completed`); for (const b of boxes(c)) why.push(`#${c} records an open obligation: ${b}`); }
        else if ((c !== closing && !doneState(c)) || missing(c, closing).length) why.push(`branch #${c} under #${n} is not proven and closed`);
      }
      for (const h of node.holds) if (h.kind !== 'NOT_ADMITTED') why.push(`#${n} ${h.kind}: ${h.why}`);
    }
    for (const b of boxes(n)) why.push(`#${n} records an open obligation: ${b}`);
    return why;
  };
  // B1: the last open child never closes on an unproven outcome with nobody left to own the rest. Mixed-depth trees only; a flat tree keeps the existing rules.
  const mixed = all.some((n) => n !== root && !isLeaf(n));
  const residual = (n) => {
    const p = nodes.get(n).parent;
    if (!mixed || p === null || nodes.get(p).children.some((c) => c !== n && nodes.get(c).state === 'open')) return [];
    const why = missing(p, n);
    return why.length ? [`closing #${n} would leave #${p} with no open child while its outcome is unproven; first give an open Engineering Child under #${p} the residual integration or evidence work (${why.join('; ')})`] : [];
  };
  for (const node of order) {
    const n = node.issue, closed = node.state === 'closed', why = [...missing(n, n), ...(closed ? [] : residual(n))];
    if (closed && !doneState(n)) why.unshift(`#${n} was closed as ${node.stateReason ?? 'unknown'}, not completed; its obligation remains`);
    node.closure = { state: closed ? (why.length ? 'closed-unproven' : 'proven') : why.length ? 'held' : 'closable', reasons: [...new Set(why)] };
  }

  // 8. What remains and who may act.
  const coordinator = (p) => { const c = nodes.get(p)?.claim; return c?.state === 'held' ? `the session holding claim/issue-${p} (${c.owner})` : `a session that first claims #${p}`; };
  const blocked = (node) => node.holds.some((h) => h.kind !== 'NOT_ADMITTED');
  // The open PR's Checkpoint 2 as `land` reads it: a corrections-only release never authorizes landing.
  const checkpoint2 = (pr) => { const rec = s.prRecords?.[pr.number]; if (!rec) return 'unknown'; const c = cpState(rec, 2); return c.state === 'released' && correctionOnly(c.rec) ? 'corrections' : c.state; };
  const remainingFor = (node) => {
    if (node.verified) return [];
    if (node.pending) return ['closure as completed'];
    const merged = node.prs.find((p) => p.merged_at), open = node.prs.find((p) => p.state === 'open');
    if (merged) return [`reconcile merged PR #${merged.number}, which is not a verified result`, 'closure as completed'];
    return [...(open ? [] : ['one implementation PR']), 'independent approval at its final head', ...(open && checkpoint2(open) === 'released' ? [] : ['Checkpoint 2']), 'merge into the default branch', 'closure as completed'];
  };
  const nextFor = (node) => {
    const n = node.issue, has = (...k) => node.holds.filter((h) => k.includes(h.kind)), say = (actor, action, why) => ({ actor, action, why });
    const waiting = node.needs.filter((d) => !nodes.get(d.issue).complete);
    if (has('UNREADABLE').length) return say('nobody', 'read again before any dispatch', has('UNREADABLE')[0].why);
    const bad = has('PARENT_PR', 'CONFLICT', 'CYCLE', 'CHANGED_LINK', 'MISSING_PREREQUISITE', 'INVALID_FIELD', 'SHARED_PR', 'DUPLICATE_PR', 'MERGED_NOT_VERIFIED', 'CLOSED_UNFIT', 'CLOSED_WITHOUT_RESULT', 'OUT_OF_ORDER');
    if (bad.length) return say(coordinator(coordOf(node) ?? n), bad.every((h) => h.kind === 'OUT_OF_ORDER') ? 'redeliver this leaf on its prerequisite: merge a new independently approved PR for it' : 'reconcile the recorded conflict; dispatch nothing for this leaf', bad[0].why);
    if (node.verified && !blocked(node)) return say('nobody', 'none: verified', `PR #${node.result.pr} merged and approved at its final head`);
    const st = has('STALE', 'STALE_ASSIGNMENT', 'UNRELEASED');
    if (st.length) return say('engineering (plan owner), then the founder at Checkpoint 1 if a released plan must change', 'reconcile or present the plan; dispatch nothing', st[0].why);
    if (node.release.state === 'legacy') return say(coordinator(coordOf(node)), `deliver through the Parent's single integration route (\`enter ${node.parent}\`); this leaf is not dispatched separately`, node.release.why[0]);
    if (node.pending) return !mixed || node.closure.state === 'closable' ? say(coordinator(coordOf(node) ?? n), 'reconcile and close the leaf', node.pending)
      : say(coordinator(coordOf(node) ?? n), 'settle what closing it would drop, then close the leaf', node.closure.reasons.at(-1));
    if (waiting.length) return say('nobody yet', `wait for ${waiting.map((d) => `#${d.issue}`).join(', ')}`, waiting.map((d) => (isLeaf(d.issue) ? `#${d.issue}: its verified result is not available` : `#${d.issue}: the whole branch outcome is not complete (integration ${nodes.get(d.issue).integration.status})`)).join('; '));
    if (has('NOT_ADMITTED').length) return say('nobody', 'held: engineering must first provide an admitting route under the existing checkpoints', has('NOT_ADMITTED')[0].why);
    const pr = node.prs.find((p) => p.state === 'open');
    if (pr) {
      const c2 = checkpoint2(pr);
      if (c2 === 'corrections') return say('the founder', `Checkpoint 2 on PR #${pr.number}`, 'the recorded release is for corrections only and never authorizes landing; apply the released corrections, hold the revised head (`checkpoint --pr`) and obtain the founder\'s release of it');
      if (c2 === 'awaiting') return say('the founder', `Checkpoint 2 on PR #${pr.number}`, 'the PR is presented and held');
      if (c2 === 'released') return say(coordinator(coordOf(node) ?? n), `review and \`land\` PR #${pr.number} at its final head`, 'Checkpoint 2 is recorded as released; `land` still decides (head, review, wave members, protected paths)');
      return say(node.slot?.owner ? `the attempt owner (${node.slot.owner})` : coordinator(coordOf(node) ?? n), `continue PR #${pr.number}: independent review, then present Checkpoint 2`, 'an open PR exists and Checkpoint 2 is not yet recorded');
    }
    const sl = node.slot;
    if (sl?.state === 'reserved') return say(`the attempt owner (${sl.owner})`, `continue attempt ${sl.attempt}${sl.branch ? ` on ${sl.branch}` : ''}`, 'an attempt is already reserved; do not dispatch a second one');
    if (sl?.state === 'returned') return say(coordinator(coordOf(node)), `integrate the returned output of attempt ${sl.attempt}`, 'a result was returned once; do not dispatch again');
    if (node.state === 'closed') return say(coordinator(coordOf(node) ?? n), 'reconcile the closed leaf', 'closed without a verified result');
    if (node.release.by === n) return say(node.claim?.state === 'held' ? `the claim holder (${node.claim.owner})` : 'one session', `claim and \`enter ${n}\``, node.release.why[0]);
    if (node.claim?.state === 'held' && node.claim.branch) return say(`the claim holder (${node.claim.owner})`, `continue on ${node.claim.branch}`, 'an execution claim already names a branch; do not dispatch a second owner');
    return say(coordinator(coordOf(node)), `reserve \`slot ${coordOf(node)} --child ${n}\`, then dispatch one worker`, `${node.release.why[0]}; every prerequisite is verified`);
  };

  const view = (n) => {
    const node = nodes.get(n);
    return {
      issue: n, path: node.path, title: node.title, state: node.state,
      release: { state: node.release.state, by: node.release.by ?? null, plan: node.release.plan ?? null, why: node.release.why },
      digest: node.reviewedDigest === 'own' ? null : node.reviewedDigest, assignment: node.assignment,
      needs: node.needs.map((d) => ({ issue: d.issue, via: d.via, scope: isLeaf(d.issue) ? 'leaf result' : 'whole branch', satisfied: nodes.get(d.issue).complete, result: nodes.get(d.issue).result })),
      holds: node.holds.map((h) => `${h.kind}: ${h.why}`).sort(),
      closure: node.closure,
      claim: node.claim && { state: node.claim.state, owner: node.claim.owner, branch: node.claim.branch ?? null },
    };
  };
  const leaves = all.filter(isLeaf).map((n) => {
    const node = nodes.get(n), sl = node.slot;
    return { ...view(n), verified: node.verified, result: node.result,
      slot: sl && { state: sl.state, attempt: sl.attempt, owner: sl.owner, branch: sl.branch ?? null, pr: sl.pr ?? null, inputs: sl.inputs ?? [], paths: sl.paths ?? [] },
      prs: node.prs.map((p) => ({ number: p.number, state: p.merged_at ? 'merged' : p.state, head: p.head?.sha ?? null })),
      remaining: remainingFor(node),
      next: nextFor(node) };
  });
  const branches = all.filter((n) => !isLeaf(n)).map((n) => {
    const node = nodes.get(n), residual = !node.complete && node.children.every((c) => nodes.get(c).state === 'closed');
    return { ...view(n), children: node.children, outstanding: node.outstanding, integration: node.integration, complete: node.complete,
      remaining: [...(node.outstanding.length ? [`verified results of ${node.outstanding.map((x) => `#${x}`).join(', ')}`] : []), ...(node.integration.status === 'verified' ? [] : [`integration (${node.integration.status}): ${node.integration.why}`]), ...(node.state === 'closed' ? [] : ['closure as completed']),
        ...(residual ? ['every child is closed but the outcome is unproven: an open child must own the residual integration or evidence work'] : [])] };
  });
  const top = nodes.get(root);
  const next = leaves.filter((l) => !l.verified || blocked(nodes.get(l.issue))).map((l) => ({ issue: l.issue, ...l.next }));
  // Bottom-up: a proven branch is closed (successors waiting on the whole branch depend on that), and one closed without proof is named, while other work continues.
  const settle = (node) => (node.closure.state === 'closable' ? { issue: node.issue, actor: coordinator(node.parent), action: 'close this verified branch outcome as completed', why: node.integration.why }
    : node.closure.state === 'closed-unproven' ? { issue: node.issue, actor: coordinator(node.parent), action: 'reopen it, or give an open Engineering Child the missing integration or evidence work; it is not proven', why: node.closure.reasons[0] } : null);
  if (next.length) next.unshift(...[...order].reverse().filter((x) => x.parent !== null && !isLeaf(x.issue)).map(settle).filter(Boolean));
  if (top.children.length && top.release.state !== 'released') next.unshift({ issue: root, actor: top.release.state === 'unreadable' ? 'nobody' : 'engineering, then the founder at Checkpoint 1', action: 'establish the released plan before any dispatch', why: top.release.why[0] });
  // Acceptance is offered only when nothing below is incomplete and no node holds anything but the depth limit; the root's own closure may remain.
  if (top.children.length && !next.length) {
    const held = [...order].reverse().find(blocked), open = [...order].reverse().find((x) => x.parent !== null && !isLeaf(x.issue) && !x.complete);
    const uncounted = recordOnly.filter((r) => r.state !== 'closed').map((r) => `#${r.issue}`).sort();
    if (held) {
      const h = held.holds.find((x) => x.kind === 'UNREADABLE') ?? held.holds.find((x) => x.kind !== 'NOT_ADMITTED');
      next.push({ issue: held.issue, ...(h.kind === 'UNREADABLE' ? { actor: 'nobody', action: 'read again before judging the outcome' } : { actor: coordinator(held.parent ?? held.issue), action: 'reconcile the recorded conflict before judging the outcome' }), why: h.why });
    } else if (open) {
      next.push(settle(open) ?? { issue: open.issue, actor: 'engineering', action: 'own the missing integration or benefit evidence', why: open.integration.status === 'verified' ? open.closure.reasons[0] : open.integration.why });
    } else {
      const proven = top.integration.status === 'verified';
      next.push({ issue: root, actor: proven ? 'the founder (acceptance)' : 'engineering', action: proven ? 'judge the outcome against the plan criteria' : 'own the missing integration or benefit evidence',
        why: `${top.integration.why}${uncounted.length ? `; open sub-issues not counted here (not Engineering Children), check them for retained obligations: ${uncounted.join(', ')}` : ''}` });
    }
  }
  const out = {
    root, base: s.base, shape: !top.children.length ? 'single Issue' : all.every((n) => n === root || nodes.get(n).parent === root) ? 'flat' : 'mixed depth',
    plan: planSection(s.issues[root]?.body), // the root's outcome, constraints and criteria; its release state is the root's entry below
    notDerived: 'root benefit and founder acceptance are never derived from closed or verified Issues',
    next, leaves, branches, recordOnly: recordOnly.sort((a, b) => a.issue - b.issue), reasons: [...new Set(reasons)].sort(),
  };
  out.digest = sha(JSON.stringify(out));
  return out;
}

// Issue #507: may #N be closed as completed now? The view's bottom-up closure state plus the checks reported on each merge commit under it (`checks[sha]` = rows, or
// null/absent = unread, which refuses). A commit with no checks is reported, not refused (path-filtered workflows). Downstream use is reported, never inferred.
export function closeCheck(view, n, checks = {}) {
  const N = Number(n), all = [...view.leaves, ...view.branches], node = all.find((x) => x.issue === N);
  if (!node) return { issue: N, ok: false, state: null, reasons: [`#${N} is not in the tree of #${view.root}`], mergeChecks: [], downstreamUse: [], notCounted: [] };
  const under = view.leaves.filter((l) => l.path.includes(N)), reasons = [...node.closure.reasons], mergeChecks = [];
  for (const l of under) {
    if (!l.result?.merge) continue;
    const rows = checks[l.result.merge];
    mergeChecks.push({ leaf: l.issue, merge: l.result.merge, reported: rows ? rows.length : null });
    if (!rows) reasons.push(`#${l.issue}: the checks on merge commit ${l.result.merge.slice(0, 8)} could not be read (unknown is not passing)`);
    else for (const c of rows.filter((c) => !['success', 'neutral', 'skipped'].includes(c.result))) reasons.push(`#${l.issue}: check "${c.name}" on merge commit ${l.result.merge.slice(0, 8)} is ${c.result}`);
  }
  const downstreamUse = under.flatMap((l) => l.needs.filter((d) => d.scope === 'leaf result' && d.result).map((d) => ({ consumer: l.issue, producer: d.issue, merge: d.result.merge, recorded: (l.slot?.inputs ?? []).some((i) => String(i).includes(d.result.merge) || String(i).includes(d.result.head)) })));
  const subtree = new Set(all.filter((x) => x.path.includes(N)).map((x) => x.issue));
  return { issue: N, ok: !reasons.length && ['closable', 'proven'].includes(node.closure.state), state: node.closure.state, reasons, mergeChecks, downstreamUse,
    notCounted: view.recordOnly.filter((r) => r.state !== 'closed' && subtree.has(r.under)).map((r) => r.issue),
    notDerived: 'verification against the assignment on the merged result, reserved acceptance and benefit: record them before closing' };
}

// ---- read-only live reader (GET requests through `gh api` only) -----------------------------------------------------------------------------------------------
const RECORD = /^<!-- reboot-record (.*) -->\s*$/gm; // the driver's comment record form (reboot.mjs decodeRecords); only the driver identity counts
const decode = (rows, me) => rows.filter((c) => c.user?.login === me).flatMap((c) => { const m = [...String(c.body).matchAll(RECORD)].pop(); return m ? [attempt(() => JSON.parse(m[1]))].filter(Boolean) : []; });

// call(path, ...args) runs `gh api <path> ...args` with path relative to the repository ('' = the repository; 'user' = the identity) and returns stdout.
export function readTree(root, call) {
  const get = (p) => attempt(() => JSON.parse(call(p))), list = (p) => attempt(() => ghPages(call, `${p}${p.includes('?') ? '&' : '?'}per_page=100`));
  const s = { root: Number(root), me: get('user')?.login ?? null, base: get('')?.default_branch ?? null, issues: {}, sub: {}, records: {}, claims: {}, slots: {}, refsRead: true, prs: null, prComments: {}, prRecords: {} };
  const tipOf = (row) => { const m = get(`git/commits/${row.object.sha}`)?.message; return m === undefined ? null : attempt(() => JSON.parse(m)); };
  const refs = (prefix) => list(`git/matching-refs/heads/${prefix}`);
  const chain = (n) => {
    const rows = refs(`${CHAIN_PREFIX}${n}`);
    if (!rows) return null;
    const hit = rows.find((r) => r.ref === `refs/heads/${CHAIN_PREFIX}${n}`);
    if (!hit) return [];
    const commits = list(`commits?sha=${hit.object.sha}`);
    return commits ? parseChain(commits.reverse().map((c) => `${c.commit.message}\0`).join('')) : null;
  };
  const claimRows = refs('claim');
  s.refsRead = !!claimRows;
  const issueOf = (n) => { const i = get(`issues/${n}`); return i && !i.pull_request ? { number: i.number, title: i.title, state: i.state, state_reason: i.state_reason ?? null, body: i.body ?? '', parent_issue_url: i.parent_issue_url ?? null } : null; };
  const recordsOf = (n) => { const comments = list(`issues/${n}/comments`), c = chain(n); return comments && c && s.me ? mergeRecords(decode(comments, s.me), c) : null; };
  const queue = [s.root], seen = new Set();
  while (queue.length) {
    const n = queue.shift();
    if (seen.has(n)) continue;
    seen.add(n);
    s.issues[n] = issueOf(n);
    const sub = list(`issues/${n}/sub_issues`);
    s.sub[n] = sub && sub.map((x) => ({ number: x.number, title: x.title, state: x.state }));
    s.records[n] = recordsOf(n);
    for (const x of sub || []) if (CHILD_TITLE.test(x.title || '')) queue.push(x.number);
    const issue = s.issues[n], own = s.records[n] ? cpState(s.records[n], 1) : null;
    if (issue) {
      const named = own?.rec?.mapping?.items ?? parseChildField(reviewedText(issue.body, n === s.root)).items;
      for (const x of named) queue.push(x.issue, ...pathIds(x));
    }
  }
  // What is above the root is read for one decision only (is a Parent here a branch of a released plan higher up?); it adds no node, claim, slot or PR.
  const up = (n) => Number(/\/issues\/(\d+)$/.exec(s.issues[n]?.parent_issue_url || '')?.[1]) || null;
  for (let n = up(s.root), depth = 0; n && !seen.has(n) && depth < 16 && !(n in s.issues); n = up(n), depth++) { s.issues[n] = issueOf(n); s.records[n] = recordsOf(n); }
  for (const row of claimRows || []) {
    let m;
    if ((m = /^refs\/heads\/claim\/issue-(\d+)$/.exec(row.ref)) && seen.has(Number(m[1]))) s.claims[m[1]] = tipOf(row);
    else if ((m = /^refs\/heads\/claim\/slot-(\d+)-(\d+)$/.exec(row.ref)) && seen.has(Number(m[2]))) s.slots[`${m[1]}-${m[2]}`] = tipOf(row);
  }
  const prs = list('pulls?state=all');
  s.prs = prs && prs.filter((p) => prImplements(p).some((n) => seen.has(n)));
  for (const p of s.prs || []) {
    const comments = list(`issues/${p.number}/comments`);
    s.prComments[p.number] = comments;
    s.prRecords[p.number] = comments && s.me ? decode(comments, s.me) : null;
  }
  return s;
}

// The checks reported on one commit, check runs and statuses alike; null when they cannot be read completely.
export function commitChecks(sha, call) {
  const get = (p) => attempt(() => JSON.parse(call(p))), runs = get(`commits/${sha}/check-runs?per_page=100`), status = get(`commits/${sha}/status?per_page=100`);
  if (!Array.isArray(runs?.check_runs) || runs.total_count > runs.check_runs.length || !Array.isArray(status?.statuses) || status.total_count > status.statuses.length) return null;
  return [...runs.check_runs.map((r) => ({ name: r.name, result: r.status === 'completed' ? r.conclusion : r.status })), ...status.statuses.map((x) => ({ name: x.context, result: x.state }))];
}

export function runCli(argv) {
  const root = Number(argv[0]);
  if (!Number.isInteger(root) || root < 1) { console.error('usage: node lib/outcome-tree.mjs <root issue> [--repo owner/name] [--close-check <issue>]'); return 2; }
  const ri = argv.indexOf('--repo');
  const repo = ri > 0 ? argv[ri + 1] : (/github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()) || [])[1];
  const call = (path, ...a) => execFileSync('gh', ['api', path === 'user' ? 'user' : `repos/${repo}${path ? `/${path}` : ''}`, ...a], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const view = projectTree(readTree(root, call)), ci = argv.indexOf('--close-check');
  if (ci < 0) { console.log(JSON.stringify(view, null, 1)); return 0; }
  const n = Number(argv[ci + 1]);
  const merges = view.leaves.filter((l) => l.path.includes(n) && l.result?.merge).map((l) => l.result.merge);
  const out = closeCheck(view, n, Object.fromEntries(merges.map((sha) => [sha, commitChecks(sha, call)])));
  console.log(JSON.stringify(out, null, 1));
  return out.ok ? 0 : 9;
}
if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = runCli(process.argv.slice(2));
