// Founder checkpoints (Issue #252). Pure decision logic; no I/O. reboot.mjs reads and writes the records and exits 7 at a hold.
//   Checkpoint 1 (n=1): an engineering plan has been prepared for an assignment, before any implementation. Record lives on the Issue
//                       (a Campaign: its root Issue), once per assignment.
//   Checkpoint 2 (n=2): an implementation PR has been opened, before that PR proceeds toward integration. Record lives on the PR, so
//                       every implementation PR (every task PR of a Campaign included) has its own series.
// State is the newest driver `checkpoint` record per (n, location): {type:'checkpoint', n, state:'awaiting'|'released', head, ...}.
// Absence of a `released` record always means stopped, so a crash can neither lose nor silently release a checkpoint.
import { createHash } from 'node:crypto';

export const EXIT_HELD = 7;

const PARTS = [
  ['outcome', 'Intended outcome'], ['approach', 'Approach'], ['constraints', 'Binding constraints'],
  ['criteria', 'Observable completion criteria'], ['risks', 'Risks and assumptions'],
];
const labelRe = (label) => new RegExp(`(?:^|\\n)[ \\t]*(?:#{3,4}[ \\t]*|\\*\\*)[ \\t]*${label}`, 'i');
const PLACEHOLDER = /^(?:tbd|todo|n\/a|none|\.\.\.|<[^>]*>|to be (?:decided|determined|written))\W*$/i;
const norm = (t) => String(t).replace(/\s+/g, ' ').trim();

// The `## Engineering plan` section of an Issue body: from its heading to the next level-2 heading or a lone `---` line.
export function planSection(body) {
  const text = String(body || '');
  const m = /^## Engineering plan\b.*$/im.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/\n## |\n---[ \t]*(?:\n|$)/);
  return (m[0] + (end < 0 ? rest : rest.slice(0, end))).trim();
}

// Issue #357: the entry guard holds implementation unless the Issue body holds exactly one `## Engineering plan` heading (a historical or future-phase plan must live
// outside that heading). This is the single definition; presentation readiness uses it too, so a plan is never advertised as ready that entry would hold after release.
export const planHeadingCount = (body) => (String(body || '').match(/^## Engineering plan\b/gm) || []).length;
export const PLAN_HEADING_REASON = 'missing or ambiguous applicable engineering plan; reconcile the active plan, preserve historical/future phases outside it';
export const planHeadingReasons = (body) => (planHeadingCount(body) === 1 ? [] : [`${PLAN_HEADING_REASON} (the Issue body has ${planHeadingCount(body)} \`## Engineering plan\` headings, exactly one is required; rename any historical or future-phase plan heading)`]);

// Validates presence and non-placeholder content of the five required parts (and, for a multi-PR assignment, the expected
// implementation PRs, so the founder sees at Checkpoint 1 how many Checkpoint 2 stops follow). Returns {ok, errors, hash, text}.
export function parsePlan(body, { multi = false } = {}) {
  const text = planSection(body);
  if (!text) return { ok: false, errors: ['no "## Engineering plan" section'], hash: null, text: null };
  const errors = [];
  const at = [];
  for (const [key, label] of PARTS) {
    const m = labelRe(label).exec(text);
    if (!m) errors.push(`missing part: ${label}`); else at.push({ key, label, i: m.index, end: m.index + m[0].length });
  }
  at.sort((a, b) => a.i - b.i);
  at.forEach((p, k) => {
    // The first non-empty paragraph after the label must be real content (later paragraphs may hold sub-sections of any kind).
    const raw = text.slice(p.end, k + 1 < at.length ? at[k + 1].i : text.length);
    const first = raw.split(/\n[ \t]*\n/).map((c) => c.replace(/^[\s.:*()—-]+/, '').trim()).find(Boolean) || '';
    if (first.replace(/\s+/g, '').length < 20 || PLACEHOLDER.test(norm(first))) errors.push(`part has no real content: ${p.label}`);
  });
  if (multi && !/expected implementation PRs?/i.test(text)) errors.push('a multi-PR plan must state the expected implementation PRs');
  return { ok: !errors.length, errors, hash: errors.length ? null : planHash(text), text };
}
export const planHash = (text) => createHash('sha256').update(norm(text)).digest('hex').slice(0, 12);

// Replaces an existing plan section, or appends one, leaving the rest of the body untouched.
export function withPlanSection(body, section) {
  const text = String(body || ''), old = planSection(text);
  if (old) return text.replace(old, section.trim());
  return `${text.replace(/\s+$/, '')}\n\n${section.trim()}\n`;
}

// Composes the section from the five parts (the driver-drafted route and the Campaign route); validated by parsePlan before use.
export function composePlan({ title = '', outcome, approach, constraints, criteria, risks, expectedPrs }) {
  const body = (v) => (Array.isArray(v) ? v.map((x) => `- ${x}`).join('\n') : String(v || '').trim());
  return [`## Engineering plan${title ? ` — ${title}` : ''}`,
    `**Intended outcome.** ${body(outcome)}`,
    `**Approach.** ${body(approach)}`,
    ...(expectedPrs ? [`**Expected implementation PRs.** ${body(expectedPrs)}`] : []),
    `**Binding constraints.** ${body(constraints)}`,
    `**Observable completion criteria.** ${body(criteria)}`,
    `**Risks and assumptions.** ${body(risks)}`].join('\n\n');
}

// The newest checkpoint record of kind n among `records` (already scoped to one Issue or PR). {state:'none'|'awaiting'|'released', rec}
export function cpState(records, n) {
  const rec = [...(records || [])].reverse().find((r) => r && r.type === 'checkpoint' && r.n === n) || null;
  return { state: rec ? rec.state : 'none', rec };
}

// ---- Issue #357: the ONE reading of Checkpoint 1 state. The prompt hook, `enter`, `release`, `checkpoint` and `status N` all report this, from the live body and records,
// so an edit made outside any hook is seen and none of them invites approval of a stale, invalid or unrecorded plan.
const lines = (t) => String(t || '').split(/\n+|(?<=[.!?;])\s+/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
export function textDiff(before, after, limit = 8) {
  const a = lines(before), b = lines(after), A = new Set(a), B = new Set(b), cut = (x) => x.slice(0, 200);
  return { removed: a.filter((x) => !B.has(x)).slice(0, limit).map(cut), added: b.filter((x) => !A.has(x)).slice(0, limit).map(cut) };
}
// Issue #535: the next step of a held checkpoint is engineering's, not the founder's.
const INACTIVE = 'Delegated independent review is not adopted for this repository, so no reviewer is started.';
export const semanticNext = (issue, pr = null, inactive = false) => inactive ? `founder review. ${INACTIVE}` : `engineering runs \`node reboot.mjs semantic ${pr ? `--pr ${pr}` : `${issue} --by "<the founder's instruction for #${issue}>"`}\` (delegated independent review) only where the founder has adopted it for this repository; otherwise this waits for the founder`;
export function planState({ issue, body, records }) {
  const cp = cpState(records, 1), pp = parsePlan(body, { multi: !!cp.rec?.campaign });
  const errors = [...planHeadingReasons(body), ...(pp.ok ? [] : pp.errors)];
  const recorded = cp.rec?.plan ?? null, was = recorded ? `the newest record is ${cp.state} for plan ${recorded}` : 'no plan is recorded';
  const state = errors.length ? 'invalid' : cp.state === 'none' ? 'none' : recorded !== pp.hash ? 'stale' : cp.state;
  const repair = `engineering (not the founder) ${errors.length ? 'repairs the plan section, then ' : ''}runs \`node reboot.mjs checkpoint ${issue}\` and presents it`;
  const summary = {
    invalid: `the live plan is invalid (${errors.join('; ')}) and ${was}; it is NOT ready for approval`,
    none: 'no plan has been recorded for review; it is NOT ready for approval',
    stale: `the live plan ${pp.hash} is not the recorded one (${was}); it is NOT ready for approval`,
    awaiting: `plan ${pp.hash} is recorded and awaiting its independent Semantic Fidelity review`,
    released: `plan ${pp.hash} is released`,
  }[state];
  const next = state === 'released' ? 'continue under the released plan' : state === 'awaiting' ? `${semanticNext(issue)}; if the founder releases it themselves, \`node reboot.mjs release ${issue} --by "<quoted>"\``
    : `${repair}; do not ask the founder to approve it before then`;
  // A released record carries no text, so the reviewed text is read from the awaiting record of the same plan: an edit after release still shows what changed.
  const reviewed = [...(records || [])].reverse().find((r) => r?.type === 'checkpoint' && r.n === 1 && r.text && r.plan === recorded)?.text;
  const changed = ['stale', 'invalid'].includes(state) && reviewed ? textDiff(reviewed, planSection(body) || stripStatus(body)) : null;
  return { checkpoint: 1, state, plan: pp.ok ? pp.hash : null, recorded, recordState: cp.state, summary, next, ...(changed ? { changed } : {}) };
}

// ---- Issue-scoped records without Issue comments (Issue #258). Checkpoint 1 records live on a driver-owned ref chain `ckpt/issue-<n>`
// (one commit per record, the record as the commit message, same pattern as `lock/`). Records written before this change are Issue comments
// and are still read (never migrated, edited or deleted), so an existing release stays valid. Order: legacy comments are older than any chain
// record by construction (no writer posts them any more), so the chain is appended after them and wins a tie; cpState takes the newest.
export const CHAIN_PREFIX = 'ckpt/issue-';
export const mergeRecords = (legacy, chain) => [...(legacy || []), ...(chain || [])];
// `git log --reverse --format=%B%x00 <tip>` output -> records, oldest first; a message that is not a checkpoint record is ignored.
export function parseChain(log) {
  return String(log || '').split('\0').map((m) => m.trim()).filter(Boolean).flatMap((m) => { try { const r = JSON.parse(m); return r && r.type === 'checkpoint' ? [r] : []; } catch { return []; } });
}
// The Issue-body status block: one driver-maintained block, replaced, never appended (the body is a work order, not a journal).
const STATUS_RE = /<!-- ldl-status -->[\s\S]*?<!-- \/ldl-status -->\n*/;
export const stripStatus = (body) => String(body || '').replace(STATUS_RE, '');
export function withStatus(body, line, date = new Date()) {
  const one = String(line).replace(/\s+/g, ' ').trim().slice(0, 600);
  return `<!-- ldl-status -->\n> **Status (driver, ${date.toISOString().slice(0, 10)} UTC):** ${one}\n<!-- /ldl-status -->\n\n${stripStatus(body)}`;
}

// Does Checkpoint 2 hold this PR before its audit? Only an open implementation PR with commits ahead of its base, not yet merged or
// finished, and not released at a head the current head descends from. `descends`: the released head is an ancestor of (or equal to) the
// current head. A released PR continues through corrections and audit rounds with no further stop; a rewritten branch is a different PR state and is held again.
export function shouldHold({ pr, ahead, merged, final, records, descends }) {
  // No PR yet but commits ahead (a crash between work and its record, or a pre-pushed branch) is held too: the drive path opens the PR first
  // (creating a PR is not an audit) so no audit is spent before the stop (Issue #255).
  if ((pr && pr.state !== 'OPEN') || !(ahead > 0) || merged || final) return false;
  const st = cpState(records, 2);
  return st.state !== 'released' || !descends;
}

// A bare kickoff is never a release of Checkpoint 2, of a Campaign's Checkpoint 1, or of a plan the same invocation wrote. The one exception
// (Issue #252, founder clarification of 2026-11-02): for an ordinary single-PR Issue, a `Please work on #N` given AFTER the plan was prepared and
// reported releases Checkpoint 1 for that plan as it stood (see releaseCheck).
const unpolite = (by) => String(by || '').replace(/\s+/g, ' ').trim().replace(/(?:[ ]*[,.;!-]?[ ]*\b(?:please|thanks|thank you)\b)+[ .!]*$/i, '');
export const isBareKickoff = (by) => /^\W*(?:please\s+)?(?:work\s+on|do|complete|finish)\s+(?:issue\s+)?#?\d+\W*$/i.test(unpolite(by));
// The Issue number a kickoff-worded instruction names, or null.
export const kickoffIssue = (by) => { const m = /(\d+)\W*$/.exec(unpolite(by)); return isBareKickoff(by) && m ? Number(m[1]) : null; };
// Issue #357 (December 27): a release needs the WHOLE message to be one of a closed set of advancement statements, with ordinary politeness. Anything else (a refusal, an answer, a bare
// affirmation, feedback, a correction, an advancement with something added) releases nothing: nothing is interpreted, so it can only refuse. {kind, issue, pr} | null.
// `isBareKickoff` is loose on purpose (it classifies words that are never an explicit quote); a RELEASE needs the strict form: a question mark, a quote marker or a rejecting
// symbol around the same words is not the advancement statement.
const STRICT_KICKOFF = /^(?:please\s+)?(?:work\s+on|do|complete|finish)\s+(?:issue\s+)?#?(\d+)[ .!]*$/i;
export function advancement(by) {
  const k = STRICT_KICKOFF.exec(unpolite(by));
  if (k) return { kind: 'kickoff', issue: Number(k[1]), pr: null };
  const s = unpolite(by).replace(/^please[ ,]+/i, '').replace(/[ .!]+$/, '');
  let m = /^proceed(?: with (?:the plan(?: (?:on|for) #(\d+))?|#(\d+)))?(?: as written)?$/i.exec(s);
  if (m) return { kind: 'proceed', issue: Number(m[1] || m[2]) || null, pr: null, ...(/with the plan\b/i.test(s) ? { plan: true } : {}) };
  if (/^approved$/i.test(s)) return { kind: 'approved', issue: null, pr: null };
  m = /^merge (?:(?:this |the )?PR(?: #(\d+))?|#(\d+))$/i.exec(s);
  return m ? { kind: 'merge', issue: null, pr: Number(m[1] || m[2]) || null } : null;
}
// Two recorded instructions are the same when they say the same thing: punctuation, case and politeness are not a different instruction.
export function instructionKey(by) {
  const a = advancement(by);
  return a ? `${a.kind}:${a.issue ?? ''}:${a.pr ?? ''}` : String(by || '').toLowerCase().replace(/[^a-z0-9#]+/g, ' ').trim();
}
// Issue #357: what a Checkpoint 2 hold does and does not stop, said wherever a fresh session meets the hold.
export const C2_STANDING = 'Checkpoint 2 holds integration only; implementation authority under the released plan stands. Correct any shortfall against that plan and complete missing verification without asking, then hold the new head (`checkpoint --pr`). Ask the founder only about a change to scope, requirements, permissions or spending, or a consequential tradeoff. An explicit founder limit (report only, stop) still binds.';
export const ADVANCEMENT_FORMS = '`Please work on #N`, `Proceed`, `Proceed with the plan on #N` (optionally `as written`), `Approved` or `Merge PR #P`';
// Issue #357 (December 11, fourth correction): scope is established ONCE, at presentation, and then only read back. Four successive readers (main, 90f0ff91, 96bd0f9c,
// c9ca1fa2/b33f9735) each re-derived scope from plan text at release and each left a misreading ("Not **Expected implementation PRs.** One.", "One. A second follows."),
// because the hashed text (planHash hashes whitespace-collapsed text) has no paragraph or line structure to anchor a statement to, while a reader on the raw layout
// gives two readings for one hash. So the reading is taken where the layout the founder reviewed is visible and engineering owns it, bound to the plan hash by living on
// the awaiting Checkpoint 1 record (`scope: {count, line}`), and release, the bare-instruction advert and the report read that record and parse nothing.
//  - presentation (`checkpoint N`, the `work N` draft, a kickoff that records a missing awaiting record) reads the raw plan with readScopeParagraph: the paragraph that holds
//    the phrase must BE the closed field (the label, a count, an optional neutral noun phrase or `; one Checkpoint 2 stop`, a period) and the phrase may occur once;
//    otherwise the presentation is NOT READY and names the line to write (scopeReasons). Nothing is interpreted: it can only refuse;
//  - the record is never rewritten for the same plan hash, so a layout change that keeps the hash cannot change authority; a changed plan is a new hash, a new presentation and a new record;
//  - a plan presented before scope was recorded (an awaiting record without `scope`) is never single for a bare kickoff; `recover-scope` records the scope for that exact hash
//    (never over a recorded or stated count), so the earlier instruction is applied without a repeat; released plans and records are never re-read.
// Residual (records/issue-357): a correct field paragraph plus a contradiction in ANOTHER paragraph cannot be excluded by any syntax check; the report quotes the line verbatim
// and engineering is stopped at preparation by otherCountWording (detection only) for the contradictions it can name.
const COUNTS = { one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const NUM = '\\d{1,3}|' + Object.keys(COUNTS).join('|'), EM = '(?:\\*\\*|__|\\*|_)?';
// The count, optionally followed by a closed noun phrase made only of the words below and then PR (the forms already used: "One documentation PR.", "1 PR."). An ALLOW list of neutral
// nouns: any other word (a qualifier, a second PR, a reference, a clause) makes the field invalid, so it can only ever refuse.
const NEUTRAL = 'documentation|docs|engineering|focused|session-authored|session|ordinary|implementation|reviewed|corrective|code|single';
const STOP = '(?:[ ]*[;,(][ ]*(?:so[ ]+)?one[ ]+Checkpoint[ ]+2[ ]+stops?\\)?)?'; // the closed suffix real plans already use: "1; one Checkpoint 2 stop"
const COUNT_TAIL = '(' + NUM + ')(?:(?:[ ]+(?:' + NEUTRAL + ')){0,2}[ ]+(?:PRs?|pull requests?))?' + STOP + '[ ]*\\.?[ ]*' + EM + '$'; // up to the END of the paragraph
const FIELD_PARA = new RegExp('^(?:(?:[-*+]|#{1,6})[ ]+)?' + EM + '[ ]*expected implementation PRs?' + EM + '[ ]*[.:]?[ ]*' + EM + '[ ]*' + COUNT_TAIL, 'i');
const HEAD_PARA = /^#{1,6}[ ]*expected implementation PRs?[ ]*:?[ ]*$/i, COUNT_PARA = new RegExp('^' + EM + '[ ]*' + COUNT_TAIL, 'i');
const toCount = (w) => COUNTS[String(w).toLowerCase()] ?? Number(w);
export const SCOPE_TYPE = 'scope-recovery';
export const scopeLineFor = (count = 1) => `**Expected implementation PRs.** ${Object.keys(COUNTS).find((k) => COUNTS[k] === count && k !== 'single')?.replace(/^./, (c) => c.toUpperCase()) ?? count}.`;
// {state: 'single'|'multi'|'zero'|'unstated'|'invalid', count, line, why}. A pure function of the RAW plan text, used where a plan is presented (never at release).
export function readScopeParagraph(planText) {
  const raw = String(planText || '').replace(/\r\n?/g, '\n'), uses = (raw.match(/expected implementation PRs?/gi) || []).length;
  if (!uses) return { state: 'unstated', count: null, line: null, why: null };
  const paras = raw.split(/\n[ \t]*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean), i = paras.findIndex((p) => /expected implementation PRs?/i.test(p));
  if (uses > 1) return { state: 'invalid', count: null, line: null, why: `the phrase "expected implementation PRs" appears ${uses} times; only the scope field may use it` };
  const heading = HEAD_PARA.test(paras[i]), m = heading ? COUNT_PARA.exec(paras[i + 1] || '') : FIELD_PARA.exec(paras[i]);
  if (!m) return { state: 'invalid', count: null, line: paras[i].slice(0, 160), why: 'the paragraph that holds "expected implementation PRs" is not exactly the scope field (the label, a count and a period, alone in its paragraph)' };
  const n = toCount(m[1]);
  return { state: n === 1 ? 'single' : n === 0 ? 'zero' : 'multi', count: n, line: heading ? `${paras[i]} ${paras[i + 1]}` : paras[i], why: null };
}
// What a presentation records: {count, line} for a closed statement (any count), else null. The one place a plan's scope is read for authority.
export function presentedScope(planText) { const s = readScopeParagraph(planText); return s.count == null ? null : { count: s.count, line: s.line }; }
// The scope that governs a release of Checkpoint 1 for the plan as it stands: the awaiting record's own `scope` (set once, at presentation), else a recorded recovery (count 1),
// else null. Only where no awaiting record exists for this hash (a kickoff that records it in the same operation) is the text read, once, with the same reader the presentation uses.
// {count, line, source: 'presented'|'recovered'|'as it stands'} | null. A Campaign has none (its plan is multi-PR by nature).
export function effectiveScope({ cp, planHash, planText, recovered = null }) {
  if (cp?.rec?.campaign) return null;
  if (cp?.state === 'awaiting' && cp.rec?.plan === planHash) {
    const s = cp.rec.scope;
    if (s && Number.isInteger(s.count)) return { count: s.count, line: String(s.line ?? ''), source: 'presented' };
    return recovered === 1 ? { count: 1, line: null, source: 'recovered' } : null;
  }
  const p = presentedScope(planText);
  return p ? { ...p, source: 'as it stands' } : null;
}
export const scopeForRelease = ({ cp, current }) => effectiveScope({ cp, planHash: current?.planHash, planText: current?.planText, recovered: current?.recoveredScope ?? null });
// Counts that prose attaches to the phrase (a quantifier directly before it, or the first word after a label): preparation help and the recovery refusal, never authority.
export function proseCounts(planText) {
  const text = String(planText || ''), out = new Set();
  for (const m of text.matchAll(new RegExp('\\b(' + NUM + ')[ \\t]+(?:[\\w-]+[ \\t]+){0,2}?expected implementation PRs?', 'gi'))) out.add(toCount(m[1]));
  for (const m of text.matchAll(new RegExp('expected implementation PRs?(?:\\*\\*|__|\\*|_)?[ \\t]*[.:]?(?:\\*\\*|__|\\*|_)?[ \\t]*(' + NUM + ')\\b', 'gi'))) out.add(toCount(m[1]));
  return [...out].sort((a, b) => a - b);
}
const OTHER_COUNT = /(?<![#\w])(?<!Checkpoint[ \t])(?:two|three|four|five|six|seven|eight|nine|ten|[2-9]|\d{2,}|second|third|another|additional|follow-?up)\b(?:[ \t]+[\w-]+){0,3}?[ \t]+(?:PRs?|pull requests?)\b/i;
// Other wording that attaches a second or later count to PRs, read with the scope field removed. Detection only: it names the sentences; it decides nothing.
export function otherCountWording(planText, limit = 3) {
  const s = readScopeParagraph(planText), N = norm(planText), out = [];
  for (const x of (s.line ? N.replace(norm(s.line), ' ') : N).split(/(?<=[.!?])\s+/)) { if (OTHER_COUNT.test(x)) out.push(x.replace(/\s+/g, ' ').trim().slice(0, 140)); if (out.length >= limit) break; }
  return out;
}
// Backward-compatible presentation-time helpers (a plan's own closed statement; a plan with no closed statement is never single).
export function statedPrCount(planText) { const s = readScopeParagraph(planText); return { declared: s.state !== 'unstated', count: s.count }; }
export const isSinglePrPlan = (planText) => readScopeParagraph(planText).state === 'single';
// Preparation (Issue #357): engineering owns scope reconciliation before the founder sees a plan. A NEW presentation states exactly one valid scope paragraph.
// Returns reasons that stop readiness (empty = ready); the first names the exact line to write. Release never calls this, so a valid instruction is never refused for it.
export function scopeReasons(planText) {
  const s = readScopeParagraph(planText);
  if (s.state === 'single') {
    // Engineering reconciles a stated single PR with other count wording before presenting (the Issue #357 plan assigns this to engineering, not the founder). Detection only: the
    // quoted sentences are named and the plan is edited (reword, or state the real count); nothing is interpreted and the founder is never asked to decide it.
    const other = otherCountWording(planText);
    return other.length ? [`the plan states one implementation PR but also words another PR count (${other.map((x) => `"${x}"`).join('; ')}); reconcile it before presentation: reword that sentence so it is not a PR count, or state the real count in the scope field (\`${scopeLineFor(2)}\`)`] : [];
  }
  if (s.state === 'multi' || s.state === 'zero') return [];
  const pc = proseCounts(planText), hint = pc.length === 1 ? scopeLineFor(pc[0]) : scopeLineFor(1);
  const sure = pc.length === 1 ? ` (the plan's own wording reads ${pc[0]}; confirm it)` : ' (state the count the plan means)';
  return [`the plan's implementation scope is not stated as a closed field (${s.why || 'no scope field'}); write \`${hint}\` as its own paragraph${sure}, and use the phrase "expected implementation PRs" only there`];
}
// The one rule for RECORDING a scope on an awaiting Checkpoint 1 record, shared by every path that records one (presentation, an intake-prepared kickoff, a stale-record repair):
// a scope is recordable only from a plan whose statement passes the presentation reconciliation (scopeReasons), so no path can record "one" beside a contradicting count.
export const recordableScope = (planText) => (scopeReasons(planText).length ? null : presentedScope(planText));
// How a governing scope reads, for the report and the refusal: the recorded line, quoted.
export function scopeReadback(scope) {
  if (!scope) return 'no scope is recorded for this plan (it was presented before scope was recorded, or its statement is not a closed field)';
  if (scope.source === 'recovered') return 'one implementation PR (recorded by engineering for this exact plan after review; the plan\'s own statement is not a closed field)';
  const where = scope.source === 'as it stands' ? 'read from the plan as it stands, to be recorded with this release' : 'recorded when the plan was presented';
  return `${scope.count} implementation PR${scope.count === 1 ? '' : 's'}, from the plan's own line "${scope.line}" (${where})${scope.count === 1 ? '' : ' (not one)'}`;
}
// Why a kickoff-worded instruction may not release Checkpoint 1 of Issue `ref` with this plan (empty = in scope): it must name this Issue, and an
// ordinary Issue's recorded scope must be a single PR (a Campaign's plan is multi-PR by nature; each task PR keeps its own Checkpoint 2 stop).
// Issue #252: a Parent plan that maps its expected implementation PRs to a verified set of Engineering Child assignments is the one multi-PR shape a bare kickoff releases.
// `mapped` = {count, ok, reasons}: the awaiting record's mapping re-read against live evidence. Only an unchanged mapping whose Child count equals the recorded scope count
// qualifies; every other multi-PR plan (and any drifted, unreadable or unrecorded mapping) still needs explicit words.
export const mappedKickoff = (scope, mapped) => !!(mapped && mapped.ok && Number.isInteger(scope?.count) && scope.count > 1 && mapped.count === scope.count);
export function kickoffScope({ by, ref, scope = null, campaign = false, mapped = null }) {
  const reasons = [], named = kickoffIssue(by);
  if (named === null || named !== Number(ref)) reasons.push(`the instruction names #${named}, not Issue #${ref}; a kickoff releases only the Issue it names`);
  if (!campaign && scope?.count !== 1 && !mappedKickoff(scope, mapped)) reasons.push(`the plan's recorded scope is not a single implementation PR: scope is ${scopeReadback(scope)}; a kickoff releases a single-PR Issue, or a Parent whose expected PRs are mapped to verified Child assignments, only, so release it in explicit words${scope ? '' : ' (engineering can record the scope for this exact plan with `recover-scope` and apply this instruction with no repeat)'}${mapped && !mapped.ok ? `; the recorded Child mapping no longer holds: ${(mapped.reasons || []).slice(0, 4).join('; ')}` : ''}`);
  return reasons;
}
// Checkpoint 2: a kickoff names an Issue, never a PR; it reaches only a PR that implements that Issue (issues = the Issue numbers the PR references).
export function kickoff2Scope({ by, issues }) {
  const named = kickoffIssue(by), list = (issues || []).map(Number);
  return named !== null && list.includes(named) ? [] : [`the instruction names #${named}, which this PR does not implement (it implements ${list.length ? list.map((i) => `#${i}`).join(', ') : 'no referenced Issue'}); a kickoff releases only the Issue it names`];
}
// The Issues a Checkpoint 2 PR answers to for a kickoff: those its body references, the one its record names, and, when its awaiting record names the Campaign
// the instruction's Issue is the root of (campaignRoot: {id, issue}), that root Issue. A Campaign task PR implements a component Issue, yet it is the
// Campaign's stop, so `Please work on #<root>` reaches it; a PR that names another Campaign (or none) is not reached through this link.
// Issue #252: parentLink = {issue, children: [numbers]}, the Parent whose VERIFIED mapping lists the Children; a PR that implements exactly one of them also answers to that Parent's kickoff.
export function prIssues({ body, rec, campaignRoot = null, recordIssues = null, parentLink = null }) {
  const unconfirmed = issueRefs(body).length ? [] : recordRefs(body).filter((i) => !(recordIssues || []).map(Number).includes(i)); // a Refs-only PR's record never re-associates an unconfirmed or contested Issue (#299 C4)
  const out = [...issueRefs(body), ...(rec?.issue && !unconfirmed.includes(Number(rec.issue)) ? [Number(rec.issue)] : [])];
  const assoc = recordAssoc(body, recordIssues); if (assoc !== null) out.push(assoc); // Issue #299: a `Refs` association to a confirmed [record] Issue
  if (campaignRoot?.id && rec?.campaign === campaignRoot.id) out.push(Number(campaignRoot.issue));
  const impl = issueRefs(body);
  if (parentLink && impl.length === 1 && (parentLink.children || []).map(Number).includes(impl[0])) out.push(Number(parentLink.issue));
  return [...new Set(out)];
}
// The PR numbers an Issue's plan declares as work to revise, rebase or reconcile after the plan (Issue #313). Two forms, nothing broader:
// (1) explicit: a line `**Held PRs revised after this plan.** #291, #296` (the backward-compatible declaration for new plans);
// (2) legacy: only two clause shapes, an imperative `Revise|Rebase|Reconcile ... #N` and a passive `#N is|will be "revised|rebased|reconciled"` (the shapes of #287 plan revision 5 and a consumer project's #259), never a negated, deferred or kept PR; `none` after the explicit label declares nothing. Anything else declares nothing and so fails safe (refused).
// A bare mention of a PR number never declares anything; only candidate PRs are ever looked up in the result.
export function planDeclaredPrs(planText) {
  const out = new Set(), text = String(planText || '');
  // explicit label: anchored at the start of a line (markup `*`, `_`, `-` allowed before it); the rest of the line must be only `#N` items joined by `,`/`and` (or `none`)
  for (const line of text.split('\n')) {
    const m = line.match(/^[\s*_-]*held PRs? revised after (?:this )?plan[\s*_.:]*((?:#\d+(?:\s*(?:,|and|, and)\s*(?:PRs?\s+)?#\d+)*))[\s*_.]*$/i);
    if (m) for (const n of m[1].matchAll(/#(\d+)/g)) out.add(Number(n[1]));
  }
  // legacy: no negation list (prose cannot be screened by one); instead each SENTENCE (split at newline, `.`, `;`) must match one of two exact, fully anchored shapes, so
  // any extra word (instead of, except, later, only if, by someone else, ...) makes it match nothing:
  //  (A) imperative: `Revise|Rebase|Reconcile [PR(s)] #N[, #M and #K] [in place] [and present the revised head at Checkpoint 2]`;
  //  (B) passive: `[PR X (]#N[)] is|will be "revised|rebased|reconciled [in place|after X]"[ against this plan]`.
  const ref = '(?:PRs?\\s+)?#(\\d+)', list = `${ref}((?:\\s*(?:,|and|, and)\\s*(?:PRs?\\s+)?#\\d+)*)`;
  // surrounding punctuation is an ASCII allowlist (`*`, `_`, `-`, whitespace, final `.`): `?`, `~`, `<`, `>`, `|`, `!`, emoji and non-ASCII text never match
  const shapeA = new RegExp(`^[\\s*_-]*(?:revise|rebase|reconcile)\\s+${list}(?:\\s+in place)?(?:\\s+and present the revised head at Checkpoint 2)?[\\s*_.]*$`, 'i');
  const shapeB = /^[\s*_-]*(?:PR\s+[A-Za-z]\s*\()?(?:PRs?\s+)?#(\d+)\)?\s+(?:is|will be)\s+"?(?:revised|rebased|reconciled)(?:\s+in place|\s+after\s+[A-Za-z]\b)?"?(?:\s+against this plan)?[\s*_.]*$/i;
  for (const sentence of text.split(/\n|(?<=[.;])\s+/)) {
    const a = sentence.match(shapeA), b = sentence.match(shapeB);
    if (a) for (const n of sentence.matchAll(/#(\d+)/g)) out.add(Number(n[1]));
    else if (b) out.add(Number(b[1]));
  }
  return out;
}
const ckptName = (c) => (c.n === 1 ? 'Checkpoint 1 (the plan)' : `Checkpoint 2 (PR #${c.pr ?? c.ref})`);
// Which checkpoint does a bare kickoff on Issue N release? cands: [{n, ref, pr?, state, ...}] of the checkpoints for N that are not yet released.
// Exactly one: that one. None: nothing to release (the lifecycle simply advances). Several: the one whose release is uniquely determined by durable
// evidence (Issue #313), else refuse naming each and the specific ambiguity (Issue #264, decision 3). Never more than one, never a guess.
// Evidence, per candidate PR: head (live), heldHead (the head its newest record holds), base (target branch), headRef, sameRepo. ctx: {planText, planHash,
// ancestor(a, b)}. Returns {pick, reasons, why?}.
//  - plan + PRs: the plan wins only if it is awaiting at the plan as it stands, is not a Campaign's, and EVERY open PR is held at its current head and
//    declared by the plan as work to revise/reconcile after it. A PR not so declared may be a valid next action of its own, so it refuses.
//  - PRs only: the sole root of the stacked set (children target another candidate's branch and descend from its held head, verified by ancestry);
//    independent roots, cycles, stale or contradictory heads refuse.
// Issue #252 (revised 2026-12-19 under #464 disposition 6-7): Child PRs of a Parent whose released plan carries a verified mapping (candidates marked `mapped`, with `child`, `waiting`,
// `invalid`). The CURRENT WAVE is derived from the verified mapping, never from the PRs found: every unfinished Child whose prerequisites are all verified (ctx.wave, read live by the caller;
// a candidate with no unmet prerequisite also counts, so a replay needs no mapping read). One Parent instruction releases the whole wave together, and only when every member is complete,
// presented and held at its own current head: its hold is intact at that head, its association is exactly its own Child and no other open PR implements the same Child. A member that is
// still implementing (no PR yet), moved, unheld, duplicated or invalid refuses the whole wave naming each member; review never starts on partial evidence, there is no singleton bypass and
// no ordering by the founder. A member whose Checkpoint 2 is already released (a recovered, interrupted release) is satisfied and is not written again. Dependents (unmet prerequisites)
// are not part of the wave and keep their holds until verified results unlock their own later wave. Returns {pick: first member, picks: every member still to release, reasons, why}.
function pickMappedChild(list, ctx = {}, all = []) {
  const c1 = list.find((c) => c.n === 1), prs = list.filter((c) => c.n === 2 && c.mapped), others = list.filter((c) => !(c.n === 2 && c.mapped) && c !== c1);
  const prName = (c) => `PR #${c.pr ?? c.ref}`, childName = (c) => `Child #${c.child ?? '?'}`;
  const generic = `more than one checkpoint is open for this Parent (${list.map(ckptName).join('; ')}); say which one you are releasing`;
  if (others.length || list.filter((c) => c.n === 1).length > 1 || list.some((c) => c.campaign)) return { pick: null, reasons: [generic, `${(others.length ? others : list).map(ckptName).join('; ')} cannot be ordered against the mapped Child PRs, so nothing is selected`] };
  // The Parent plan itself is awaiting again (re-presented): it is next, and releasing it releases no Child PR (each keeps its own Checkpoint 2 hold).
  if (c1) {
    const edited = c1.state !== 'awaiting' ? 'Checkpoint 1 has no awaiting record, so no plan was presented' : !ctx.planHash || c1.plan !== ctx.planHash ? `the plan was edited after it was held (held ${String(c1.plan).slice(0, 12)}, now ${String(ctx.planHash || 'invalid').slice(0, 12)})` : null;
    if (edited) return { pick: null, reasons: [generic, edited] };
    return { pick: c1, reasons: [], why: `Checkpoint 1 (the Parent plan at ${String(c1.plan).slice(0, 12)}) is next: it was presented again, and ${prs.map(prName).join(', ')} stay held at their own Checkpoint 2 and are not released with it` };
  }
  // The wave could not be derived (unreadable mapping or Child evidence): refuse rather than treat it as empty, which could select a PR before its sibling is ready.
  if (ctx.waveError) return { pick: null, reasons: [generic, `the current wave could not be determined, so nothing is released: ${ctx.waveError}`] };
  const released = all.filter((c) => c.n === 2 && c.mapped && c.state === 'released' && c.child != null);
  const why = new Map(prs.map((c) => [c, []]));
  for (const c of prs) {
    if (c.invalid?.length) why.get(c).push(...c.invalid);
    if (c.state !== 'awaiting') why.get(c).push('it has no held Checkpoint 2 record, so it cannot be ordered');
    else if (!c.head || !c.heldHead) why.get(c).push('the current or held head is unknown');
    else if (c.head !== c.heldHead) why.get(c).push(`it moved from its held head ${String(c.heldHead).slice(0, 8)} to ${String(c.head).slice(0, 8)} after it was held`);
    if (prs.filter((x) => x.child === c.child).length > 1) why.get(c).push(`more than one open PR implements ${childName(c)}`);
    if (c.waiting?.length) why.get(c).push(`${childName(c)} waits on verified results of ${c.waiting.map((x) => `#${x}`).join(', ')}`);
  }
  const waveKids = [...new Set([...(Array.isArray(ctx.wave) ? ctx.wave : []).map(Number), ...prs.filter((c) => c.child != null && !c.waiting?.length).map((c) => Number(c.child))])].sort((a, b) => a - b);
  const reasons = [], picks = [], held = [];
  const pending = (Array.isArray(ctx.closurePending) ? ctx.closurePending : []).map(Number); // implementation merged, Issue still open: nothing left to review or release; engineering closes it
  for (const c of prs) if (c.child == null && why.get(c).length) reasons.push(`${prName(c)}: ${why.get(c).join('; ')}`); // an association that names no single mapped Child cannot be placed in or out of a wave
  for (const k of waveKids) {
    const mine = prs.filter((c) => Number(c.child) === k);
    if (!mine.length) { if (!released.some((c) => Number(c.child) === k)) reasons.push(`Child #${k} is in the current wave but has no presented PR yet (still implementing, or its PR is not associated with it); review does not start until every wave member is complete, presented and held`); continue; }
    for (const c of mine) { if (why.get(c).length) reasons.push(`${prName(c)} (${childName(c)}): ${why.get(c).join('; ')}`); else picks.push(c); }
  }
  for (const k of pending) held.push(`Child #${k}: its implementing PR is merged and its Issue is still open (closure pending, owned by engineering); it needs no review or release, and Children that wait on it stay held until it is verified complete`);
  for (const c of prs) if (c.child != null && c.waiting?.length) held.push(`${prName(c)} (${childName(c)}): ${why.get(c).join('; ')}`);
  if (reasons.length) return { pick: null, reasons: [generic, `the current wave (${waveKids.map((x) => `#${x}`).join(', ')}) is not ready, so nothing in it is released`, ...reasons.map((r) => `not eligible: ${r}`), ...held.map((h) => `not in the wave, stays held: ${h}`)] };
  if (!picks.length) return { pick: null, reasons: [generic, ...held.map((h) => `not eligible: ${h}`)] };
  picks.sort((a, b) => Number(a.child) - Number(b.child));
  // Every member of the wave (released ones included) so a recovered, interrupted release still records the whole wave on the last member it writes (#476 reviewer note 2).
  const members = [...picks, ...released.filter((c) => waveKids.includes(Number(c.child)))].map((c) => ({ pr: c.pr, child: c.child, head: c.state === 'released' ? (c.heldHead ?? c.head) : c.head })).sort((a, b) => Number(a.child) - Number(b.child));
  return { pick: picks[0], picks, members, reasons: [], why: `the current wave (${waveKids.map((x) => `Child #${x}`).join(', ')}) is complete, presented and held at each member's own current head: ${picks.map((c) => `${prName(c)} (${childName(c)}) at ${String(c.head).slice(0, 8)}`).join(', ')} are released together${released.length ? `; already released and not written again: ${released.map((c) => prName(c)).join(', ')}` : ''}${held.length ? `. Not in the wave, still held: ${held.join('; ')}` : ''}` };
}
export function pickCheckpoint(cands, ctx = {}) {
  const list = (cands || []).filter((c) => c.state !== 'released');
  if (!list.length) return { pick: null, reasons: [] };
  if (list.some((c) => c.n === 2 && c.mapped)) return pickMappedChild(list, ctx, cands || []); // Issue #252: before the single-candidate shortcut, so a lone Child PR is still checked
  if (list.length === 1) return { pick: list[0], reasons: [] };
  const generic = `more than one checkpoint is open for this Issue (${list.map(ckptName).join('; ')}); say which one you are releasing`;
  const why = [], refuse = () => ({ pick: null, reasons: [generic, ...why] });
  const c1 = list.find((c) => c.n === 1), prs = list.filter((c) => c.n === 2);
  if (list.filter((c) => c.n === 1).length > 1 || list.some((c) => c.campaign)) return refuse();
  const prName = (c) => `PR #${c.pr ?? c.ref}`;
  for (const c of prs) {
    if (c.state !== 'awaiting') why.push(`${prName(c)} has no held Checkpoint 2 record, so it cannot be ordered`);
    else if (!c.head || !c.heldHead) why.push(`${prName(c)}: the current or held head is unknown`);
    else if (c.head !== c.heldHead) why.push(`${prName(c)} moved from its held head ${String(c.heldHead).slice(0, 8)} to ${String(c.head).slice(0, 8)} after it was held`);
  }
  if (c1) {
    if (c1.state !== 'awaiting') why.push('Checkpoint 1 has no awaiting record, so no plan was presented');
    else if (!ctx.planHash || c1.plan !== ctx.planHash) why.push(`the plan was edited after it was held (held ${String(c1.plan).slice(0, 12)}, now ${String(ctx.planHash || 'invalid').slice(0, 12)})`);
    const declared = planDeclaredPrs(ctx.planText);
    // Issue #357: a recorded dependency (`dependency-recovery`) bound to this exact plan hash and to the PR's held head is an ordering input like the declaration.
    const recorded = (c) => (ctx.recorded || []).some((r) => r.plan === c1.plan && Number(r.pr) === Number(c.pr ?? c.ref) && r.heldHead === c.heldHead);
    for (const c of prs) if (!declared.has(Number(c.pr ?? c.ref)) && !recorded(c)) why.push(`the plan does not declare ${prName(c)} as work to revise or reconcile after it, so ${prName(c)} may be a valid next action of its own`);
    if (why.length) return refuse();
    return { pick: c1, reasons: [], why: `Checkpoint 1 (the plan at ${String(c1.plan).slice(0, 12)}) is next: the plan declares ${prs.map(prName).join(', ')} as work to revise or reconcile after it, and each is still held at its current head, so releasing any of them now would approve work the plan supersedes; the PR holds stay in force` };
  }
  const bad = prs.filter((c) => c.state !== 'awaiting' || !c.head || c.head !== c.heldHead);
  if (bad.length) return refuse();
  const need = new Map(prs.map((c) => [c, []]));
  for (const child of prs) for (const base of prs) {
    if (child === base || !child.sameRepo || child.base !== base.headRef) continue;
    if (typeof ctx.ancestor === 'function' && ctx.ancestor(base.heldHead, child.head)) need.get(child).push(base);
  }
  const roots = prs.filter((c) => !need.get(c).length);
  if (!roots.length) { why.push('the PRs depend on one another in a cycle; none is first'); return refuse(); }
  if (roots.length > 1) { why.push(`${roots.map(prName).join(' and ')} are independent: no plan or stacking order puts one before the other, so either could be the next action`); return refuse(); }
  const root = roots[0], seen = new Set([root]), walk = (c) => { for (const x of prs) if (!seen.has(x) && need.get(x).includes(c)) { seen.add(x); walk(x); } };
  walk(root);
  if (seen.size !== prs.length) { why.push('some PRs are not connected to the base PR by verified stacking'); return refuse(); }
  return { pick: root, reasons: [], why: `${prName(root)} is next: ${prs.filter((c) => c !== root).map(prName).join(', ')} ${prs.length > 2 ? 'are' : 'is'} stacked on it (targets its branch and descends from its held head), so it must be released first; the later holds stay in force` };
}

// ---- Issue #357: dependency completeness before presentation, and recovery of an omitted dependency.
// Readiness: would the ordinary kickoff release select Checkpoint 1 for this plan? It runs the very selector `release` uses over the open PRs that implement
// the Issue plus a hypothetical awaiting Checkpoint 1, so a presentation is advertised only when the supported release path can already order it.
// Issue #357 (December 8 planning): does an existing `reboot/issue-N` branch make presenting a plan "retroactive"? Only when it holds implementation work that no
// session PR already carries. The Dec 7 incident (#280) was a convention-named branch whose tip was the first commit of the session PR, so it blocked a legitimate
// plan revision. Fail closed: no readable tip or ancestry, or a driver task PR on the branch itself, keeps the veto. Pure: the caller reads GitHub.
//   tip: branch tip sha or null (no branch); branch: the branch name; prs: open PRs implementing N as { headRef, head }; ancestor(a, b): a is in b's history.
export function conventionBranchVeto({ branch, tip, prs = [], ancestor }) {
  if (tip === null || tip === undefined) return { veto: false, reason: null };
  if (!/^[0-9a-f]{40}$/.test(String(tip))) return { veto: true, reason: `branch ${branch} exists but its tip could not be read` };
  if (prs.some((x) => x.headRef === branch)) return { veto: true, reason: `branch ${branch} is the head of an open driver task PR` };
  const carrier = prs.find((x) => { try { return !!ancestor(tip, x.head); } catch { return false; } });
  if (carrier) return { veto: false, reason: null, carriedBy: carrier.pr ?? null };
  return { veto: true, reason: `branch ${branch} holds work no open PR for the Issue carries` };
}
export function dependencyReadiness({ planText, planHash, issue, prCands = [], recorded = [], ancestor }) {
  const c1 = { n: 1, ref: issue, state: 'awaiting', plan: planHash };
  const r = pickCheckpoint([c1, ...prCands], { planText, planHash, recorded, ancestor });
  const held = prCands.filter((c) => c.state !== 'released').map((c) => Number(c.pr ?? c.ref));
  if (r.pick && r.pick.n === 1) return { ready: true, selects: 1, heldPrs: held, reasons: [], why: r.why || null };
  return { ready: false, selects: r.pick ? r.pick.n : null, heldPrs: held, reasons: r.reasons.length ? r.reasons : [`an ordinary instruction would select ${r.pick ? `Checkpoint ${r.pick.n}` : 'nothing'}, not this plan`] };
}
// Records on the Issue chain that are not checkpoints. Both are inert for authority: parseChain ignores them, they only inform ordering and recovery.
export const DEP_TYPE = 'dependency-recovery', ATTEMPT_TYPE = 'instruction-attempt';
export function parseExtras(log) {
  return String(log || '').split('\0').map((m) => m.trim()).filter(Boolean).flatMap((m) => { try { const r = JSON.parse(m); return r && [DEP_TYPE, ATTEMPT_TYPE, SCOPE_TYPE].includes(r.type) ? [r] : []; } catch { return []; } });
}
// Flattens recorded dependencies to the {plan, pr, heldHead} entries the selector consumes.
export const recordedDeps = (extras) => (extras || []).filter((r) => r.type === DEP_TYPE && Array.isArray(r.prs)).flatMap((r) => r.prs.map((p) => ({ plan: r.plan, pr: Number(p.pr), heldHead: p.heldHead })));
// The words recorded for this plan, plus anything recorded for the Issue after the first of them (a later direction kept while the plan was invalid has no plan hash).
export function attemptsFor(extras, issue, plan) {
  const mine = (extras || []).filter((r) => r.type === ATTEMPT_TYPE && Number(r.issue) === Number(issue)), from = mine.findIndex((r) => r.plan === plan);
  return from < 0 ? [] : mine.slice(from);
}

// May an omitted dependency be recorded for the presented plan, and is the founder's instruction established? Never edits or re-hashes the plan, never releases.
// cp: cpState(issue Checkpoint 1); plan: {ok, hash}; presented: hash the session reported; prCands: kickoff candidates (PRs only); extras: parseExtras of the chain.
export function recoveryCheck({ issue, cp, plan, presented, prCands = [], evidence, extras = [], ancestor }) {
  const reasons = [], pending = prCands.filter((c) => c.state !== 'released');
  if (!plan?.ok) reasons.push('the plan no longer validates');
  if (cp.state === 'released') reasons.push('Checkpoint 1 was already released; nothing to recover and no second release is written');
  else if (cp.state !== 'awaiting') reasons.push('no Checkpoint 1 was presented (no awaiting record)');
  else if (cp.rec?.campaign) reasons.push('a Campaign\'s plan is never recovered by this path');
  else if (plan?.ok && cp.rec.plan !== plan.hash) reasons.push(`the plan was edited after it was presented (held ${String(cp.rec.plan).slice(0, 12)}, now ${plan.hash}); a substantive change is re-presented, not recovered`);
  if (!presented || String(presented).length < 7 || !plan?.hash || !plan.hash.startsWith(String(presented).toLowerCase())) reasons.push('--presented must state the plan hash the founder reviewed and it must equal the plan as it stands');
  if (String(evidence || '').trim().length < 20) reasons.push('--evidence must state, with provenance, why the dependency was already settled for the reviewed plan (at least 20 characters)');
  if (!pending.length) reasons.push('no open unreleased PR implements this Issue, so there is no dependency to record');
  for (const c of pending) {
    if (c.state !== 'awaiting' || !c.head || !c.heldHead) reasons.push(`PR #${c.pr} has no readable held Checkpoint 2 record, so its order cannot be established`);
    else if (c.head !== c.heldHead) reasons.push(`PR #${c.pr} moved from its held head ${String(c.heldHead).slice(0, 8)} to ${String(c.head).slice(0, 8)}; the dependency is not recorded over a moved head`);
  }
  const declared = planDeclaredPrs(plan?.text), have = recordedDeps(extras).filter((d) => d.plan === plan?.hash);
  const missing = pending.filter((c) => !declared.has(Number(c.pr)) && !have.some((d) => d.pr === Number(c.pr) && d.heldHead === c.heldHead));
  // Review of PR #358 (B1): free-text evidence must never turn a competing PR into a recorded dependency. Exactly one undeclared PR may be recovered, and the evidence must name it.
  if (missing.length > 1) reasons.push(`${missing.map((c) => `#${c.pr}`).join(' and ')} are both undeclared open PRs; free-text evidence cannot establish that more than one is a dependency of this plan, so nothing is recorded and the competing PRs need a founder decision`);
  else if (missing.length === 1 && !new RegExp(`#${Number(missing[0].pr)}(?!\\d)`).test(String(evidence || ''))) reasons.push(`--evidence must name PR #${missing[0].pr} (the dependency being recorded) with its provenance`);
  // The founder's instruction: only a durable attempt record for this exact plan establishes one. Several different instructions are ambiguous and hold.
  const attempts = attemptsFor(extras, issue, plan?.hash);
  const distinct = [...new Set(attempts.map((a) => String(a.by).trim()))];
  const instruction = distinct.length === 1 && isBareKickoff(distinct[0]) && kickoffIssue(distinct[0]) === Number(issue) ? distinct[0] : null;
  const instructionNote = !attempts.length ? 'no durable record of a founder instruction for this plan exists, so none is established: the dependency may be recorded but nothing is released' : distinct.length > 1 ? 'several different instructions were recorded for this plan; none is uniquely applicable, so nothing is released' : instruction ? null : 'the recorded instruction is not a kickoff naming this Issue; nothing is released';
  const attempt = instruction ? attempts.at(-1) : null;
  const saved = extras.filter((r) => r.type === DEP_TYPE && r.issue === Number(issue) && r.plan === plan?.hash);
  const dependency = saved.length === 1 ? saved[0] : null;
  const target = dependency?.prs?.length === 1 ? dependency.prs[0] : null;
  const resume = !missing.length && target && attempt && dependency.originalPlan === cp.rec?.plan &&
    dependency.chronology === 'retrospective' && Date.parse(attempt.at) <= Date.parse(dependency.correctedAt) &&
    !declared.has(target.pr) && pending.some((c) => c.pr === target.pr && c.headRef === target.headRef && c.heldHead === target.heldHead)
    ? dependency : null;
  if (!reasons.length && !missing.length && !resume) reasons.push('every open PR is already declared or recorded; the release path needs no recovery');
  if (!reasons.length && missing.length && saved.length) reasons.push('the existing recovery no longer matches the held dependencies');
  return { ok: !reasons.length, reasons, missing, resume, instruction, instructionNote, attempt, attempts: attempts.length };
}

// Issue #357: recover the prior founder instruction for a presented plan whose scope statement is not a closed field, WITHOUT editing, re-hashing or re-presenting it.
// Engineering records (inert, bound to the exact plan hash and the evidence) that the plan states one implementation PR; the one durable `instruction-attempt`
// for that plan then releases it through the ordinary `release` path. It never overrides a stated count of 0 or 2+, a plan whose own wording attaches another
// count to the phrase, an edited plan, a Campaign or a released checkpoint. Strength: a session-quoted assertion on a shared identity, like recover-dependency.
export function scopeRecoveryCheck({ issue, cp, plan, presented, evidence, extras = [] }) {
  const reasons = [];
  if (!plan?.ok) reasons.push('the plan no longer validates');
  if (cp.state === 'released') reasons.push('Checkpoint 1 was already released; nothing to recover and no second release is written');
  else if (cp.state !== 'awaiting') reasons.push('no Checkpoint 1 was presented (no awaiting record)');
  else if (cp.rec?.campaign) reasons.push('a Campaign\'s plan is never recovered by this path');
  else if (plan?.ok && cp.rec.plan !== plan.hash) reasons.push(`the plan was edited after it was presented (held ${String(cp.rec.plan).slice(0, 12)}, now ${plan.hash}); a changed plan is re-presented, not recovered`);
  if (!presented || String(presented).length < 7 || !plan?.hash || !plan.hash.startsWith(String(presented).toLowerCase())) reasons.push('--presented must state the plan hash the founder reviewed and it must equal the plan as it stands');
  if (String(evidence || '').trim().length < 20) reasons.push('--evidence must state, with provenance, why the plan the founder reviewed states exactly one implementation PR (at least 20 characters)');
  // Faithfulness: recovery only FILLS an absent scope. A scope recorded at presentation is never overridden, and a plan whose own closed statement is a count other than one is never recovered as one.
  if (cp.state === 'awaiting' && cp.rec?.scope) reasons.push(`the presented record already carries the scope (${cp.rec.scope.count} implementation PR(s), "${cp.rec.scope.line}"); a recorded scope is never overridden, and a bare instruction applies as recorded`);
  const s = plan?.ok ? readScopeParagraph(plan.text) : { state: 'invalid' };
  if (plan?.ok && (s.state === 'multi' || s.state === 'zero')) reasons.push(`the plan states ${s.count} implementation PR(s) in a closed line; a recorded scope never overrides a stated count, so it is released in explicit words`);
  const other = plan?.ok && s.state === 'single' ? otherCountWording(plan.text) : [];
  if (other.length) reasons.push(`the plan states one implementation PR but also words another PR count (${other.map((x) => `"${x}"`).join('; ')}); it is not recovered as one: engineering reconciles it and re-presents, as at presentation`);
  const pc = plan?.ok ? proseCounts(plan.text).filter((c) => c !== 1) : [];
  if (pc.length) reasons.push(`the plan's own wording attaches another count (${pc.join(', ')}) to the scope phrase; it is not recovered as one`);
  const attempts = attemptsFor(extras, issue, plan?.hash);
  const distinct = [...new Set(attempts.map((a) => String(a.by).trim()))];
  const instruction = distinct.length === 1 && isBareKickoff(distinct[0]) && kickoffIssue(distinct[0]) === Number(issue) ? distinct[0] : null;
  const instructionNote = !attempts.length ? 'no durable record of a founder instruction for this plan exists, so none is established: the scope may be recorded but nothing is released' : distinct.length > 1 ? 'several different instructions were recorded for this plan; none is uniquely applicable, so nothing is released' : instruction ? null : 'the recorded instruction is not a bare kickoff naming this Issue, so it is not applied';
  const saved = extras.filter((r) => r.type === SCOPE_TYPE && Number(r.issue) === Number(issue) && r.plan === plan?.hash);
  return { ok: !reasons.length, reasons, instruction, instructionNote, attempt: instruction ? attempts.at(-1) : null, resume: saved.length === 1 ? saved[0] : null };
}

// Read-back (Issue #264, behavior 1): is the newest record the awaiting record for the artifact as it now stands? expect: {plan} | {head}.
export function readBack(records, n, expect) {
  const st = cpState(records, n);
  if (st.state !== 'awaiting') return { ok: false, reason: `the newest Checkpoint ${n} record is ${st.state}, not awaiting` };
  const want = n === 1 ? ['plan', st.rec.plan] : ['head', st.rec.head];
  if (expect?.[want[0]] !== want[1]) return { ok: false, reason: `the newest Checkpoint ${n} record names ${want[0]} ${String(want[1]).slice(0, 12)}, not ${String(expect?.[want[0]]).slice(0, 12)}` };
  // Issue #252: a presentation that maps Child assignments is ready only when the newest record reads back with exactly that mapping (Parent, count, Child ids, assignment digests and edges).
  if (n === 1 && expect?.mapping !== undefined && st.rec.mapping?.digest !== expect.mapping) return { ok: false, reason: `the newest Checkpoint 1 record carries mapping ${String(st.rec.mapping?.digest ?? 'none').slice(0, 12)}, not the presented ${String(expect.mapping).slice(0, 12)}` };
  return { ok: true, reason: null };
}
// Stale-bookkeeping repair (Issue #264, behavior 2): may a bare kickoff record `awaiting` for the artifact as it stands, and release it, in one operation?
// Only when authoritative state establishes that the instruction applies to the exact artifact already presented. Never for a Campaign, an
// already-released checkpoint, or anything the presenting session did not name (presented = the plan hash / PR head it reported, quoted).
// cp: cpState; current: {planHash|head, baseHead (Issue: default-branch head now), planText, issues}. Returns {ok, applies, stale, reasons}.
export function repairCheck({ n, cp, by, ref, current, presented, driverPr = false }) {
  const stale = cp.state === 'none' ? `no Checkpoint ${n} record existed` : `the newest Checkpoint ${n} record named ${n === 1 ? `plan ${String(cp.rec?.plan).slice(0, 12)}` : `head ${String(cp.rec?.head).slice(0, 8)}`}, not the artifact as it stands`;
  const now = n === 1 ? current?.planHash : current?.head;
  const mismatch = cp.state === 'awaiting' && (n === 1 ? cp.rec?.plan !== now : cp.rec?.head !== now);
  if (advancement(by)?.kind !== 'kickoff' || cp.state === 'released' || !(cp.state === 'none' || mismatch)) return { ok: false, applies: false, stale: null, reasons: [] };
  const reasons = [];
  reasons.push(...(n === 1 ? kickoffScope({ by, ref, scope: scopeForRelease({ cp, current }), campaign: !!cp.rec?.campaign, mapped: current?.mapped }) : kickoff2Scope({ by, issues: current?.issues })));
  if (n === 1 && cp.rec?.campaign) reasons.push('a Campaign\'s plan is never repaired by a kickoff; release it in explicit words');
  if (driverPr) reasons.push('a driver-owned PR is held by the driver itself; its record is not repaired by a kickoff');
  if (!now) reasons.push(n === 1 ? 'the plan no longer validates' : 'the PR head could not be read');
  if (!presented) reasons.push(`the checkpoint record is stale (${stale}) and no presented ${n === 1 ? 'plan hash' : 'head'} was stated, so it cannot be established that the founder reviewed the artifact as it stands; pass --presented with the ${n === 1 ? 'plan hash' : 'head'} the report named`);
  else if (String(now).toLowerCase().indexOf(String(presented).toLowerCase()) !== 0 || String(presented).length < 7) reasons.push(`the presented ${n === 1 ? 'plan hash' : 'head'} ${presented} is not the artifact as it stands now (${String(now).slice(0, n === 1 ? 12 : 8)}); it changed after the report, so it is held for another review`);
  if (n === 1 && cp.state === 'awaiting' && cp.rec?.head && current?.baseHead && cp.rec.head !== current.baseHead) reasons.push(`the default branch moved since the record (${String(cp.rec.head).slice(0, 8)} to ${String(current.baseHead).slice(0, 8)}); held for another review`);
  return { ok: !reasons.length, applies: true, stale, reasons };
}
export const validBy = (by) => String(by || '').trim().length >= 12 && !isBareKickoff(by);

// Decides one release. cp: cpState(...) for the target; current: {head (n=2, read from GitHub), planHash (n=1, of the plan as it stands now) | null}.
// Returns {ok, action:'release'|'rehold'|'refuse', reasons}. A moved head is never released: the founder reviewed another head.
// Issue #342: a Checkpoint 2 release the founder limited to corrections (`release --scope corrections`, record `scope: 'corrections'`). It permits revising the
// held head and nothing else: any revised head is held again by `checkpoint --pr` (the driver records the awaiting hold itself), and it never authorizes `land`.
export const CORRECTION_SCOPE = 'corrections';
export const correctionOnly = (rec) => rec?.scope === CORRECTION_SCOPE;
// Does a released record keep carrying to `head`? A correction-scoped release carries only to the head it released.
// Issue #535: a delegated clearance is a judgment of one exact head, so it carries to no other; the revised head is reviewed again. A founder release keeps carrying to descending corrections.
export const releaseCarries = (rec, head) => (!correctionOnly(rec) && !rec?.delegated) || (rec.head === head && (!rec.delegated || rec.delegated.artifact === head));

export function releaseCheck({ n, cp, by, current, corrections, ref, scope: releaseScope }) {
  const reasons = [];
  if (releaseScope !== undefined && releaseScope !== CORRECTION_SCOPE) return { ok: false, action: 'refuse', reasons: [`--scope accepts only "${CORRECTION_SCOPE}"`] };
  if (releaseScope) {
    if (n !== 2) return { ok: false, action: 'refuse', reasons: ['--scope corrections applies to Checkpoint 2 only'] };
    if (isBareKickoff(by) || !validBy(by)) return { ok: false, action: 'refuse', reasons: ['--scope corrections needs the founder\'s explicit instruction quoted in --by (a bare kickoff releases the whole lifecycle, never a correction-only scope)'] };
    // Narrowing an unscoped release at the same head only restricts it, so it is permitted: the founder's limit can arrive after a release was recorded.
    if (cp.state === 'released' && !correctionOnly(cp.rec) && current?.head === cp.rec.head) return { ok: true, action: 'release', reasons: [], kickoff: false, narrowed: true };
    return { ok: false, action: 'refuse', reasons: ['--scope corrections only narrows an existing unscoped release at the live head; an awaiting PR already permits authorized corrections'] };
  }
  // A kickoff-worded release (Issue #252 clarification; extended by Issue #264): the artifact must already have been reported (an `awaiting` record
  // exists) and be unchanged. Checkpoint 1: the plan hash equals the plan as it stands (an Issue: single-PR plan; a Campaign: its own plan).
  // Checkpoint 2: the PR implements the Issue the kickoff names and its head equals the head held (a moved head is re-held, not released).
  const kick = advancement(by)?.kind === 'kickoff';
  // Issue #526: a PR with no Issue in this repository answers to its own number and to no other.
  const own = current?.issues?.length ? current.issues : [cp.rec?.pr].filter(Boolean);
  const scope = !kick ? [] : n === 1 ? kickoffScope({ by, ref, scope: scopeForRelease({ cp, current }), campaign: !!cp.rec?.campaign, mapped: current?.mapped }) : kickoff2Scope({ by, issues: own });
  const eligible = kick && cp.state === 'awaiting' && !scope.length;
  const kickoff = eligible && (n === 1 ? !!current?.planHash && cp.rec?.plan === current.planHash : current?.head === cp.rec?.head);
  if (cp.state === 'none') return { ok: false, action: 'refuse', reasons: [`no Checkpoint ${n} is awaiting here`] };
  if (cp.state === 'released') return { ok: false, action: 'refuse', reasons: [`Checkpoint ${n} was already released${cp.rec?.head ? ` at ${String(cp.rec.head).slice(0, 8)}` : ''}`] };
  if (n === 2 && eligible && current?.head !== cp.rec.head) return { ok: false, action: 'rehold', reasons: [`PR head is ${String(current?.head).slice(0, 8)}, not the ${String(cp.rec.head).slice(0, 8)} that was held for review; held again at the current head, still stopped`] };
  const adv = advancement(by);
  if (!kickoff && (kick || !adv)) reasons.push(kick ? `--by is only a bare kickoff, which releases a checkpoint only for the unchanged artifact that was already reported${scope.length ? '' : n === 1 ? ' (the plan was edited after the report)' : ''}; here a release is the founder's explicit instruction, quoted` : `--by releases only when the whole message is an advancement statement (${ADVANCEMENT_FORMS}); a refusal, answer, bare "yes", feedback or an instruction with something added releases nothing. Revise what it asks, present the result and let the founder approve that`);
  else if (!kickoff) {
    const prNo = cp.rec?.pr ?? current?.pr ?? null, named = [ref, ...(current?.issues || [])].filter((x) => x != null).map(Number);
    if (n === 1 && adv.kind === 'merge') reasons.push('a merge instruction approves a pull request, not an engineering plan');
    if (n === 2 && adv.plan) reasons.push('`Proceed with the plan` approves an engineering plan, not the integration of a pull request');
    if (n === 1 && adv.issue !== null && ref != null && adv.issue !== Number(ref)) reasons.push(`the instruction names #${adv.issue}, not Issue #${ref}`);
    if (n === 2 && adv.pr !== null && prNo != null && adv.pr !== Number(prNo)) reasons.push(`the instruction names PR #${adv.pr}, not PR #${prNo}`);
    if (n === 2 && adv.issue !== null && !(named.length ? named : [Number(prNo)]).includes(adv.issue)) reasons.push(`the instruction names #${adv.issue}, which this PR does not implement`);
  }
  if (!kickoff && scope.length && (n === 2 || cp.rec?.plan === current?.planHash)) reasons.push(...scope);
  if (n === 1 && !current?.planHash) reasons.push('the plan no longer validates');
  if (n === 1 && corrections) reasons.push('--corrections applies to Checkpoint 2 only');
  if (n === 1 && current?.mapped && !current.mapped.ok && cp.state === 'awaiting') reasons.push(`the Child assignments mapped by this plan no longer read as reviewed (${(current.mapped.reasons || []).slice(0, 4).join('; ')}); the plan is presented again, not released`);
  if (reasons.length) return { ok: false, action: 'refuse', reasons };
  if (n === 2 && current?.head !== cp.rec.head) return { ok: false, action: 'rehold', reasons: [`PR head is ${String(current?.head).slice(0, 8)}, not the ${String(cp.rec.head).slice(0, 8)} that was held for review; held again at the current head, still stopped`] };
  return { ok: true, action: 'release', reasons: [], kickoff };
}

export const awaitingRecord = (n, f) => ({ type: 'checkpoint', n, state: 'awaiting', ...f });
export const releasedRecord = (n, aw, f) => ({ type: 'checkpoint', n, state: 'released', head: aw.head ?? null,
  ...(n === 1 ? { plan: f.plan, ...(aw.plan !== f.plan ? { awaitingPlan: aw.plan } : {}), ...(aw.code ? { code: aw.code } : {}) } : { pr: aw.pr, ...(Array.isArray(aw.protectedPaths) ? { protectedPaths: aw.protectedPaths } : {}) }),
  task: aw.task ?? null, campaign: aw.campaign ?? null, by: f.by, ...(f.delegated ? { delegated: f.delegated } : {}), ...(f.kickoff ? { kickoff: true } : {}), ...(f.corrections ? { corrections: f.corrections } : {}), ...(f.scope ? { scope: f.scope } : {}), ...(f.recovery ? { recovery: f.recovery } : {}),
  ...(n === 1 && (f.mapping ?? aw.mapping) ? { mapping: f.mapping ?? aw.mapping } : {}), ...(n === 2 && (f.parent ?? aw.parent) ? { parent: f.parent ?? aw.parent } : {}) });

// Checkpoint 2 report: the five items the founder reviews with ChatGPT. Built from facts the driver read, never from a session's say-so.
// A warning can narrow reporting only. It never decides release or landing.
export const noMergeNotice = (pr) => /\bdo not merge\b/i.test(pr.title || '');
export function reportN2(x) {
  const checks = x.checkRuns?.length ? x.checkRuns.map((c) => `${c.name}: ${c.status === 'completed' ? c.conclusion : c.status}`).join('; ') : 'none reported';
  return [`### Checkpoint 2: preliminary report (implementation PR #${x.pr}${x.task ? `, task \`${x.task}\`` : ''}${x.campaign ? ` of Campaign \`${x.campaign}\`` : ''})`,
    `Integration is held for an independent Semantic Fidelity review at this head. This comment provides preliminary evidence.`,
    `- **PR:** #${x.pr}, **current head:** \`${x.head}\``,
    `- **What changed:** ${x.diffStat || '(no diff summary)'}`,
    `- **Preliminary verification:** ${x.checkCmd ? `task check \`${x.checkCmd}\` run by the driver at this head: ${x.checkOk ? 'PASSED' : `FAILED (${x.checkWhy || 'see log'})`}` : 'no task check run by the driver'}. PR check runs reported by GitHub: ${checks}.`,
    `- **Known limitations:** ${x.limitations}`,
    `- **Outstanding obligations:** ${x.obligations.join('; ')}.`,
    `- **Driver-protected paths changed:** ${x.protectedPaths?.length ? `${x.protectedPaths.join(', ')}${x.noMerge ? '' : `. Your \`Please work on #${x.issue ?? 'N'}\` (or an explicit instruction to merge this PR, naming it) is also the founder authorization \`land --founder\` requires, for exactly these paths, including at later heads that descend from this one (review corrections inside the authorized scope need no new approval; the final head is independently reviewed and landed pinned); paths added later, materially expanded scope, a rewritten branch, spending limits and permissions are not covered and still apply`}` : 'none'}.`,
    ...(x.parent ? [`- **Parent mapping (Issue #252):** this PR implements Child #${x.parent.child} of Parent #${x.parent.issue}${x.parent.plan ? `, released plan \`${String(x.parent.plan).slice(0, 12)}\`` : ''}${x.parent.verified ? ', mapping and assignment verified live' : `, mapping NOT verified (${(x.parent.reasons || []).slice(0, 3).join('; ') || 'unreadable'})`}. \`Please work on #${x.parent.issue}\` releases this PR together with every other member of its current wave, only when all are complete, presented and held at their own heads; dependents stay held until verified results unlock their wave.`] : []),
    ...(x.since ? [`- **Revision:** this replaces the reviewed head \`${String(x.since.head).slice(0, 8)}\`. Changes since then: ${x.since.changes || 'not stated by the session; state them when presenting'}.${x.since.newProtected?.length ? ` Newly affected protected paths: ${x.since.newProtected.join(', ')}.` : ''} Earlier approval does not carry to this head.${x.since.correctionOnly && !x.noMerge ? ' The earlier release was limited to corrections only: landing or merge still requires a release at the revised head.' : ''}`] : []),
    ...(x.cost != null ? [`- **Cost so far:** $${Number(x.cost).toFixed(2)}.`] : []),
    ...(x.noMerge ? [] : [`- **Standing engineering duty:** ${C2_STANDING}`]),
    x.noMerge ? 'DO NOT MERGE. Keep this PR held. This report requests no release.' : `\nNext: ${x.inactive ? `founder review of PR #${x.pr}. ${INACTIVE} The founder may act on PR` : `${semanticNext(x.issue, x.pr)}. Findings return to engineering; no founder action is needed unless that review names a decision reserved to the founder${x.protectedPaths?.length ? ' or, as here, the PR changes driver-protected paths, which only the founder authorizes' : ''}. The founder may also act directly on PR`} #${x.pr} at \`${String(x.head).slice(0, 8)}\`: ${x.issue ? `\`Please work on #${x.issue}\` (or an explicit instruction to merge this PR) authorizes the remaining engineering lifecycle at this head; ` : 'proceed (an explicit instruction to merge this PR authorizes the remaining engineering lifecycle), '}ask for corrections, reject, or redirect in ordinary words (a correction revises this PR and holds it here again; it never releases it).`].join('\n');
}

export function reportN1(x) {
  return [`### Checkpoint 1: HELD for ${x.inactive ? 'founder' : 'independent Semantic Fidelity'} review (${x.campaign ? `Campaign \`${x.campaign}\`, root Issue` : 'Issue'} #${x.issue})`,
    `The engineering plan is in the Issue body ("Engineering plan", hash \`${x.plan}\`). ${x.dependencies?.heldPrs?.length ? 'Work under the earlier release is open; nothing under this plan is created before release' : 'No implementation exists; nothing is created before release'}${x.campaign ? ' and the Campaign is not activated' : ''}.${x.ready ? ` Checkpoint record read back: awaiting for plan \`${x.plan}\`.` : ''}`,
    ...(x.since ? [`- **Revision:** this replaces the reviewed plan \`${x.since.plan}\`. Changes since then: ${x.since.changes || 'not stated by the session; state them when presenting'}. Earlier approval does not carry to this plan.`] : []),
    ...(x.dependencies?.heldPrs?.length ? [`- **Ordering verified before this presentation (Issue #357):** an ordinary \`Please work on #${x.issue}\` selects Checkpoint 1 only; ${x.dependencies.heldPrs.map((n) => `PR #${n}`).join(', ')} stay held at Checkpoint 2 and are revised under this plan, with their own separate stop.`] : []),
    ...(x.planText != null && !x.campaign ? [`- **Scope (Issue #357, recorded once when the plan was presented; a bare instruction reads this record, never the text):** ${scopeReadback(x.scope ?? null)}. A bare instruction releases only a single-PR reading.${otherCountWording(x.planText).length ? ` Other PR-count wording in the plan, for your review: ${otherCountWording(x.planText).map((s) => `"${s}"`).join('; ')}.` : ''}`] : []),
    ...(x.mapping ? [`- **Child mapping (Issue #252, read live and recorded once with this presentation):** ${x.mapping.count} Child assignment(s), mapping digest \`${String(x.mapping.digest).slice(0, 12)}\`: ${x.mapping.items.map((c) => `#${c.issue} (assignment ${c.digest.slice(0, 8)}${c.path?.length ? `, under branch ${c.path.map((p) => `#${p.issue} ${p.digest.slice(0, 8)}`).join(' > ')}` : ''}${c.after.length ? `, after ${c.after.map((a) => `#${a}`).join(', ')}` : ''})`).join('; ')}. \`Please work on #${x.issue}\` releases this plan only while every Child, native link, assignment digest, count and prerequisite edge still reads exactly as shown; it advances no Child PR, and each Child PR still stops at its own Checkpoint 2.`] : []),
    ...(x.amendment ? [`- **Amendment of a released nested plan (Issue #506):** ${x.amendment.reason ? `nothing released earlier is carried while this waits: ${x.amendment.reason}` : `while this waits, the earlier release \`${x.amendment.from}\` still covers the unchanged leaves ${x.amendment.kept.map((n) => `#${n}`).join(', ') || '(none)'}; held until you release this: ${x.amendment.held.map((n) => `#${n}`).join(', ') || 'none'}; newly listed and not yet authorized: ${x.amendment.added.map((n) => `#${n}`).join(', ') || 'none'}`}.`] : []),
    ...(x.expectedPrs != null ? [`- Expected Checkpoint 2 stops: ${x.expectedPrs} (one per implementation PR).`] : []),
    x.inactive ? `\nNext: founder review of this plan. ${INACTIVE} Decide:` : `\nNext: ${semanticNext(x.issue)}. Findings return to engineering for correction and recheck. No founder action is needed unless that review names a decision reserved to the founder. The founder may also decide directly:`,
    x.campaign
      ? `Founder option: review the plan on #${x.issue}: \`Please work on #${x.issue}\` releases this plan (activation then follows under the Campaign record; every task PR still stops at Checkpoint 2, and acceptance stays yours), or change or reject it in ordinary words.`
      : x.planText != null && x.scope?.count !== 1 && !x.mapping
        // Issue #347: a bare kickoff releases a single-PR plan only (kickoffScope), so never advertise it for a plan it cannot release.
        ? `Founder option: review the plan on #${x.issue}: it expects more than one implementation PR, or its scope is not a closed field, so a bare \`Please work on #${x.issue}\` does not release it; release it in explicit words (for example "proceed with the plan on #${x.issue} as written"), or change or reject it in ordinary words (a change revises the plan and holds it here again).`
        : `Founder option: review the plan on #${x.issue}: \`Please work on #${x.issue}\` authorizes implementation of this plan through opening the PR; or change or reject it in ordinary words (a change revises the plan and holds it here again; it never releases it).`].join('\n');
}

// `land` gate for a session PR. prRecords/issueRecords: decoded driver records ({[issue]: records}). Returns {reasons, note}.
// A session PR must reference its Issue (intake requires an Issue before implementation); landGate refuses one that does not (Issue #255).
export function issueRefs(body) {
  return [...new Set([...String(body || '').matchAll(/\b(?:implements|closes|fixes|resolves)\s+#(\d+)/gi)].map((m) => Number(m[1])))];
}
// Does this Checkpoint 2 record list every protected file the PR changes? A record without a list discloses nothing (fail closed).
export const disclosesProtected = (rec, protectedFiles = []) => !protectedFiles.length || (Array.isArray(rec?.protectedPaths) && protectedFiles.every((f) => rec.protectedPaths.includes(f)));
// Issue #299: record-only association. A PR with no implementing reference and exactly one `Ref|Refs #N` is associated with N for the Checkpoint 2 lifecycle
// only when N is a confirmed open `[record]` Issue (recordIssues: numbers the driver read live; unreadable is absent, fail closed). `Refs` never authorizes.
export const recordRefs = (body) => [...new Set([...String(body || '').matchAll(/\brefs?\s+#(\d+)/gi)].map((m) => Number(m[1])))];
export const isRecordIssue = (title) => /^\s*\[record\]/i.test(String(title || ''));
export function recordAssoc(body, recordIssues) {
  if (issueRefs(body).length) return null;
  const refs = recordRefs(body), set = new Set((recordIssues || []).map(Number));
  return refs.length === 1 && set.has(refs[0]) ? refs[0] : null;
}
// Issue #299 (C4): the open PRs, released or not, whose association with record Issue `issue` is `Refs` alone. More than one is ambiguous and refused everywhere.
export const recordPrsFor = (prs, issue) => (prs || []).filter((p) => !issueRefs(p.body).length && recordRefs(p.body).length === 1 && recordRefs(p.body)[0] === Number(issue)).map((p) => p.number);
// Issue #252: parentAuth = {[child]: {applies, ok, reasons, parent, plan}} read live by the caller (lib/parent-map.mjs parentAuthority). A Child whose own Checkpoint 1 is not released is
// covered only by its Parent's released plan with a mapping that still holds, an unchanged assignment and verified prerequisites; the Child PR keeps its own Checkpoint 2.
export function landGate({ body, prRecords, issueRecords, descends, head, protectedFiles = [], recordIssues = null, parentAuth = null, waveHold = [], foreign = [] }) {
  const impl = issueRefs(body), assoc = recordAssoc(body, recordIssues), refs = impl;
  if (!refs.length && assoc === null && !foreign.length) { // Issue #526: `foreign` = verified owners in another repository (lib/reference.mjs foreignOwners)
    const loose = recordRefs(body);
    return { reasons: [loose.length ? `the PR body only mentions ${loose.map((i) => `#${i}`).join(', ')} with \`Refs\`, which associates a PR with exactly one open [record] Issue and never authorizes anything (${loose.length > 1 ? 'more than one Issue is referenced' : 'that Issue is not a confirmed open [record] Issue, or another open PR also `Refs` it'}); a session PR must reference its executable Issue (\`Implements|Closes|Fixes|Resolves #N\`) so both founder checkpoints can be checked` : 'the PR body references no Issue (`Implements|Closes|Fixes|Resolves #N`); a session PR must reference its executable Issue so both founder checkpoints can be checked (a `Refs #N` line associates a PR with an open [record] Issue only and never authorizes)'], note: null };
  }
  const reasons = [], pr = cpState(prRecords, 2);
  if (pr.state !== 'released') reasons.push(`Checkpoint 2 not released for this implementation PR (${pr.state === 'none' ? 'never held' : 'awaiting its independent Semantic Fidelity review'})`);
  else if (correctionOnly(pr.rec)) reasons.push('Checkpoint 2 was released for corrections only (Issue #342); it never authorizes landing. Hold the revised head (`checkpoint --pr`) and obtain the founder\'s release of it');
  else if (pr.rec.delegated && (pr.rec.head !== head || pr.rec.delegated.artifact !== head)) reasons.push(`Checkpoint 2 was cleared by a delegated review of ${String(pr.rec.delegated.artifact ?? pr.rec.head).slice(0, 8)}, and the PR head is now ${String(head).slice(0, 8)}; the changed work is reviewed again (\`semantic --pr\`)`);
  else if (!descends) reasons.push('the PR head no longer descends from the head the founder released; it must be held again for review');
  // The Checkpoint 2 report must have listed every protected path the PR changes (the founder reviewed them). The released record carries the
  // list from the hold it released. A record with no list (held before disclosure was recorded) cannot show the founder saw the paths: fail closed.
  const listed = pr.rec?.protectedPaths;
  if (pr.state === 'released' && !disclosesProtected(pr.rec, protectedFiles)) {
    const unlisted = Array.isArray(listed) ? protectedFiles.filter((f) => !listed.includes(f)) : protectedFiles;
    if (unlisted.length) reasons.push(`protected path(s) changed that the Checkpoint 2 report did not list: ${unlisted.join(', ')}${Array.isArray(listed) ? '' : ' (the record carries no list)'}; hold the PR again (\`checkpoint --pr\`) for review`);
  }
  reasons.push(...waveHold);
  for (const f of foreign) if (!f.ok) reasons.push(`owner ${f.repo}#${f.n}: ${f.why}`);
  const viaParent = [];
  for (const n of refs) {
    if (cpState(issueRecords?.[n], 1).state === 'released') continue;
    const pa = parentAuth?.[n];
    if (pa?.applies && pa.ok) { viaParent.push(`#${n} under Parent #${pa.parent}'s released plan ${String(pa.plan).slice(0, 12)}`); continue; }
    reasons.push(`Checkpoint 1 not released for Issue #${n}${pa?.reasons?.length ? ` (${pa.reasons.slice(0, 4).join('; ')})` : ''}`);
  }
  // A kickoff release of Checkpoint 2 whose report listed the protected paths is the founder authorization `land` needs for exactly those paths (Issue #264,
  // decision 4). Founder decision 2026-11-02 (supersedes the exact-head requirement added in review round 1): a descending head (review corrections inside the authorized scope) keeps the reference; the descends reason above refuses a rewritten branch and the disclosure check refuses any unlisted path and a record with no list. Independent review of the final head is checked by `land` itself.
  const founderRef = pr.state === 'released' && pr.rec.kickoff && protectedFiles.length && !reasons.length && disclosesProtected(pr.rec, protectedFiles) ? `${pr.rec.by} (kickoff release of Checkpoint 2 at ${String(pr.rec.head).slice(0, 8)}, listed paths: ${pr.rec.protectedPaths.join(', ')})` : null;
  return { reasons, note: pr.state === 'released' ? `Checkpoint 2 released at ${String(pr.rec.head).slice(0, 8)}${viaParent.length ? `; Checkpoint 1 inherited: ${viaParent.join(', ')}` : ''}${foreign.length ? `; Checkpoint 1 from ${foreign.map((f) => `${f.repo}#${f.n}`).join(', ')}` : ''}` : null, founderRef, ...(foreign.length ? { foreign } : {}) };
}

// Activation must see the plan the founder released: the Campaign Issue's current plan hash must equal the hash in the released Checkpoint 1 record
// (Issue #255). Returns a refusal reason or null.
export function activationPlanReason({ released, issueBody }) {
  const cur = parsePlan(issueBody, { multi: true });
  if (!released?.plan) return 'the released Checkpoint 1 record carries no plan hash; run prepare again and have the founder release the plan';
  if (!cur.ok || cur.hash !== released.plan) return 'the plan in the Campaign Issue body was edited after release (hash differs from the released one); release the edited plan (node reboot.mjs release <campaign-id> --by "<founder instruction>") before activating';
  return null;
}

// Every outstanding checkpoint, oldest first, for status/resume output. items: [{ref, records, n}]
export const outstanding = (items) => items.map((i) => ({ i, st: cpState(i.records, i.n) })).filter((x) => x.st.state === 'awaiting')
  .map((x) => ({ n: x.i.n, ref: x.i.ref, ...(x.st.rec.pr ? { pr: x.st.rec.pr } : {}), head: x.st.rec.head ?? null, plan: x.st.rec.plan ?? null }));
