// Issue #271: the Campaign Issue body is a coordination shell. Status and a linked checklist of component outcomes come first; the outcome and each
// criterion appear once (in the Campaign's engineering plan section); the full authority stays in the committed record. The checklist lives in one
// bounded region the driver re-renders from recorded task state. Pure functions: no I/O, no GitHub calls, no Issue comments.
export const CHECKLIST_OPEN = '<!-- ldl-checklist -->';
export const CHECKLIST_CLOSE = '<!-- /ldl-checklist -->';

const oneLine = (s, n) => String(s || '').split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim().slice(0, n) ?? '';

// verified: a Set of task slugs whose recorded state is VERIFIED (the state that already closes the component Issue). Nothing else checks an item.
export function renderChecklist(tasks, verified = new Set()) {
  const items = (tasks || []).map((t) => `- [${verified.has(t.slug) ? 'x' : ' '}] #${t.issue} ${t.slug}${oneLine(t.outcome, 110) ? ` — ${oneLine(t.outcome, 110)}` : ''}${t.needs?.length ? ` (after ${t.needs.join(', ')})` : ''}`);
  return `${CHECKLIST_OPEN}\n## Component outcomes\n${items.join('\n') || '- none'}\n${CHECKLIST_CLOSE}`;
}

// The projected region of the body, or null when the body has no region or it is malformed (never guessed at, never repaired by overwrite).
function region(body) {
  const text = String(body || ''), open = text.indexOf(CHECKLIST_OPEN), close = text.indexOf(CHECKLIST_CLOSE);
  if (open < 0 || close < open || text.lastIndexOf(CHECKLIST_OPEN) !== open || text.lastIndexOf(CHECKLIST_CLOSE) !== close) return null; // exactly one ordered pair
  return { start: open, end: close + CHECKLIST_CLOSE.length };
}

// Replaces only the checklist region. Returns the same string when the body has no (or a malformed) region, so a historical body is never touched,
// and when the region is already current, so the caller sends no PATCH.
export function withChecklist(body, tasks, verified) {
  const text = String(body || ''), r = region(text);
  if (!r) return text;
  return text.slice(0, r.start) + renderChecklist(tasks, verified) + text.slice(r.end);
}

// The body written at `prepare` (before Checkpoint 1 appends the plan section): checklist first, pointer to the committed authority, no outcome text.
// The status block is added in front by the caller (withStatus).
export function renderCampaignBody({ id, branch, spec, tasks, satisfied = [], deferred = [], marker = '' }) {
  return [renderChecklist(tasks),
    `Authority: the committed Campaign record on \`${branch}\` at spec commit \`${String(spec).slice(0, 8)}\` holds the full outcome and acceptance criteria; this body is a projection and widens nothing. Campaign \`${id}\`.`,
    `## Already satisfied\n${satisfied.map((x) => `- ${x.id}: ${x.evidence}`).join('\n') || '- none'}`,
    `## Deferred (optional, not scheduled)\n${deferred.map((d) => `- ${d.slug || ''} ${d.why}`).join('\n') || '- none'}`,
    marker].filter(Boolean).join('\n\n');
}

// The Campaign's Checkpoint 1 plan states the outcome once and the criteria once: criterion lines ("A1: ...") are removed from the outcome prose.
export const outcomeWithoutCriteria = (outcome) => String(outcome || '').replace(/^A\d+:.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
