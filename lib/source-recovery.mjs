// Deterministic helpers for recoverable intake and planning (Issue #465, Parent #464). Pure functions: no network, no file or
// environment reads, no write. They create no authority; they only compare what a session already read and say what is still
// unverified. Guidance: docs/session-procedures.md "Recoverable intake and planning handoffs".
//
// Three checks, each failing closed (unknown is never verified):
//   scopeCoverage    every source obligation lands in exactly one place, read both ways, with unresolved inputs named and held
//   recoverIntake    an unrelated successor finds the latest decision per id, its supersession chain, and stops on a substituted source
//   verifyRestrictedMapping  a restricted label-to-pattern mapping is checked with independent positive controls; the result is coverage
//                    and disposition only, never a pattern, a label's identity or a guessable hash of one.
import { createHash } from 'node:crypto';

const DISPOSITIONS = ['done', 'superseded', 'withdrawn', 'deferred', 'not-carried', 'unresolved'];
const PLACE = /^(?:parent|child:#?\d+|disposition:(?:done|superseded|withdrawn|deferred|not-carried|unresolved))$/;

// ---- source obligation -> scope, both directions -------------------------------------------------------------------------
// obligations: [{id}] read from the source; placements: [{id, at, evidence?, reason?}]; unresolved: [{id, needs}] inputs the source
// requires but nobody can currently read (a restricted input, an unanswered decision). Obligations that depend on an unresolved
// input carry `dependsOn: [unresolvedId]` and may be placed only as held (`disposition:unresolved`) until it is resolved.
export function scopeCoverage({ obligations = [], placements = [], unresolved = [] } = {}) {
  const oIds = new Set(obligations.map((o) => o.id));
  const uIds = new Set(unresolved.map((u) => u.id));
  const by = new Map();
  for (const p of placements) by.set(p.id, [...(by.get(p.id) || []), p]);
  const problems = [];
  const add = (code, id, why) => problems.push({ code, id, why });
  for (const o of obligations) {
    const ps = by.get(o.id) || [];
    if (!ps.length) { add('MISSING', o.id, 'no parent, Child or disposition holds this obligation'); continue; }
    if (ps.length > 1) add('DUPLICATE', o.id, `placed ${ps.length} times; each obligation lands in exactly one place`);
    const p = ps[0];
    if (!PLACE.test(String(p.at))) add('BAD_PLACE', o.id, `unrecognized placement "${p.at}"`);
    else if (p.at.startsWith('disposition:')) {
      const kind = p.at.slice('disposition:'.length);
      if (!DISPOSITIONS.includes(kind)) add('BAD_PLACE', o.id, `unknown disposition "${kind}"`);
      else if (['done', 'superseded', 'withdrawn', 'not-carried'].includes(kind) && !String(p.evidence || p.reason || '').trim()) add('NO_EVIDENCE', o.id, `${kind} needs its evidence or reason`);
    }
    for (const u of o.dependsOn || []) {
      if (!uIds.has(u)) add('UNKNOWN_INPUT', o.id, `depends on ${u}, which is not a listed input`);
      else if (!/^disposition:unresolved$/.test(String(p.at))) add('UNRESOLVED_AS_READY', o.id, `depends on unresolved ${u} but is placed as ready work (${p.at}); hold it`);
    }
  }
  // Reverse read: a placement that names no source obligation is invented scope.
  for (const p of placements) if (!oIds.has(p.id)) add('NOT_IN_SOURCE', p.id, 'placed but absent from the source obligations');
  for (const u of unresolved) if (!String(u.needs || '').trim()) add('UNRESOLVED_UNNAMED', u.id, 'an unresolved input must say what is needed to resolve it');
  const held = obligations.filter((o) => (o.dependsOn || []).some((u) => uIds.has(u))).map((o) => o.id);
  return { complete: !problems.length, ready: !problems.length && !unresolved.length, problems, unresolved: unresolved.map((u) => u.id), held };
}

// ---- successive revisions, stale authority, substituted source ------------------------------------------------------------
// source: what the Parent's source table records, `{ref, digest}` (digest of the preserved bytes; for a restricted source, the opaque
// version reference). revisions: ordered `[{rev, source:{ref,digest}, decisions:{id: text}, withdraws:[id]}]` as read from the Parent.
// live: the source as the successor now reads it. Returns the latest text per decision, its history, and a stop when the source differs.
export function recoverIntake({ source, revisions = [], live } = {}) {
  const stops = [];
  if (!source?.digest) stops.push({ code: 'SOURCE_NOT_RECORDED', why: 'the Parent records no source digest; nothing can be checked against it' });
  else if (!live?.digest) stops.push({ code: 'SOURCE_UNREADABLE', why: 'the source could not be read now; dependent claims stay unverified' });
  else if (live.digest !== source.digest) stops.push({ code: 'SOURCE_SUBSTITUTED', why: 'the source now read differs from the recorded one; stop, do not reconstruct' });
  const latest = new Map(), history = new Map();
  let prev = 0;
  for (const r of revisions) {
    if (!(r.rev > prev)) { stops.push({ code: 'REVISION_ORDER', why: `revision ${r.rev} does not follow ${prev}` }); continue; }
    prev = r.rev;
    if (source?.digest && r.source?.digest && r.source.digest !== source.digest) stops.push({ code: 'REVISION_SOURCE_DRIFT', rev: r.rev, why: `revision ${r.rev} cites a source other than the recorded one` });
    for (const [id, text] of Object.entries(r.decisions || {})) {
      history.set(id, [...(history.get(id) || []), { rev: r.rev, text }]);
      latest.set(id, { rev: r.rev, text, withdrawn: false });
    }
    for (const id of r.withdraws || []) if (latest.has(id)) latest.set(id, { ...latest.get(id), withdrawn: true, withdrawnAt: r.rev });
  }
  const current = Object.fromEntries([...latest].filter(([, v]) => !v.withdrawn).map(([id, v]) => [id, { rev: v.rev, text: v.text, superseded: history.get(id).slice(0, -1).map((h) => h.rev) }]));
  return { ok: !stops.length, stops, current, latestRev: prev, changed: [...history].filter(([, h]) => h.length > 1).map(([id]) => id).sort() };
}

// ---- restricted mapping, independent positive controls --------------------------------------------------------------------
// access: `{accessible, versionRef, mapping:{label: RegExp source}}` as read from the existing authorized restricted location
// (absent or inaccessible -> unverified). recorded: `{versionRef, labels:[...]}` the ordinary record may hold (opaque ref and the
// engineering labels, never a pattern). controls: `{label: text}` positive controls from an independent fact, one per expected label.
// The verifier also self-tests: it swaps two controls and must reject them, which shows a pass is not a rubber stamp.
export function verifyRestrictedMapping({ access, recorded, controls = {} } = {}) {
  const reasons = [];
  const labels = [...(recorded?.labels || [])];
  const stop = (code) => ({ disposition: 'UNVERIFIED', versionRef: recorded?.versionRef ?? null, expected: labels.length, verified: 0, reasons: [code], dependentEvidence: 'unverified' });
  if (!access || access.accessible !== true) return stop('SOURCE_INACCESSIBLE');
  if (!recorded?.versionRef || access.versionRef !== recorded.versionRef) return stop('VERSION_MISMATCH');
  const matches = (label, text) => { try { return new RegExp(access.mapping?.[label] ?? '(?!)', 'i').test(String(text ?? '')); } catch { return false; } };
  let verified = 0;
  labels.forEach((label, i) => {
    const ord = `#${i + 1}`; // ordinal, so ordinary output never needs the label's text
    const control = controls[label];
    if (!access.mapping || !(label in access.mapping)) return reasons.push(`MAPPING_MISSING ${ord}`);
    if (control == null || String(control).trim() === '') return reasons.push(`CONTROL_MISSING ${ord}`);
    if (!matches(label, control)) return reasons.push(`CONTROL_UNMATCHED ${ord}`);
    const crossed = labels.filter((o) => o !== label && matches(o, control));
    if (crossed.length) return reasons.push(`CONTROL_CROSSMATCH ${ord}`);
    verified += 1;
  });
  // Negative control: swap the first two labels' controls; a verifier that still passes cannot tell the identities apart.
  if (labels.length >= 2) {
    const [a, b] = labels;
    if (matches(a, controls[b]) || matches(b, controls[a])) reasons.push('SWAP_NOT_REJECTED');
  }
  const ok = !reasons.length && verified === labels.length && labels.length > 0;
  return { disposition: ok ? 'VERIFIED' : 'UNVERIFIED', versionRef: recorded.versionRef, expected: labels.length, verified, reasons, dependentEvidence: ok ? 'may be credited' : 'unverified' };
}

// ---- ordinary-output cleanliness ----------------------------------------------------------------------------------------
// Returns the ordinals of protected values found in text (a pattern's literal, or a sha256 / sha1 / md5 of one), never the values.
export function leakedOrdinals(text, protectedValues = []) {
  const t = String(text ?? ''), low = t.toLowerCase();
  const out = [];
  protectedValues.forEach((v, i) => {
    const s = String(v);
    const forms = [s, s.toLowerCase(), ...['sha256', 'sha1', 'md5'].map((h) => createHash(h).update(s).digest('hex'))];
    if (forms.some((f) => f && (t.includes(f) || low.includes(f.toLowerCase())))) out.push(i + 1);
  });
  return out;
}
