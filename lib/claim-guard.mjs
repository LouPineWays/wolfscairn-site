// Registered hook command for Claude Code and Codex (Issue #381, subtractive redesign). Small, Node built-ins only. The decision logic lives in claim-guard-core.mjs.
//
// Defects THROW out of the core; this launcher turns a defect into a HOLD of the substantive operation, never into permission (founder decision: uncertainty is not permission) and never into a
// lockout: Edit/Write of the guard's own source (lib/, test/) stays allowed so the defect is repairable, and Read/Glob/Grep, prompts and every other hook event are unaffected. A held
// operation, not the session. While the guard is broken Bash (read-only commands included) is held with the rest, so use Read/Grep to inspect.
//
// Removed in #381: the content-addressed immutable copy of lib/ and its self-test. They protected a session that edits the guard from its own half-edited code, at the cost of a temp
// store, a git status and a hash of lib/ on every operation, and an update path whose trust nothing independent verified. Without it a syntax error in lib/ holds Bash until the next
// edit repairs it (observed cost of #377: two lockouts), and a session can weaken the guard by editing it: independent review of the diff and `land` are the control, as they already are
// for .claude/settings.json and .codex/hooks.json.
//
// Not covered: a syntax or load error in THIS file. A hook process that dies is not a decision (real Codex 0.170 runs the action silently; Claude Code treats non-zero exits other than 2 the
// same, documented). Keep this file minimal and reviewed.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let core = null, coreError = null;
try { core = await import('./claim-guard-core.mjs'); } catch (e) { coreError = e; }
// Re-exported so existing importers (tests, tooling) keep one stable module path. Undefined only if the core cannot load.
export const { handle, recordPr, rememberIssues, recalledIssues, forgetIssues, decide } = core ?? {};

const HOLDABLE = new Set(['Bash', 'apply_patch', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const canon = (p) => { try { return realpathSync(p); } catch { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); } } };
const inside = (root, p) => { const r = relative(root, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
const isRepair = (payload, cwd) => {
  if (!['apply_patch', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(payload.tool_name)) return false;
  const input = payload.tool_input || {};
  const files = payload.tool_name === 'apply_patch' ? [...String(input.command ?? input.input ?? input.patch ?? '').matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1]) : [input.file_path || input.notebook_path].filter(Boolean);
  const root = dirname(here);
  return files.length > 0 && files.every((f) => { const target = canon(resolve(payload.cwd || cwd, f)); return inside(canon(here), target) || inside(canon(join(root, 'test')), target); });
};
// Claude Code names the project directory. Codex gives only the session's directory, which may be a subdirectory: the project is that checkout's top.
const projectRoot = (payload) => {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  const from = payload.cwd || process.cwd();
  try { return execFileSync('git', ['-C', from, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || from; } catch { return from; }
};
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `LDL claim guard (not a provider/sandbox denial): ${reason}` } });
function hold(payload, cwd, why) {
  if (payload.hook_event_name !== 'PreToolUse') return null;
  const name = String(payload.tool_name || '');
  if (!HOLDABLE.has(name) && !/create_pull_request$/.test(name)) return null;
  if (isRepair(payload, cwd)) return null;
  return deny(`the guard could not decide this ${name} operation (${String(why).split('\n')[0]}), and an uncertain decision is not permission, so only this operation is held. Bash (including read-only commands and node reboot.mjs enter) is held in this state; Read/Glob/Grep and Edit/Write of the guard's own source (lib/ and test/) stay available, which is the route to repair the defect. No founder action is needed.`);
}

export async function resolveDecision(payload, cwd) {
  if (!core?.decide) return hold(payload, cwd, coreError ? `guard failed to load: ${coreError.message}` : 'no usable guard code');
  try { return core.decide(payload, { cwd }); } catch (e) { return hold(payload, cwd, `guard defect: ${e.message || e}`); }
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  let raw = ''; process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', async () => {
    let payload; try { payload = JSON.parse(raw); } catch { process.exit(0); } // not a hook payload: no opinion
    // Issue #387 D4: Claude Code on Windows also offers a PowerShell tool with the same `command` input. Observed (actual provider): after a Bash hold the agent
    // ran commands through PowerShell, which no hook covered. A PowerShell command takes exactly the Bash protection and continuation (same classifier).
    if (payload?.tool_name === 'PowerShell') payload = { ...payload, tool_name: 'Bash' };
    const cwd = projectRoot(payload);
    let out = null;
    try { out = await resolveDecision(payload, cwd); } catch (e) { try { out = hold(payload, cwd, e.message || e); } catch { /* nothing left to say */ } }
    if (out) process.stdout.write(JSON.stringify(out));
    process.exit(0);
  });
}
