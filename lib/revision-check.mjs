// Issue #518. Did a substantive revision reach the Issue that owns it? One check, run directly (no hook needed), by `reboot.mjs checkpoint N`, and by the Claude Stop hook.
//   open N --by "<instruction>" --expect TEXT [--drop TEXT] [--affects M,..]   capture the live baseline and the intended changes; prints the candidate file to edit
//   publish N   re-read, merge with whatever changed meanwhile, write once, then verify       verify N   read back and compare, write nothing
//   verify N --candidate FILE [--expect TEXT]   no record was opened: compare a local file with the live body
//   A held draft becomes publishable with open N --by "<instruction>"; its text is kept.
//   rebase N    take the live body as the new baseline (conflicts are marked in the candidate)     hold N --reason TEXT   not published, and why     status [N]   local records
// Exit 0 VERIFIED | 1 NOT_VERIFIED | 2 CANNOT_CHECK | 3 HELD (deliberately unpublished; never report it as published). Anything but 0 means the publication is unverified.
// It grants no authority: `--by` is the session's quoted assertion, `publish` writes only the body of an Issue of this checkout's own repository, and nothing here records,
// releases or approves a checkpoint. The record and candidate are private local files (0700 directory under the OS temporary directory, or LDL_REVISION_DIR); they do not
// survive the machine, so an unpublished revision is recoverable only where it was made. Residual race: an edit between the last read and the write is overwritten
// (GitHub Issue bodies have no compare-and-swap) and cannot be seen afterwards.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpState, parsePlan, planSection, stripStatus } from './checkpoint.mjs';
import { ENTRY_TIMEOUT, entryIO, gatherEntry } from './implementation-entry.mjs';
import { redactSecrets } from './redact.mjs';

export const EXIT = { VERIFIED: 0, NOT_VERIFIED: 1, CANNOT_CHECK: 2, HELD: 3 };
const text = (t) => String(t ?? '').replace(/\r\n/g, '\n').trimEnd() + '\n'; // line endings and trailing blank space are not a revision
const sha = (t) => createHash('sha256').update(text(t)).digest('hex').slice(0, 12);
const flat = (t) => String(t).replace(/\s+/g, ' ').trim();
const operative = (body) => text(stripStatus(text(body)));
const statusOf = (body) => /<!-- ldl-status -->[\s\S]*?<!-- \/ldl-status -->/.exec(text(body))?.[0] ?? null;
const has = (body, phrase) => flat(operative(body)).includes(flat(phrase));
const marked = (body) => /^(?:<{7}|>{7}) /m.test(text(body));
const assignment = (body) => /^### Assignment\b[\s\S]*?<!-- end assignment -->/m.exec(text(body))?.[0] ?? null; // the block a Parent's released mapping pins (Issue #252)
const planOf = (body) => (planSection(body) ? parsePlan(body, { multi: true }) : null);

// ---- pure comparison ------------------------------------------------------------------------------------------------------
// Three-way merge with git's own algorithm: disjoint edits combine, overlapping ones conflict.
export function merge3(base, ours, theirs) {
  const dir = mkdtempSync(join(tmpdir(), 'ldl-merge-'));
  try {
    const f = [['revision', ours], ['baseline', base], ['live', theirs]].map(([n, t]) => { const p = join(dir, n); writeFileSync(p, text(t), { mode: 0o600 }); return p; });
    try { return { clean: true, body: execFileSync('git', ['merge-file', '-p', '-L', 'revision', '-L', 'baseline', '-L', 'live', ...f], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) {
      if (e.status > 0 && e.status < 128) return { clean: false, body: String(e.stdout) };
      throw e;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// Non-blank lines of `a` that `b` lacks, counting repeats.
export function linesLacking(a, b) {
  const n = new Map(); for (const l of text(b).split('\n')) n.set(l.trimEnd(), (n.get(l.trimEnd()) || 0) + 1);
  return text(a).split('\n').map((l) => l.trimEnd()).filter((l) => { if (!l) return false; const c = n.get(l) || 0; if (c) n.set(l, c - 1); return !c; });
}

// What happened to text between `rec.base` and the live body. The status block is left out: it is replaced by design, by several writers.
const lostText = (base, ours, live) => { const [b, o, l] = [base, ours, live].map(operative); return linesLacking(linesLacking(b, l).join('\n'), linesLacking(b, o).join('\n')); }; // baseline text the revision keeps
const carried = (base, ours, live) => { const m = merge3(base, ours, live); return m.clean && text(m.body) === text(live) && !lostText(base, ours, live).length; };
// Once a read shows the revision in the live body, that revision is the baseline: a later correction is then measured against what was published, not mistaken for someone else's edit.
// `sent` is the body of a write whose arrival is not yet shown; it is asked first, because the candidate may have been edited since.
export function advance(rec, candidate, live) {
  if (rec.sent && carried(rec.base, rec.sent, live)) rec = { ...rec, base: rec.sent, sent: undefined, landed: true };
  if (text(candidate) !== text(rec.original) && carried(rec.base, candidate, live)) rec = { ...rec, base: candidate, sent: undefined, landed: true };
  return rec;
}
const cutShort = (rec, live) => { const l = text(live).trimEnd(); return !!rec.sent && l.length < text(rec.sent).trimEnd().length && text(rec.sent).startsWith(l); }; // the live body is the beginning of what was sent
// Published text that someone else took out again, or removed text that is back.
const undone = (rec, live) => { const [o, b, l] = [rec.original, rec.base, live].map(operative), gone = linesLacking(o, b), back = linesLacking(l, b), rest = linesLacking(back.join('\n'), gone.join('\n')); return rec.landed ? { missing: linesLacking(linesLacking(b, o).join('\n'), l), back: linesLacking(back.join('\n'), rest.join('\n')) } : { missing: [], back: [] }; };
// Live text that must not be merged as if it were another person's edit: this revision was undone, or a write that was never shown whole left text missing.
export function doubtful(rec, candidate, live) {
  const u = undone(rec, live); if (u.missing.length || u.back.length) return true;
  if (rec.landed || cutShort(rec, live) || !lostText(rec.base, candidate, live).length) return false;
  const [b, c] = [rec.base, candidate].map(operative), adds = linesLacking(c, b), gone = linesLacking(b, c);
  return !!rec.sent || linesLacking(adds.join('\n'), live).length < adds.length || linesLacking(gone.join('\n'), live).length > 0;
}

// Problems in the candidate itself, before anything is read or written.
export function candidateProblems(rec, candidate) {
  const out = [], add = (code, why) => out.push({ code, why });
  if (text(candidate) === text(rec.original)) add('NO_CHANGE', 'the candidate equals the baseline, so there is no revision to publish; carry the change into it, or record hold if none is intended');
  if (marked(candidate)) add('CONFLICT_MARKERS', 'the candidate still holds conflict markers; resolve them first');
  for (const t of rec.expect) if (!has(candidate, t)) add('INTENT_MISSING', `the intended text "${t}" is not in the candidate's operative text (outside the status block)`);
  for (const t of rec.drop) if (has(candidate, t)) add('INTENT_MISSING', `the text "${t}" was to be removed and is still in the candidate`);
  return out;
}

// Is the revision in the live body? `rec.base` is the body the candidate was last merged on, or the published revision once a read showed it (`advance`); `rec.original` the first baseline.
export function compareBody(rec, candidate, live) {
  const problems = candidateProblems(rec, candidate), add = (code, why, lines) => problems.push({ code, why, ...(lines?.length ? { lines: lines.slice(0, 8).map((l) => l.slice(0, 200)) } : {}) });
  if (problems.length) return { problems, notes: [] };
  const notes = [], m = merge3(rec.base, candidate, live), L = text(live), whole = m.clean && text(m.body) === L;
  if (!m.clean) add('CONFLICT', 'the live body changed in the same place as this revision; resolve it, never overwrite it');
  else if (!whole) {
    const missing = linesLacking(m.body, L);
    if (L === text(rec.base)) add('NOT_PUBLISHED', 'the live body is still the baseline: the revision exists only locally', missing);
    else if (operative(L) === operative(rec.base) && operative(candidate) !== operative(rec.base)) add('STATUS_ONLY', 'only the status block changed; the operative text does not carry the revision', missing);
    else add('PARTIAL', 'the live body does not carry the whole revision', missing.length ? missing : linesLacking(L, m.body));
  }
  for (const t of rec.expect) if (!has(live, t)) add('INTENT_NOT_LIVE', `the intended text "${t}" is not in the live operative text`);
  for (const t of rec.drop) if (has(live, t)) add('INTENT_NOT_LIVE', `the text "${t}" was to be removed and is still live`);
  const lost = lostText(rec.base, candidate, live), foreign = linesLacking(linesLacking(L, rec.base).join('\n'), candidate), { back } = undone(rec, live);
  if (back.length) add('REVERTED', 'text this revision removed is in the live body again', back);
  if (lost.length && (whole || !foreign.length)) add('CONTENT_LOST', 'text this revision keeps is missing from the live body (a truncated write, or an edit by someone else)', lost);
  else if (foreign.length) notes.push(`the live body also carries ${foreign.length} line(s) from another edit; they are preserved`);
  if (operative(candidate) !== operative(rec.original) && statusOf(L) && statusOf(candidate) === statusOf(rec.original) && !rec.statusReason) add('STATUS_STALE', 'the operative text changed and the current-state block did not; update it in the candidate, or record why it is still true with --status-ok "<reason>"');
  return { problems, notes };
}

// Does the newest Checkpoint 1 record name the plan that is live? A release never carries to a changed plan.
export function compareHold({ issue, checkpoints, parentAuth }, original) {
  const problems = [], notes = [], plan = planOf(issue.body), cp = cpState(checkpoints, 1), n = issue.number;
  const out = { problems, notes, plan: plan?.hash ?? null, checkpoint: cp.state, checkpointPlan: cp.rec?.plan ?? null };
  if (parentAuth && !parentAuth.ok && assignment(original) !== assignment(issue.body)) problems.push({ code: 'ASSIGNMENT_CHANGED', why: `this Child no longer reads as its Parent's released plan mapped it (${parentAuth.reasons.slice(0, 2).join('; ')}); present the Parent plan again` });
  if (!plan) { if (cp.rec) problems.push({ code: 'PLAN_MISSING', why: 'a checkpoint is recorded and the live body has no Engineering plan section' }); return out; }
  if (!plan.ok) problems.push({ code: 'PLAN_INVALID', why: `the live plan is not valid: ${plan.errors.join('; ')}` });
  else if (issue.state === 'closed') notes.push('the Issue is closed; its checkpoint was not compared');
  else if (cp.rec && cp.rec.plan !== plan.hash) problems.push({ code: 'HOLD_MISMATCH', why: `the newest Checkpoint 1 record (${cp.state}) names plan ${cp.rec.plan}, the live plan is ${plan.hash}; earlier approval does not carry. Present it: node reboot.mjs checkpoint ${n}` });
  else if (!cp.rec && planOf(original)?.hash !== plan.hash) problems.push({ code: 'HOLD_MISSING', why: `the changed plan ${plan.hash} has no checkpoint record. Present it: node reboot.mjs checkpoint ${n}` });
  else if (cp.state === 'released' && operative(original) !== operative(issue.body)) notes.push(`Checkpoint 1 is released for plan ${plan.hash} only; text outside the plan section is not covered by that release`);
  return out;
}

// ---- local records ----------------------------------------------------------------------------------------------------------
export const repoOf = (remote) => String(remote).trim().replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
export const revisionHome = () => process.env.LDL_REVISION_DIR || join(tmpdir(), 'ldl-revisions');
const dirFor = (repo) => join(revisionHome(), createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 16));
export const candidateFile = (repo, n) => join(dirFor(repo), `issue-${n}.candidate.md`);
const recordFile = (repo, n) => join(dirFor(repo), `issue-${n}.json`);
const put = (file, data) => { const t = `${file}.${process.pid}.tmp`; writeFileSync(t, data, { mode: 0o600 }); renameSync(t, file); };
const save = (rec) => { mkdirSync(dirFor(rec.repo), { recursive: true, mode: 0o700 }); put(recordFile(rec.repo, rec.issue), JSON.stringify(rec)); };
export function loadRevision(repo, n) {
  if (!existsSync(recordFile(repo, n))) return null;
  try {
    const rec = JSON.parse(readFileSync(recordFile(repo, n), 'utf8'));
    if (rec.repo.toLowerCase() !== repo.toLowerCase() || rec.issue !== Number(n) || typeof rec.base !== 'string' || typeof rec.original !== 'string' || !Array.isArray(rec.expect) || !Array.isArray(rec.drop)) throw new Error('unexpected content');
    return { rec, candidate: readFileSync(candidateFile(repo, n), 'utf8') };
  } catch (e) { throw new Error(`the local revision record for #${n} is unreadable (${e.message}); start it again with open ${n} --replace`); }
}
const settled = ({ rec, candidate }) => rec.state === 'verified' && rec.verified === sha(candidate);

// For `checkpoint N`: the reason a presentation would show the founder something other than the revision being worked on, or null. Offline; `live` is the body just read.
export function unpublishedRevision(repo, n, live) {
  const r = loadRevision(repo, n);
  if (!r || r.rec.state === 'held' || settled(r)) return null;
  const problems = compareBody(advance(r.rec, r.candidate, live), r.candidate, live).problems.filter((p) => p.code !== 'STATUS_STALE'); // the status block often names the hash this presentation is about to record
  return problems.length ? problems.map((p) => `${p.code}: ${p.why}`).join('; ') : null;
}

// ---- commands ------------------------------------------------------------------------------------------------------------------
const reason = (e) => redactSecrets(String(e?.stderr || e?.message || e)).trim().split('\n').slice(-2).join(' ').slice(0, 300);
const FLAGS = { open: ['by', 'expect', 'drop', 'affects', 'draft-only', 'replace'], publish: ['status-ok', 'unaffected'], verify: ['candidate', 'expect', 'status-ok', 'unaffected'], rebase: [], hold: ['reason'], status: [] };
export function parseFlags(cmd, argv) {
  const out = { expect: [], drop: [], unaffected: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = /^--([a-z-]+)$/.exec(argv[i])?.[1];
    if (!k || !FLAGS[cmd].includes(k)) throw new Error(`unexpected argument "${argv[i]}" for ${cmd}`);
    if (k === 'replace') { out.replace = true; continue; }
    const v = argv[++i]; if (!String(v ?? '').trim()) throw new Error(`--${k} needs a value`);
    if (Array.isArray(out[k])) out[k].push(v); else out[k] = v;
  }
  return out;
}

export function runRevision(argv, { cwd = process.cwd(), io = entryIO(cwd) } = {}) {
  const [cmd, num, ...rest] = argv;
  if (!Object.hasOwn(FLAGS, cmd ?? '')) throw new Error('usage: revision-check.mjs open|publish|verify|rebase|hold|status <issue> ...');
  const repo = repoOf(io.git('remote', 'get-url', 'origin'));
  if (cmd === 'status' && num === undefined) {
    const dir = dirFor(repo), pending = (existsSync(dir) ? readdirSync(dir) : []).flatMap((f) => { const n = /^issue-(\d+)\.json$/.exec(f)?.[1]; if (!n) return []; try { const r = loadRevision(repo, n); return settled(r) ? [] : [{ issue: Number(n), state: r.rec.state === 'verified' ? 'edited-after-verification' : r.rec.state, candidate: candidateFile(repo, n) }]; } catch (e) { return [{ issue: Number(n), state: 'unreadable', why: e.message }]; } });
    return { code: 0, out: { state: 'STATUS', repo, pending } };
  }
  if (!/^[1-9]\d*$/.test(num ?? '')) throw new Error(`name one Issue of this repository (${repo}) by its number; another repository is never written from here`);
  const n = Number(num), flags = parseFlags(cmd, rest), file = candidateFile(repo, n), now = () => new Date().toISOString();
  const url = `https://github.com/${repo}/issues/${n}`, done = (state, o = {}) => ({ code: EXIT[state] ?? 0, out: { state, issue: n, repo, url, ...o } });
  const read = (m = n) => { const s = gatherEntry(m, { io, branch: 'HEAD', root: cwd, session: 'revision' }); if (s.issue.pull_request) throw new Error(`#${m} is a pull request, not an Issue`); return s; };
  const cannot = (e) => done('CANNOT_CHECK', { problems: [{ code: 'UNREADABLE', why: reason(e) }], next: `Publication is unverified. Read again when GitHub answers: node lib/revision-check.mjs verify ${n}` });

  if (cmd === 'open') {
    let old = null; try { old = loadRevision(repo, n); } catch (e) { if (!flags.replace) throw e; }
    if (old?.rec.state === 'held' && flags.by && !flags.replace) { // authority arrived for a held draft: the same draft becomes publishable, nothing is retyped
      save({ ...old.rec, state: 'open', by: flags.by, reason: undefined, expect: [...new Set([...old.rec.expect, ...flags.expect])], drop: [...new Set([...old.rec.drop, ...flags.drop])] });
      return { code: 0, out: { state: 'RESUMED', issue: n, repo, url, candidate: file, publishable: true, next: `Check the candidate, then node lib/revision-check.mjs publish ${n}` } };
    }
    if (old && !settled(old) && !flags.replace) throw new Error(`an unpublished revision of #${n} already exists at ${file} (opened ${old.rec.openedAt}); continue it with publish ${n}, or discard it deliberately with --replace`);
    if (!flags.by && !flags['draft-only']) throw new Error('--by "<the instruction that authorizes this revision, quoted>" is required, or --draft-only "<reason>" when the request does not authorize publication');
    if (!flags.expect.length && !flags.drop.length) throw new Error('state the intended change before editing: --expect "<text the revised Issue must contain>" and/or --drop "<text it must no longer contain>"');
    const affects = (flags.affects ?? '').split(',').map((x) => x.trim().replace(/^#/, '')).filter(Boolean);
    if (affects.some((x) => !/^[1-9]\d*$/.test(x) || Number(x) === n)) throw new Error('--affects takes other Issue numbers of this repository, separated by commas');
    let s; try { s = read(); } catch (e) { return cannot(e); }
    const body = s.issue.body;
    for (const t of flags.expect) if (has(body, t)) throw new Error(`"${t}" is already in the live Issue, so finding it later would prove nothing; choose text only the revision adds`);
    for (const t of flags.drop) if (!has(body, t)) throw new Error(`"${t}" is not in the live Issue, so its absence later would prove nothing`);
    const rec = { v: 1, repo, issue: n, by: flags.by ?? null, state: flags['draft-only'] ? 'held' : 'open', ...(flags['draft-only'] ? { reason: flags['draft-only'] } : {}), openedAt: now(), updatedAt: s.issue.updated_at ?? null, original: body, base: body, expect: flags.expect, drop: flags.drop, affects: affects.map(Number) };
    mkdirSync(dirFor(repo), { recursive: true, mode: 0o700 });
    if (existsSync(file)) renameSync(file, `${file}.previous`); // a replaced draft is set aside, not destroyed
    put(file, text(body)); save(rec);
    const hold = compareHold(s, body);
    return { code: 0, out: { state: 'OPENED', issue: n, repo, url, issueState: s.issue.state, baseline: sha(body), plan: hold.plan, checkpoint: hold.checkpoint, candidate: file, publishable: rec.state === 'open', next: rec.state === 'open' ? `Edit the candidate (operative text, criteria and current-state block), then node lib/revision-check.mjs publish ${n}` : 'Edit the candidate and report it as an unpublished draft; nothing here will write it' } };
  }

  if (cmd === 'verify' && flags.candidate) { // no record: only equality can be shown
    if (loadRevision(repo, n)?.rec.state === 'open') throw new Error(`#${n} has a revision record; run verify ${n} without --candidate`);
    const given = readFileSync(flags.candidate, 'utf8'), planOnly = /^\s*## Engineering plan\b/.test(given), section = planOnly ? planSection(text(given)) : null, beyond = planOnly ? text(given).trimStart().slice(section.length).trim() : '';
    let s; try { s = read(); } catch (e) { return cannot(e); }
    const live = planOnly ? planSection(text(s.issue.body)) ?? '' : s.issue.body, want = planOnly ? section : given, problems = [];
    if (text(want) !== text(live)) problems.push({ code: 'NOT_PUBLISHED', why: `the live ${planOnly ? 'plan section' : 'body'} differs from the local file`, lines: [...linesLacking(want, live), ...linesLacking(live, want)].slice(0, 8).map((l) => l.slice(0, 200)) });
    if (beyond && !text(s.issue.body).includes(beyond)) { const lines = linesLacking(beyond, s.issue.body); problems.push({ code: 'NOT_PUBLISHED', why: 'the local file continues after its plan section, and that text is not live as written', ...(lines.length ? { lines: lines.slice(0, 8).map((l) => l.slice(0, 200)) } : {}) }); }
    for (const t of flags.expect) if (!has(s.issue.body, t)) problems.push({ code: 'INTENT_NOT_LIVE', why: `the intended text "${t}" is not in the live operative text` });
    const hold = compareHold(s, ''); problems.push(...hold.problems);
    return done(problems.length ? 'NOT_VERIFIED' : 'VERIFIED', { problems, notes: [...hold.notes, 'no baseline was captured, so an edit by someone else that the write replaced cannot be excluded'], live: { body: sha(s.issue.body), plan: hold.plan, checkpoint: hold.checkpoint }, next: problems.length ? `Open the revision (open ${n} ...), carry the local change into its candidate, then publish ${n}` : null });
  }

  const held = loadRevision(repo, n);
  if (!held) return done('NOT_VERIFIED', { problems: [{ code: 'NO_RECORD', why: `no revision of #${n} was opened here, so there is nothing to compare the live Issue with` }], next: `Publication is unverified. If you revised #${n}, run open ${n} ... (or verify ${n} --candidate FILE). If you did not, do not report a revision` });
  let { rec, candidate } = held;
  if (cmd === 'status') return { code: 0, out: { state: 'STATUS', issue: n, repo, record: rec.state, settled: settled(held), candidate: file, expect: rec.expect, drop: rec.drop, affects: rec.affects, ...(rec.reason ? { reason: rec.reason } : {}) } };
  if (cmd === 'hold') {
    if (!flags.reason) throw new Error('--reason "<why this revision stays unpublished: draft only, read-only assignment, or the verbatim denial>" is required');
    if (settled(held)) throw new Error(`the revision of #${n} is already published and verified`);
    save({ ...rec, state: 'held', reason: flags.reason }); return done('HELD', { reason: flags.reason, candidate: file, next: 'Report it as unpublished, with this reason and whose turn is next' });
  }
  if (rec.state === 'held') return done('HELD', { reason: rec.reason, candidate: file, problems: [{ code: 'NOT_PUBLISHED', why: 'this revision is deliberately held locally; it is not on the Issue' }], next: `Report it as unpublished. Once an instruction authorizes it: open ${n} --by "<instruction>" keeps this draft and makes it publishable` });
  let s; try { s = read(); } catch (e) { return cannot(e); }
  rec = advance(rec, candidate, s.issue.body);

  if (cmd === 'rebase') { // in doubt, no baseline can say whose difference it is: every one is marked for a decision
    const live = s.issue.body, m = merge3(cutShort(rec, live) ? live : doubtful(rec, candidate, live) ? '' : rec.base, candidate, live), adopted = m.clean ? lostText(rec.base, candidate, m.body) : [];
    rec = { ...rec, base: live, sent: undefined, landed: undefined, updatedAt: s.issue.updated_at ?? null, state: 'open' }; put(file, m.body); save(rec);
    return { code: m.clean ? 0 : 1, out: { state: m.clean ? 'REBASED' : 'CONFLICT', issue: n, repo, url, candidate: file, ...(adopted.length ? { removedByOthers: adopted.slice(0, 8).map((l) => l.slice(0, 200)) } : {}), next: m.clean ? `Read the candidate, then publish ${n}` : `Resolve the marked conflicts in the candidate, then publish ${n}` } };
  }

  if (flags['status-ok']) { rec = { ...rec, statusReason: flags['status-ok'] }; save(rec); }
  let write = 'none';
  if (cmd === 'publish') {
    const local = candidateProblems(rec, candidate);
    if (local.length) return done('NOT_VERIFIED', { write, problems: local, next: `Correct the candidate ${file}; nothing was written` });
    const live = s.issue.body;
    if (doubtful(rec, candidate, live)) { save(rec); return done('NOT_VERIFIED', { write, problems: [{ code: 'CONTENT_LOST', why: 'the live body is missing or has regained text in a way this check cannot attribute (an incomplete write, or another edit over it); nothing was written' }], next: `node lib/revision-check.mjs rebase ${n}, decide each marked difference, then publish ${n}` }); }
    const m = merge3(cutShort(rec, live) ? live : rec.base, candidate, live); // a write that stopped short is completed, not taken for a deletion
    if (!m.clean) return done('NOT_VERIFIED', { write, problems: [{ code: 'CONFLICT', why: 'the live body changed in the same place as this revision since it was opened; nothing was written' }], next: `node lib/revision-check.mjs rebase ${n}, resolve, then publish ${n}` });
    if (text(m.body) !== text(live)) {
      rec = { ...rec, base: live, sent: m.body, landed: undefined, updatedAt: s.issue.updated_at ?? null, state: 'open' }; candidate = m.body; put(file, candidate); save(rec); // recorded before the write, so an interruption leaves the retry everything it needs
      const crlf = /\r\n/.test(live) && !/[^\r]\n/.test(live), body = crlf ? candidate.replace(/\n/g, '\r\n') : candidate;
      try { io.run('gh', ['api', `repos/${repo}/issues/${n}`, '-X', 'PATCH', '--input', '-'], { input: JSON.stringify({ body }), timeout: ENTRY_TIMEOUT }); write = 'sent'; } catch (e) { write = `failed or unacknowledged: ${reason(e)}`; }
      try { s = read(); } catch (e) { return { ...cannot(e), out: { ...cannot(e).out, write } }; } // the read-back decides, not the response
    }
  }

  rec = advance(rec, candidate, s.issue.body);
  const { problems, notes } = compareBody(rec, candidate, s.issue.body), hold = compareHold(s, rec.original);
  problems.push(...hold.problems); notes.push(...hold.notes);
  const excused = new Map(flags.unaffected.map((x) => { const m = /^#?(\d+)=(.*\S.*)$/s.exec(x); if (!m) throw new Error('--unaffected takes M="<reason>"'); return [Number(m[1]), m[2]]; }));
  if (excused.size) { rec = { ...rec, unaffected: { ...rec.unaffected, ...Object.fromEntries(excused) } }; save(rec); }
  for (const m of rec.affects) {
    if (rec.unaffected?.[m]) { notes.push(`#${m} needs no change: ${rec.unaffected[m]}`); continue; }
    try {
      const other = loadRevision(repo, m); if (!other || other.rec.state === 'held') { problems.push({ code: 'AFFECTED_OUTSTANDING', why: `affected #${m} ${other ? `is held (${other.rec.reason})` : 'has no revision record'}; revise it, or record --unaffected ${m}="<reason>"` }); continue; }
      const os = read(m), bad = [...compareBody(advance(other.rec, other.candidate, os.issue.body), other.candidate, os.issue.body).problems, ...compareHold(os, other.rec.original).problems]; if (bad.length) problems.push({ code: 'AFFECTED_OUTSTANDING', why: `affected #${m} is not verified (${bad.map((p) => p.code).join(', ')})` });
    } catch (e) { problems.push({ code: 'AFFECTED_OUTSTANDING', why: `affected #${m} could not be checked (${reason(e)})` }); }
  }
  const live = { body: sha(s.issue.body), updatedAt: s.issue.updated_at ?? null, plan: hold.plan, checkpoint: hold.checkpoint, checkpointPlan: hold.checkpointPlan };
  rec = problems.length ? { ...rec, state: 'open' } : { ...rec, state: 'verified', verified: sha(candidate), verifiedAt: now() }; save(rec);
  if (!problems.length) return done('VERIFIED', { ...(cmd === 'publish' ? { write } : {}), problems, notes, live, next: null });
  const codes = new Set(problems.map((p) => p.code)), denied = /40[13]\b|denied|not accessible/i.test(write);
  const next = denied ? `The write was refused: do not retry or reroute it. Record hold ${n} --reason "<verbatim refusal>" and report the revision as unpublished`
    : !cutShort(rec, s.issue.body) && ['CONFLICT', 'CONTENT_LOST', 'REVERTED'].some((c) => codes.has(c)) ? `node lib/revision-check.mjs rebase ${n}, check the candidate, then publish ${n}`
      : ['CONTENT_LOST', 'NOT_PUBLISHED', 'STATUS_ONLY', 'PARTIAL', 'STATUS_STALE', 'INTENT_NOT_LIVE'].some((c) => codes.has(c)) ? `node lib/revision-check.mjs publish ${n} (it re-reads first and writes only what is missing)`
        : codes.has('HOLD_MISMATCH') || codes.has('HOLD_MISSING') ? `node reboot.mjs checkpoint ${n}, then node lib/revision-check.mjs verify ${n}` : `Resolve the problems above, then verify ${n}`;
  return done('NOT_VERIFIED', { ...(cmd === 'publish' ? { write } : {}), problems, notes, live, next });
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  let r; try { r = runRevision(process.argv.slice(2)); } catch (e) { r = { code: 2, out: { state: 'CANNOT_CHECK', problems: [{ code: 'REFUSED', why: reason(e) }], next: 'Nothing was written. Publication is unverified.' } }; }
  console.log(JSON.stringify(r.out, null, 1)); process.exitCode = r.code;
}
