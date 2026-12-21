// Proposal data never grants execution authority. This module has no mutation transport.
import { createHash } from 'node:crypto';
export const digest = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export function sourceOf(issue, repository) {
  const body = String(issue.body || '');
  return { repository, number: issue.number, revision: issue.updated_at, title: issue.title, body, sha256: digest(body) };
}
export function sameInput(a, b) { return digest(a) === digest(b); }

// Lists include closed work; detail failures are retained, never turned into evidence of absence.
export function inventory(read, number, owners = [], recordReader = null) {
  const issues = read('issues?state=all&per_page=100', true).filter((i) => !i.pull_request);
  const prs = read('pulls?state=all&per_page=100', true);
  const root = read(`issues/${number}`);
  const relevant = new Set([Number(number), ...owners.map(Number), ...[...(root.body || '').matchAll(/#(\d+)/g)].map((m) => Number(m[1]))]);
  for (const i of [...issues, ...prs]) if (new RegExp(`#${number}\\b`).test(i.body || '')) relevant.add(i.number);
  const details = [];
  for (const n of relevant) {
    try {
      const issue = read(`issues/${n}`);
      const comments = read(`issues/${n}/comments?per_page=100`, true);
      const pr = issue.pull_request ? read(`pulls/${n}`) : null;
      let records = null;
      if (recordReader) { try { records = recordReader(n); } catch (e) { records = { unreadable: String(e.message) }; } }
      details.push({ number: n, issue, comments, pr, ...(recordReader ? { records } : {}) });
    } catch (e) { details.push({ number: n, unreadable: String(e.message) }); }
  }
  return { issues, prs, details };
}

export function validateProposal(p, snapshot, review = null) {
  const errors = [], source = snapshot.source, work = snapshot.work;
  const need = (ok, message) => { if (!ok) errors.push(message); };
  need(p && p.sourceHash === digest(source) && p.inventoryHash === digest(work), 'proposal must name the complete original and inventory hashes');
  if (!p) return { errors, ready: false };
  need(!!p.author && !!p.authority && p.executionAuthorized === false, 'author, carried authority and explicit no-execution boundary required');
  need(['campaign', 'ordinary'].includes(p.recommendation) && !!p.reason, 'reasoned Campaign/no-Campaign recommendation required');
  const reqs = Array.isArray(p.requirements) ? p.requirements : [], ids = new Set();
  let end = 0;
  // Every source character is explicitly accounted for, including context and negative constraints.
  for (const span of p.coverage || []) {
    need(span.start === end && Number.isInteger(span.end) && span.end > span.start && span.end <= source.body.length, 'source coverage has a gap, overlap or invalid offset');
    need(span.kind === 'context' ? !!span.why : span.kind === 'binding' && reqs.some((r) => r.id === span.requirement && r.start <= span.start && r.end >= span.end), 'each source span needs a requirement or justified context disposition');
    end = span.end;
  }
  need(end === source.body.length, 'complete original body is not covered');
  const components = Array.isArray(p.components) ? p.components : [], slugs = new Set();
  for (const c of components) {
    need(/^[a-z0-9][a-z0-9-]{0,24}$/.test(c.slug || '') && !slugs.has(c.slug), 'component slugs must be unique'); slugs.add(c.slug);
    need(!!c.outcome && !!c.verification && !!c.independentValue && !!c.authorization, `${c.slug}: useful outcome, verification and carried authority required`);
    need(['new', 'adopt'].includes(c.action) && !!c.reconciliation, `${c.slug}: evidence-backed new/adopt decision required`);
    if (c.action === 'adopt') need(work.details.some((d) => d.number === c.owner && !d.unreadable && !d.records?.unreadable && d.issue.state === 'open'), `${c.slug}: adopted owner is not readable and open`);
    need(Array.isArray(c.serves) && c.serves.length > 0, `${c.slug}: requirement references required`);
  }
  for (const r of reqs) {
    need(!!r.id && !ids.has(r.id), 'requirement IDs must be unique'); ids.add(r.id);
    need(Number.isInteger(r.start) && Number.isInteger(r.end) && r.start >= 0 && r.end > r.start && source.body.slice(r.start, r.end) === r.quote, `${r.id}: exact original requirement location required`);
    need(['required', 'satisfied', 'deferred', 'unresolved'].includes(r.disposition), `${r.id}: invalid disposition`);
    need(!!r.meaning && !!r.provenance, `${r.id}: meaning and provenance required`);
    if (r.disposition === 'required') need(components.some((c) => c.serves?.includes(r.id)), `${r.id}: required capability has no component`);
    if (r.disposition === 'satisfied') {
      const d = work.details.find((d) => d.number === r.evidence?.owner);
      need(!!d && !d.unreadable && !!r.evidence?.locator && !!r.evidence?.verification, `${r.id}: satisfied requires readable delivered evidence, not an unchecked list or closed state`);
    }
    if (r.disposition === 'deferred') need(!!r.founderDecision, `${r.id}: deferral requires founder decision evidence`);
    if (r.disposition === 'unresolved') need(!!r.why, `${r.id}: uncertainty must be explicit`);
  }
  for (const c of components) {
    need(c.serves?.every((id) => ids.has(id)), `${c.slug}: unknown requirement`);
    need(Array.isArray(c.needs), `${c.slug}: needs must be an array`);
    for (const edge of c.needs || []) need(slugs.has(edge.slug) && edge.slug !== c.slug && !!edge.why, `${c.slug}: dependency needs a real prerequisite and rationale`);
  }
  const seen = new Set();
  for (let moved = true; moved;) { moved = false; for (const c of components) if (!seen.has(c.slug) && (c.needs || []).every((e) => seen.has(e.slug))) { seen.add(c.slug); moved = true; } }
  need(seen.size === components.length, 'dependency cycle');
  if (review) {
    need(review.reviewer && review.reviewer !== p.author, 'checker must be separate from author');
    need(review.sourceHash === digest(source) && review.inventoryHash === digest(work) && review.proposalHash === digest(p), 'checker must receive and bind full original, evidence and exact proposal');
    need(review.verdict === 'pass' && Array.isArray(review.findings) && !review.findings.some((f) => !f.resolved), 'independent findings must be corrected before readiness');
    need(!!review.method && !!review.limitations, 'checker must state method and limitations');
  }
  return { errors, ready: !errors.length && !!review && !reqs.some((r) => r.disposition === 'unresolved'), executionAuthorized: false };
}

export function revalidateProposal(artifact, live) {
  const result = validateProposal(artifact.proposal, artifact.snapshot, artifact.review);
  if (!sameInput(artifact.snapshot, live)) result.errors.push('live original or existing work changed; reconcile and independently check again');
  if (!result.ready || result.errors.length) throw new Error(result.errors.join('; ') || 'proposal is unresolved or not independently checked');
  return artifact.proposal;
}
