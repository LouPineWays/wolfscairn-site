// Evidence that a Campaign ran without human direction, derived only from the driver's own records
// (in comment order). Protected from workers: the run being judged must not author its own judge.
// Limit: every record is written under one shared GitHub identity, so provenance of an invocation is the
// driver's self-reported trigger, to be corroborated outside the repo (the scheduler's own transcript).
const after = (records, type) => { const i = records.findIndex((r) => r?.type === type); return i < 0 ? null : records.slice(i + 1); };
// An invocation is autonomous when it is the founder's single initiating command (the first one, executed at once) or the
// run's own internal continuation/recovery (a scheduler or a self-resume). A scheduler is one way to continue, never a requirement.
const INTERNAL = new Set(['scheduled', 'continuation']);
const list = (records) => (Array.isArray(records) ? records.filter((r) => r && typeof r === 'object') : []);

export function autonomyGaps(input) {
  const records = list(input), post = after(records, 'activation');
  if (!post) return ['no activation record'];
  const gaps = [];
  const stops = post.filter((r) => r.type === 'escalation' || r.type === 'task-blocked');
  if (stops.length) gaps.push(`${stops.length} stop record(s) after activation (${stops.filter((r) => r.class === 'founder').length} founder-class): ${stops.map((r) => String(r.reason || r.type)).slice(0, 3).join('; ')}`);
  const inv = post.filter((r) => r.type === 'invocation');
  if (!inv.length) gaps.push('no driver invocation was recorded after activation');
  const manual = inv.filter((r, i) => !(INTERNAL.has(r.trigger) || (r.trigger === 'command' && i === 0)));
  if (manual.length) gaps.push(`${manual.length} of ${inv.length} invocation(s) were neither the founder's initiating command nor the run's own continuation (trigger: ${[...new Set(manual.map((r) => r.trigger || 'unspecified'))].join(', ')})`);
  const drivers = new Set(inv.map((r) => r.driver));
  if (drivers.size > 1) gaps.push(`the driver changed during the run (${[...drivers].join(', ')})`);
  if (inv.some((r) => /\+dirty$/.test(String(r.driver)))) gaps.push('an invocation ran from an uncommitted driver');
  return gaps;
}

export function autonomyLedger(input) {
  const records = list(input), post = after(records, 'activation') || [];
  const progress = (r) => !['step-failure', 'escalation', 'task-blocked'].includes(r.type); // any later driver record: the run moved on
  const inv = post.filter((r) => r.type === 'invocation');
  return {
    recoveredFailures: records.filter((r, i) => r.type === 'step-failure' && records.slice(i + 1).some(progress)).length,
    invocations: inv.length,
    triggers: [...new Set(inv.map((r) => r.trigger || 'unspecified'))],
    drivers: [...new Set(inv.map((r) => r.driver))],
    escalations: records.filter((r) => r.type === 'escalation' || r.type === 'task-blocked').map((r) => String(r.reason || r.type)),
    founderActs: records.filter((r) => ['activation', 'acceptance', 'rejection'].includes(r.type)).map((r) => r.type),
    completed: records.some((r) => r.type === 'engineering-complete'),
    gaps: autonomyGaps(records),
    autonomous: records.some((r) => r.type === 'engineering-complete') && autonomyGaps(records).length === 0,
  };
}
