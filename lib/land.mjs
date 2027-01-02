// Deterministic audited landing of one reviewed session PR (Issue #214). No model call decides anything: `evaluate` is a pure
// function of live GitHub state, `land` reads that state through an injected `io`, refuses with recorded reasons or merges pinned to the
// head SHA it evaluated (GitHub answers 409 if the branch moved). It never writes an allow rule or retries a denied merge.
// Review convention: an independent reviewer posts a PR comment containing the line
//   <!-- ldl-review head=<full 40-hex head sha> verdict=approve|blocking reviewer=<reviewer id> -->
// The full 40-hex head is the only accepted form (Issue #314): a short or otherwise malformed marker is refused with a reason naming it.
// `git ldl review-marker <PR> --head <reviewed full head> --verdict ... --reviewer ID [--resolves COMMENT_ID,...]` prints the exact line for the head the reviewer reviewed (refused if the live head differs); `review-state <PR>` shows how this module reads the PR's markers.
// A blocking finding is cleared only by its own reviewer's later approval, or by a later independent (non-author) approval at the current head that names the finding's comment id: `... reviewer=<id> resolves=<comment id>[,<id>] -->`. An unrelated approval clears nothing.
// The PR author is identified by `<!-- ldl-author <id> -->` or a `Claude-Session: <url>` line in the PR body. GitHub identity is shared, so
// "different participant" is a recorded-marker check (reviewer id differs from every author id), not proof of independence.
import { planSection, issueRefs } from './checkpoint.mjs';
export const PROTECTED = ['reboot.mjs', 'campaigns/', 'tasks/', '.github/'];
const OK_CHECK = new Set(['success', 'neutral', 'skipped']);
const REVIEW_RE = /^<!--\s*ldl-review\s+head=([0-9a-f]{40})\s+verdict=(approve|blocking)\s+reviewer=(\S+?)(?:\s+resolves=(\d+(?:,\d+)*))?\s*-->\s*$/gim;
const commentId = (c) => String(c.id ?? /issuecomment-(\d+)/.exec(c.url || '')?.[1] ?? '');

export const isProtected = (path) => PROTECTED.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));

export function authorIds(body = '') {
  const ids = new Set();
  for (const m of String(body).matchAll(/<!--\s*ldl-author\s+(\S+?)\s*-->/gi)) ids.add(m[1].toLowerCase());
  for (const m of String(body).matchAll(/^\s*Claude-Session:\s*\S*?(session_\w+|[\w-]+)\s*$/gim)) ids.add(m[1].toLowerCase());
  return ids;
}

export function parseReviews(comments = []) { // [{id, url, body, createdAt}] -> [{head, verdict, reviewer, url, at}] in posted order
  const out = [];
  for (const c of comments) for (const m of String(c.body || '').matchAll(REVIEW_RE)) out.push({ head: m[1].toLowerCase(), verdict: m[2].toLowerCase(), reviewer: m[3].toLowerCase(), resolves: m[4] ? m[4].split(',') : [], url: c.url, id: commentId(c), at: c.createdAt });
  return out;
}

// Issue #314: a marker-shaped line (starts with `<!-- ldl-review`) that REVIEW_RE does not accept is reported, never normalized, padded or matched by
// prefix. It counts as neither approval nor stale; it refuses landing and closure (a malformed `blocking` marker must not be silently ignored) and
// the refusal names the comment and what is wrong. `problem` explains the first defect found in the line.
const MARKER_START_RE = /^<!--\s*ldl-review\b/i, MARKER_LINE_RE = new RegExp(REVIEW_RE.source, 'i');
function markerProblem(line) {
  const head = /\bhead=(\S*)/i.exec(line), verdict = /\bverdict=(\S*)/i.exec(line), reviewer = /\breviewer=(\S*)/i.exec(line);
  if (!head) return 'no `head=` field';
  if (!/^[0-9a-f]{40}$/i.test(head[1])) return `head \`${head[1].slice(0, 48)}\` is ${head[1].length} characters, not a full 40-hex SHA (a short or partial head is never accepted or padded)`;
  if (!verdict || !/^(approve|blocking)$/i.test(verdict[1])) return `verdict \`${verdict ? verdict[1].slice(0, 20) : ''}\` is not \`approve\` or \`blocking\`${verdict ? '' : ' (field missing)'}`;
  if (!reviewer || !reviewer[1] || reviewer[1].startsWith('-->')) return 'no `reviewer=` id';
  return 'fields are not exactly `head=<40-hex> verdict=approve|blocking reviewer=<id> [resolves=<comment id>[,<id>]]` followed by `-->` on one line';
}
export function malformedReviewMarkers(comments = []) { // [{id, url, body, createdAt}] -> [{url, line, problem, reviewer|null, verdict|null, headField|null, index}] (index = comment position, posted order)
  const out = [];
  comments.forEach((c, index) => { for (const raw of String(c.body || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (MARKER_START_RE.test(line) && !MARKER_LINE_RE.test(line)) {
      const r = /\breviewer=([^\s>]+)/i.exec(line), v = /\bverdict=(approve|blocking)\b/i.exec(line), h = /\bhead=([^\s>]*)/i.exec(line);
      out.push({ url: c.url, id: commentId(c), line: line.trim().slice(0, 120), problem: markerProblem(line), reviewer: r && !r[1].startsWith('--') ? r[1].toLowerCase() : null, verdict: v ? v[1].toLowerCase() : null, headField: h ? h[1].toLowerCase() : null, index });
    }
  } });
  return out;
}
// Where a malformed marker points, read only to decide whether it could still hide a blocking finding about THIS head, never to accept it: `other` (its head
// field is a full 40-hex SHA that is not the current head, so it is historical, like a stale well-formed marker) or `current` (anything else, including a short, over-long or mistyped head: it might be about this head).
const malformedScope = (m, head) => (m.headField && /^[0-9a-f]{40}$/.test(m.headField) && m.headField !== head ? 'other' : 'current');
const noteMalformed = (n) => (n && n.length ? ` (${n.length} malformed marker(s) are not approvals: ${n.slice(0, 3).map((m) => `${m.url || 'comment'}: ${m.problem}`).join(' | ')}; post one well-formed marker at the full current head, e.g. via \`git ldl review-marker <PR> --head <full head reviewed> --verdict approve|blocking --reviewer <id>\`)` : '');
const findingList = (open) => open.slice(0, 3).map((f) => `${f.url || 'comment'}${f.problem ? `: ${f.problem} [${f.line}]` : ` by ${f.reviewer}`}`).join(' | ') + (open.length > 3 ? ` | +${open.length - 3} more` : '');
export const malformedReason = (malformed) => `${malformed.length} malformed review marker(s) are not accepted (never normalized, padded or matched by prefix; never an approval; a malformed blocking marker cannot be ignored): ${findingList(malformed)}; ${RESOLVE_HINT}`;
export const RESOLVE_HINT = 'it stays open until an independent reviewer, who need not be the original one, investigates it and approves with the marker\'s `resolves=<comment id>` naming it (`git ldl review-marker <PR> --head <full head reviewed> --verdict approve --reviewer <id> --resolves <comment id>`); an unrelated approval does not clear it';

// Deterministic producer: the one place the marker line is written. Strict: refuses anything the parser would not accept, so a short or
// padded head, an unknown verdict or a reviewer id with whitespace can never be produced and then silently dropped at `land`.
export function reviewMarker({ head, verdict, reviewer, resolves }) {
  const h = String(head || '').toLowerCase(), v = String(verdict || '').toLowerCase(), r = String(reviewer || ''), ids = [].concat(resolves ?? []).map(String);
  if (!/^[0-9a-f]{40}$/.test(h)) throw new Error(`review marker needs the full 40-hex head SHA (got ${h.length} characters)`);
  if (v !== 'approve' && v !== 'blocking') throw new Error('review marker verdict must be `approve` or `blocking`');
  if (!r || /\s/.test(r) || r.includes('-->')) throw new Error('review marker needs a reviewer id without whitespace or `-->`');
  if (ids.some((i) => !/^\d+$/.test(i)) || (ids.length && v !== 'approve')) throw new Error('`resolves` takes numeric PR comment ids and only an `approve` verdict can resolve a finding');
  const line = `<!-- ldl-review head=${h} verdict=${v} reviewer=${r}${ids.length ? ` resolves=${ids.join(',')}` : ''} -->`;
  if (parseReviews([{ body: line }]).length !== 1) throw new Error('internal: the produced marker is not recognized by the parser');
  return line;
}

// Independent-review state at one head (shared by `evaluate` and the closure guard): recorded-marker check, not proof of independence.
// One rule for every open blocking finding (a well-formed `blocking` marker at this head, or a malformed one that could still be a blocking finding about it):
// it stays open, in posted order, until (a) the same reviewer posts a later approval (well-formed findings), (b) a later NON-AUTHOR approval at this head names
// its comment id in `resolves=`, which is an explicit disposition by a reviewer who need not be the original one, or (c) the head moves for a well-formed or full-40-hex-head finding (a new head needs a new
// review; the old finding is then historical, like any stale marker). A different reviewer's unrelated approval clears nothing. Malformed markers are never
// approvals and are never erased; an `approve` or other-head one hides nothing (`notObstructing`). `resolved` records what was cleared and by whom.
export function reviewState(head, authors, comments) {
  head = String(head || '').toLowerCase();
  const events = [];
  comments.forEach((c, index) => { for (const m of parseReviews([c])) events.push({ ...m, index, ok: true }); });
  const malformedAll = malformedReviewMarkers(comments);
  for (const m of malformedAll) events.push({ ...m, index: m.index, ok: false });
  events.sort((x, y) => x.index - y.index);
  const stale = parseReviews(comments).filter((r) => r.head !== head).length, approvals = [], self = [], open = [], resolved = [], notObstructing = [];
  for (const e of events) {
    if (!e.ok) {
      const scope = malformedScope(e, head);
      if (e.verdict === 'approve') notObstructing.push({ ...e, why: 'approve verdict: not an approval, hides no blocking finding' });
      else if (scope === 'other') notObstructing.push({ ...e, why: 'names another head: historical' });
      else open.push({ ...e, malformed: true });
    } else if (e.head === head) {
      if (e.verdict === 'blocking') open.push({ ...e, malformed: false });
      else if (authors.has(e.reviewer)) self.push(e);
      else {
        approvals.push(e);
        for (let i = open.length - 1; i >= 0; i--) {
          const f = open[i];
          if ((!f.malformed && f.reviewer === e.reviewer) || (f.id && e.resolves.includes(f.id))) { resolved.push({ ...f, by: e.reviewer, byUrl: e.url }); open.splice(i, 1); }
        }
      }
    }
  }
  const malformed = open.filter((f) => f.malformed), blocking = new Set(open.filter((f) => !f.malformed).map((f) => f.reviewer));
  return { blocking, approvals, stale, self, malformed, resolved, notObstructing, openFindings: open };
}

// Issue #387: diagnostics for unreadable landing evidence. Pure helpers: the caller injects `gh(args)` (returns stdout, throws on failure) and
// `clean(text)` (the redaction/truncation path), so nothing here reaches GitHub itself and the evidence reads stay deterministic to test.
// Every unreadable result still refuses; the only change is that the refusal names the route outcome and a sanitized cause.
export const causeText = (e, clean = (t) => String(t).slice(0, 200)) => {
  const raw = String((e && (e.stderr || e.message)) || e || 'unknown error').trim().split('\n').find((l) => l.trim()) || 'unknown error';
  return clean(raw.replace(/^Command failed:\s*/, '')).slice(0, 200);
};
const resolvedFlag = (x) => x.isResolved === true || x.is_resolved === true || x.resolved === true;
const isThreadList = (l) => Array.isArray(l) && l.every((x) => x && typeof x === 'object' && !Array.isArray(x));
// Reads the unresolved review-thread count: the CCR route first, then the GraphQL fallback when the CCR route errors or answers with a shape it
// does not recognise (earlier, an unrecognised shape never reached the fallback). A valid empty list is `empty`; a GraphQL page that says more
// threads exist (`hasNextPage`) is `incomplete`, never counted as complete. Returns {unresolved: n|null, routes: [{route, outcome, cause?}], note}.
export function readReviewThreads({ gh, slug, n, clean }) {
  const [owner, name] = slug.split('/'), routes = [];
  const tryRoute = (route, fn) => {
    try { const r = fn(); routes.push({ route, outcome: r.outcome, ...(r.cause ? { cause: r.cause } : {}) }); return r; }
    catch (e) { routes.push({ route, outcome: 'error', cause: causeText(e, clean) }); return null; }
  };
  const ccr = tryRoute('ccr/review_threads', () => {
    const t = JSON.parse(gh(['api', `repos/${slug}/pulls/${n}/ccr/review_threads`]));
    const list = Array.isArray(t) ? t : t && typeof t === 'object' ? [t.review_threads, t.threads, t.nodes].find(Array.isArray) : undefined;
    if (!isThreadList(list)) return { outcome: 'unrecognized shape' };
    return { outcome: list.length ? 'ok' : 'empty', unresolved: list.filter((x) => !resolvedFlag(x)).length };
  });
  if (ccr && ccr.unresolved !== undefined) return { unresolved: ccr.unresolved, routes, note: summarizeRoutes(routes) };
  const gql = tryRoute('graphql', () => {
    const q = `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${Number(n)}){reviewThreads(first:100){pageInfo{hasNextPage}nodes{isResolved}}}}}`;
    const rt = JSON.parse(gh(['api', 'graphql', '-f', `query=${q}`]))?.data?.repository?.pullRequest?.reviewThreads;
    if (!rt || !isThreadList(rt.nodes) || typeof rt.pageInfo?.hasNextPage !== 'boolean') return { outcome: 'unrecognized shape' };
    const unresolved = rt.nodes.filter((x) => x.isResolved !== true).length;
    if (rt.pageInfo.hasNextPage) return { outcome: 'incomplete', cause: 'more than 100 review threads; the first page is not the whole list', unresolved };
    return { outcome: rt.nodes.length ? 'ok' : 'empty', unresolved };
  });
  // An incomplete page that already shows unresolved threads still refuses with the true count; one that shows none must not pass as empty.
  const unresolved = gql && gql.outcome !== 'incomplete' ? gql.unresolved : gql && gql.unresolved > 0 ? gql.unresolved : null;
  return { unresolved: unresolved ?? null, routes, note: summarizeRoutes(routes) };
}
export const summarizeRoutes = (routes) => routes.map((r) => `${r.route}: ${r.outcome}${r.cause ? ` (${r.cause})` : ''}`).join('; ');

// Runs one named checkpoint-evidence substep; a failure is rethrown labelled so the refusal names the substep that failed, not "checkpoint records".
export const substep = (label, fn, clean) => { try { return fn(); } catch (e) { throw Object.assign(new Error(`${label}: ${causeText(e, clean)}`), { substep: label }); } };
export const checkpointReadFailure = (e) => ({ reasons: [`Checkpoint records could not be read (unknown is not passing): ${e && e.substep ? e.message : `unlabelled failure: ${causeText(e)}`}`], note: null });

// state: {pr:{state,draft,merged,mergeable,head,headRef,body}, files:[path], comments, formalReviews:[{state,commit}], unresolvedThreads:n,
//         checks:{runs:[{name,status,conclusion}], statuses:[{context,state}], prWorkflows:[{path,filters|unsure}]|n|null}, founderAuthorized:string|null}
export function evaluate(s) {
  const reasons = [], seen = {}; const p = s.pr || {};
  if (p.merged || p.state !== 'open') reasons.push(`PR is not open (${p.merged ? 'merged' : p.state})`);
  if (p.draft) reasons.push('PR is a draft');
  if (p.mergeable === false) reasons.push('PR is not mergeable (conflicts)');
  else if (p.mergeable == null) reasons.push('mergeability is not yet known to GitHub; retry');
  if (/^campaign\//.test(p.headRef || '')) reasons.push('Campaign PR: landing it is a founder act (accept), refused');
  if (/^reboot\/issue-/.test(p.headRef || '') && s.driverTask !== false) reasons.push('driver-owned `work N` PR: the driver lands it with its own audit, refused');
  if (!/^[0-9a-f]{40}$/i.test(p.head || '')) reasons.push('head SHA unknown');

  const prot = (s.files || []).filter(isProtected); seen.files = (s.files || []).length;
  if (prot.length && !s.founderAuthorized) reasons.push(`touches driver-protected path(s) without founder authorization: ${prot.join(', ')}`);
  if (prot.length && s.founderAuthorized) seen.protectedAuthorizedBy = s.founderAuthorized;

  const head = String(p.head || '').toLowerCase(), authors = authorIds(p.body);
  const { blocking, approvals, stale, self, malformed, notObstructing, openFindings } = reviewState(head, authors, s.comments);
  if (malformed.length) reasons.push(malformedReason(malformed));
  if (blocking.size) reasons.push(`unresolved blocking review finding at the current head by: ${[...blocking].join(', ')} (comment ${openFindings.filter((f) => !f.malformed).map((f) => f.id || f.url).join(', ')}; ${RESOLVE_HINT})`);
  if (!approvals.length) reasons.push(`no independent approving review at the current head ${head.slice(0, 8)}${stale ? ` (${stale} review(s) are for another head)` : ''}${self.length ? ` (${self.length} review(s) carry the PR author's own marker and do not count)` : ''}${noteMalformed(notObstructing)}`);
  const formalBad = (s.formalReviews || []).filter((r) => r.state === 'CHANGES_REQUESTED' && String(r.commit || '').toLowerCase() === head);
  if (formalBad.length) reasons.push('a formal GitHub review requests changes at the current head');
  if (s.unresolvedThreads == null) reasons.push(`unresolved review threads could not be read${s.threadsNote ? `: ${s.threadsNote}` : ''}`);
  else if (s.unresolvedThreads > 0) reasons.push(`${s.unresolvedThreads} unresolved review thread(s)`);
  if (!authors.size) reasons.push('PR carries no author marker (`Claude-Session:` line or `<!-- ldl-author <id> -->` in the body), so reviewer independence cannot be compared; add one');
  if (s.duplicates) reasons.push(...s.duplicates.reasons); // one implementation owner per Issue (Issue #297); absent = not evaluated
  if (s.checkpoint) { reasons.push(...s.checkpoint.reasons); if (s.checkpoint.note) seen.checkpoint = s.checkpoint.note; } // founder checkpoints (Issue #252): lib/checkpoint.mjs landGate; absent = not evaluated
  if (s.threadsNote && s.unresolvedThreads === 0) seen.threads = s.threadsNote;
  seen.review = approvals.length ? { reviewer: approvals[approvals.length - 1].reviewer, url: approvals[approvals.length - 1].url } : null;
  seen.authorMarkers = [...authors];

  const c = s.checks || {}, runs = c.runs || [], sts = c.statuses || [];
  const badRuns = runs.filter((r) => r.status !== 'completed' || !OK_CHECK.has(r.conclusion)), badSts = sts.filter((x) => x.state !== 'success');
  const req = c.required, have = new Set([...runs.map((r) => r.name), ...sts.map((x) => x.context)]);
  // c.prWorkflows: countPrWorkflows's list (null = unreadable), narrowed here to those this PR's files could trigger.
  const listed = Array.isArray(c.prWorkflows) ? c.prWorkflows : null, live = listed && runnableWorkflows(listed, s.files), n = live ? live.length : c.prWorkflows;
  seen.checks = runs.length + sts.length ? `${runs.length} check run(s), ${sts.length} status(es)` : `none reported; ${req && req.length ? `${req.length} required` : 'none required'}${n === 0 ? (listed?.length ? `, the ${listed.length} pull-request workflow(s) on the base branch are excluded by their path filters` : ', no pull-request workflow on the base branch') : ''}`;
  if (badRuns.length || badSts.length) reasons.push(`checks not passing at the head: ${[...badRuns.map((r) => `${r.name} (${r.status === 'completed' ? r.conclusion : r.status})`), ...badSts.map((x) => `${x.context} (${x.state})`)].join(', ')}`);
  if (req == null) reasons.push('required checks could not be read (unknown is not passing)');
  else { const miss = req.filter((n) => !have.has(n)); if (miss.length) reasons.push(`required check(s) not reported at the head: ${miss.join(', ')}`); }
  if (!runs.length && !sts.length && req && !req.length) { if (n == null) reasons.push('no checks reported and pull-request workflows could not be read (unknown is not passing)'); else if (n > 0) reasons.push(`no checks reported although ${n} pull-request workflow(s) exist on the base branch (pending or unknown is not passing)${live ? `: ${live.map((w) => `${w.path} (${w.why})`).join(', ')}` : ''}`); }
  return { ok: !reasons.length, reasons, seen };
}

// Required check names from the branch object (readable with read access; the protection endpoint needs admin) and the branch's
// ruleset rules. null (unknown, refuses) when either input is not the expected shape.
export function requiredChecks(branch, rules) {
  if (!branch || typeof branch !== 'object' || !Array.isArray(rules)) return null;
  const out = new Set(), rsc = branch.protection?.required_status_checks;
  if (branch.protected && !rsc) return null;
  for (const c of rsc?.contexts || []) out.add(c);
  for (const c of rsc?.checks || []) if (c.context) out.add(c.context);
  for (const r of rules) if (r.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks || []) if (c.context) out.add(c.context);
  return [...out];
}

// Path filters (Issue #510). A workflow is left out of the count only on positive proof that this PR's files cannot trigger it; every
// shape this small strict reader does not fully understand is `unsure` and counts. Not a YAML parser.
const TRIGGERS = new Set(('branch_protection_rule check_run check_suite create delete deployment deployment_status discussion discussion_comment fork gollum image_version issue_comment issues label merge_group milestone page_build public pull_request pull_request_review pull_request_review_comment pull_request_target push registry_package release repository_dispatch schedule status watch workflow_call workflow_dispatch workflow_run').split(' '));
const PR_KEYS = new Set(['paths', 'paths-ignore', 'branches', 'branches-ignore', 'types']); // only the path keys can exclude
const PATH_FILTER_FILE_LIMIT = 300; // GitHub evaluates path filters on a limited diff
const unsure = (why) => ({ unsure: why });
class Unsure extends Error {}
const bail = (why) => { throw new Unsure(why); };
const PLAIN = String.raw`'[^'\\]*'|"[^"\\]*"|[A-Za-z0-9_./][A-Za-z0-9_./*@ -]*?`; // a plain scalar starting with * or & is an alias or anchor
const scalar = (text) => { const m = new RegExp(`^(${PLAIN})(?: +#.*)? *$`).exec(text); if (!m) bail('unsupported YAML value'); return /^['"]/.test(m[1]) ? m[1].slice(1, -1) : m[1]; };
const flowList = (text) => {
  const m = /^\[(.*)\](?: +#.*)? *$/.exec(text); if (!m) bail('unsupported YAML list');
  return m[1].split(',').map((x) => scalar(x.trim()));
};
const blank = (l) => /^ *(#.*)?$/.test(l);
const indentOf = (l) => l.length - l.trimStart().length;

// -> { filters: [{ key: 'paths'|'paths-ignore', patterns }] } (one per pull_request trigger) or { unsure: reason }
export function prTriggers(text) {
  try {
    if (/[\t\u0085\u2028\u2029]|\r(?!\n)/.test(text)) bail('tabs or unusual line breaks');
    const lines = text.split(/\r?\n/), top = new Set(); let at = -1, inline = '';
    for (let i = 0; i < lines.length; i++) {
      if (blank(lines[i]) || lines[i][0] === ' ') continue;
      const m = /^([A-Za-z_][A-Za-z0-9_-]*|'on'|"on"):(?: +(.*))?$/.exec(lines[i]); if (!m) bail('unsupported top-level YAML');
      const key = m[1].replace(/['"]/g, ''); if (top.has(key)) bail(`duplicate key ${key}`); top.add(key);
      if (key === 'on') { at = i; inline = (m[2] || '').replace(/^#.*/, '').trim(); }
    }
    if (at < 0) bail('no on: block');
    const block = [];
    for (let i = at + 1; i < lines.length && (blank(lines[i]) || lines[i][0] === ' '); i++) if (!blank(lines[i])) block.push(lines[i]);
    if (inline) { // `on: pull_request` or `on: [a, b]`: no filters are possible, so a pull_request trigger here always runs
      if (block.length) bail('unsupported YAML under on:');
      const names = inline.startsWith('[') ? flowList(inline) : [scalar(inline)];
      if (names.some((n) => !TRIGGERS.has(n))) bail('unknown trigger');
      bail(names.some((n) => n.startsWith('pull_request')) ? 'pull request trigger without a path filter' : 'no pull_request trigger found in on:');
    }
    if (!block.length) bail('empty on: block');
    const base = indentOf(block[0]), seen = new Set(), filters = [];
    for (let i = 0; i < block.length;) {
      const head = /^ +([a-z_]+):(?: +(.*))?$/.exec(block[i]);
      if (indentOf(block[i]) !== base || !head || !TRIGGERS.has(head[1])) bail('unsupported or unknown trigger');
      const [, name, rest = ''] = head; if (seen.has(name)) bail(`duplicate trigger ${name}`); seen.add(name);
      const body = []; for (i++; i < block.length && indentOf(block[i]) > base; i++) body.push(block[i]);
      // pull_request_target runs the default branch's copy, which the base-branch copy read here does not prove.
      if (name === 'pull_request_target') bail('pull_request_target trigger');
      if (name !== 'pull_request') continue;
      if (rest.replace(/^#.*/, '').trim() || !body.length) bail('pull_request trigger without a path filter');
      const inner = indentOf(body[0]), keys = new Set(); let filter = null;
      for (let j = 0; j < body.length;) {
        const k = /^ +([a-z-]+):(?: +(.*))?$/.exec(body[j]);
        if (indentOf(body[j]) !== inner || !k || !PR_KEYS.has(k[1])) bail('unsupported pull_request key');
        if (keys.has(k[1])) bail(`duplicate key ${k[1]}`); keys.add(k[1]);
        const value = (k[2] || '').replace(/^#.*/, '').trim(); let list;
        j++;
        if (value) { list = value.startsWith('[') ? flowList(value) : [scalar(value)]; if (k[1].startsWith('paths') && !value.startsWith('[')) bail('path filter is not a list'); }
        else {
          list = []; let itemIndent = null;
          for (; j < body.length && /^ +- /.test(body[j]) && indentOf(body[j]) >= inner; j++) {
            itemIndent ??= indentOf(body[j]); if (indentOf(body[j]) !== itemIndent) bail('unsupported YAML list');
            list.push(scalar(body[j].trim().slice(1).trim()));
          }
          if (!list.length) bail(`empty ${k[1]}`);
        }
        if (k[1] === 'paths' || k[1] === 'paths-ignore') {
          if (filter) bail('both paths and paths-ignore');
          if (list.some((x) => !/^[A-Za-z0-9_.@ /*-]+$/.test(x) || /^[ /]|[ /]$|^\.\/|\*\*\*/.test(x))) bail('unsupported path pattern');
          filter = { key: k[1], patterns: list };
        }
      }
      if (!filter) bail('pull_request trigger without a path filter');
      filters.push(filter);
    }
    if (!filters.length) bail('no pull_request trigger found in on:');
    return { filters };
  } catch (e) { if (e instanceof Unsure) return unsure(e.message); throw e; }
}

// Only literal text, `*` (not across `/`) and `**`; a `**/` segment also matches no directory at all.
const globRe = (pattern) => new RegExp(`^${pattern.split(/((?<![^/])\*\*\/|\*\*|\*)/).map((t) => (t === '**/' ? '(?:.*/)?' : t === '**' ? '.*' : t === '*' ? '[^/]*' : t.replace(/[.]/g, '\\.'))).join('')}$`);
// paths-ignore excludes only when every file is covered; a wildcard is not assumed to cover a dot-file or dot-directory.
const covered = (file, patterns) => patterns.some((p) => (!p.includes('*') || !/(^|\/)\./.test(file)) && globRe(p).test(file));

// The base branch's pull-request workflows that could run for these changed files (renames list both names): [{path, why}].
export function runnableWorkflows(workflows, files) {
  const all = !files?.length ? 'the changed files are unknown or empty' : files.length >= PATH_FILTER_FILE_LIMIT ? `${PATH_FILTER_FILE_LIMIT} or more changed files` : files.some((f) => f.startsWith('.github/workflows/')) ? 'the PR changes .github/workflows/' : null;
  return workflows.flatMap((w) => {
    if (all || w.unsure) return [{ path: w.path, why: all || w.unsure }];
    const could = w.filters.some(({ key, patterns }) => (key === 'paths' ? files.some((f) => patterns.some((p) => globRe(p).test(f))) : !files.every((f) => covered(f, patterns))));
    return could ? [{ path: w.path, why: 'its path filter matches the changed files' }] : [];
  });
}

// Reads the pull-request workflow files on the base branch, as [{path, filters}|{path, unsure}]; fail closed: null on any error
// except a 404 on the directory itself (no workflows: []). `get(path)` returns parsed JSON or throws an error naming the failure.
export function countPrWorkflows(get, ref) {
  const q = encodeURIComponent(ref), is404 = (e) => /404|Not Found/i.test(String(e.stderr || e.message || e));
  let dir; try { dir = get(`contents/.github/workflows?ref=${q}`); } catch (e) { return is404(e) ? [] : null; }
  if (!Array.isArray(dir)) return null;
  const out = [];
  for (const f of dir) {
    if (!/\.ya?ml$/.test(f.name || '')) continue;
    try {
      const file = get(`contents/${f.path}?ref=${q}`);
      if (typeof file.content !== 'string' || (file.encoding && file.encoding !== 'base64')) return null; // large files come back with no content
      const text = Buffer.from(file.content, 'base64').toString();
      if (/\bpull_request(_target)?\b/.test(text)) out.push({ path: f.path, ...prTriggers(text) });
    } catch { return null; }
  }
  return out;
}

export const recordText = (verdict, p, ev, extra = '') => {
  const h = String(p.head || '').slice(0, 12);
  return verdict === 'merged'
    ? `### Landed by \`reboot.mjs land\`\n\nMerged (squash), pinned to head \`${p.head}\`.\n- Independent review: ${ev.seen.review?.url || 'n/a'} (reviewer \`${ev.seen.review?.reviewer}\`)\n- Checks seen: ${ev.seen.checks}\n${ev.seen.threads ? `- Review threads: ${ev.seen.threads}\n` : ''}${ev.seen.checkpoint ? `- Founder checkpoint: ${ev.seen.checkpoint}; merged head \`${p.head.slice(0, 8)}\`\n` : ''}- Files: ${ev.seen.files}${ev.seen.protectedAuthorizedBy ? `; protected paths authorized by: ${ev.seen.protectedAuthorizedBy}` : ''}\n- Merged by: the \`land\` command (deterministic, no model call) under the invoking session's GitHub identity.\n- Limit: reviewer independence is a recorded-marker check on a shared GitHub identity, not proof.${extra}`
    : `### Not landed by \`reboot.mjs land\` (head \`${h}\`)\n\nNothing was merged.\n${ev.reasons.map((r) => `- ${r}`).join('\n')}${extra}`;
};

export async function land(prNumber, io, { founderAuthorized = null } = {}) {
  const read = await io.read(prNumber);
  // Issue #264: a kickoff release of Checkpoint 2 that listed the protected paths is itself the founder reference for exactly those paths.
  const state = { ...read, founderAuthorized: founderAuthorized || read.checkpoint?.founderRef || null };
  const ev = evaluate(state), p = state.pr;
  if (!ev.ok) { await io.comment(prNumber, recordText('refused', p, ev)); return { merged: false, reasons: ev.reasons, head: p.head }; }
  try { await io.merge(prNumber, p.head); }
  catch (e) {
    const msg = String(e.stderr || e.message || e).trim().split('\n')[0], denied = /denied|forbidden|permission|not allowed|classifier/i.test(msg);
    const reasons = [`merge ${denied ? 'denied' : 'failed'} (not retried or rerouted; no allow rule written or requested): ${msg}`];
    await io.comment(prNumber, recordText('refused', p, { reasons }));
    return { merged: false, reasons, head: p.head, denied };
  }
  let recorded = true;
  try { await io.comment(prNumber, recordText('merged', p, ev)); } catch { recorded = false; }
  return { merged: true, reasons: [], head: p.head, seen: ev.seen, recorded, next: [...nextActions(p.body), ...(read.checkpoint?.foreign || []).map((f) => `${f.repo}#${f.n}: reconcile that Issue in its own repository (this merge closes and writes nothing there)`)] };
}

// ---------- Issue closure (Issue #260): one rule, one guard, for every merge route ----------
// The guard is a REFUSAL check. It prevents obvious premature closure; it cannot prove that an Issue's criteria are satisfied. That is the
// session's per-criterion verification on the merged result (`--verified`) and, for `work N`, the independent audit against the task spec.
// A merge, green checks, a CLEAN audit and a clean `body-check` are inputs, never substitutes for it.
export const uncheckedObligations = (body) => (planSection(body) || '').split('\n').filter((l) => /^\s*[-*]\s+\[ \]\s+\S/.test(l)).map((l) => l.trim().slice(0, 160));

// The Issue's own "Observable completion criteria" (from its plan), one entry per top-level list item (the whole part when it has none).
// Post-merge obligations live there or as unchecked plan items; the task spec of `work N` is NOT the source, so nothing it omitted is lost.
export function criteriaOf(body) {
  // Only the label is consumed (its words, a suffix in the same bold run or in parentheses, closing punctuation and bold marks): whatever follows on that
  // line is content, since `composePlan` puts the first criterion there (#546). A hyphen or dot that begins a word or a list item, and a `**` opening bold text, are content.
  const label = /(?:^|\n)[ \t]*(?:#{3,4}[ \t]*|\*\*)[ \t]*Observable completion criteria(?:(?<=\*\*[ \t]*Observable completion criteria)[^\n*]*\*\*)?(?:[ \t]*\([^\n)]*\)(?=[ \t]*(?:[.:—\r\n]|\*\*|$)))?(?:[ \t]*(?:[:—]|\.(?![\w\/])|-(?=[\r\n]|$)|\*\*(?=[ \t\r\n]|$)))*[ \t]*/i;
  const t = planSection(body) || '', m = label.exec(t);
  if (!m) return [];
  let rest = t.slice(m.index + m[0].length);
  const nx = rest.search(/\n[ \t]*(?:#{3,4}[ \t]*|\*\*)[ \t]*(?:Risks and assumptions|Expected implementation PRs?|Intended outcome|Approach|Binding constraints)/i);
  if (nx >= 0) rest = rest.slice(0, nx);
  const items = [...rest.matchAll(/^(?:[-*]|\d{1,9}[.)])[ \t]+(\S[^\n]*)/gm)].map((m) => m[1].trim());
  const whole = rest.trim();
  return items.length ? items : whole ? [whole] : [];
}
// Evidence is one entry per criterion: `[#N ]C<k>: <what was checked on the merged result and what it showed>` (the `#N` prefix is needed only when the PR
// references several Issues). `C<k>: UNVERIFIED <reason>` records an honest gap and keeps the Issue open. Substance is checked only for presence, not truth.
export function evidenceReasons(issue, verified, only) {
  const crit = criteriaOf(issue.body), n = issue.number, out = [];
  if (!crit.length) return [`#${n}: the Issue states no observable completion criteria (an \`## Engineering plan\` with that part); the required outcome cannot be established, so it is not closed`];
  const got = new Map();
  for (const l of String(verified || '').split('\n')) {
    const m = /^\s*(?:#(\d+)\s+)?C(\d+)\s*[:.)]\s*(\S.*)$/i.exec(l);
    if (m && (m[1] ? Number(m[1]) === n : only)) got.set(Number(m[2]), m[3].trim());
  }
  crit.forEach((c, i) => {
    const e = got.get(i + 1), tag = `#${n} criterion C${i + 1} ("${c.replace(/\s+/g, ' ').slice(0, 70)}")`;
    if (!e) out.push(`${tag}: no evidence entry \`C${i + 1}: ...\` (a merge, green checks, a CLEAN audit and a clean body are not evidence for it)`);
    else if (/^unverified\b/i.test(e)) out.push(`${tag}: recorded as UNVERIFIED (${e.slice(0, 100)}); the Issue stays open until it is verified`);
    else if (e.replace(/\s+/g, '').length < 12) out.push(`${tag}: evidence too thin to say what was checked`);
  });
  return out;
}

// i: {number, state, campaign, body, staleClaims: number|null (null = body-check could not run), openPrs: [numbers of OTHER open PRs referencing it]}
export function issueClosureReasons(i) {
  if (i.state !== 'open') return { already: true, reasons: [] };
  const reasons = [];
  if (i.campaign) reasons.push(`#${i.number} is a Campaign Issue: acceptance and closure are the founder's, never this path`);
  if (i.staleClaims == null) reasons.push(`#${i.number}: body-check could not run (unknown is not clean)`);
  else if (i.staleClaims > 0) reasons.push(`#${i.number}: body-check finds ${i.staleClaims} stale unfinished claim(s); reconcile the body first`);
  const open = uncheckedObligations(i.body);
  if (open.length) reasons.push(`#${i.number}: ${open.length} unchecked plan obligation(s) remain (${open.slice(0, 3).join(' | ')})`);
  if ((i.openPrs || []).length) reasons.push(`#${i.number}: other open PR(s) still reference it: ${i.openPrs.map((n) => `#${n}`).join(', ')}`);
  return { already: false, reasons };
}

// s: {pr:{merged,head,body}, comments, checkpoint:{reasons}, issues:[...], verified}. Pure.
export function closureGuard(s) {
  const reasons = [], p = s.pr || {}, head = String(p.head || '').toLowerCase();
  if (!p.merged) reasons.push('PR is not merged: nothing is closed on an unmerged PR (this mode never merges)');
  if (!/^[0-9a-f]{40}$/.test(head)) reasons.push('merged head SHA unknown');
  if (!String(s.verified || '').trim()) reasons.push('no `--verified` evidence: state, per completion criterion and post-merge obligation, what was checked on the merged result and what it showed');
  const { blocking, approvals, stale, malformed, notObstructing, openFindings } = reviewState(head, authorIds(p.body), s.comments);
  if (malformed.length) reasons.push(malformedReason(malformed));
  if (blocking.size) reasons.push(`unresolved blocking review finding at the merged head by: ${[...blocking].join(', ')} (comment ${openFindings.filter((f) => !f.malformed).map((f) => f.id || f.url).join(', ')}; ${RESOLVE_HINT})`);
  // Independent review basis: a recorded ldl-review approval, or (a \`work N\` PR) the driver's own pinned, post-checked CLEAN audit of this head.
  if (!approvals.length && !s.driverAudit) reasons.push(`no independent approving review at the merged head ${head.slice(0, 8)}${stale ? ` (${stale} review(s) are for another head)` : ''}${noteMalformed(notObstructing)}`);
  if (s.checkpoint) reasons.push(...s.checkpoint.reasons);
  if (!(s.issues || []).length && !s.checkpoint?.foreign?.length) reasons.push('the PR references no Issue (`Implements|Closes|Fixes|Resolves #N`)'); // Issue #526: an owner in another repository is never closed from here
  const per = (s.issues || []).map((i) => { const r = issueClosureReasons(i); return { n: i.number, already: r.already, reasons: r.already ? [] : [...r.reasons, ...evidenceReasons(i, s.verified, s.issues.length === 1)] }; });
  for (const x of per) reasons.push(...x.reasons);
  return { ok: !reasons.length, reasons, issues: per, review: approvals.length ? approvals[approvals.length - 1] : null, driverAudit: !!s.driverAudit };
}

export const nextActions = (body) => issueRefs(body).map((n) => `#${n}: verify each completion criterion and post-merge obligation on the merged result, reconcile the body, then \`git ldl land <PR> --verified "<per-criterion evidence>"\` (a clean body-check, green checks and the merge are not that verification)`);

// Issue #260: re-entry of `work N` for a task that already has its verified final record. Pure.
// issueState: GitHub state of the Issue; reopened: number of 'reopened' events on the Issue (null = unreadable).
// CONTINUE: the Issue is open only because completion obligations are outstanding (the driver never closed it), so the lifecycle resumes from the durable record.
// REOPENED: it was closed and later reopened; that task is finished and cannot be reused (successor-Issue policy). UNKNOWN: unreadable, fail closed, retry.
export function reentryKind({ final, issueState, reopened }) {
  if (!final || issueState !== 'open') return 'NONE';
  if (reopened == null) return 'UNKNOWN';
  return reopened > 0 ? 'REOPENED' : 'CONTINUE';
}

// Close-only mode for an already merged PR, whoever merged it (land, by hand, or the `work N` driver). Never merges.
// io.read(n), io.issues(body, n), io.comment, io.close(n, note) (throws unless the status block was written AND read back before the state change).
// Every Issue is judged separately: one closes only on its own evidence; a failure on one is reported, never hidden, and nothing is reopened or rewritten.
export async function closeMerged(prNumber, io, { verified = '' } = {}) {
  const read = await io.read(prNumber), p = read.pr;
  const issues = await io.issues(p.body, prNumber);
  const g = closureGuard({ pr: p, comments: read.comments, checkpoint: read.checkpoint, issues, verified, driverAudit: read.driverAudit });
  const prLevel = g.reasons.filter((r) => !g.issues.some((x) => x.reasons.includes(r)));
  const todo = prLevel.length ? [] : g.issues.filter((x) => !x.already && !x.reasons.length).map((x) => x.n);
  const done = g.issues.filter((x) => x.already).map((x) => x.n), kept = g.issues.filter((x) => x.reasons.length);
  const closed = [], failed = [];
  if (todo.length) {
    await io.comment(prNumber, `### Issue completion verified (head \`${String(p.head).slice(0, 8)}\`)\n\nEligible for closure: ${todo.map((n) => `#${n}`).join(', ')}. Review basis: ${g.driverAudit ? 'the driver\'s pinned, post-checked CLEAN audit of this head' : g.review?.url || 'n/a'}.\n\nPer-criterion verification evidence (session assertion, verbatim; the guard checked that each criterion has an entry and that nothing blocks closure, not that the evidence is true):\n\n${String(verified).trim()}`); // PR comment, not an Issue comment; before the close so a failed record never closes
    for (const n of todo) {
      try { await io.close(n, `Completed by PR #${prNumber} (merged head \`${String(p.head).slice(0, 8)}\`); per-criterion verification recorded on that PR.`); closed.push(n); }
      catch (e) { failed.push({ n, why: String(e.message || e).slice(0, 200) }); }
    }
  }
  const reasons = [...(prLevel.length ? g.reasons : kept.flatMap((x) => x.reasons)), ...failed.map((f) => `#${f.n}: closure not completed (${f.why}); the Issue is still open and its status block says so; re-run the same command (idempotent)`)];
  if (reasons.length) { try { await io.comment(prNumber, `### Issue closure result (head \`${String(p.head).slice(0, 8)}\`)\n\nClosed: ${closed.map((n) => `#${n}`).join(', ') || 'none'}. Already closed (not rewritten): ${done.map((n) => `#${n}`).join(', ') || 'none'}. Still open: ${[...kept.map((x) => `#${x.n}`), ...failed.map((f) => `#${f.n}`)].join(', ') || (todo.length ? 'none' : 'all referenced')}.\n${reasons.length ? `\nNot closed, with the outstanding obligations:\n${reasons.map((r) => `- ${r}`).join('\n')}\n\nThe guard is a refusal check, not proof of completeness.` : ''}`); } catch { /* the result is also returned */ } }
  return { closed, alreadyClosed: done, stillOpen: [...kept.map((x) => x.n), ...failed.map((f) => f.n)], reasons, head: p.head };
}
