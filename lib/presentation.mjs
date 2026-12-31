// Issue #357 (December 27): what the founder was shown, the instructions that could not yet be applied, and when one may be applied later.
// Records live on the Issue's existing `ckpt/issue-<n>` chain and are inert for authority: an awaiting Checkpoint 1 record keeps the reviewed plan text; a DELIVERY mark says the
// host showed the founder a message naming that plan version; a refused instruction is an `instruction-attempt`. The chain is append-only, so its order is the order of events.
// The delivery mark reuses the `implementation-entry` record type, which every reader since Issue #381 tolerates and ignores, so a runtime that predates it is not held by it.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advancement, instructionKey, planSection, parsePlan, planHeadingCount, cpState, stripStatus, ATTEMPT_TYPE, CHAIN_PREFIX } from './checkpoint.mjs';
import { TURN_KIND } from './semantic-review.mjs';
import { redactSecrets } from './redact.mjs';

export const DELIVERY_KIND = 'presentation-delivery';
const TEXT_LIMIT = 60000; // a commit message is one process argument; a plan that does not fit keeps no text, so nothing is recovered from it (it holds)
export const presentedText = (text) => { const t = redactSecrets(String(text || '')); return t && t.length <= TEXT_LIMIT ? t : null; };
export const isDelivery = (r) => r?.type === 'implementation-entry' && r.kind === DELIVERY_KIND;
export const sessionName = (s) => String(s || '').replace(/[^\w.-]/g, '').slice(0, 80) || null;

// The substance of a plan: its text without whitespace differences and without the `## Engineering plan` heading words (a restored heading is layout; anything else is substance).
export const substance = (text) => String(text || '').replace(/^\s*(?:#{1,6}[ \t]*)?(?:\*\*)?Engineering plan(?:\*\*)?/i, '').replace(/\s+/g, ' ').trim();

// `git log --reverse --format=%H%n%B%x00 <tip>` -> entries, oldest first. A message that is not a JSON record is kept as corrupt: recovery holds on it.
export function parseEntries(log) {
  return String(log || '').split('\0').map((x) => x.trim()).filter(Boolean).map((entry) => {
    const [commit, ...rest] = entry.split('\n');
    try { const record = JSON.parse(rest.join('\n')); return { commit, record: record && typeof record.type === 'string' ? record : null }; } catch { return { commit, record: null }; }
  });
}

// Were the founder's words given while the presented plan was the live one? A capture with a plan hash must name a presented version; one taken while the plan was invalid
// must hold the presented text as a whole section of what was live then (a lost or re-levelled heading is layout).
const gaveFor = (r, versions, live) => (r.plan ? versions.has(r.plan) : String(r.text || '').split(/^(?=##[ \t]|(?:#{1,6}[ \t]*)?(?:\*\*)?Engineering plan(?:\*\*)?[ \t]*$)/im).some((part) => substance(part) === live));

// May a previously refused instruction be applied now? Pure: every part must come from durable records, never from a later session's assertion, timing or a matching hash alone.
// {ok, reasons, instruction, attempt, delivery, presented}. `body` is the live Issue body, `mapping` the recorded mapping of the current record re-read live (or null).
export function applicability({ issue, entries, body, mapping = null }) {
  const reasons = [], recs = entries.map((e, i) => ({ ...e, i })), good = recs.filter((e) => e.record);
  const no = (why) => ({ ok: false, reasons: [...reasons, why], instruction: null, attempt: null, delivery: null, presented: null });
  if (recs.some((e) => !e.record)) return no('the checkpoint chain holds a record that cannot be read');
  const pp = parsePlan(body);
  if (!pp.ok || planHeadingCount(body) !== 1) return no('the live plan is not valid; engineering repairs and records it first');
  const cp = cpState(good.map((e) => e.record), 1);
  if (cp.state === 'released') return no('Checkpoint 1 is already released; nothing to apply');
  if (cp.state !== 'awaiting' || cp.rec.plan !== pp.hash) return no(`the live plan ${pp.hash} is not recorded as awaiting; run \`checkpoint ${issue}\` first`);
  if (cp.rec.campaign) return no('a Campaign plan is never recovered by this path');
  const live = substance(pp.text), awaits = good.filter((e) => e.record.type === 'checkpoint' && e.record.n === 1 && e.record.state === 'awaiting');
  const same = awaits.filter((e) => e.record.text && substance(e.record.text) === live);
  if (!same.length) return no('no recorded presentation carries the text of the live plan, so it cannot be shown to be what was reviewed');
  const versions = new Set(same.map((e) => e.record.plan));
  const attempts = good.filter((e) => e.record.type === ATTEMPT_TYPE && Number(e.record.issue) === Number(issue));
  // Presented: the host's delivery mark for one of these versions, or an instruction that itself names one.
  const delivery = good.find((e) => isDelivery(e.record) && versions.has(e.record.plan)) || null;
  const naming = attempts.find((e) => e.record.source === 'prompt' && [...versions].some((v) => String(e.record.by).includes(v))) || null;
  const from = delivery ? delivery.i : naming ? naming.i : null;
  if (from === null) return no('nothing shows that a report naming this plan version was delivered to the founder, and no instruction names it');
  const later = attempts.filter((e) => e.i >= from && (delivery ? e.i > delivery.i : true));
  if (!later.length) return no('no instruction is recorded after the plan was presented');
  if (new Set(later.map((e) => instructionKey(e.record.by))).size > 1) return no(`different instructions were recorded after the presentation (${[...new Set(later.map((e) => `"${String(e.record.by).slice(0, 80)}"`))].join(', ')}); none is uniquely applicable`);
  // Only the host's own capture of the founder's turn shows WHEN the words were given; a session's quotation shows only when it was quoted.
  const attempt = later.filter((e) => e.record.source === 'prompt').at(-1);
  if (!attempt) return no('the instruction is recorded only as a session quotation; nothing shows the founder gave it after the presentation');
  const by = String(attempt.record.by).trim(), adv = advancement(by);
  if (!adv) return no('the recorded words are not an advancement statement');
  const namesHash = [...versions].some((v) => by.includes(v));
  const sameSession = !!delivery?.record.session && attempt.record.session === delivery.record.session;
  if (adv.issue !== null ? adv.issue !== Number(issue) : !namesHash && !sameSession) return no(adv.issue !== null ? `the instruction names #${adv.issue}, not Issue #${issue}` : 'the instruction names no Issue and was not given in the session that delivered the report, so it is not uniquely directed at this work');
  if (adv.kind === 'merge') return no('a merge instruction approves a pull request, not an engineering plan');
  if (later.some((e) => e.record.source === 'prompt' && !gaveFor(e.record, versions, live))) return no('the founder gave the instruction while a different plan was live than the one presented');
  if (adv.issue === null && !namesHash && attempt.record.ambiguous) return no(`the instruction names no Issue and could have meant any of ${attempt.record.ambiguous.map((x) => `#${x}`).join(', ')}`);
  // Nothing later: no other version was presented or recorded since the founder saw this one.
  const other = good.filter((e) => e.i > from && ((e.record.type === 'checkpoint' && e.record.n === 1 && !(e.record.text && substance(e.record.text) === live)) || (isDelivery(e.record) && !versions.has(e.record.plan) && !awaits.some((a) => a.record.plan === e.record.plan && a.record.text && substance(a.record.text) === live))));
  if (other.length) return no('another plan version was recorded or presented after the one the instruction answered');
  const shown = same.find((e) => (delivery ? e.record.plan === delivery.record.plan : by.includes(e.record.plan))) || same[0];
  if (JSON.stringify(shown.record.scope?.count ?? null) !== JSON.stringify(cp.rec.scope?.count ?? null)) return no('the recorded scope differs from the presented one');
  if ((shown.record.mapping?.digest ?? null) !== (cp.rec.mapping?.digest ?? null) || (mapping && !mapping.ok)) return no('the recorded Child mapping differs from the presented one');
  return { ok: true, reasons: [], instruction: by, attempt, delivery, presented: shown };
}

// The text of the last version the founder was shown (delivered), else the last recorded one: what engineering shows differences against when it has to ask again.
export function lastPresented(entries) {
  const recs = entries.filter((e) => e.record).map((e) => e.record);
  const awaits = recs.filter((r) => r.type === 'checkpoint' && r.n === 1 && r.state === 'awaiting' && r.text);
  const mark = [...recs].reverse().find((r) => isDelivery(r) && awaits.some((a) => a.plan === r.plan));
  return (mark ? [...awaits].reverse().find((a) => a.plan === mark.plan) : awaits.at(-1)) || null;
}

// ---- I/O. Plain git only; records are commits on the chain, appended with a fast-forward push, so a concurrent writer is never overwritten.
const IDENT = ['-c', 'user.name=ldl', '-c', 'user.email=ldl@users.noreply.github.com', '-c', 'commit.gpgsign=false'];
export const gitIn = (cwd) => (...a) => execFileSync('git', a, { cwd, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).trim();
export function readEntries(n, git) {
  const tip = git('ls-remote', '--heads', 'origin', `refs/heads/${CHAIN_PREFIX}${n}`).split(/\s/)[0] || null;
  if (!tip) return { tip, entries: [] };
  git('fetch', '--quiet', 'origin', tip);
  return { tip, entries: parseEntries(git('log', '--reverse', '--format=%H%n%B%x00', tip)) };
}
export function appendEntry(n, record, tip, git) {
  const tree = git('hash-object', '-t', 'tree', '/dev/null');
  const sha = git(...IDENT, 'commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', JSON.stringify(record));
  git('push', '--quiet', 'origin', `${sha}:refs/heads/${CHAIN_PREFIX}${n}`);
  return sha;
}

// Which Issues a session was shown a plan for, or given an advancement about, so its later bare words are attributed to them. Local context only, kept apart from the
// claim guard's hints: it grants nothing and no entry decision reads it. Keyed by the workspace origin; best effort.
const sessionFile = (session) => join(tmpdir(), 'ldl-instructed-sessions', `${sessionName(session) || 'none'}.json`);
const notes = (session) => { try { const a = JSON.parse(readFileSync(sessionFile(session), 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; } };
export function noteSession(session, n, git) {
  try { const key = `${git('remote', 'get-url', 'origin')}#${n}`, f = sessionFile(session); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, JSON.stringify([...new Set([...notes(session), key])].slice(-20))); } catch { /* best effort */ }
}
export function sessionIssues(session, git) {
  try { const origin = git('remote', 'get-url', 'origin'); return notes(session).filter((k) => k.startsWith(`${origin}#`)).map((k) => Number(k.slice(origin.length + 1))); } catch { return []; }
}

// The host's Stop event carries the message the founder was just shown. When it names an Issue and the exact hash of that Issue's awaiting plan, mark that version delivered
// (once). Evidence of delivery, not of reading. Best effort: any failure writes nothing, and without a mark recovery holds.
export function markDelivery(payload, { cwd = payload?.cwd || process.cwd(), git = gitIn(cwd), now = new Date() } = {}) {
  const message = String(payload?.last_assistant_message || ''), hashes = new Set(message.match(/\b[0-9a-f]{12}\b/g) || []);
  const issues = [...new Set([...message.matchAll(/(?<![\w/])#(\d+)/g)].map((m) => Number(m[1])))].slice(0, 8), marked = [];
  if (!hashes.size) return marked;
  for (const n of issues) {
    try {
      const { tip, entries } = readEntries(n, git), recs = entries.map((e) => e.record).filter(Boolean), cp = cpState(recs, 1);
      if (cp.state !== 'awaiting' || !hashes.has(cp.rec.plan)) continue;
      const last = recs.lastIndexOf(cp.rec);
      if (recs.slice(last).some((r) => isDelivery(r) && r.plan === cp.rec.plan)) continue;
      appendEntry(n, { type: 'implementation-entry', kind: DELIVERY_KIND, issue: n, plan: cp.rec.plan, session: sessionName(payload.session_id), at: now.toISOString() }, tip, git);
      noteSession(payload.session_id, n, git);
      marked.push(n);
    } catch { /* unreadable or lost the race: no mark, recovery holds */ }
  }
  return marked;
}

// What a surface adds while a refused advancement is on record, so a fresh session applies it instead of asking the founder to repeat it.
export const unappliedHint = (n, records) => (openAdvancement(records) ? `an unapplied advancement instruction is on record: once the plan is repaired and recorded, run \`node reboot.mjs recover-instruction ${n}\` before asking the founder anything` : null);
// The refused-instruction record. `body` supplies the plan as it stood (only to show later what changed). The same words for the same plan are recorded once.
// `source` is 'prompt' only for the host's UserPromptSubmit capture; anything a session passes in is 'quoted'.
export function attemptRecord({ issue, body, by, session = null, source = 'quoted', reasons = [], ambiguous = null, at = new Date().toISOString() }) {
  const pp = parsePlan(body), text = planSection(body);
  return { type: ATTEMPT_TYPE, issue: Number(issue), plan: pp.ok ? pp.hash : null, ...(presentedText(text || stripStatus(body)) ? { text: presentedText(text || stripStatus(body)) } : {}), by: redactSecrets(String(by)).trim().slice(0, 2000), advancement: !!advancement(by), source, session: sessionName(session), ...(ambiguous ? { ambiguous } : {}), at, outcome: source === 'prompt' ? 'captured' : 'refused', reasons: reasons.slice(0, 6) };
}
// Recorded once per presentation: skipped only when the newest attempt or delivery mark is already these words for this plan, from a source at least as strong.
export function keepAttempt(record, git) {
  const { tip, entries } = readEntries(record.issue, git);
  const last = entries.map((e) => e.record).filter((r) => r?.type === ATTEMPT_TYPE || isDelivery(r)).at(-1);
  if (last?.type === ATTEMPT_TYPE && last.by === record.by && last.plan === record.plan && last.text === record.text && !record.ambiguous && (last.source === 'prompt' || record.source !== 'prompt')) return false;
  appendEntry(record.issue, record, tip, git);
  return true;
}
// Issue #535: that the founder said something about this Issue, by digest and time only. An independent review holds until the words themselves were given to it.
export function keepTurn(n, digest, session, git, { tip = readEntries(n, git).tip, at = new Date().toISOString() } = {}) {
  const record = { type: 'implementation-entry', kind: TURN_KIND, issue: n, turn: `${digest}@${at}`, session: sessionName(session), at };
  try { appendEntry(n, record, tip, git); } catch { appendEntry(n, record, readEntries(n, git).tip, git); } // the tip moved: once more on the new one
}
// An advancement on record that nothing has released yet.
export const openAdvancement = (records) => records.slice(records.findLastIndex((r) => r?.type === 'checkpoint' && r.n === 1 && r.state === 'released') + 1).some((r) => r?.type === ATTEMPT_TYPE && r.advancement);
