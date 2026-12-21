// One row per recorded attempt (run), derived only from the driver's records. Never drops an input element,
// never throws, never yields NaN: a stalled attempt must not be mistakable for a success.
import { autonomyLedger } from './autonomy.mjs';

const get = (o, k) => { try { return o[k]; } catch { return undefined; } };
const isObj = (v) => { try { return v !== null && typeof v === 'object'; } catch { return false; } };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? v : undefined);
const STOP = ['step-failure', 'escalation', 'task-blocked'];

// Plain-data snapshot of the records, so later reads cannot hit getters, proxies or cycles.
function snapshot(records) {
  const out = [];
  let n = 0;
  try { n = Array.isArray(records) ? records.length : 0; } catch { n = 0; }
  if (!(n > 0)) return out;
  for (let i = 0; i < n; i++) {
    const r = get(records, i);
    if (!isObj(r)) { out.push(null); continue; }
    out.push({ type: text(get(r, 'type')), cost: get(r, 'cost'), reason: text(get(r, 'reason')), class: text(get(r, 'class')), trigger: text(get(r, 'trigger')), driver: text(get(r, 'driver')) });
  }
  return out;
}

function disposition(recs) {
  if (!recs.length) return 'NO_RECORDS';
  const has = (t) => recs.some((r) => r?.type === t);
  if (has('rejection')) return 'REJECTED';
  if (!has('activation')) return 'NOT_ACTIVATED';
  if (has('engineering-complete')) return 'COMPLETE';
  let last = -1;
  recs.forEach((r, i) => { if (!r || !STOP.includes(r.type)) last = i; });
  if (recs.slice(last + 1).some((r) => r && (r.type === 'escalation' || r.type === 'task-blocked'))) return 'ESCALATED';
  return 'INCOMPLETE';
}

const invalidRow = () => ({ id: 'unknown', disposition: 'INVALID', failures: 0, recovered: 0, escalations: [], invocations: 0, autonomous: false, founderActs: [], cost: 0 });

function row(el) {
  try {
    if (!isObj(el)) return invalidRow();
    const rawId = get(el, 'id');
    const id = typeof rawId === 'string' && rawId !== '' ? rawId : typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : null;
    if (id === null) return invalidRow();
    const recs = snapshot(get(el, 'records'));
    let l = {};
    try { l = autonomyLedger(recs) || {}; } catch { l = {}; }
    const arr = (v) => (Array.isArray(v) ? v : []);
    const count = (n) => (Number.isFinite(n) ? n : 0);
    return {
      id,
      disposition: disposition(recs),
      failures: recs.filter((r) => r?.type === 'step-failure').length,
      recovered: count(l.recoveredFailures),
      escalations: arr(l.escalations),
      invocations: count(l.invocations),
      autonomous: l.autonomous === true,
      founderActs: arr(l.founderActs),
      cost: num(recs.reduce((s, r) => s + num(r?.cost), 0)),
    };
  } catch {
    return invalidRow();
  }
}

export function attemptTable(runs) {
  const list = [];
  try {
    if (Array.isArray(runs)) { const n = runs.length; for (let i = 0; i < n; i++) list.push(get(runs, i)); }
  } catch { list.length = 0; }
  const rows = list.map(row);
  const byDisposition = {};
  for (const r of rows) byDisposition[r.disposition] = (byDisposition[r.disposition] || 0) + 1;
  const sum = (k) => num(rows.reduce((s, r) => s + r[k], 0));
  return {
    rows,
    totals: { runs: rows.length, byDisposition, failures: sum('failures'), recovered: sum('recovered'), autonomous: rows.filter((r) => r.autonomous === true).length, cost: sum('cost') },
  };
}
