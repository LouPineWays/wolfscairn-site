// Bounded retry policy over the step-failure records already recorded at the current head. Pure and deterministic.
export function recoveryDecision({ failures, now, maxAttempts = 3, baseMs = 30000, capMs = 600000 }) {
  const fs = Array.isArray(failures) ? failures : [];
  if (!fs.length) return { act: 'RETRY', waitMs: 0 };
  const bad = fs.find((f) => f.retry !== true);
  if (bad) return { act: 'ESCALATE', reason: `${bad.kind || 'unclassified'} failure is not retryable` };
  if (fs.length >= maxAttempts) return { act: 'ESCALATE', reason: `${fs.length} failed attempts at this state (limit ${maxAttempts}); retries exhausted` };
  const delay = Math.min(capMs, baseMs * 2 ** (fs.length - 1));
  const latest = Math.max(...fs.map((f) => Number(f.at) || 0));
  return { act: 'RETRY', waitMs: Math.max(0, latest + delay - now) };
}
