// Evidence that a Campaign task really delegated work (D1 subagents, D2 spawned sessions) and accounted for it (D4).
// Derived from the worker's own stream-json event trace and the child sessions' transcripts on disk, not from what the
// worker says it did. Protected from workers: the run being judged must not author its own judge.
// Limits: one shared GitHub identity; a transcript proves a session ran in this container, not who prompted it; subagent
// cost is inside the parent's reported cost, spawned-session cost is read from that session's own JSON result when present.
const UUID = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;
const blocks = (e) => (Array.isArray(e?.message?.content) ? e.message.content : []);
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : '');
const cut = (s, n) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);

// events: parsed stream-json lines of one worker session. transcriptExists(sessionId) -> boolean (injected for tests).
export function traceDelegation(events, transcriptExists = () => false) {
  const agents = new Map(), sessions = [], results = new Map();
  for (const e of events) for (const b of blocks(e)) if (b.type === 'tool_result') results.set(b.tool_use_id, { text: text(b.content), error: !!b.is_error });
  for (const e of events) {
    if (e?.type === 'assistant' && !e.parent_tool_use_id) for (const b of blocks(e)) {
      if (b.type !== 'tool_use') continue;
      if (b.name === 'Agent' || b.name === 'Task') agents.set(b.id, { id: b.id, description: cut(b.input?.description, 120), subagentType: b.input?.subagent_type || 'general-purpose', assignment: cut(b.input?.prompt, 400), childToolCalls: 0, result: cut(results.get(b.id)?.text, 300) });
      else if (b.name === 'Bash' && /\bclaude\b/.test(b.input?.command || '') && /--session-id\b/.test(b.input.command)) {
        const m = b.input.command.match(/--session-id[ =]+["']?([0-9a-f-]{36})/);
        if (!m || !UUID.test(m[1])) continue;
        const res = results.get(b.id); let j = null; try { j = JSON.parse(res?.text); } catch { /* plain-text output */ }
        sessions.push({ sessionId: m[1], toolUseId: b.id, command: cut(b.input.command, 300), transcript: !!transcriptExists(m[1]), error: !res || res.error || j?.is_error === true, costUsd: Number(j?.total_cost_usd) || 0, result: cut(j?.result ?? res?.text, 300) });
      }
    } else if (e?.parent_tool_use_id && agents.has(e.parent_tool_use_id) && e.type === 'assistant') agents.get(e.parent_tool_use_id).childToolCalls += blocks(e).filter((b) => b.type === 'tool_use').length; // the subagent's own activity, emitted by the runtime
  }
  return { agents: [...agents.values()], sessions };
}

// The orchestrator must end with {"ledger":[{"id","kind":"subagent|session","assignment","disposition":"done|failed|outstanding","result"}]}.
export function parseLedger(finalText) {
  const m = String(finalText || '').match(/\{\s*"ledger"\s*:\s*\[[\s\S]*\]\s*\}/);
  if (!m) return null;
  try { const l = JSON.parse(m[0]).ledger; return Array.isArray(l) ? l.filter((x) => x && typeof x === 'object').map((x) => ({ id: cut(x.id, 80), kind: cut(x.kind, 12), assignment: cut(x.assignment, 200), disposition: cut(x.disposition, 12), result: cut(x.result, 200) })) : null; } catch { return null; }
}

// Reconcile what the runtime shows against what the orchestrator says it did.
export function reconcile(trace, ledger) {
  const gaps = [];
  const observed = trace.agents.length + trace.sessions.length;
  if (observed && !ledger) gaps.push('delegation happened but the orchestrator returned no ledger');
  if (ledger) {
    if (ledger.length < observed) gaps.push(`ledger accounts for ${ledger.length} of ${observed} observed assignment(s)`);
    for (const s of trace.sessions) if (!ledger.some((x) => x.id.includes(s.sessionId) || x.assignment.includes(s.sessionId) || x.result.includes(s.sessionId))) gaps.push(`session ${s.sessionId} is not in the ledger`);
    const bad = ledger.filter((x) => !['done', 'failed', 'outstanding'].includes(x.disposition));
    if (bad.length) gaps.push(`${bad.length} ledger entr(ies) lack a valid disposition`);
  }
  return { gaps, outstanding: (ledger || []).filter((x) => x.disposition !== 'done').map((x) => `${x.kind} ${x.id}: ${x.disposition}`) };
}

// What a work record stores (bounded): enough to audit, none of the transcripts.
export function delegationRecord(trace, ledger) {
  const r = reconcile(trace, ledger);
  return { agents: trace.agents.slice(0, 12), sessions: trace.sessions.slice(0, 12), ledger: (ledger || []).slice(0, 24), gaps: r.gaps, outstanding: r.outstanding };
}

// An engineering amendment to one work record's ledger, for assignments the runtime trace shows but the orchestrator left out
// of (or merged within) its ledger. The original work record is never edited. An amendment can only account for assignments the
// trace actually observed, and cannot claim success the runtime did not show (a session with no transcript, or that errored, is
// failed or outstanding). It leaves D1/D2, which read the trace, untouched.
// { type: 'delegation-reconciliation', workSha, entries: [{ id, kind, assignment, disposition, result }] }
export function amendmentEntries(d, amendments, ledger = []) {
  const accepted = [], rejected = [], seen = new Set((ledger || []).map((l) => l.id));
  for (const a of amendments) for (const e of Array.isArray(a.entries) ? a.entries : []) {
    const x = { id: cut(e?.id, 80), kind: cut(e?.kind, 12), assignment: cut(e?.assignment, 200), disposition: cut(e?.disposition, 12), result: cut(e?.result, 200) };
    const s = (d.sessions || []).find((t) => x.id === t.sessionId); // one entry names exactly one observed assignment, by its exact id
    const known = s || (d.agents || []).some((t) => x.id === t.id);
    if (!known) rejected.push(`reconciliation entry ${x.id} matches no observed assignment`);
    else if (!['done', 'failed', 'outstanding'].includes(x.disposition)) rejected.push(`reconciliation entry ${x.id} lacks a valid disposition`);
    else if (s && x.disposition === 'done' && (!s.transcript || s.error)) rejected.push(`reconciliation entry ${x.id} claims done for a session the runtime shows without a transcript or with an error`);
    else if ((d.sessions || []).some((t) => t.sessionId !== x.id && (x.assignment.includes(t.sessionId) || x.result.includes(t.sessionId)))) rejected.push(`reconciliation entry ${x.id} names another observed session in its text`);
    else if (seen.has(x.id)) rejected.push(`reconciliation entry ${x.id} repeats an entry already in the ledger`);
    else { seen.add(x.id); accepted.push(x); }
  }
  return { accepted, rejected };
}

// The original gaps about the ledger's existence or dispositions are carried forward; an amendment only adds accounting for
// observed assignments, so it can clear "not in the ledger" and the count, nothing else.
function effectiveDelegations(records) {
  const rs = Array.isArray(records) ? records : [];
  return rs.filter((r) => r?.type === 'work' && r.delegation && r.delegation.provider !== 'codex').map((r) => {
    const am = rs.filter((a) => a?.type === 'delegation-reconciliation' && a.workSha && a.workSha === r.sha);
    if (!am.length) return r.delegation;
    const d = r.delegation, orig = d.ledger || [], { accepted, rejected } = amendmentEntries(d, am, orig);
    const ledger = [...orig, ...accepted], sess = d.sessions || [], agents = d.agents || [];
    const names = (x, t) => x.id.includes(t.sessionId) || x.assignment.includes(t.sessionId) || x.result.includes(t.sessionId);
    const gaps = (d.gaps || []).filter((g) => /no ledger|valid disposition/.test(g));
    for (const t of sess) if (!ledger.some((x) => names(x, t))) gaps.push(`session ${t.sessionId} is not in the ledger`);
    // Sessions are covered by naming them; agents only by entries that name no session (a session entry cannot also cover an agent).
    const agentEntries = ledger.filter((x) => !sess.some((t) => names(x, t))).length;
    if (d.ledger && agentEntries < agents.length) gaps.push(`ledger accounts for ${agentEntries} of ${agents.length} observed subagent(s)`);
    return { ...d, ledger, gaps: [...gaps, ...rejected], outstanding: ledger.filter((x) => x.disposition !== 'done').map((x) => `${x.kind} ${x.id}: ${x.disposition}`) };
  });
}

// Campaign gate (header `delegation: required`): at least one subagent that did real work (D1), one spawned session whose
// transcript exists and which succeeded (D2), every assignment reconciled (D4). Records are the PR's, in comment order.
export function delegationGaps(records) {
  const d = effectiveDelegations(records);
  const gaps = [];
  // #316 PR 1 defines contracts only; Codex records cannot satisfy a legacy gate.
  if ((records || []).some((r) => r?.type === 'work' && r.delegation?.provider === 'codex')) gaps.push('Codex runtime integration is not connected (#316); records alone do not prove D1/D2');
  if (!d.some((x) => x.agents?.some((a) => a.childToolCalls > 0))) gaps.push('no subagent with recorded activity of its own (D1)');
  if (!d.some((x) => x.sessions?.some((s) => s.transcript && !s.error))) gaps.push('no successful spawned session with a transcript (D2)');
  for (const x of d) for (const g of x.gaps || []) gaps.push(g);
  return gaps;
}

export function delegationLedger(records) {
  const d = effectiveDelegations(records);
  return {
    subagents: d.flatMap((x) => x.agents || []), sessions: d.flatMap((x) => x.sessions || []),
    outstanding: d.flatMap((x) => x.outstanding || []), gaps: delegationGaps(records),
    sessionCostUsd: d.flatMap((x) => x.sessions || []).reduce((s, x) => s + (x.costUsd || 0), 0),
  };
}

// Codex contracts (#316 PR 1). No collection, authority grant or runtime proof.
// Keep the judge in this existing worker-protected module. PR 2 must connect a
// supported runtime and independently retrievable evidence, not model assertions.
const SHA = /^[0-9a-f]{40}$/;
const requiredText = (v, name, max = 500) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\r\n\0]/.test(v)) throw new TypeError(`${name}: expected nonempty single-line reference (max ${max})`);
  return v;
};
const rows = (v, name) => {
  if (!Array.isArray(v) || v.length > 100) throw new TypeError(`${name}: expected at most 100 entries; split records without dropping obligations`);
  return v;
};
const refs = (v, name) => rows(v, name).map((s) => requiredText(s, name));
const fullSha = (v, name) => {
  if (typeof v !== 'string' || !SHA.test(v)) throw new TypeError(`${name}: expected full lowercase commit SHA`);
  return v;
};
const measurement = (v, name) => {
  if (v === null) return null; // unavailable is never a measured zero
  if (!Number.isFinite(v) || v < 0) throw new TypeError(`${name}: expected nonnegative measurement or null`);
  return v;
};

export function codexDelegationRecord({ runtime, attempts, ledger }) {
  const environment = requiredText(runtime?.environment, 'runtime.environment');
  const version = requiredText(runtime?.version, 'runtime.version');
  if (!['fixture', 'runtime'].includes(runtime?.source)) throw new TypeError('runtime.source: expected fixture or runtime (provenance assertion only)');
  const seen = new Set(), gaps = [];
  const observed = rows(attempts, 'attempts').map((a) => {
    const attemptId = requiredText(a.attemptId, 'attemptId', 200);
    if (seen.has(attemptId)) throw new TypeError(`duplicate attemptId: ${attemptId}`);
    seen.add(attemptId);
    if (!['subagent', 'session'].includes(a.kind)) throw new TypeError(`${attemptId}: invalid participant kind`);
    if (!['failed', 'started'].includes(a.launch)) throw new TypeError(`${attemptId}: invalid launch state`);
    if (!['failed', 'succeeded', 'unknown'].includes(a.outcome)) throw new TypeError(`${attemptId}: invalid outcome`);
    const participantId = a.participantId === null ? null : requiredText(a.participantId, 'participantId', 200);
    const x = { attemptId, kind: a.kind, participantId, launch: a.launch, outcome: a.outcome,
      coordinatorId: requiredText(a.coordinatorId, 'coordinatorId', 200),
      assignment: requiredText(a.assignment, 'assignment'), contextRefs: refs(a.contextRefs, 'contextRefs'),
      authorityRefs: refs(a.authorityRefs, 'authorityRefs'), head: fullSha(a.head, 'attempt.head'),
      identityRefs: refs(a.identityRefs, 'identityRefs'), activityRefs: refs(a.activityRefs, 'activityRefs'),
      resultRefs: refs(a.resultRefs, 'resultRefs'), error: a.error === null ? null : requiredText(a.error, 'error'),
      elapsedMs: measurement(a.elapsedMs, 'elapsedMs'), tokens: measurement(a.tokens, 'tokens') };
    if (a.launch === 'started' && participantId === null) gaps.push(`${attemptId}: missing runtime participant identity`);
    if (a.launch === 'failed' && a.outcome !== 'failed') gaps.push(`${attemptId}: failed launch cannot succeed`);
    for (const field of ['contextRefs', 'authorityRefs']) if (!x[field].length) gaps.push(`${attemptId}: missing ${field}`);
    if (a.launch === 'started') for (const field of ['identityRefs', 'activityRefs']) if (!x[field].length) gaps.push(`${attemptId}: missing runtime ${field}`);
    if (a.outcome === 'succeeded' && !x.resultRefs.length) gaps.push(`${attemptId}: missing runtime result provenance`);
    if (a.outcome === 'failed' && !x.error) gaps.push(`${attemptId}: failure has no reason`);
    return x;
  });
  const accounted = new Set();
  const entries = rows(ledger, 'ledger').map((e) => {
    const attemptId = requiredText(e.attemptId, 'ledger.attemptId', 200);
    const a = observed.find((x) => x.attemptId === attemptId);
    if (!a || accounted.has(attemptId)) gaps.push(`${attemptId}: unknown or duplicate ledger attempt`);
    accounted.add(attemptId);
    if (!['done', 'failed', 'outstanding'].includes(e.disposition)) throw new TypeError(`${attemptId}: invalid disposition`);
    if (!['subagent', 'session'].includes(e.kind)) throw new TypeError(`${attemptId}: invalid ledger kind`);
    const participantId = e.participantId === null ? null : requiredText(e.participantId, 'ledger.participantId', 200);
    if (a && (a.kind !== e.kind || a.participantId !== participantId)) gaps.push(`${attemptId}: participant identity/kind mismatch`);
    if (e.disposition === 'done' && (!a || a.launch !== 'started' || a.outcome !== 'succeeded' || !a.participantId || !a.resultRefs.length)) gaps.push(`${attemptId}: done is unsupported by runtime result`);
    if (e.disposition === 'failed' && a?.outcome !== 'failed') gaps.push(`${attemptId}: failed disposition contradicts observed outcome`);
    return { attemptId, kind: e.kind, participantId, disposition: e.disposition, result: requiredText(e.result, 'ledger.result') };
  });
  for (const a of observed) if (!accounted.has(a.attemptId)) gaps.push(`${a.attemptId}: assignment has no disposition`);
  return { schema: 'ldl-codex-delegation/v1', provider: 'codex', runtime: { environment, version, source: runtime.source },
    attempts: observed, ledger: entries, gaps,
    outstanding: [...observed.filter((a) => !accounted.has(a.attemptId)).map((a) => `${a.attemptId}: unaccounted`),
      ...entries.filter((e) => e.disposition !== 'done').map((e) => `${e.attemptId}: ${e.disposition}`)], proofStatus: 'UNCONNECTED' };
}

// References in the owning Issue/PR, not a second authority/state store.
export function sessionHandoffRecord(r) {
  if (!Number.isSafeInteger(r.issue) || r.issue < 1) throw new TypeError('handoff.issue: expected positive Issue number');
  if (typeof r.planHash !== 'string' || !/^[0-9a-f]{12}$/.test(r.planHash)) throw new TypeError('handoff.planHash: expected checkpoint plan hash');
  if (r.pr !== null && (!Number.isSafeInteger(r.pr) || r.pr < 1)) throw new TypeError('handoff.pr: expected PR number or null');
  const documents = rows(r.documents, 'documents').map((d) => {
    if (typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256)) throw new TypeError('document.sha256: expected SHA-256');
    if (typeof d.locator !== 'string' || !/^repo:records\/source-documents\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(d.locator)) throw new TypeError('document.locator: expected repository source-document reference');
    if (!['PENDING', 'PRESERVED'].includes(d.status)) throw new TypeError('document.status: expected PENDING or PRESERVED');
    return { locator: d.locator, sha256: d.sha256, commit: fullSha(d.commit, 'document.commit'), status: d.status };
  });
  const founderSource = requiredText(r.founderSource, 'founderSource');
  if (!documents.some((d) => d.locator === founderSource)) throw new TypeError('founderSource: must name an original in documents');
  return { schema: 'ldl-session-handoff/v1', issue: r.issue, planHash: r.planHash,
    releaseCommit: fullSha(r.releaseCommit, 'releaseCommit'), founderSource,
    branch: requiredText(r.branch, 'branch', 200), head: fullSha(r.head, 'head'), base: fullSha(r.base, 'base'), pr: r.pr,
    documents, checks: refs(r.checks, 'checks'), participantRecords: refs(r.participantRecords, 'participantRecords'),
    completed: refs(r.completed, 'completed'), outstanding: refs(r.outstanding, 'outstanding'),
    permissionLimits: refs(r.permissionLimits, 'permissionLimits'), next: requiredText(r.next, 'next') };
}

// Caller obtains observations from live GitHub/git and source-docs verification.
// A fixture/asserted snapshot is not proof. Drift means recover/reconcile existing
// work, not repeat founder authorization. This does not grant session permissions.
export function handoffGaps(record, live) {
  const r = sessionHandoffRecord(record), gaps = [];
  if (live?.issue !== r.issue || live?.issueState !== 'open') gaps.push('Issue state unavailable or not open');
  if (live?.planHash !== r.planHash || live?.releaseCommit !== r.releaseCommit || live?.checkpoint1 !== 'released') gaps.push('released plan/authority not recovered from live checkpoint chain');
  if (live?.branch !== r.branch || live?.head !== r.head || live?.base !== r.base || live?.pr !== r.pr) gaps.push('branch/PR revision changed or unavailable; recover existing work');
  if (live?.claimBranch !== r.branch) gaps.push('live ownership differs or is unavailable; recover claim before continuing');
  const verified = Array.isArray(live?.verifiedDocuments) ? live.verifiedDocuments : [];
  for (const d of r.documents) if (!verified.some((v) => v?.locator === d.locator && v.sha256 === d.sha256 && v.commit === d.commit)) gaps.push(`original document not verified: ${d.locator}`);
  if (r.pr !== null && live?.checkpoint2 !== 'released') gaps.push('Checkpoint 2 is not released; do not review or integrate the implementation PR');
  if (!r.permissionLimits.length) gaps.push('session-specific permission limits missing; grants do not transfer');
  return gaps;
}

export const ORCHESTRATION = (t) => `
DELEGATION (this task is authorized to delegate; you are the orchestrator and remain accountable for the result):
- Use real subagents (the Agent tool) and/or separately spawned sessions for independent parts of this task where it earns its cost. Do not delegate trivial steps and do not invent work.
- Subagent: give each a bounded assignment (exact files it may write, the outcome it owns, and the check to run) and the context it needs; it does not see your conversation.
- Spawned session: run it with Bash as \`claude -p --session-id <fresh uuid> --model sonnet --output-format json --permission-mode acceptEdits --tools Read,Edit,Write,Glob,Grep,Bash --allowedTools 'Bash(node:*)' 'Bash(npm:*)' <<'EOF'\` with the prompt as the heredoc body (generate the uuid first with \`node -e "console.log(crypto.randomUUID())"\`). Its prompt must state its outcome, the exact paths it may change (the allowed paths above only), the check to run, and that it must not use git, touch other paths, or spawn further sessions. It shares this working directory, so give parallel participants disjoint files.
- Participants have the same authority as you and no more: only the allowed paths; the driver rejects anything else.
- Context: mandatory guidance (CLAUDE.md and its imports) loads in this working directory. Give each participant compact references (Issue/PR numbers, committed paths) instead of pasted history, and tell it that \`node lib/guidance.mjs find <terms>\` locates supplemental material and that it may read any further source it genuinely needs, naming it in its result.
- Verify what each returns by reading the files and running the check yourself; correct or redo anything wrong. Nothing a participant says counts until you have checked it.
- Finish with one sentence, then a final line of JSON exactly: {"ledger":[{"id":"<session uuid or short subagent name>","kind":"subagent|session","assignment":"<what it was given>","disposition":"done|failed|outstanding","result":"<what it delivered, checked how>"}]} listing EVERY participant you used, including failures and anything left outstanding. One entry per session uuid or subagent: a launch that failed (for example the CLI exited before any model call) is its own entry with disposition failed and its own exact uuid as id, even when you relaunch the same prompt under a new uuid; never merge attempts into one entry.`;
