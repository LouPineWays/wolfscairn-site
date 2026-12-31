// Observational evidence only. No prices, limits, transcript collection or control flow.
const number = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const measure = (value, source, classification = 'observed') => ({ classification: value === null ? 'unavailable' : classification, value, source });
const sum = (xs) => xs.length && xs.every((x) => x !== null) ? number(xs.reduce((a, b) => a + b, 0)) : null;
const tokenKeys = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const usage = (u) => Object.fromEntries(tokenKeys.map((k) => [k, number(u?.[k])]));
export function captureTelemetry(result, elapsedMs) {
  // Project numeric fields only; never persist prompts, transcripts or arbitrary provider payloads.
  const models = result.modelUsage && typeof result.modelUsage === 'object' && !Array.isArray(result.modelUsage)
    ? Object.fromEntries(Object.entries(result.modelUsage).map(([model, u]) => [model, Object.fromEntries(
      ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'costUSD'].map((k) => [k, number(u?.[k])]))])) : null;
  return { elapsed_ms: number(elapsedMs), duration_ms: number(result.duration_ms), duration_api_ms: number(result.duration_api_ms),
    num_turns: number(result.num_turns), usage: usage(result.usage), modelUsage: models, total_cost_usd: number(result.total_cost_usd) };
}
const phases = ['discovery/retrieval', 'implement', 'review/audit', 'test', 'delegation/coordination', 'retry/rework', 'founder wait'];
const phaseFor = (r) => r.type === 'work' ? r.kind === 'correct' ? 'retry/rework' : 'implement'
  : r.type === 'audit' || r.type === 'semantic-review' || r.type === 'verification' || r.type === 'final' ? 'review/audit' : 'discovery/retrieval';
export function resourceReport(records = []) {
  const rs = Array.isArray(records) ? records.filter((r) => r && typeof r === 'object') : [];
  const calls = rs.filter((r) => (['work', 'audit', 'semantic-review', 'verification', 'plan', 'final'].includes(r.type) || r.type === 'checkpoint' && r.n === 1)
    && r.source !== 'driver' && (Array.isArray(r.telemetry) && r.telemetry.length || r.tokens || r.type !== 'final' && r.type !== 'checkpoint' && number(r.cost) !== null));
  const rows = calls.flatMap((r) => {
    const samples = Array.isArray(r.telemetry) && r.telemetry.length ? r.telemetry : [null];
    return samples.map((t) => ({ phase: phaseFor(r), legacy: t === null,
      wallMs: number(t?.elapsed_ms), durationMs: number(t?.duration_ms), apiMs: number(t?.duration_api_ms), turns: number(t?.num_turns),
      input: t ? sum(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map((k) => number(t.usage?.[k]))) : number(r.tokens?.in),
      output: t ? number(t.usage?.output_tokens) : number(r.tokens?.out),
      cost: t ? number(t.total_cost_usd) : number(r.cost), models: t?.modelUsage ?? null }));
  });
  const byPhase = phases.map((phase) => {
    const part = rows.filter((r) => r.phase === phase);
    const metric = (key, source, classification) => ({ ...measure(sum(part.map((r) => r[key])), source, classification), samples: part.filter((r) => r[key] !== null).length, expected: part.length });
    return { phase, attribution: measure(part.length ? phase : null, 'driver record role; discovery is planning only, not retrieval inside other calls'),
      modelCalls: measure(part.length && part.every((r) => !r.legacy) ? part.length : null, 'captured claude() results; legacy records may aggregate calls'),
      wallMs: metric('wallMs', 'elapsed time around claude process; call time only, excludes tests/git/checkpoints'),
      durationMs: metric('durationMs', 'provider result.duration_ms'), apiMs: metric('apiMs', 'provider result.duration_api_ms'),
      turns: metric('turns', 'provider result.num_turns'), inputTokens: metric('input', 'top-level usage including cache; excludes subagents'),
      outputTokens: metric('output', 'top-level usage; excludes subagents'), estimatedUsd: metric('cost', 'provider list-price estimate; legacy record cost may include spawned sessions', 'estimated'),
      wholeTreeModelUsage: measure(part.length && part.every((r) => r.models !== null) ? part.map((r) => r.models) : null, 'per-call result.modelUsage includes subagents; do not add to top-level tokens') };
  });
  const releases = rs.filter((r) => r.type === 'checkpoint' && r.state === 'released' && !r.delegated);
  const finals = rs.filter((r) => r.type === 'final');
  return { runKind: 'driver records', phases: byPhase,
    retryRework: measure(rs.filter((r) => r.type === 'step-failure' || r.type === 'work' && r.kind === 'correct').length, 'recorded step failures plus correction work records; failed calls can have unrecorded resource use'),
    verifiedUsefulCompletion: measure(finals.length && typeof finals.at(-1).postCheckOk === 'boolean' && typeof finals.at(-1).merged === 'boolean' ? finals.at(-1).postCheckOk && finals.at(-1).merged : null, 'latest final record: merged and postCheckOk; bounded evidence, not a guarantee of usefulness'),
    founderInterventions: measure(releases.length || null, 'recorded checkpoint releases only; absence does not establish no intervention'),
    founderMinutes: measure(null, 'not recorded; checkpoint gaps are not active founder time'),
    allowance: measure(null, 'no verified allowance-consumption field; rate_limit_event presence is not allowance'),
    interactiveResources: measure(null, 'interactive sessions unmeasured; optional by-hand estimates kept separate'),
    scope: 'Call wall time is observed; whole-phase wall time, retrieval within calls, standalone tests, coordination and founder wait are unavailable. Spawned-session tokens/time are unavailable; legacy total cost may include them. No total combines overlapping top-level and whole-tree usage.' };
}
export function renderResourceReport(report) {
  const show = (m) => `${m.value === null ? 'unavailable' : JSON.stringify(m.value)} (${m.classification}; ${m.source}; n=${m.samples ?? 'unmeasured'}/${m.expected ?? 'unmeasured'})`;
  return ['Phase | Call wall ms | Top-level input tokens | Top-level output tokens | USD',
    ...report.phases.map((r) => `${r.phase} | ${show(r.wallMs)} | ${show(r.inputTokens)} | ${show(r.outputTokens)} | ${show(r.estimatedUsd)}`),
    `Retry/rework: ${show(report.retryRework)}`, `Verified useful completion: ${show(report.verifiedUsefulCompletion)}`,
    `Founder interventions: ${show(report.founderInterventions)}`, `Founder minutes: ${show(report.founderMinutes)}`,
    `Allowance: ${show(report.allowance)}`, `Interactive resources: ${show(report.interactiveResources)}`, report.scope].join('\n');
}
