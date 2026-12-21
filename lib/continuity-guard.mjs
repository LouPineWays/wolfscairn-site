// Stop-hook guard for session continuity: a session may not end while the repository state it changed is newer than its last
// continuity post, or while a commit it made is not named in any post written after that commit. Pure core + a small hook entry.
// It checks coverage and order (mechanical), not truth: a post can still be wrong. Fail-open on anything it cannot read.
import { readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const POST_TOOL = /(?:^|__)(?:add_issue_comment|update_issue_comment|add_reply_to_pull_request_comment|pull_request_review_write|issue_write)$/; // issue_write: an Issue-body update is a continuity post (Issue #258: no new Issue comments)
const WRITE_TOOL = /(?:^|__)(?:create_pull_request|merge_pull_request|push_files|create_or_update_file|delete_file|create_branch|update_pull_request)$/;
const EDIT_TOOL = /^(?:Edit|Write|NotebookEdit)$/;
const GH_POST = /\bgh\s+(?:issue|pr)\s+comment\b|\bgh\s+issue\s+edit\b[^\n]*(?:--body|-b)\b|\bgh\s+api\b(?=[^\n]*\/comments\b)(?=[^\n]*(?:\s-[fF]\b|--field|--raw-field|--input|(?:-X|--method)[\s=]+(?:POST|PATCH)))/;
const GIT_WRITE = /(?:^|[\s;&|(])git\s+(?:-C\s+\S+\s+)?(?:commit|reset|restore|rebase|merge(?!-base)|cherry-pick|revert|stash(?!\s+(?:list|show)\b)|rm|mv|push|clean|checkout\s+(?:--|-[bBf]\b)|switch\s+-[cC]\b|am|apply|tag\s+[^-\s]\S*|branch\s+-[dDmM])(?![\w-])/;
const GH_WRITE = /(?:^|[\s;&|(])gh\s+(?:pr\s+(?:create|merge|close|edit|reopen)|issue\s+(?:create|close|edit|reopen))\b|node\s+\S*reboot\.mjs\s+(?:work|start|resume|run|accept|reject|conclude|activate|prepare)\b/;
const MERGE_CMD = /\bgh\s+pr\s+merge\b|node\s+\S*reboot\.mjs\s+work\b/;
const RECONCILED = /body reconciliation\s*:/i; // a post that states, per affected Issue: updated (with evidence), none affected, or outstanding (reason)
const COMMIT_LINE = /^\[[^\]\n]*\s([0-9a-f]{7,40})\]/gm;

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '');

// Entries are the parsed JSONL transcript lines of one session. Returns the ordered events that matter to continuity.
export function events(entries) {
  const uses = []; const results = new Map();
  entries.forEach((e, i) => {
    if (!e || e.isSidechain || !Array.isArray(e.message?.content)) return;
    for (const b of e.message.content) {
      if (e.type === 'assistant' && b?.type === 'tool_use') uses.push({ i, id: b.id, name: String(b.name), input: b.input || {}, cwd: e.cwd });
      else if (e.type === 'user' && b?.type === 'tool_result') results.set(b.tool_use_id, { error: b.is_error === true, out: text(b.content) });
    }
  });
  const out = [];
  for (const u of uses) {
    const r = results.get(u.id); const failed = !r || r.error; const cmd = String(u.input.command ?? '');
    const body = String(u.input.body ?? '') || cmd;
    if (POST_TOOL.test(u.name) || (u.name === 'Bash' && GH_POST.test(cmd))) { if (!failed) out.push({ i: u.i, kind: 'post', body }); continue; }
    if (u.name === 'Bash' && (GIT_WRITE.test(cmd) || GH_WRITE.test(cmd))) { if (failed) continue; out.push({ i: u.i, kind: 'mutation', what: cmd.split('\n')[0].slice(0, 120), merge: MERGE_CMD.test(cmd), commits: [...r.out.matchAll(COMMIT_LINE)].map((m) => m[1]) }); continue; }
    if (WRITE_TOOL.test(u.name) && !failed) { out.push({ i: u.i, kind: 'mutation', what: u.name, merge: /merge_pull_request$/.test(u.name), commits: [] }); continue; }
    if (EDIT_TOOL.test(u.name) && !failed) { // only files inside the repository the session runs in count (scratch files do not)
      const p = String(u.input.file_path ?? u.input.path ?? u.input.notebook_path ?? ''); const root = u.cwd ? resolve(u.cwd) : null;
      if (p && root && (resolve(p) + sep).startsWith(root + sep)) out.push({ i: u.i, kind: 'mutation', what: `${u.name} ${p}`, commits: [] });
    }
  }
  return out.sort((a, b) => a.i - b.i);
}

// Positive evidence of work the session itself says remains (Issue #489): its newest successful post declares engineering's turn.
// This reads only the session's own declaration; it never infers authority, never looks at missing evidence and grants nothing.
const ENGINEERING_TURN = /^\W*disposition\s*:\s*\**\s*waiting on engineering\b/im;

// The Stop payload also carries the session's FINAL RESPONSE (last_assistant_message) and its running background_tasks (Issue #489, observed on Claude Code 2.1.353).
// A final response that says engineering still owes work AND that nothing else is needed (the closing-line pairing) is the report used as a stop; the two stops recovered
// from the event log ended exactly so (end_turn, completed, no denial). Nothing running in the background: a wait on a subagent is a legitimate end of turn.
const OWES = /engineering'?s?\s+(?:next|turn)\b|waiting on engineering\b|\b(?:i|we)\s+(?:haven'?t|have\s+not|hadn'?t|didn'?t|did\s+not)\s+(?:yet\s+)?(?:started|begun|done|run|closed|posted|verified|reconciled|indexed|written|built)\b|stopped here because|\bnot yet (?:started|done|run|verified|reconciled|posted|built)\b/i;
export const finalOwes = (message, background) => typeof message === 'string' && OWES.test(message) && /no founder action (?:is )?required/i.test(message) && !(Array.isArray(background) && background.length > 0);
// The reminder is delivered at most once per session (a marker per session id in the temp directory), so the coverage block cannot spend it. Unreadable or unwritable: fail open.
export const fileDelivered = { has: (id) => { try { return existsSync(`${tmpdir()}/ldl-pending-${id}`); } catch { return true; } }, add: (id) => { try { writeFileSync(`${tmpdir()}/ldl-pending-${id}`, ''); } catch { /* fail open */ } } };

const names = (body, sha) => body.toLowerCase().includes(sha.slice(0, 7).toLowerCase());

// ok=false when state changed after the last successful post, or a commit made in the session is named in no later post.
export function evaluate(entries) {
  const ev = events(entries); const posts = ev.filter((e) => e.kind === 'post'); const last = posts.length ? posts[posts.length - 1].i : -1;
  const unreported = ev.filter((e) => e.kind === 'mutation' && e.i > last);
  const unnamed = ev.filter((e) => e.kind === 'mutation').flatMap((m) => m.commits.map((sha) => ({ sha, i: m.i }))).filter((c) => !posts.some((p) => p.i > c.i && names(p.body, c.sha)));
  const unreconciled = ev.filter((e) => e.kind === 'mutation' && e.merge && !posts.some((p) => p.i > e.i && RECONCILED.test(p.body)));
  const problems = [];
  if (unreported.length) problems.push(`repository state changed after ${last < 0 ? 'the session started (no continuity post yet)' : 'your last continuity post'}: ${unreported.slice(0, 5).map((m) => m.what).join('; ')}${unreported.length > 5 ? `; and ${unreported.length - 5} more` : ''}`);
  if (unnamed.length) problems.push(`commit(s) made this session and named in no later post: ${[...new Set(unnamed.map((c) => c.sha))].join(', ')}`);
  if (unreconciled.length) problems.push(`a merge/completion (${unreconciled.map((m) => m.what).slice(0, 3).join('; ')}) has no later post with a "Body reconciliation:" line (run \`node lib/body-check.mjs <issue>...\` on each affected Issue; state updated with evidence, none affected, or outstanding with the reason)`);
  const pending = posts.length > 0 && ENGINEERING_TURN.test(posts[posts.length - 1].body) && unreported.length === 0; // nothing changed after the declaring post: the report was the last act (a later change shows the session went on)
  return { ok: problems.length === 0, problems, pending, posts: posts.length, mutations: ev.filter((e) => e.kind === 'mutation').length };
}

export const readTranscript = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

export const pendingMessage = `Pending work: your last report or final response says engineering still owes work and that nothing else is needed. A report is not a stopping point while work you were authorized to do remains. Recheck live state (ownership, holds, permissions, the current head); if authorized work remains and nothing blocks it, do it now. If you were asked only to read or report, or you are at a founder checkpoint, a genuine blocker, a permission denial or a provider limit, say which and end, naming the exact obligation, evidence and next actor (and post it as Disposition: BLOCKED, WAITING ON FOUNDER or DONE if you posted WAITING ON ENGINEERING). This reminder is issued once per session and grants no authority.`;

export const blockMessage = (v) => `Continuity: ${v.problems.join(' | ')}. Before ending, post a new continuity comment (Thread/As of/Disposition) on the relevant Issue or PR that states the CURRENT state, names every commit above, and says plainly what changed since your earlier report and whether anything was lost, reverted or left unverified. A report that exists but describes an earlier state is not the record. If posting fails or is denied, say so first in your final response.`;

// Claude Code Stop hook: JSON on stdin {transcript_path, session_id, stop_hook_active, last_assistant_message, background_tasks}; blocks with {decision:'block', reason} or exits 0 silently.
// Bounded: at most one coverage block per stop sequence (stop_hook_active) and the pending-work reminder at most once per session, even when coverage blocked first; no loop, no authority inferred.
// Driver-spawned workers (REBOOT_OWNER set) are exempt: a `work`/`run` records its own report, and a worker must not post on its own.
// True only when the once-per-session marker read back as stored; otherwise fail open (no reminder, so no loop).
const remember = (d, sid) => { try { d.add(sid); return d.has(sid) === true; } catch { return false; } };

export function hook(input, { read = readTranscript, env = process.env, delivered = fileDelivered } = {}) {
  if (env.REBOOT_OWNER) return null;
  let v; try { v = evaluate(read(input.transcript_path)); } catch { return null; } // unreadable transcript: fail open
  const sid = String(input?.session_id ?? '').replace(/[^\w-]/g, '');
  const pending = (v.pending || finalOwes(input?.last_assistant_message, input?.background_tasks)) && sid !== '' && !delivered.has(sid);
  if (input?.stop_hook_active) { // second stop of a sequence: only a reminder not yet delivered may still block, once
    if (!pending || !remember(delivered, sid)) return null;
    return { decision: 'block', reason: pendingMessage };
  }
  const remind = pending && remember(delivered, sid); // a marker that cannot be persisted would repeat the reminder: omit it
  if (v.ok && !remind) return null;
  return { decision: 'block', reason: [v.ok ? '' : blockMessage(v), remind ? pendingMessage : ''].filter(Boolean).join('\n\n') };
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  let raw = ''; process.stdin.setEncoding('utf8');
  for await (const c of process.stdin) raw += c;
  let input = {}; try { input = JSON.parse(raw); } catch { /* fail open */ }
  const r = hook(input);
  if (r) console.log(JSON.stringify(r));
}
