#!/usr/bin/env node
// Self-contained LDL installer. `dist/build.mjs` embeds the payload into BUNDLE and writes one file that carries everything:
//   node ldl-<version>.mjs start | inspect | install [--dest DIR] [--apply] [--retire-legacy] | verify [--dest DIR]
// Installation is a dry run unless --apply is given. It never overwrites a file it does not own and never touches .github/.
import { createHash } from 'node:crypto';
import { accessSync, constants as FS, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// build.mjs replaces the next line with {meta, files: {path: base64}}
const BUNDLE = null; // @@BUNDLE@@

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const lfSha = (buf) => sha256(Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')); // old installs hashed some files with LF endings
const MANIFEST = '.ldl/manifest.json';
const GUARD_FILES = ['lib/claim-guard-core.mjs', 'lib/claim-guard.mjs']; // renamed last of the payload, core before launcher (see install)
const CONFIG = '.ldl/config.json';
// Optional methodology (Issue #287, PR D). The files are passive data: the installer copies them and nothing else reads them.
export const METHODOLOGY_CHOICES = ['none', 'external', 'repo'];
export const METHODOLOGY_DIR = 'ldl-methodology'; // top level, deliberately not under .ldl/, so it cannot look like operating authority
const METHODOLOGY_BLOCK = `Optional methodology documents (default: 1).
  They are five starting-point documents for working with an AI environment, with guided exercises to adapt them to your project. They never change how LDL works.
  1. No methodology documents. LDL is installed with its operating instructions only. You can add the documents later.
  2. Documents for an external AI environment. Nothing is added to your repository; the files are copied to a folder you confirm, for you to upload or paste elsewhere.
  3. Documents inside your repository, in a top-level ${METHODOLOGY_DIR}/ folder, copied once and then yours to edit; LDL never updates, overwrites or removes them.
  Recommendation: choose 2 if you plan to use a chat assistant or another AI environment for planning; choose 3 if you want the documents under version control with your project; otherwise 1.`;


// Reads whichever manifest generation is installed. Unrecognised content is reported, never guessed at.
export function readManifest(text) {
  if (text == null) return { kind: 'none' };
  let m;
  try { m = JSON.parse(text); } catch { return { kind: 'unreadable' }; }
  const seen = new Set();
  const files = Array.isArray(m?.files) ? m.files.filter((f) => f && typeof f.dest === 'string' && /^[0-9a-f]{64}$/.test(f.sha256 || '') && !seen.has(f.dest) && seen.add(f.dest)) : null;
  if (!files || !files.length) return { kind: 'unrecognised' };
  const rev = m.sourceRevision || m.revision || m.source?.revision || null;
  return { kind: m.schema === 2 && m.generation === 'reboot' ? 'reboot' : 'legacy', files, revision: rev, version: m.version || null };
}

const safeRel = (p) => typeof p === 'string' && /^[\w.@+-]+(\/[\w.@+-]+)*$/.test(p) && !p.split('/').some((x) => x === '..' || x === '.');
const FORBIDDEN = /(?:^|\/)\.(?:git|github)(?:\/|$)/i; // never written or removed by this installer
const NEVER_RETIRED = /^(?:(?:CLAUDE|AGENTS)\.md$|\.ldl\/)/i;

// A path is usable only if no component of it is a symlink and every existing parent is a directory (so writes stay in the repo and cannot half-apply).
export function pathProblem(root, rel) {
  let cur = root; const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st; try { st = lstatSync(cur); } catch { return null; }
    if (st.isSymbolicLink()) return 'path passes through a symlink';
    if (i < parts.length - 1 && !st.isDirectory()) return 'a parent of this path is not a directory';
  }
  return null;
}

const sameHash = (buf, hash) => sha256(buf) === hash || lfSha(buf) === hash; // a CRLF checkout (core.autocrlf=true) is not a local edit

// Pure planner. `disk(path)` returns a Buffer or null. Returns the full set of actions and conflicts; applies nothing.
export function plan({ payload, manifest, disk, retireLegacy, problem = () => null }) {
  const owned = new Map(['reboot', 'legacy'].includes(manifest.kind) ? manifest.files.map((f) => [f.dest, f.sha256]) : []);
  const actions = []; const conflicts = [];
  for (const [dest, buf] of Object.entries(payload)) {
    if (!safeRel(dest) || FORBIDDEN.test(dest)) { conflicts.push({ dest, why: 'unsafe path in package' }); continue; }
    const pp = problem(dest); if (pp) { conflicts.push({ dest, why: pp }); continue; }
    const cur = disk(dest); const want = sha256(buf);
    if (cur == null) actions.push({ op: 'add', dest });
    else if (sameHash(cur, want)) actions.push({ op: 'unchanged', dest });
    else if (owned.has(dest) && sameHash(cur, owned.get(dest))) actions.push({ op: 'update', dest });
    else if (dest === MANIFEST && manifest.kind === 'legacy') actions.push({ op: 'update', dest }); // replaced; the old bytes are kept (below)
    else conflicts.push({ dest, why: owned.has(dest) ? 'managed by LDL but modified locally' : 'exists and is not LDL-managed' });
  }
  const legacy = [];
  if (manifest.kind === 'legacy') for (const f of manifest.files) {
    if (payload[f.dest] != null || f.dest === MANIFEST) continue;
    if (!safeRel(f.dest) || FORBIDDEN.test(f.dest) || problem(f.dest)) { legacy.push({ dest: String(f.dest), state: 'not-touched-unsafe-path', retire: false }); continue; }
    const cur = disk(f.dest);
    if (cur == null) legacy.push({ dest: f.dest, state: 'already-absent' });
    else if (NEVER_RETIRED.test(f.dest)) legacy.push({ dest: f.dest, state: 'unmodified-kept-by-rule', retire: false });
    else if (sameHash(cur, f.sha256)) legacy.push({ dest: f.dest, state: 'unmodified', retire: !!retireLegacy });
    else legacy.push({ dest: f.dest, state: 'modified-by-consumer', retire: false });
  }
  const orphaned = manifest.kind === 'reboot' ? manifest.files.filter((f) => payload[f.dest] == null).map((f) => f.dest) : [];
  return { actions, conflicts, legacy, orphaned };
}

// Add one discoverable pointer, never a second set of operating rules. Project bytes stay intact.
export const AGENTS_POINTER = '<!-- ldl-operating-rules -->\nBefore working in this repository, read `.ldl/CONSUMER.md` for LDL operating rules.\nRead `.ldl/PROCEDURES.md` when a trigger in those rules applies.\nA revised plan or requirement is not done while it is only a local file or chat text: publish and verify it on its Issue first (`.ldl/PROCEDURES.md`, "Publishing a revision").\n<!-- /ldl-operating-rules -->';
// Pointer blocks earlier distributions wrote. An exact one is replaced in place on upgrade (Issue #518); an edited one is still a conflict.
export const EARLIER_POINTERS = ['<!-- ldl-operating-rules -->\nBefore working in this repository, read `.ldl/CONSUMER.md` for LDL operating rules.\nRead `.ldl/PROCEDURES.md` when a trigger in those rules applies.\n<!-- /ldl-operating-rules -->'];
export function planAgents(cur) {
  if (cur === null) return { changed: true, text: AGENTS_POINTER + '\n', result: 'CREATE_POINTER' };
  const text = cur.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text).equals(cur)) return { problem: 'not a plain UTF-8 instruction file' };
  const normalized = text.replaceAll('\r\n', '\n');
  const exact = normalized.split(AGENTS_POINTER);
  if (exact.length === 2 && !/ldl-operating-rules|\.ldl\/(?:CONSUMER|PROCEDURES)\.md/i.test(exact.join(''))) return { changed: false, result: 'POINTER_PRESENT' };
  for (const old of EARLIER_POINTERS) for (const nl of ['\n', '\r\n']) {
    const parts = text.split(old.replaceAll('\n', nl));
    if (parts.length === 2 && !/ldl-operating-rules|\.ldl\/(?:CONSUMER|PROCEDURES)\.md/i.test(parts.join(''))) return { changed: true, text: parts.join(AGENTS_POINTER.replaceAll('\n', nl)), result: 'UPDATE_POINTER' };
  }
  if (/ldl-operating-rules|\.ldl\/(?:CONSUMER|PROCEDURES)\.md/i.test(text)) return { problem: 'conflicting or incomplete LDL pointer; review AGENTS.md before installing' };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { changed: true, text: text + (text.length && !text.endsWith('\n') ? eol : '') + (text.length ? eol : '') + AGENTS_POINTER.replaceAll('\n', eol) + eol, result: 'APPEND_POINTER' };
}

// Printed by `help` or with no arguments, so the one file explains itself (Issue #278). Keep consistent with docs/INSTALL.md.
const GUIDE = (meta) => `LDL installer${meta ? ` ${meta.version} (source ${meta.sourceRevision}; ${meta.status})` : ''}. Experimental: not production-ready, Linux scratch repositories only so far.

Needs: node >= 22 and git to install. To run tasks later also gh and sh (Linux) and a coding agent that can run shell commands; the claude CLI is needed only for the work N driver. Only Claude Code has been tried; other agents are unverified. The install output names any that are missing.
Check first that this file's sha256 equals the digest the sender gave you separately (sha256sum ldl-*.mjs). The .sha256 file beside it only detects damage, not substitution.

Easiest: double-click this file (Install-LDL.bat on Windows; sh Install-LDL.bat on Mac or Linux), or run the launcher beside a bundle (ldl-install.bat, sh ldl-install.sh) or node <bundle> start: a guided install that asks which repository to use. It needs a terminal and never commits or pushes. The steps below do the same by hand.

In your repository root, on a throwaway branch, with the files LDL will touch (AGENTS.md and CLAUDE.md) committed:
  1. git checkout -b ldl-install
  2. node <this file> install --dest .          dry run, writes nothing; read "conflicts" and "prerequisites.missing"
  3. node <this file> install --dest . --apply  writes reboot.mjs, lib/, .ldl/, adds an AGENTS.md pointer to the shared operating rules, appends one import line to CLAUDE.md and merges the LDL hook entries into .claude/settings.json (Claude Code) and .codex/hooks.json (Codex), keeping your own (or reports NOT PROTECTED: <reason> and leaves that file alone). Codex also needs your one-time trust: see the apply output
  4. node .ldl/ldl.mjs verify --dest .          want INSTALLED_AND_LOADABLE (or ..._PREREQUISITES_MISSING); "operational" will say NO until step 7
  5. stage only LDL's files by exact name (never git add -A, . or a directory): run the "stage" command the apply step printed (one literal git add -- <names>)
  6. git status --short, review, commit, push the branch and open a pull request into the default branch. The repository owner merges it: LDL is NOT operational until then, and no Issue should be prepared before.
  7. From the default branch (a fresh clone or checkout of it), run node .ldl/ldl.mjs verify --route session and want "operational": "YES". Only then start work.
Conflicts (exit 2) and REFUSED (exit 3) write nothing; do not hand-edit LDL files. Re-running is safe: unchanged files report unchanged.
verify --route session checks the AGENTS.md entry and session-led prerequisites without requiring the claude CLI. verify --route driver (the compatibility default) checks the CLAUDE.md import and driver prerequisites. Neither observes instruction discovery, authentication, an operational cycle or automatic session-led protection. Read .ldl/TUTORIAL.md for first use.\nverify shows integrity and loadability, and a separate protection block (PROTECTION CONFIGURED or NOT PROTECTED: <reason>) that is a configuration check only; it does not show that a session runs the hook or that a duplicate PR is denied, and not that a task runs. Commands: help | start | inspect | install [--dest DIR] [--apply] [--retire-legacy] | verify [--dest DIR]`;

function parseArgs(argv) {
  const flags = {}; const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (['--dest', '--route', '--methodology', '--methodology-dir', '--export'].includes(argv[i])) flags[argv[i].slice(2)] = argv[++i];
    else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = true;
    else rest.push(argv[i]);
  }
  return { cmd: rest[0], flags };
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const readIf = (root, rel) => { const p = join(root, rel); return !pathProblem(root, rel) && existsSync(p) ? readFileSync(p) : null; };

function pruneEmpty(root, rel) {
  for (let d = dirname(rel); d && d !== '.'; d = dirname(d)) {
    try { if (readdirSync(join(root, d)).length) return; rmdirSync(join(root, d)); } catch { return; }
  }
}

// A failed write is reported by LDL-relative path and error code only (never the OS message, which carries the consumer's absolute path),
// with the exact path-scoped recovery. The manifest is written last but for the hook registration, and only renames can be interrupted (everything is staged first), so an interrupted install is visible: verify says NOT_INSTALLED or lists the files that differ.
function partialWrite(rel, e, written) {
  const paths = [...new Set([...written, rel])].map((x) => `'${x}'`).join(' ');
  return new Error(`write failed at ${rel} (${e.code || 'error'}). The install is partial; written so far: ${written.length ? written.join(', ') : 'nothing'}. `
    + `Recover using only these LDL paths, fix the cause, then re-run: git ls-files -z -- ${paths} | xargs -0 -r git checkout -- ; git clean -fdq -- ${paths}`);
}


// ---- Claim-guard hook registration (Issue #306). `.claude/settings.json` is consumer-owned: it is merged additively, never replaced, and only entries LDL added are recorded as LDL's. ----
export const SETTINGS = '.claude/settings.json';
const HOOK_CMD = 'node "$CLAUDE_PROJECT_DIR/lib/claim-guard.mjs"';
export const WANTED_HOOKS = [
  { event: 'PreToolUse', matcher: 'mcp__github__create_pull_request|Bash|PowerShell', command: HOOK_CMD },
  { event: 'PreToolUse', matcher: 'Edit|Write|MultiEdit|NotebookEdit', command: HOOK_CMD },
  { event: 'PostToolUse', matcher: 'mcp__github__create_pull_request|Bash|PowerShell', command: HOOK_CMD },
  { event: 'UserPromptSubmit', matcher: null, command: HOOK_CMD },
  { event: 'Stop', matcher: null, command: HOOK_CMD }, // Issue #357: records that a plan version was shown to the founder; never blocks
];
// Issue #544: Codex reads `.codex/hooks.json`. It is consumer-owned and merged exactly like the Claude settings file, so both hosts get the same guard.
export const CODEX_HOOKS = '.codex/hooks.json';
export const CODEX_CMD = 'node "$(git rev-parse --show-toplevel)/lib/claim-guard.mjs"';
// Codex on Windows does not run hooks in a POSIX shell, so `$(...)` would not expand there. This form has nothing a Windows shell expands.
export const CODEX_CMD_WINDOWS = `node -e "const c=require('child_process'),r=c.execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();process.exit(c.spawnSync(process.execPath,[r+'/lib/claim-guard.mjs'],{stdio:'inherit'}).status??1)"`;
export const CODEX_WANTED = [
  { event: 'PreToolUse', matcher: 'Bash|apply_patch|Edit|Write|MultiEdit|NotebookEdit|mcp__github__create_pull_request', command: CODEX_CMD },
  { event: 'PostToolUse', matcher: 'Bash|apply_patch', command: CODEX_CMD },
  { event: 'UserPromptSubmit', matcher: null, command: CODEX_CMD },
  { event: 'Stop', matcher: null, command: CODEX_CMD },
];
export const CODEX_TRUST_NOTE = 'Codex runs project hooks only after you trust this project and its hooks: start `codex` here, accept the trust prompt, review them with /hooks, then check with `node lib/codex-hooks.mjs check` (want state ACTIVE). Until then Codex gets no LDL guidance or holds. LDL cannot grant that trust, and a changed hook definition must be trusted again.';
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const indentOf = (text) => { const m = /^([ \t]+)"/m.exec(text); return m ? (m[1][0] === '\t' ? '\t' : m[1].length) : 2; };
const coversTools = (matcher) => { const t = String(matcher ?? '').split('|').map((x) => x.trim()); return t.includes('mcp__github__create_pull_request') && t.includes('Bash'); };
// An existing hand-written entry is equivalent when its command runs `node` on lib/claim-guard.mjs (a no-op that merely mentions it is not) for the event and (for tool events) its matcher covers both PR-creating tools.
const runsGuard = (h) => isObj(h) && h.type === 'command' && /^\s*node\s+["']?(\$CLAUDE_PROJECT_DIR\/|\$\{CLAUDE_PROJECT_DIR\}\/|\.\/)?lib\/claim-guard\.mjs["']?\s*$/.test(String(h.command));
const coversWanted = (matcher, wanted) => { const tokens = String(matcher ?? '').split('|').map((s) => s.trim()); return String(wanted).split('|').every((t) => tokens.includes(t)); };
const runsCodexGuard = (h) => isObj(h) && h.type === 'command' && /^\s*node\s+["']?(\$\(git rev-parse --show-toplevel\)\/|\.\/)?lib\/claim-guard\.mjs["']?\s*$/.test(String(h.command)) && (h.commandWindows === undefined || h.commandWindows === CODEX_CMD_WINDOWS);
const CLAUDE_HOST = { file: SETTINGS, wanted: WANTED_HOOKS, runs: runsGuard, entry: (command) => ({ type: 'command', command }) };
export const CODEX_HOST = { file: CODEX_HOOKS, wanted: CODEX_WANTED, runs: runsCodexGuard, entry: (command) => ({ type: 'command', command, commandWindows: CODEX_CMD_WINDOWS }) };

// Pure. text: current settings.json text or null. recorded: the entries LDL previously added. Returns what registering would do; writes nothing.
//   { problem } = cannot be merged safely (nothing to write)  |  { text, added, present, restored, changed }
export function planSettings(text, recorded = [], host = CLAUDE_HOST) {
  const { file: SETTINGS, wanted: WANTED_HOOKS, runs: runsGuard } = host;
  const equivalent = (group, w) => isObj(group) && Array.isArray(group.hooks) && group.hooks.some(runsGuard) && (!w.matcher || coversWanted(group.matcher, w.matcher));
  let obj = {};
  if (text != null) {
    try { obj = JSON.parse(text); } catch { return { problem: `${SETTINGS} is not valid JSON; LDL did not touch it` }; }
    if (!isObj(obj)) return { problem: `${SETTINGS} is not a JSON object; LDL did not touch it` };
  }
  if (obj.disableAllHooks === true) return { problem: `${SETTINGS} sets disableAllHooks: true, so no hook can run; LDL did not touch it` };
  if (obj.hooks !== undefined && !isObj(obj.hooks)) return { problem: `${SETTINGS} has a "hooks" value that is not an object; LDL did not touch it` };
  const hooks = obj.hooks ?? {};
  for (const w of WANTED_HOOKS) if (hooks[w.event] !== undefined && !Array.isArray(hooks[w.event])) return { problem: `${SETTINGS} hooks.${w.event} is not an array; LDL did not touch it` };
  const added = [], present = [], restored = [], entries = [];
  const next = JSON.parse(JSON.stringify(obj)); next.hooks = next.hooks ?? {};
  for (const w of WANTED_HOOKS) {
    const groups = next.hooks[w.event] ?? [];
    const covered = new Set(groups.filter((g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some(runsGuard)).flatMap((g) => String(g.matcher ?? '').split('|')));
    const missing = w.matcher ? w.matcher.split('|').filter((t) => !covered.has(t)) : [];
    if (w.matcher ? !missing.length : groups.some((g) => equivalent(g, w))) { if (!present.includes(w.event)) present.push(w.event); continue; }
    const entry = { ...w, matcher: w.matcher ? missing.join('|') : null };
    groups.push({ ...(entry.matcher ? { matcher: entry.matcher } : {}), hooks: [host.entry(w.command)] });
    entries.push(entry); next.hooks[w.event] = groups; if (!added.includes(w.event)) added.push(w.event);
    if (recorded.some((r) => r.event === w.event)) restored.push(w.event);
  }
  if (!added.length) return { text, added, present, restored, entries, changed: false };
  const out = JSON.stringify(next, null, indentOf(text ?? '')) + '\n';
  const canonical = text == null || JSON.stringify(obj, null, indentOf(text)) + '\n' === text.replace(/\r\n/g, '\n'); // false: the file's own layout is not what we re-serialize, so the dry run shows the full result
  return { text: out, added, present, restored, entries, changed: true, reformatted: !canonical };
}

// Pure. Removes exactly the entries LDL recorded as its own (event + command), leaving a hand-written entry, unrelated hooks and every other key as they are.
export function removeRecordedHooks(text, recorded = [], SETTINGS_FILE = SETTINGS) {
  let obj; try { obj = JSON.parse(text); } catch { return { problem: `${SETTINGS_FILE} is not valid JSON; LDL did not touch it` }; }
  if (!isObj(obj) || !isObj(obj.hooks)) return { text, removed: [], changed: false };
  const removed = [];
  for (const r of recorded) {
    const groups = obj.hooks[r.event]; if (!Array.isArray(groups)) continue;
    const i = groups.findIndex((g) => isObj(g) && (g.matcher ?? null) === (r.matcher ?? null) && Array.isArray(g.hooks) && g.hooks.length === 1 && g.hooks[0]?.command === r.command);
    if (i < 0) continue;
    groups.splice(i, 1); removed.push(r.event);
    if (!groups.length) delete obj.hooks[r.event];
  }
  if (isObj(obj.hooks) && !Object.keys(obj.hooks).length) delete obj.hooks;
  return removed.length ? { text: JSON.stringify(obj, null, indentOf(text)) + '\n', removed, changed: true } : { text, removed, changed: false };
}

// Reads the registration state for verify. Never writes.
export function registrationState(text, recorded = [], host = CLAUDE_HOST) {
  const { file: SETTINGS, wanted: WANTED_HOOKS } = host;
  if (text == null) return { state: 'absent', missing: WANTED_HOOKS.map((w) => w.event), reason: `${SETTINGS} does not exist, so no claim-guard hook is registered` };
  const p = planSettings(text, recorded, host);
  if (p.problem) return { state: 'blocked', missing: [], reason: p.problem };
  if (p.added.length) return { state: 'missing', missing: p.added, reason: `${SETTINGS} lacks the claim-guard hook for ${p.added.join(', ')}`, lostRecorded: p.restored };
  return { state: 'registered', missing: [], present: p.present };
}

// Probes what the registered commands DO (Issue #306, Revision 2), in a synthetic world with no network: a throwaway bare origin plus clone, and an open fixture PR that
// implements a fixture Issue, injected through the `LDL_CLAIM_PRS_FILE` seam. PreToolUse must DENY naming the fixture PR, UserPromptSubmit must return context naming it;
// a no-op, a swallowed failure or a mis-targeted path is `<event> command did not behave as the guard`. PostToolUse is only checked to resolve to the same script and exit 0;
// its effect is not probed. Proves the registered commands behave as the guard here; says nothing about a client invoking them (E3).
const FIXTURE = { issue: 90906, pr: 90907, head: 'ldl-verify-fixture' };
// Use a POSIX shell: cmd.exe cannot interpret the registered $CLAUDE_PROJECT_DIR command.
// Probe each candidate rather than assuming a Windows installation has Git Bash.
export function findHookShell({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const candidates = ['sh', 'bash'];
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].filter(Boolean)) {
      for (const folder of ['bin', 'usr/bin']) candidates.push(join(base, 'Git', folder, 'bash.exe'));
    }
  }
  for (const shell of candidates) {
    const r = run(shell, ['-c', 'printf ldl-shell'], { env, encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout === 'ldl-shell') return shell;
  }
  return null;
}

export function probeRegisteredCommand(root, text, { shell = findHookShell(), host = CLAUDE_HOST } = {}) {
  const runsGuard = host.runs, codex = host === CODEX_HOST;
  if (!shell) return { ok: false, skipped: true, state: 'NOT_VERIFIED_HERE', why: 'NOT VERIFIED HERE: no shell to run the hook; protection not confirmed' };
  let groups; try { groups = JSON.parse(text).hooks; } catch { return { ok: false, why: `${host.file} could not be read` }; }
  const cmds = (ev) => (Array.isArray(groups?.[ev]) ? groups[ev] : []).filter((g) => isObj(g) && (ev === 'UserPromptSubmit' || (codex && ev === 'PostToolUse' ? coversWanted(g.matcher, 'Bash') : coversTools(g.matcher)))).flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : [])).filter(runsGuard).map((h) => String(h.command));
  const dir = mkdtempSync(join(tmpdir(), 'ldl-verify-probe-'));
  try {
    const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', timeout: 20000 }); if (r.status !== 0) throw new Error(`git ${a[0]} failed`); };
    const bare = join(dir, 'origin.git'), clone = join(dir, 'clone'), prs = join(dir, 'prs.json');
    g(dir, 'init', '-q', '--bare', bare); g(dir, 'clone', '-q', bare, clone);
    g(clone, '-c', 'user.name=ldl', '-c', 'user.email=ldl@invalid', 'commit', '-q', '--allow-empty', '-m', 'init'); g(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    symlinkSync(join(root, 'lib'), join(clone, 'lib'), process.platform === 'win32' ? 'junction' : 'dir'); // the synthetic project dir runs the consumer's own guard files
    writeFileSync(prs, JSON.stringify([{ number: FIXTURE.pr, body: `Implements #${FIXTURE.issue}`, headRef: FIXTURE.head, head: '0'.repeat(40), createdAt: new Date().toISOString() }]));
    // Claude Code passes the project directory in the environment; Codex passes only the session's `cwd` in the payload.
    const env = { ...process.env, CLAUDE_PROJECT_DIR: clone, LDL_CLAIM_PRS_FILE: prs, TMPDIR: dir }; if (codex) delete env.CLAUDE_PROJECT_DIR;
    const fire = (cmd, payload) => spawnSync(shell, ['-c', cmd], { cwd: clone, encoding: 'utf8', timeout: 20000, input: JSON.stringify(codex ? { ...payload, cwd: clone } : payload), env });
    const jsonOf = (r) => { try { return JSON.parse(r.stdout || ''); } catch { return null; } };
    const named = (s) => new RegExp(`(PR\\s*#?|\\b)${FIXTURE.pr}\\b`).test(String(s));
    const checks = [
      ['PreToolUse', { hook_event_name: 'PreToolUse', session_id: 'ldl-verify', tool_name: 'mcp__github__create_pull_request', tool_input: { head: 'ldl-verify-competing', base: 'main', title: 'x', body: `Implements #${FIXTURE.issue}` } },
        (r) => { const d = jsonOf(r)?.hookSpecificOutput; return r.status === 0 && d?.permissionDecision === 'deny' && named(d.permissionDecisionReason); }],
      ['UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', session_id: 'ldl-verify', prompt: `Please work on #${FIXTURE.issue}` },
        (r) => { const d = jsonOf(r)?.hookSpecificOutput; return r.status === 0 && named(d?.additionalContext); }],
    ];
    for (const [ev, payload, good] of checks) {
      const list = cmds(ev); if (!list.length) return { ok: false, why: `no registered claim-guard ${ev} command to run` };
      for (const cmd of list) { const r = fire(cmd, payload); if (r.error) return { ok: false, why: `the registered ${ev} command could not be started (${r.error.code || 'error'})` }; if (!good(r)) return { ok: false, why: `${ev} command did not behave as the guard` }; }
    }
    // Exercise the newly registered mutation boundary, separately from the PR-duplicate probe.
    const writes = (Array.isArray(groups?.PreToolUse) ? groups.PreToolUse : []).filter((g) => coversWanted(g.matcher, 'Write')).flatMap((g) => g.hooks || []).filter(runsGuard);
    if (!writes.length) return { ok: false, why: 'no registered Write entry command to run' };
    // Issue #381 (hold the action, not the session): work that nothing can identify is held, one operation at a time, with the step that resolves it; work the branch name identifies reaches the
    // entry check, which cannot read authority in this synthetic repository, so it is held as UNREADABLE (uncertainty is not permission) while safe investigation passes.
    const pre = (command, tool_name, tool_input) => fire(command, { hook_event_name: 'PreToolUse', session_id: 'ldl-entry-unassigned', tool_name, tool_input });
    const target = { file_path: join(clone, 'implementation.txt'), content: 'not executed by probe' };
    for (const h of writes) {
      const idle = pre(h.command, 'Write', target), d0 = jsonOf(idle)?.hookSpecificOutput;
      if (idle.error || idle.status !== 0 || d0?.permissionDecision !== 'deny' || !/could not be established/.test(d0.permissionDecisionReason || '')) return { ok: false, why: 'entry command did not hold unidentified work' };
    }
    g(clone, 'switch', '-q', '-c', 'reboot/issue-999999');
    for (const h of writes) {
      const w = pre(h.command, 'Write', target), d = jsonOf(w)?.hookSpecificOutput;
      if (w.error || w.status !== 0 || d?.permissionDecision !== 'deny' || !/could not be read.*uncertainty is not permission/.test(d?.permissionDecisionReason || '')) return { ok: false, why: 'Write command did not run the entry check for identified work' };
      const safe = pre(h.command, 'Bash', { command: 'git status --short' });
      if (safe.error || safe.status !== 0 || safe.stdout.trim()) return { ok: false, why: 'entry command obstructed safe investigation' };
    }
    const post = cmds('PostToolUse'); if (!post.length) return { ok: false, why: 'no registered claim-guard PostToolUse command to run' };
    for (const cmd of post) { const r = fire(cmd, { hook_event_name: 'PostToolUse', session_id: 'ldl-verify', tool_name: 'Bash', tool_input: { command: 'true' }, tool_response: '' }); if (r.error || r.status !== 0) return { ok: false, why: 'PostToolUse command did not resolve to the guard script and exit 0' }; }
    return { ok: true, note: 'PreToolUse denied and UserPromptSubmit reported the fixture PR; unidentified work and identified work with unreadable authority were each held as that one operation, safe read passed, and PostToolUse resolves to the guard and exits 0 (its effect is not probed)' };
  } catch (e) { return { ok: false, why: `probe could not run (${String(e.message || e).split('\n')[0]})` }; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

// Issue #377: name why a live GitHub read failed, from the CLI's own message, so the supported next action is specific (never a guess when unclear).
export function liveFailureClass(stderr = '') {
  const t = String(stderr);
  if (/unknown flag|unknown shorthand|accepts \d+ arg|invalid argument/i.test(t)) return 'dependency';
  if (/gh auth login|not logged in|authentication|HTTP 401|bad credentials|GH_TOKEN/i.test(t)) return 'authentication';
  if (/HTTP 403|HTTP 404|resource not accessible|must have (admin|push)|forbidden|saml/i.test(t)) return 'permission';
  if (/HTTP 5\d\d|timed? ?out|could not resolve|connection (refused|reset)|ENOTFOUND|network/i.test(t)) return 'service';
  return 'unclassified';
}

// Live reads the guard needs (git remote and the GitHub pull list), tried, not inferred (`gh auth status` is not a usable probe). Reports the verifying machine only.
export function probeLiveReads(root) {
  const run = (c, a) => { const r = spawnSync(c, a, { cwd: root, encoding: 'utf8', timeout: 20000 }); return r.error ? { ok: false, why: r.error.code || 'error', failure: r.error.code === 'ENOENT' ? 'missing' : r.error.code === 'ETIMEDOUT' ? 'service' : 'error' } : r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, why: `exit ${r.status}`, failure: liveFailureClass(r.stderr) }; };
  const origin = run('git', ['remote', 'get-url', 'origin']);
  if (!origin.ok) return { ok: false, why: 'no origin remote' };
  const slug = origin.out.trim().replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) return { ok: false, why: 'origin is not a GitHub repository' };
  const g = run('git', ['ls-remote', '--heads', 'origin', 'refs/heads/claim/issue-*']);
  if (!g.ok) return { ok: false, why: `git ls-remote origin failed (${g.why})` };
  const h = run('gh', ['api', `repos/${slug}/pulls?state=open&per_page=1`]);
  if (!h.ok) return { ok: false, failure: h.failure, why: `gh api pulls failed (${h.why}; ${({ authentication: 'authentication: run gh auth login', permission: 'permission: the account cannot read this repository', service: 'service unavailable: retry later', dependency: 'dependency: update or replace the GitHub CLI', missing: 'dependency: install the GitHub CLI', unclassified: 'cause not determined' })[h.failure] || 'cause not determined'})` };
  return { ok: true };
}

export const E3_NOTE = 'E3 NOT EXERCISED: verify cannot show that a Claude Code session invokes the hook or that a second PR for an Issue with an open PR is denied. Only an observed consumer session shows that.';

// The separate states and the one overall word. Never says "active" or "protected" for a pass.
export function protectionReport(root, { probes = { command: probeRegisteredCommand, reads: probeLiveReads } } = {}) {
  const sp = pathProblem(root, SETTINGS);
  const text = sp ? null : readIf(root, SETTINGS)?.toString('utf8') ?? null;
  let recorded = []; try { recorded = JSON.parse(readIf(root, MANIFEST)?.toString('utf8') ?? 'null')?.settingsHooks?.entries ?? []; } catch { recorded = []; }
  const reg = sp ? { state: 'blocked', missing: [], reason: `${SETTINGS}: ${sp}` } : registrationState(text, recorded);
  const guardFiles = ['lib/claim-guard.mjs', 'lib/claim-guard-core.mjs', 'lib/claim.mjs', 'lib/implementation-entry.mjs'].filter((f) => !readIf(root, f));
  const states = { files: guardFiles.length ? { ok: false, why: `missing ${guardFiles.join(', ')}` } : { ok: true }, registration: { ok: reg.state === 'registered', ...(reg.state === 'registered' ? {} : { why: reg.reason }), ...(reg.lostRecorded?.length ? { lostRecorded: reg.lostRecorded } : {}) } };
  states.registeredCommand = states.files.ok && states.registration.ok ? { ...probes.command(root, text) } : { ok: false, skipped: true, why: 'not run: files or registration are not in place' };
  states.liveReads = states.files.ok ? { ...probes.reads(root) } : { ok: false, skipped: true, why: 'not run: guard files are missing' };
  const bad = Object.entries(states).filter(([, v]) => !v.ok);
  const result = bad.length ? `NOT PROTECTED: ${bad.map(([k, v]) => `${k}: ${v.why || 'failed'}`).join('; ')}` : 'PROTECTION CONFIGURED';
  return { result, states, evidenceLevel: 'E2 (configuration checked on this machine)', e3: E3_NOTE, codex: codexReport(root, states.files, probes) };
}

function codexReport(root, files, probes) {
  const bad = pathProblem(root, CODEX_HOOKS), text = bad ? null : readIf(root, CODEX_HOOKS)?.toString('utf8') ?? null;
  const reg = bad ? { state: 'blocked', reason: `${CODEX_HOOKS}: ${bad}` } : registrationState(text, [], CODEX_HOST);
  const command = files.ok && reg.state === 'registered' ? probes.command(root, text, { host: CODEX_HOST }) : null;
  const why = !files.ok ? files.why : reg.state !== 'registered' ? reg.reason : command.ok ? null : command.why;
  return { result: why ? `NOT PROTECTED: ${why}` : 'PROTECTION CONFIGURED (trust not checked here)', trust: CODEX_TRUST_NOTE };
}

// ---- Codex registration. `.codex/hooks.json` must be committable, or no other clone gets it. ----
function codexPlan(root, recorded) {
  const why = pathProblem(root, CODEX_HOOKS) || (() => { try { return lstatSync(join(root, CODEX_HOOKS)).isFile() ? null : 'exists and is not a regular file'; } catch { return null; } })()
    || (spawnSync('git', ['check-ignore', '-q', CODEX_HOOKS], { cwd: root }).status === 0 ? 'is ignored by git, so it could not be committed; un-ignore it and install again' : null);
  return why ? { problem: `${CODEX_HOOKS}: ${why}; LDL did not touch it` } : planSettings(readIf(root, CODEX_HOOKS)?.toString('utf8') ?? null, recorded, CODEX_HOST);
}
const ownedEntries = (recorded, added) => [...recorded, ...added.filter((w) => !recorded.some((r) => r.event === w.event && r.matcher === w.matcher && r.command === w.command))].map(({ event, matcher, command }) => ({ event, matcher, command }));

// An install made by an installer that predates Codex hooks has no `codexHooks` record. That is "never offered", not "removed by the owner", so only then is it completed.
export function codexOwed(root) {
  try { const rec = JSON.parse(readIf(root, MANIFEST).toString('utf8')); if (rec.generation !== 'reboot' || 'codexHooks' in rec) return false; const p = codexPlan(root, []); return !p.problem && p.changed; } catch { return false; }
}
export function registerCodexHooks({ root, apply }) {
  const rec = JSON.parse(readIf(root, MANIFEST)?.toString('utf8') ?? 'null');
  if (rec?.generation !== 'reboot') return { result: 'NOT_INSTALLED' };
  const recorded = rec.codexHooks?.entries || [], p = codexPlan(root, recorded);
  if (p.problem) return { result: `NOT PROTECTED: ${p.problem}`, wrote: false };
  const out = { result: p.changed ? (apply ? 'REGISTERED' : 'WILL_REGISTER') : 'ALREADY_REGISTERED', added: p.added, wrote: !!(apply && p.changed), trust: CODEX_TRUST_NOTE };
  if (apply) {
    if (p.changed) { mkdirSync(dirname(join(root, CODEX_HOOKS)), { recursive: true }); writeFileSync(join(root, CODEX_HOOKS), p.text); }
    writeFileSync(join(root, MANIFEST), JSON.stringify({ ...rec, codexHooks: { file: CODEX_HOOKS, entries: ownedEntries(recorded, p.entries) } }, null, 2) + '\n');
  }
  return out;
}

export function install({ bundle, root, apply, retireLegacy, config, methodology, out = console.log, writeFile = writeFileSync, renameFile = renameSync, restoreFile = (keep, f) => (keep ? renameSync(keep, f) : rmSync(f, { force: true })) }) {
  const payload = Object.fromEntries(Object.entries(bundle.files).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
  const meta = bundle.meta;
  let top; try { top = git(root, 'rev-parse', '--show-toplevel'); } catch (e) { throw new Error(e && e.code === 'ENOENT' ? 'git is not installed or not on PATH (required to install); nothing was written' : `${root} is not a git working tree`); }
  if (resolve(top) !== resolve(root)) throw new Error(`--dest must be the repository root (${top})`);
  { const mp = pathProblem(root, MANIFEST); if (mp) throw new Error(`${MANIFEST}: ${mp}; refusing. Nothing changed.`); }
  const oldText = readIf(root, MANIFEST)?.toString('utf8') ?? null;
  const manifest = readManifest(oldText);
  if (manifest.kind === 'unreadable' || manifest.kind === 'unrecognised') throw new Error(`${MANIFEST} exists but is ${manifest.kind}; refusing to guess. Nothing changed.`);
  if (manifest.kind === 'reboot') { // an older bundle must not silently replace a newer install (the same revision is a repeat, not a downgrade)
    let rec = {}; try { rec = JSON.parse(oldText); } catch { /* readManifest already accepted it */ }
    if (rec.sourceRevision !== meta.sourceRevision && !(Date.parse(rec.sourceDate) <= Date.parse(meta.sourceDate))) {
      out(JSON.stringify({ result: 'REFUSED', why: `target ${meta.sourceDate} is not newer than installed ${rec.sourceDate} (or a date is unreadable); not downgrading (to go back, revert the install commit in git). Nothing changed.`, from: { version: rec.version, revision: rec.sourceRevision }, to: { version: meta.version, revision: meta.sourceRevision } }, null, 1));
      return 3;
    }
  }
  // .ldl/config.json holds the choices made in `start`; it is an LDL-owned file (in the manifest, so verify reads and checks it). A later install without new choices keeps it.
  if (config) payload[CONFIG] = Buffer.from(JSON.stringify(config, null, 2) + '\n');
  else if (manifest.kind === 'reboot' && manifest.files.some((f) => f.dest === CONFIG)) { const cur = readIf(root, CONFIG); if (cur) payload[CONFIG] = cur; }
  const oldRecord = (() => { try { return JSON.parse(oldText ?? 'null'); } catch { return null; } })();
  const recordedHooks = Array.isArray(oldRecord?.settingsHooks?.entries) ? oldRecord.settingsHooks.entries : [];
  const settingsProblem = pathProblem(root, SETTINGS) || (() => { try { return lstatSync(join(root, SETTINGS)).isFile() ? null : 'exists and is not a regular file'; } catch { return null; } })();
  const sp = settingsProblem ? { problem: `${SETTINGS}: ${settingsProblem}; LDL did not touch it` } : planSettings(readIf(root, SETTINGS)?.toString('utf8') ?? null, recordedHooks);
  const recordedCodex = Array.isArray(oldRecord?.codexHooks?.entries) ? oldRecord.codexHooks.entries : [];
  const cx = codexPlan(root, recordedCodex);
  const touched = [...Object.keys(payload), MANIFEST, 'CLAUDE.md', 'AGENTS.md', ...(sp.changed ? [SETTINGS] : []), ...(cx.changed ? [CODEX_HOOKS] : []), ...(manifest.kind === 'legacy' ? manifest.files.map((f) => f.dest) : [])].filter((x) => safeRel(x));
  // Issue #381: a dirty path is not the consumer's edit when its bytes are exactly what this install would write (an earlier run was interrupted after renaming it, or the new manifest of this same version is already there). Overwriting identical
  // bytes loses nothing, so re-running the same command completes an interrupted install without a git cleanup. Any other dirt (a different byte, an unlisted file, a quoted odd path) still stops the install.
  const explained = (line) => { const rel = line.replace(/^\s*\S+\s+/, ''); const cur = readIf(root, rel); if (!cur) return false; if (rel === CODEX_HOOKS) return !cx.problem && !cx.changed; if (payload[rel]) return cur.equals(payload[rel]); if (rel === MANIFEST) { try { const r = JSON.parse(cur.toString('utf8')); return r.version === meta.version && r.sourceRevision === meta.sourceRevision;  } catch { return false; } } if (rel === 'CLAUDE.md') return /^@\.ldl\/CONSUMER\.md\s*$/m.test(cur.toString('utf8')); if (rel === 'AGENTS.md') { const a = planAgents(cur); return !a.problem && !a.changed; } return false; }; // the last two: this install would write nothing there
  const dirty = git(root, '--literal-pathspecs', 'status', '--porcelain', '-uall', '--', ...touched).split('\n').filter(Boolean).filter((l) => !explained(l));
  if (dirty.length) throw new Error(`uncommitted changes in paths this installer touches; commit or stash first:\n${dirty.join('\n')}`);
  const p = plan({ payload, manifest, disk: (r) => readIf(root, r), retireLegacy, problem: (r) => pathProblem(root, r) || (() => { try { return lstatSync(join(root, r)).isFile() ? null : 'exists and is not a regular file'; } catch { return null; } })() });
  const prevRev = /^[0-9a-f]{4,40}$/.test(String(manifest.revision || '')) ? manifest.revision.slice(0, 8) : 'unknown';
  const prevPath = `.ldl/previous-manifest-${prevRev}.json`;
  if (manifest.kind === 'legacy' && !pathProblem(root, prevPath) && existsSync(join(root, prevPath)) && readFileSync(join(root, prevPath), 'utf8') !== oldText) p.conflicts.push({ dest: prevPath, why: 'a different file already exists where the old manifest would be preserved' });
  const agentsProblem = pathProblem(root, 'AGENTS.md') || (() => { try { return lstatSync(join(root, 'AGENTS.md')).isFile() ? null : 'exists and is not a regular file'; } catch { return null; } })();
  const ap = agentsProblem ? { problem: agentsProblem } : planAgents(readIf(root, 'AGENTS.md'));
  if (ap.problem) p.conflicts.push({ dest: 'AGENTS.md', why: ap.problem });
  const report = { agents: { result: ap.result ?? 'CONFLICT', changed: !!ap.changed }, version: meta.version, sourceRevision: meta.sourceRevision, prerequisites: prerequisites(), installed: manifest.kind === 'none' ? null : { generation: manifest.kind, revision: manifest.revision, files: manifest.files.length }, ...p,
    settings: sp.problem ? { result: `NOT PROTECTED: ${sp.problem}`, wrote: false }
      : { result: sp.changed ? 'WILL_REGISTER' : 'ALREADY_REGISTERED', added: sp.added, alreadyPresent: sp.present, restored: sp.restored, reformatted: !!sp.reformatted, ...(sp.reformatted ? { settingsAfter: sp.text } : {}), note: 'Registration only; E3 (a session actually invoking the hook) is not shown by install or verify.' },
    codex: cx.problem ? { result: `NOT PROTECTED: ${cx.problem}`, wrote: false }
      : { result: cx.changed ? 'WILL_REGISTER' : 'ALREADY_REGISTERED', added: cx.added, alreadyPresent: cx.present, restored: cx.restored, reformatted: !!cx.reformatted, ...(cx.reformatted ? { hooksAfter: cx.text } : {}), trust: CODEX_TRUST_NOTE } };
  for (const rel of ['CLAUDE.md', ...(manifest.kind === 'legacy' ? [prevPath] : [])]) { // every other write target is validated here, before anything is written
    const why = pathProblem(root, rel) || (() => { try { return lstatSync(join(root, rel)).isFile() ? null : 'exists and is not a regular file'; } catch { return null; } })();
    if (why) p.conflicts.push({ dest: rel, why });
  }
  if (methodology === 'repo') p.conflicts.push(...seedProblems({ bundle, root }));
  if (p.conflicts.length) { out(JSON.stringify({ result: 'CONFLICTS', ...report }, null, 1)); return 2; }
  if (!apply) { out(JSON.stringify({ result: 'DRY_RUN', note: 'nothing written; re-run with --apply', ...report }, null, 1)); return 0; }

  const managed = Object.entries(payload).filter(([d]) => d !== MANIFEST).map(([dest, b]) => ({ dest, sha256: sha256(b) })).sort((a, b) => a.dest.localeCompare(b.dest));
  const retired = p.legacy.filter((l) => l.retire).map((l) => l.dest);
  const retained = p.legacy.filter((l) => ['modified-by-consumer', 'unmodified-kept-by-rule', 'not-touched-unsafe-path'].includes(l.state) || (l.state === 'unmodified' && !l.retire)).map((l) => ({ dest: l.dest, state: l.state }));
  // Issue #381: every change is queued, staged under .ldl/.staging (where a full disk or write error can still happen) and only then renamed into place. A failure while staging therefore leaves the repository exactly as it was,
  // and no live file, the registered guard included, is ever half-written (a truncated guard file either holds every Bash command or silently fails open). Only the renames can leave a partial install; they need no disk space.
  const written = [], queue = [];
  const write = (rel, buf) => { queue.push({ rel, buf }); };
  for (const a of p.actions) if (a.op !== 'unchanged' && a.dest !== MANIFEST) write(a.dest, payload[a.dest]);
  const ownedHooks = ownedEntries(recordedHooks, sp.entries || []);
  // The record's presence says Codex registration was offered; when it could not be done, an earlier record is kept and none is invented.
  const codexRecord = cx.problem ? oldRecord?.codexHooks : { file: CODEX_HOOKS, entries: ownedEntries(recordedCodex, cx.entries || []) };
  if (manifest.kind === 'legacy') write(prevPath, Buffer.from(oldText));
  for (const d of retired) queue.push({ rel: d, retire: true });
  if (ap.changed) write('AGENTS.md', Buffer.from(ap.text));
  const claude = join(root, 'CLAUDE.md'); let claudeNote = null;
  if (!existsSync(claude)) { write('CLAUDE.md', '@.ldl/CONSUMER.md\n\n<!-- Project-specific instructions for this repository go below this line; LDL does not manage this file. -->\n'); claudeNote = 'created CLAUDE.md importing .ldl/CONSUMER.md'; }
  else if (!/^@\.ldl\/CONSUMER\.md\s*$/m.test(readFileSync(claude, 'utf8'))) { // the rules reach sessions only through this import, so it is added here, not left to the owner; the tree was clean, so git restores the file
    const cur = readFileSync(claude); const eol = cur.includes('\r\n') ? '\r\n' : '\n';
    write('CLAUDE.md', Buffer.concat([cur, Buffer.from(`${cur.length === 0 || cur.at(-1) === 10 ? '' : eol}${eol}@.ldl/CONSUMER.md${eol}`)]));
    claudeNote = 'appended the line "@.ldl/CONSUMER.md" to the end of your CLAUDE.md (nothing else in it changed; undo with: git checkout HEAD -- CLAUDE.md)';
  }
  const record = { schema: 2, generation: 'reboot', status: meta.status, version: meta.version, sourceRevision: meta.sourceRevision, sourceDate: meta.sourceDate, installedAt: new Date().toISOString(), files: managed,
    supersedes: manifest.kind === 'none' ? null : { generation: manifest.kind, revision: manifest.revision, manifestSha256: sha256(Buffer.from(oldText)), managedFiles: manifest.files.length },
    legacy: manifest.kind === 'legacy' ? { retired, retained } : (manifest.kind === 'reboot' && oldRecord?.legacy) || null, capabilities: meta.capabilities,
    settingsHooks: ownedHooks.length ? { file: SETTINGS, entries: ownedHooks } : null, ...(codexRecord ? { codexHooks: codexRecord } : {}) };
  // Issue #454: an unchanged installation must leave the repository unchanged. The record differs from the installed one only by its timestamp and its
  // `supersedes` block when nothing it describes moved, so it is rewritten only when its meaning changes or when this run writes anything else.
  const meaning = (r) => { const { installedAt, supersedes, ...rest } = r; return JSON.stringify(rest); };
  const manifestUnchanged = manifest.kind === 'reboot' && oldRecord && meaning(oldRecord) === meaning(record) && queue.length === 0 && !sp.changed && !cx.changed;
  if (!manifestUnchanged) write(MANIFEST, Buffer.from(JSON.stringify(record, null, 2) + '\n'));
  // Issue #381: the guard is registered after every file it needs and the manifest exist, so an interrupted install leaves either no registered guard or a complete one. Registered earlier, the guard held the recovery itself (re-running the installer, verify, tests) while no work was identified.
  if (sp.changed) write(SETTINGS, Buffer.from(sp.text));
  if (cx.changed) write(CODEX_HOOKS, Buffer.from(cx.text));
  // Rename order is what keeps a half-finished upgrade enforcing: everything the guard imports lands first, then the guard core, then the launcher, then the manifest, then the registration. A new core never meets a missing new dependency
  // (it would fail to load and degrade to the blanket "guard defect" hold), and old and new launcher/core halves only meet through the stable export surface. Array.sort is stable, so every other file keeps its order.
  const rank = (q) => (q.rel === SETTINGS || q.rel === CODEX_HOOKS ? 3 : q.rel === MANIFEST ? 2 : GUARD_FILES.includes(q.rel) ? 1 : 0);
  queue.sort((a, b) => rank(a) - rank(b) || GUARD_FILES.indexOf(a.rel) - GUARD_FILES.indexOf(b.rel));
  // A private staging directory per run (mkdtemp): nothing else is ever removed, so a consumer directory that happens to be named like a staging area, a staging directory left by a killed run, and a concurrent legitimate install keep their data.
  const ldlDir = join(root, '.ldl'), madeLdl = !existsSync(ldlDir);
  let stage = null;
  const dropStage = () => { try { if (stage) rmSync(stage, { recursive: true, force: true }); if (madeLdl) rmdirSync(ldlDir); } catch { /* a leftover private directory is harmless and never removed by another run */ } };
  let at = '.ldl';
  try { mkdirSync(ldlDir, { recursive: true }); stage = mkdtempSync(join(ldlDir, '.staging-')); queue.forEach((q, i) => { if (q.retire) return; at = q.rel; const f = join(stage, String(i)); mkdirSync(dirname(f), { recursive: true }); writeFile(f, q.buf); }); }
  catch (e) { dropStage(); throw new Error(`write failed at ${at} (${e.code || 'error'}). Nothing in the repository was changed (the staged copies were removed). Free the space or fix the cause, then re-run the same command.`); }
  // A failure while renaming is rolled back from copies taken just before each live file is replaced (copy, then the atomic rename-over: a live file is never absent or half-written). When the rollback completes the repository is exactly as it was
  // and there is nothing to recover; only if a restore itself fails, or the process is killed, is the install partial (then the scoped recovery below, and a re-run, apply).
  const undo = []; let keepStage = false;
  try {
    queue.forEach((q, i) => {
      const f = join(root, q.rel);
      try {
        const had = existsSync(f), keep = join(stage, `orig-${i}`); if (had) copyFileSync(f, keep); undo.push({ f, keep: had ? keep : null, rel: q.rel });
        if (q.retire) { unlinkSync(f); pruneEmpty(root, q.rel); } else { mkdirSync(dirname(f), { recursive: true }); renameFile(join(stage, String(i)), f); }
      } catch (e) {
        const stuck = [];
        for (const u of undo.reverse()) { try { if (u.keep) mkdirSync(dirname(u.f), { recursive: true }); restoreFile(u.keep, u.f); if (!u.keep) pruneEmpty(root, u.rel); } catch { stuck.push(u.rel); } }
        if (!stuck.length) throw new Error(`write failed at ${q.rel} (${e.code || 'error'}). Everything already moved into place was restored; nothing in the repository was changed. Fix the cause, then re-run the same command.`);
        keepStage = true; throw partialWrite(q.rel, e, [...written, ...stuck, relative(root, stage).split(sep).join('/')]);
      }
      written.push(q.rel);
    });
  } finally { if (!keepStage) dropStage(); }
  let seeded = null; if (methodology === 'repo') seeded = seedMethodology({ bundle, root });
  const wf = existsSync(join(root, '.github/workflows/ldl-sync.yml')) ? '.github/workflows/ldl-sync.yml still exists (old sync; it cannot succeed against current LDL). The installer does not touch .github/: retire it in a reviewed change.' : null;
  // The exact files this run changed or added, as one literal command (no substitution), so staging needs no hand-built list and nothing that is not LDL's. Unchanged files are already committed, or are the owner's.
  const stageNames = [...new Set([...p.actions.filter((a) => a.op !== 'unchanged').map((a) => a.dest), ...(manifestUnchanged ? [] : [MANIFEST]), ...(manifest.kind === 'legacy' ? [prevPath] : []), ...(seeded ? seeded.written.map((n) => `${METHODOLOGY_DIR}/${n}`) : []), ...(ap.changed ? ['AGENTS.md'] : []), ...(claudeNote ? ['CLAUDE.md'] : []), ...(sp.changed ? [SETTINGS] : []), ...(cx.changed ? [CODEX_HOOKS] : [])])].sort();
  out(JSON.stringify({ result: 'APPLIED', stage: stageNames.length ? `git add -- ${stageNames.join(' ')}` : null, changed: stageNames.length > 0, ...report, settings: { ...report.settings, ...(sp.problem ? {} : { result: sp.changed ? 'REGISTERED' : 'ALREADY_REGISTERED', wrote: !!sp.changed }) }, codex: { ...report.codex, ...(cx.problem ? {} : { result: cx.changed ? 'REGISTERED' : 'ALREADY_REGISTERED', wrote: !!cx.changed }) }, retired, retained, agents: { result: ap.result, changed: !!ap.changed }, claude: claudeNote, workflow: wf, ...(seeded ? { methodology: seeded } : {}), next: ['git diff --stat', ...(cx.problem ? [] : [`Codex users, on each machine: ${CODEX_TRUST_NOTE}`]), 'node .ldl/ldl.mjs verify --route session', 'commit on a branch (stage exactly the files listed above), push it and open a pull request into the default branch', 'the repository owner merges that pull request: LDL is NOT operational until then', 'from the default branch, run node .ldl/ldl.mjs verify --route session and want operational: YES before any Issue is prepared'] }, null, 1));
  return 0;
}

// Tools the installed LDL needs: Node and git for install, gh for repository access, claude and a POSIX shell for work N.
export function prerequisites({ nodeVersion = process.versions.node, run = spawnSync, platform = process.platform, env = process.env } = {}) {
  const tool = (c, a) => { const r = run(c, a, { encoding: 'utf8', env, timeout: 5000 }); return r.status === 0 ? (r.stdout || r.stderr).split('\n')[0].trim() : null; };
  const gh = tool('gh', ['--version']);
  // Issue #377: presence is not capability. The shared paged read needs `gh api --paginate --jq`; check the local help only (no network, no credentials).
  const help = gh ? run('gh', ['api', '--help'], { encoding: 'utf8', env, timeout: 5000 }) : null;
  const helpText = help && help.status === 0 ? `${help.stdout || ''}${help.stderr || ''}` : '';
  const ghPaged = !gh ? 'missing' : !helpText ? 'unknown' : /--paginate/.test(helpText) && /--jq/.test(helpText) ? 'supported' : 'incompatible';
  const p = { node: nodeVersion, nodeOk: Number(nodeVersion.split('.')[0]) >= 22, git: tool('git', ['--version']), gh, ghPaged, claude: tool('claude', ['--version']), sh: findHookShell({ platform, env, run }) };
  const missing = [!p.nodeOk && `node >= 22 (found ${nodeVersion}; required to install; another Node may be earlier on your PATH)`, !p.git && 'git (required to install)', !p.gh && 'gh (needed for repository access, including the session-led path)', ghPaged === 'incompatible' && 'gh paged reads (this GitHub CLI lacks `gh api --paginate --jq`; update it or put a newer gh earlier on PATH)', !p.claude && 'claude CLI (needed only for work N; not needed to install or use the session-led path)', !p.sh && 'sh/bash (needed only for work N; not needed to install or use the session-led path)'].filter(Boolean);
  return { ...p, missing,
    installMissing: missing.filter((m) => m.includes('required to install')),
    sessionMissing: missing.filter((m) => !m.includes('needed only for work N')),
    driverOnlyMissing: missing.filter((m) => m.includes('needed only for work N')),
    note: 'Install needs Node.js 22 or newer and git. The session-led path also needs authenticated gh repository access. Only work N needs claude CLI and sh/bash; install and the session-led path do not need those two tools.' };
}

// Issue #443 (consumer trial 2026-12-16): installed is not operational. A fresh session starts from the repository's DEFAULT branch, so LDL operates only once the install is committed AND present on that branch.
// The trial installed LDL on a branch that was never merged; verify said INSTALLED_AND_LOADABLE and a later session on the default branch never saw the rules. This answers one question, read-only (the optional live read is
// bounded and falls back to local refs): is the install the rules of a fresh session on the default branch? It never writes, fetches or merges, and it does not show that a session discovers the rules.
export function integrationState(root, { probeRemote = true } = {}) {
  const g = (...a) => { try { return git(root, ...a); } catch { return null; } };
  const live = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim(); } catch { return null; } };
  if (g('rev-parse', '--is-inside-work-tree') !== 'true') return { state: 'UNKNOWN', operational: 'UNKNOWN', detail: 'this folder is not a git working tree, so LDL cannot tell which branch a session starts from', next: 'Install into a git repository, merge the install into its default branch, then run verify there.' };
  const branch = g('symbolic-ref', '--quiet', '--short', 'HEAD');
  let paths = [MANIFEST, 'AGENTS.md', 'CLAUDE.md', SETTINGS, CODEX_HOOKS];
  try { paths = [...new Set([...JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')).files.map((f) => f.dest), ...paths])]; } catch { /* the manifest is judged by verify */ }
  const dirty = g('status', '--porcelain', '--untracked-files=all', '--', ...paths.filter((p) => safeRel(p)));
  let def = g('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')?.replace(/^origin\//, '') || null, defFrom = def ? 'origin/HEAD (local)' : null;
  if (!def && probeRemote) { const r = live('ls-remote', '--symref', 'origin', 'HEAD'); const m = r && /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(r); if (m) { def = m[1]; defFrom = 'the remote'; } }
  const base = { branch, defaultBranch: def, defaultBranchFrom: defFrom };
  if (dirty === null) return { ...base, state: 'UNKNOWN', operational: 'UNKNOWN', detail: 'the working tree could not be read', next: 'Run verify again from the repository root.' };
  if (dirty) return { ...base, state: 'UNCOMMITTED', operational: 'NO', detail: 'the install files are not committed (uncommitted changes in LDL\'s own paths)', next: `Commit the install on a branch, push it, open a pull request into ${def || 'the default branch'} and have the repository owner merge it, then run verify again from ${def || 'the default branch'}.` };
  if (!def) return { ...base, state: 'UNKNOWN', operational: 'UNKNOWN', detail: 'no origin remote or default branch could be read, so whether the install is on the branch sessions start from is not known', next: 'Confirm by hand that the install is committed on the branch your sessions start from, then run verify there.' };
  const mine = live('hash-object', '--', MANIFEST) || g('hash-object', '--', MANIFEST);
  let tip = probeRemote ? live('ls-remote', 'origin', `refs/heads/${def}`)?.split(/\s+/)[0] || null : null, how = 'the remote, read now';
  if (!tip) { tip = g('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${def}`); how = 'the local copy of the remote branch (as of the last fetch)'; }
  if (!tip) return { ...base, state: 'UNKNOWN', operational: 'UNKNOWN', detail: `origin/${def} cannot be read here`, next: `Run: git fetch origin ${def}, then verify again.` };
  if (g('cat-file', '-e', `${tip}^{commit}`) === null) return { ...base, state: 'UNKNOWN', operational: 'UNKNOWN', detail: `origin/${def} has commits this checkout has not fetched`, next: `Run: git fetch origin ${def}, then verify again.` };
  const there = g('rev-parse', '--verify', '--quiet', `${tip}:${MANIFEST}`);
  if (!there) return { ...base, state: 'NOT_ON_DEFAULT_BRANCH', operational: 'NO', checkedAgainst: how, detail: `the install is not on ${def}${branch && branch !== def ? ` (it is on ${branch})` : ''}; a session started from ${def} will not load LDL's rules`, next: branch === def ? `Push ${def} (or merge the install branch into it), then run verify again.` : `Open a pull request from ${branch || 'the install branch'} into ${def} (push the branch first if it is not pushed), have the repository owner merge it, then run verify again from ${def}.` };
  if (there !== mine) return { ...base, state: 'DEFAULT_BRANCH_HAS_OTHER_VERSION', operational: 'NO', checkedAgainst: how, detail: `${def} carries a different LDL install record than this checkout`, next: `Merge the pending install or update into ${def}, then run verify again from ${def}.` };
  return { ...base, state: 'ON_DEFAULT_BRANCH', operational: 'YES', checkedAgainst: how, detail: `the install is on ${def}, so a session started there loads LDL's rules. Fresh-session discovery itself is not observed by this check.`, next: null };
}

// Integrity, loadability, prerequisites: three separate answers. None of them says the capabilities are proven.
export async function verify({ root, out = console.log, probes, route = 'driver' }) {
  if (!['session', 'driver'].includes(route)) throw new Error('--route must be session or driver');
  const m = readManifest(readIf(root, MANIFEST)?.toString('utf8') ?? null);
  if (m.kind !== 'reboot') { out(JSON.stringify({ result: 'NOT_INSTALLED', manifest: m.kind })); return 1; }
  const rec = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
  const required = ['reboot.mjs', '.ldl/ldl.mjs', 'lib/redact.mjs', 'lib/delegation.mjs', ...(route === 'session' ? ['.ldl/CONSUMER.md', '.ldl/PROCEDURES.md', '.ldl/TUTORIAL.md'] : [])].filter((r) => !m.files.some((f) => f.dest === r));
  const bad = [...required, ...m.files.filter((f) => !safeRel(f.dest)).map((f) => `unsafe:${f.dest}`), ...m.files.filter((f) => safeRel(f.dest)).filter((f) => { const b = readIf(root, f.dest); return !b || !sameHash(b, f.sha256); }).map((f) => f.dest)];
  let loadable = false; let loadError = null;
  try { const d = await import(pathToFileURL(join(root, 'reboot.mjs')).href); loadable = typeof d.parseTask === 'function' && d.outOfScope(['reboot.mjs'], ['reboot.mjs']).length === 1 && d.outOfScope(['.ldl/manifest.json'], ['.ldl/']).length === 1; } catch (e) { loadError = String(e.message).split('\n')[0]; }
  const pre = prerequisites();
  const claudeImport = /^@\.ldl\/CONSUMER\.md\s*$/m.test(readIf(root, 'CLAUDE.md')?.toString('utf8') ?? ''); // the rules reach sessions only through this import
  const ap = pathProblem(root, 'AGENTS.md') ? { problem: 'unsafe path' } : planAgents(readIf(root, 'AGENTS.md'));
  const agentsPointer = !pathProblem(root, 'AGENTS.md') && ap.result === 'POINTER_PRESENT';
  const protection = protectionReport(root, probes ? { probes } : undefined);
  const sessionMissing = [!pre.nodeOk && 'node >= 22', !pre.git && 'git', !pre.gh && 'gh (authenticated repository access required)', pre.ghPaged === 'incompatible' && 'gh paged reads (lacks `gh api --paginate --jq`; update gh or put a newer gh earlier on PATH)'].filter(Boolean);
  const selectedMissing = route === 'session' ? sessionMissing : pre.missing;
  const instructionsConfigured = route === 'session' ? agentsPointer : claudeImport;
  const readiness = { route, codexTrust: CODEX_TRUST_NOTE, instructionsConfigured, missing: selectedMissing, prerequisitesPresent: !selectedMissing.length,
    operationalExecution: 'NOT_EXERCISED', instructionDiscovery: 'NOT_OBSERVED',
    session: { instructionsConfigured: agentsPointer, missing: sessionMissing, requiresClaude: false },
    driver: { instructionsConfigured: claudeImport, missing: pre.missing, requiresClaude: true },
    protection: { session: `NOT_PROTECTED until Codex trust is confirmed with \`node lib/codex-hooks.mjs check\`; Codex registration: ${protection.codex.result}`, driver: protection.result, e1: 'NOT_EVALUATED: fixture tests are separate evidence', e2: 'driver hook configuration only', e3: 'NOT_EXERCISED by this verification' } };
  const ok = !bad.length && loadable && pre.nodeOk && instructionsConfigured;
  const integration = integrationState(root);
  out(JSON.stringify({ result: ok ? (!selectedMissing.length ? 'INSTALLED_AND_LOADABLE' : 'INSTALLED_PREREQUISITES_MISSING') : 'FAILED',
    operational: integration.operational === 'YES' ? 'YES' : `${integration.operational}: ${integration.detail}${integration.next ? `. Next: ${integration.next}` : ''}`, integration,
    version: rec.version, sourceRevision: rec.sourceRevision, status: rec.status, filesChecked: m.files.length, modifiedOrMissing: bad, claudeImport, claudeImportNote: claudeImport ? null : 'CLAUDE.md lacks the line "@.ldl/CONSUMER.md": the driver instruction import is missing; see readiness for the session pointer',
    protection, readiness, agentsPointer,
    loadable, loadError, mayNameConsumerFiles: loadError ? ['loadError'] : [], prerequisites: pre, capabilities: rec.capabilities,
    ...(readConfig(root).state === 'absent' ? {} : { updateCheck: checkForUpdates({ root }) }),
    ...(() => { const c = readConfig(root); if (c.state !== 'ok' || !c.methodology) return {}; return { methodology: c.methodology === 'repo' ? { choice: 'repo', folder: METHODOLOGY_DIR, present: existsSync(join(root, METHODOLOGY_DIR)), note: 'presence only; these files are yours and are never checked or updated' } : { choice: c.methodology, note: c.methodology === 'external' ? 'documents were written outside this repository; nothing here to check' : 'no methodology documents requested' } }; })(),
    note: 'Integrity and loadability say the files are right; "operational" says whether a session started on the default branch would have them. Neither shows that a task runs end to end (running one does) or that a fresh session discovers the rules. Do not prepare or work an Issue while "operational" is not YES. Do the step named in "next" where your authority allows it, then verify again and continue the assignment. The protection block is a configuration check (E2), not an observed session (E3).' }, null, 1));
  return ok ? 0 : 1;
}

// ---- Guided install (`start`), update check and configuration (Issue #278). Everything below is reachable only through `start`, `verify` and the end of `install`. ----

// Decorative, introduction screen only: not an agent, persona or mascot, and printed nowhere else.
const AROOOOBOT = String.raw`      /\_/\
      / O O\__________
     (        __________>
      \     / \/\/\/\/\ |
       \    \ /\/\/\/\/ /
        \______________/   Aroooobot`;
const INTRO = `LDL (Loop-Dee-Loup) helps a coding agent do software work in small steps that you review and approve before anything is merged.
This installer adds LDL's files to a repository you already have. It never commits or pushes: you review the result first.
LDL is experimental. A link to learn more will be added here once an authorized public repository exists.`;

const UPDATE_SETTING_TEXT = `Check for available updates (default: off).
  When on, LDL compares this install with a newer LDL bundle file that you name. It does so only when you run \`verify\` and at the end of \`start\` or \`install\`.
  There is no background process or schedule, and nothing is downloaded. A check changes nothing: it only tells you whether a newer bundle is available.
  Applying a newer bundle is a separate step that you run yourself (run that bundle with \`start\`, or with \`install --apply\`).`;

export function readConfig(root) {
  const t = readIf(root, CONFIG)?.toString('utf8') ?? null;
  if (t == null) return { state: 'absent' };
  try { const c = JSON.parse(t); if (c && (c.updateCheck === 'on' || c.updateCheck === 'off')) return { state: 'ok', ...(METHODOLOGY_CHOICES.includes(c.methodology) ? { methodology: c.methodology } : {}), updateCheck: c.updateCheck, updateSource: typeof c.updateSource === 'string' && c.updateSource ? c.updateSource : null }; } catch { /* reported below */ }
  return { state: 'unreadable' };
}

// Reads the metadata of an LDL bundle file without running it; null if it is not one.
export function readBundleMeta(file) {
  let text; try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const m = /^const BUNDLE = (\{.*\});$/m.exec(text);
  if (!m) return null;
  try { const b = JSON.parse(m[1]); return b?.meta?.sourceRevision && b.files ? b.meta : null; } catch { return null; }
}

// Compares the installed revision with the configured local bundle. Reads only: no write, no network, no process.
export function checkForUpdates({ root }) {
  const c = readConfig(root);
  if (c.state === 'absent') return { setting: 'off', message: 'Update check: off (not configured). LDL never compares versions.' };
  if (c.state === 'unreadable') return { setting: 'unreadable', message: `Update check: ${CONFIG} is unreadable, so no check was made. Run \`start\` again to set it.` };
  if (c.updateCheck === 'off') return { setting: 'off', message: 'Update check: off. LDL never compares versions.' };
  if (!c.updateSource) return { setting: 'on', state: 'no-source', message: 'Update check: on, but no update source is configured. Nothing was checked.' };
  const meta = readBundleMeta(resolve(c.updateSource));
  if (!meta) return { setting: 'on', state: 'source-unreadable', message: 'Update check: the update source is unreadable or is not an LDL bundle. Nothing was checked.' };
  let rec; try { rec = JSON.parse(readIf(root, MANIFEST)?.toString('utf8') ?? 'null'); } catch { rec = null; }
  if (!rec?.sourceRevision) return { setting: 'on', state: 'not-installed', message: 'Update check: LDL is not installed here, so there is nothing to compare.' };
  if (meta.sourceRevision === rec.sourceRevision) return { setting: 'on', state: 'current', message: `Update check: LDL is current (${rec.version}).` };
  if (Date.parse(meta.sourceDate) > Date.parse(rec.sourceDate)) return { setting: 'on', state: 'newer', installed: rec.version, available: meta.version, message: `A newer LDL bundle is available (installed ${rec.version}, available ${meta.version}). Nothing has been changed. To apply it, run that bundle yourself with \`start\` or \`install --apply\`.` };
  return { setting: 'on', state: 'not-newer', message: `Update check: the configured bundle (${meta.version}) is not newer than the installed one (${rec.version}). Nothing has been changed.` };
}

// A pasted path may carry quotes, a leading ~ or surrounding spaces.
export function normalizeUserPath(input) {
  let p = String(input ?? '').trim();
  if (p.length > 1 && ((p[0] === '"' && p.at(-1) === '"') || (p[0] === "'" && p.at(-1) === "'"))) p = p.slice(1, -1).trim();
  if (p === '~') p = homedir(); else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(homedir(), p.slice(2));
  return p ? resolve(p) : '';
}

const tryGit = (cwd, ...a) => { try { return git(cwd, ...a); } catch { return null; } };
// What the user needs to recognise a repository: path, name, root or not, remote, branch, HEAD, clean or not.
export function describeFolder(dir, ignoreFile = null) {
  const top = tryGit(dir, 'rev-parse', '--show-toplevel');
  const base = { path: dir };
  if (!top) return { ...base, isRepo: false, name: basename(dir) };
  let isRoot = false; try { isRoot = realpathSync(top) === realpathSync(dir); } catch { /* not comparable */ }
  return { ...base, isRepo: true, isRoot, root: top, name: basename(top), origin: tryGit(top, 'remote', 'get-url', 'origin'), branch: tryGit(top, 'symbolic-ref', '--short', 'HEAD') || '(no branch)', head: tryGit(top, 'rev-parse', '--short', 'HEAD') || '(no commits)', dirty: dirtyLines(top, ignoreFile).length > 0 };
}
// The installer file itself, when it sits inside the target, is not a change to the project: it is never counted, touched or committed by LDL.
function dirtyLines(top, ignoreFile) {
  // -z gives unquoted, unescaped paths; --untracked-files=all lists the file itself, not a collapsed `?? INSTALL/` directory entry.
  const text = tryGit(top, 'status', '--porcelain', '-z', '--untracked-files=all') || '';
  let skip = null; try { if (ignoreFile) skip = relative(realpathSync(top), realpathSync(ignoreFile)).split(sep).join('/'); } catch { /* not comparable */ }
  return text.split('\0').filter((l) => l && !(skip && l.startsWith('?? ') && l.slice(3) === skip));
}
export const isLdlSource = (top) => existsSync(join(top, 'dist/build.mjs')) && existsSync(join(top, 'dist/installer.mjs'));
const describeLines = (d) => d.isRepo
  ? [`  Folder:     ${d.path}`, `  Repository: ${d.name}${d.origin ? ` (origin ${d.origin})` : ' (no origin remote)'}${d.isRoot ? ', this folder is its root' : `, this folder is inside it; root ${d.root}`}`, `  Branch:     ${d.branch} at ${d.head}, ${d.dirty ? 'has uncommitted changes' : 'clean'}`]
  : [`  Folder:     ${d.path}`, '  Not a git repository (LDL installs only into a git repository).'];

const dryReason = (text) => { try { const j = JSON.parse(text); if (j.conflicts?.length) return `LDL cannot be installed there without overwriting existing files: ${j.conflicts.map((c) => `${c.dest} (${c.why})`).join('; ')}`; if (j.why) return j.why; } catch { /* fall through */ } return 'the installer refused this folder'; };

async function validateTarget({ cand, bundle, ask, out }) {
  let st; try { st = statSync(cand); } catch { return { ok: false, reason: `${cand} does not exist` }; }
  if (!st.isDirectory()) return { ok: false, reason: `${cand} is a file, not a folder` };
  const top = tryGit(cand, 'rev-parse', '--show-toplevel');
  if (!top) return { ok: false, reason: `${cand} is not inside a git repository (run \`git init\` there first, or choose another folder)` };
  let same = false; try { same = realpathSync(top) === realpathSync(cand); } catch { /* not comparable */ }
  if (!same) {
    const a = await ask(`${cand} is inside the repository whose root is ${top}. Use ${top} instead? [y/N]: `);
    if (!/^y/i.test(a ?? '')) return { ok: false, reason: 'a folder inside a repository was not accepted; choose the repository root' };
  }
  if (isLdlSource(top)) return { ok: false, reason: `${top} is LDL's own source, not a project to install into` };
  const cap = []; let code;
  try { code = install({ bundle, root: top, apply: false, out: (s) => cap.push(s) }); } catch (e) { return { ok: false, reason: e.message }; }
  if (code !== 0) return { ok: false, reason: dryReason(cap.join('')) };
  return { ok: true, root: top };
}

async function chooseTarget({ bundle, bundleDir, installerFile, ask, out }) {
  const here = describeFolder(resolve(bundleDir), installerFile);
  const fromSource = !!bundle.meta?.sourceMode || (here.isRepo && isLdlSource(here.root)) || isLdlSource(resolve(bundleDir)) || isLdlSource(resolve(bundleDir, '..')); // the second and third cover a Download ZIP, which has no .git // the installer sits in an LDL download: that folder is LDL itself, never the project
  for (;;) {
    let a;
    if (fromSource) {
      out('\nThis folder is the LDL download, not your project. Which repository should receive LDL?');
      a = '2';
    } else {
      out('\nWhich repository should receive LDL? The installer proposes the folder it was started from:');
      for (const l of describeLines(here)) out(l);
      out('  1. Use this folder (the folder containing the installer)   [default: press Enter]\n  2. Select another folder (you type or paste its path)\n  q. Cancel (nothing is written)');
      a = await ask('Choice [1]: ');
    }
    if (a == null) return null;
    const c = a.trim().toLowerCase();
    let cand;
    if (c === 'q') return null;
    else if (c === '' || c === '1') cand = resolve(bundleDir);
    else if (c === '2') { const p = await ask('Path to your repository (or q to cancel): '); if (p == null || p.trim().toLowerCase() === 'q') return null; cand = normalizeUserPath(p); if (!cand) { out('No path given.'); continue; } }
    else { out('Please type 1, 2 or q.'); continue; }
    const v = await validateTarget({ cand, bundle, ask, out });
    if (v.ok) return v.root;
    out(`Not used: ${v.reason}.\nNothing was written. You can choose again.`);
  }
}

async function chooseConfig({ ask, out }) {
  out(`\nSettings\n${UPDATE_SETTING_TEXT}`);
  const a = await ask('Turn on "Check for available updates"? [y/N]: ');
  if (!/^y/i.test(a ?? '')) return { schema: 1, updateCheck: 'off' };
  for (;;) {
    const p = await ask('Path to a newer LDL bundle file (ldl-*.mjs), or Enter to set it later: ');
    if (p == null || !p.trim()) return { schema: 1, updateCheck: 'on' };
    const f = normalizeUserPath(p);
    if (readBundleMeta(f)) return { schema: 1, updateCheck: 'on', updateSource: f };
    out(`${f} cannot be read as an LDL bundle. Check the path, or press Enter to set it later.`);
  }
}

// Source mode (Issue #278, PR A3): in an unpacked repository (Download ZIP or clone) there is no embedded payload. Assemble the same payload
// from the working-tree files with the same PACKAGE map `build.mjs` uses, so the repository itself is the installer and nothing is built.
// Reads the directory, not git, so it works without `.git`. One mechanism: a test compares it with the built bundle byte for byte.
export async function sourceBundle(srcRoot, shared = null) { // `shared` ({PACKAGE, CAPABILITIES}) is passed by build.mjs itself, which cannot import itself while it is still loading
  let listed; try { listed = readdirSync(join(srcRoot, 'lib')).map((f) => `lib/${f}`); } catch { throw new Error('no payload embedded and this is not an LDL download (run the bundle, or the installer inside an unpacked LDL repository)'); }
  let PACKAGE, CAPABILITIES, METHODOLOGY, installedLinks; try { ({ PACKAGE, CAPABILITIES, METHODOLOGY, installedLinks } = shared ?? await import('./build.mjs')); } catch { throw new Error('no payload embedded and this is not an LDL download (run the bundle, or the installer inside an unpacked LDL repository)'); }
  const map = PACKAGE(listed); const files = {};
  for (const [src, dest] of Object.entries(map).sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let buf; try { buf = readFileSync(join(srcRoot, src)); } catch { throw new Error(`this folder is not a complete LDL download: ${src} is missing`); }
    files[dest] = (src.endsWith('.md') ? Buffer.from(installedLinks(buf.toString('utf8'), src, map), 'utf8') : buf).toString('base64'); // Issue #454: links of an installed copy resolve where it lands
  }
  const methodology = {};
  const mlisted = ['dist/methodology', 'dist/methodology-guide'].flatMap((d) => { try { return readdirSync(join(srcRoot, d)).map((f) => `${d}/${f}`); } catch { return []; } });
  for (const [src, name] of Object.entries(METHODOLOGY(mlisted)).sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0))) methodology[name] = readFileSync(join(srcRoot, src)).toString('base64');
  const digest = sha256(Buffer.from(JSON.stringify([Object.entries(files), Object.entries(methodology)]))).slice(0, 8);
  let top = null; try { top = realpathSync(tryGit(srcRoot, 'rev-parse', '--show-toplevel') || ''); } catch { /* none */ }
  const rev = top && top === realpathSync(srcRoot) ? tryGit(srcRoot, 'rev-parse', 'HEAD') : null; // a download extracted inside some other repository is not that repository's checkout
  const date = rev ? tryGit(srcRoot, 'log', '-1', '--format=%cI') : null;
  const newest = Math.max(...Object.keys(map).map((k) => statSync(join(srcRoot, k)).mtimeMs));
  const meta = { version: `ldl-source-${digest}`, status: 'experimental', sourceRevision: rev || `not-a-git-checkout-${digest}`, sourceDate: date || new Date(newest).toISOString(), capabilities: CAPABILITIES, sourceMode: true };
  return { meta, files, methodology };
}


// ---- Optional methodology (Issue #287, PR D): seed, export, reminders. Passive data; never in the manifest, never an LDL-managed file. ----
const methFiles = (bundle) => Object.fromEntries(Object.entries(bundle.methodology || {}).map(([n, b]) => [n, Buffer.from(b, 'base64')]));

// Repository-local (option 3): copy once into a top-level folder. An existing file is never overwritten, updated or removed, so the user's edits are never a conflict.
export function seedProblems({ bundle, root }) {
  const bad = []; const pp = pathProblem(root, METHODOLOGY_DIR); if (pp) return [{ dest: METHODOLOGY_DIR, why: pp }];
  try { if (existsSync(join(root, METHODOLOGY_DIR)) && !lstatSync(join(root, METHODOLOGY_DIR)).isDirectory()) return [{ dest: METHODOLOGY_DIR, why: 'exists and is not a folder' }]; } catch { /* absent */ }
  for (const name of Object.keys(bundle.methodology || {})) {
    const rel = `${METHODOLOGY_DIR}/${name}`; const q = pathProblem(root, rel);
    if (q) { bad.push({ dest: rel, why: q }); continue; }
    try { if (existsSync(join(root, rel)) && !lstatSync(join(root, rel)).isFile()) bad.push({ dest: rel, why: 'exists and is not a regular file' }); } catch { /* absent */ }
  }
  return bad;
}
export function seedMethodology({ bundle, root }) {
  const files = methFiles(bundle); const dir = join(root, METHODOLOGY_DIR); const written = []; const kept = [];
  const bad = seedProblems({ bundle, root }); if (bad.length) throw new Error(`${bad.map((x) => `${x.dest} (${x.why})`).join('; ')}; the methodology documents were not copied`);
  for (const [name, buf] of Object.entries(files)) {
    const f = join(dir, name);
    if (existsSync(f)) { kept.push(name); continue; }
    mkdirSync(dir, { recursive: true }); writeFileSync(f, buf); written.push(name);
  }
  return { dir: METHODOLOGY_DIR, written, kept };
}

// Is `dir` inside (or equal to) the repository, following symlinks? Compares real paths of the nearest existing ancestor; case-folded where file systems usually are.
export function insideRepo(dir, root) {
  const fold = (x) => (process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() : x);
  const real = (x) => { let cur = resolve(x); const rest = []; for (;;) { try { return join(realpathSync(cur), ...rest.reverse()); } catch { const up = dirname(cur); if (up === cur) return resolve(x); rest.push(basename(cur)); cur = up; } } };
  const d = fold(real(dir)); const r = fold(real(root)); const sep = process.platform === 'win32' ? '\\' : '/';
  return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep);
}

// Everything that can make an export fail, checked before anything is written (also before an install starts).
export function checkExportTarget({ bundle, dir, root }) {
  const files = methFiles(bundle); const target = resolve(dir);
  if (!Object.keys(files).length) throw new Error('this installer carries no methodology documents');
  if (root && insideRepo(target, root)) throw new Error(`${target} is inside the repository (or reaches into it through a link); choose a folder outside it. Nothing was written.`);
  let st; try { st = statSync(target); } catch { throw new Error(`${target} does not exist; create the folder first or choose another. Nothing was written.`); }
  if (!st.isDirectory()) throw new Error(`${target} is a file, not a folder. Nothing was written.`);
  try { accessSync(target, FS.W_OK); } catch { throw new Error(`${target} is not writable. Nothing was written.`); }
  for (const [name, buf] of Object.entries(files)) { const f = join(target, name); if (existsSync(f) && !(lstatSync(f).isFile() && readFileSync(f).equals(buf))) throw new Error(`${f} already exists with different content or is not a file; not overwritten. Nothing was written.`); }
  return { files, target };
}

// External environment (option 2): write the files to a folder the user named. Checks everything first so a failure leaves nothing half-written.
export function exportMethodology({ bundle, dir, root }) {
  const { files, target } = checkExportTarget({ bundle, dir, root });
  const written = [];
  try { for (const [name, buf] of Object.entries(files)) { const f = join(target, name); if (existsSync(f)) continue; writeFileSync(f, buf); written.push(f); } }
  catch (e) { for (const f of written) { try { unlinkSync(f); } catch { /* best effort */ } } throw new Error(`export failed (${e.code || 'error'}); files written in this run were removed`); }
  return { dir: target, names: Object.keys(files), written: written.length };
}

// The five reminders, in order, for options 2 and 3 only. Option 1 gets one line.
export function methodologyReminders({ choice, where }) {
  if (choice === 'repo' || choice === 'external') return [
    `Where the methodology documents are: ${where}.`,
    choice === 'external' ? 'Upload needed: yes, if you plan to use another AI environment. Copy the files from that folder into it (README.md in the folder explains which file goes where).' : 'Upload needed: only if you also want to use them in another AI environment; copy them from that folder.',
    'They need project-specific adaptation: they are starting points written for someone else, not instructions for your project.',
    'To start the adaptation, open your-first-bellman-backup.md in that folder and give its prompt, with the documents, to your AI environment. The complete genericized Project Instructions must be at or below 8,000 characters, spaces included, counting all headings, punctuation, Markdown and line breaks (including the final newline). Every future instruction, prompt or assignment that requires creating, modifying, adapting or updating them must explicitly repeat this maximum, in full, including a mixed assignment that does so among other work. No other work repeats it: reading, referencing or applying them, no-change, unrelated engineering or creative work, reviews, reports, handoffs that do not require changing them, and work that changes only companion files omit it. Companion documents have no such cap. Later, to check your adapted documents against current verified upstream, use reconcile-with-upstream.md in the same folder (a read-only exercise; you decide what to adopt).',
    'Installing LDL does not itself establish operational readiness or completion of the adaptation.',
  ];
  return ['Methodology documents were not added. You can add them later by running the installer again and choosing one of them.'];
}


async function chooseMethodology({ bundle, root, ask, out }) {
  if (!Object.keys(bundle.methodology || {}).length) return { choice: null };
  out(`\n${METHODOLOGY_BLOCK}`);
  for (;;) {
    const a = ((await ask('Choice [1]: ')) ?? null);
    if (a == null) return null;
    const c = a.trim().toLowerCase();
    if (c === 'q') return null;
    if (c === '' || c === '1') return { choice: 'none' };
    if (c === '3') return { choice: 'repo' };
    if (c === '2') {
      const def = join(dirname(root), `${basename(root)}-methodology`);
      for (;;) {
        const p = await ask(`Folder to copy the documents to (outside your repository) [${def}]: `);
        if (p == null) return null;
        const dir = p.trim() ? normalizeUserPath(p) : def;
        if (!dir) { out('No folder given.'); continue; }
        const rel = resolve(dir).startsWith(resolve(root) + (process.platform === 'win32' ? '\\' : '/')) || resolve(dir) === resolve(root);
        if (rel) { out('That folder is inside your repository. Choose a folder outside it, or go back and choose option 3.'); continue; }
        if (existsSync(dir)) { if (!statSync(dir).isDirectory()) { out(`${dir} is a file, not a folder.`); continue; } return { choice: 'external', dir: resolve(dir), create: false }; }
        const y = await ask(`${dir} does not exist. Create it? [y/N]: `);
        if (y == null) return null;
        if (/^y/i.test(y)) return { choice: 'external', dir: resolve(dir), create: true };
      }
    }
    out('Please type 1, 2, 3 or q.');
  }
}

// Guided flow. `ask` and `pressKey` are injected so the whole flow is testable; the real ones are in `terminal()`.
export async function start({ bundle, bundleDir, installerFile = null, ask, pressKey, out = console.log }) {
  out(AROOOOBOT); out(`\n${INTRO}\n`);
  await pressKey('Press any key to continue...');
  const root = await chooseTarget({ bundle, bundleDir, installerFile, ask, out });
  if (!root) { out('Cancelled. Nothing was written.'); return 1; }
  const config = await chooseConfig({ ask, out });
  const meth = await chooseMethodology({ bundle, root, ask, out });
  if (!meth) { out('Cancelled. Nothing was written.'); return 1; }
  if (meth.choice) config.methodology = meth.choice;
  if (meth.choice === 'external') {
    try { if (meth.create) { const parent = dirname(meth.dir); if (insideRepo(meth.dir, root)) throw new Error('inside the repository'); accessSync(parent, FS.W_OK); } else checkExportTarget({ bundle, dir: meth.dir, root }); }
    catch (e) { out(`The methodology folder cannot be used: ${e.message}. Nothing was written.`); return 1; }
  }

  const target = describeFolder(root, installerFile);
  const cap = []; const dry = install({ bundle, root, apply: false, config, methodology: meth.choice, out: (s) => cap.push(s) });
  if (dry !== 0) { out(`LDL cannot be installed: ${dryReason(cap.join(''))}. Nothing was written.`); return 1; }
  const plan = JSON.parse(cap.join(''));
  const count = (op) => plan.actions.filter((a) => a.op === op).length;
  out(`\nReady to install LDL into:\n${describeLines(target).join('\n')}\n  Will add ${count('add')} file(s), update ${count('update')}, leave ${count('unchanged')} unchanged; add an LDL pointer in AGENTS.md and one import line to CLAUDE.md. Nothing has been written yet.`);
  if (plan.prerequisites.installMissing.length) out(`  Missing installation requirements: ${plan.prerequisites.installMissing.join('; ')}`);
  const go = await ask('Install now? [y/N]: ');
  if (!/^y/i.test(go ?? '')) { out('Cancelled. Nothing was written.'); return 1; }
  const done = []; const code = install({ bundle, root, apply: true, config, methodology: meth.choice, out: (s) => done.push(s) });
  let applied; try { applied = JSON.parse(done.join('')); } catch { applied = null; }
  if (code !== 0 || applied?.result !== 'APPLIED') { out(`The install did not complete: ${dryReason(done.join(''))}. Result code ${code}.`); return code || 1; }
  let where = null; let exportError = null;
  if (meth.choice === 'external') { try { let made = false; if (meth.create) { mkdirSync(meth.dir, { recursive: true }); made = true; } let e; try { e = exportMethodology({ bundle, dir: meth.dir, root }); } catch (x) { if (made) { try { rmdirSync(meth.dir); } catch { /* not empty */ } } throw x; } where = `${e.dir} (${e.names.length} files)`; } catch (e) { exportError = e.message; } }
  if (meth.choice === 'repo') where = `${METHODOLOGY_DIR}/ inside ${root}`;
  const ver = []; const vcode = await verify({ root, route: 'session', out: (s) => ver.push(s) });
  const v = JSON.parse(ver.join(''));
  const after = describeFolder(root, installerFile); const upd = checkForUpdates({ root });
  const installed = applied.actions.filter((a) => a.op === 'add' || a.op === 'update').map((a) => a.dest);
  out(`\nLDL was installed into: ${root}\n${describeLines(after).join('\n')}`);
  out(`\nInstalled ${installed.length} file(s): ${installed.join(', ')}${applied.claude ? `\n${applied.claude}` : ''}`);
  out(`\nInstruction entry: AGENTS.md ${applied.agents.result}; points to the same LDL operating rules. Fresh-session discovery has not been observed.`);
  out(`\nSession-led readiness: instruction entry ${v.readiness.session.instructionsConfigured ? 'configured' : 'missing'}; missing prerequisites: ${v.readiness.session.missing.join('; ') || 'none detected'}. Authentication and operational execution are not verified. Automatic session-led duplicate protection is NOT delivered here. See .ldl/TUTORIAL.md.`);
  out('\nSession-led protection: automatic duplicate-PR protection is not delivered here. Follow the manual claim procedure in .ldl/TUTORIAL.md.');
  out(`\nChecks: verify reported ${v.result} (${v.filesChecked} files checked, loadable: ${v.loadable}, session instruction entry present: ${v.agentsPointer}).`);
  if (v.prerequisites.installMissing.length) out(`Missing installation requirements: ${v.prerequisites.installMissing.join('; ')}.`);
  out(`\n${upd.message}`);
  if (exportError) out(`\nThe methodology documents were NOT copied: ${exportError}\nLDL itself is installed. To copy them later: node <this installer file> methodology --export <folder>`);
  else if (meth.choice) out(`\nMethodology documents (optional):\n${methodologyReminders({ choice: meth.choice, where }).map((l, i) => `  ${i + 1}. ${l}`).join('\n')}`);
  out(vcode !== 0 ? '\nReadiness: NOT ready; verify did not pass (see above). Nothing was committed.' : v.integration.operational === 'YES' ? '\nOperational: YES (the install is on the default branch). No task has been run.' : `\nInstalled and loadable, but NOT OPERATIONAL YET: ${v.integration.detail}. Next: ${v.integration.next || 'run verify again'} Until it is merged, do not prepare or work any Issue.`);
  let own = null; try { if (installerFile) { const r = relative(realpathSync(root), realpathSync(installerFile)); if (r && !r.startsWith('..')) own = r.split(sep).join('/'); } } catch { /* not comparable */ }
  if (own) out(`\nThe installer file itself (${own}) is inside this repository. It is not part of the install and LDL never stages or commits it: keep it or delete it, but do not commit it.`);
  out(`\nNothing was committed or pushed. Next, review and commit:\n  git -C "${root}" status --short\nThen give your coding agent this prompt:\n  "Review the uncommitted changes LDL's installer just made, confirm they are only LDL's files and the pointer/import additions in agent instruction files, stage them by exact name and show me the staged diff. Do not commit or push until I say so."\nCheck again at any time, from any folder:\n  node "${join(root, '.ldl/ldl.mjs')}" verify --route session --dest "${root}"`);
  return exportError ? 1 : vcode;
}


// Scripted install with the optional methodology (`--methodology none|external|repo [--methodology-dir DIR]`). Without the flag nothing about methodology changes.
function installCli(bundle, root, flags) {
  if (('methodology' in flags && flags.methodology === undefined) || ('methodology-dir' in flags && flags['methodology-dir'] === undefined)) throw new Error('--methodology and --methodology-dir each need a value; nothing was written');
  const choice = flags.methodology;
  if (choice !== undefined && !METHODOLOGY_CHOICES.includes(choice)) throw new Error(`--methodology must be one of ${METHODOLOGY_CHOICES.join(', ')}`);
  if (flags['methodology-dir'] && choice !== 'external') throw new Error('--methodology-dir is only used with --methodology external; nothing was written');
  if (choice === 'external') {
    if (!flags['methodology-dir']) throw new Error('--methodology external needs --methodology-dir <existing folder outside the repository>; nothing was written');
    checkExportTarget({ bundle, dir: normalizeUserPath(flags['methodology-dir']) || flags['methodology-dir'], root }); // before anything is installed, dry run included
  }
  let config;
  if (choice) { const c = readConfig(root); config = { schema: 1, updateCheck: c.state === 'ok' ? c.updateCheck : 'off', ...(c.state === 'ok' && c.updateSource ? { updateSource: c.updateSource } : {}), methodology: choice }; }
  const code = install({ bundle, root, apply: !!flags.apply, retireLegacy: !!flags['retire-legacy'], config, methodology: choice });
  const dir = choice === 'external' ? (normalizeUserPath(flags['methodology-dir']) || flags['methodology-dir']) : null;
  if (flags.apply && !code && choice === 'external') exportMethodology({ bundle, dir, root });
  if (flags.apply && !code && choice) console.error(methodologyReminders({ choice, where: choice === 'repo' ? `${METHODOLOGY_DIR}/ inside ${root}` : choice === 'external' ? resolve(dir) : null }).map((l, i) => `${i + 1}. ${l}`).join('\n'));
  return code;
}

// The real terminal: one key press for the introduction (Enter where raw key input is unavailable), then line questions. Ends with null at end of input.
export function terminal() {
  let rl = null; let pending = null; let closed = false;
  const open = () => { if (rl) return; rl = createInterface({ input: process.stdin, output: process.stdout }); rl.on('close', () => { closed = true; if (pending) { const p = pending; pending = null; p(null); } }); };
  return {
    pressKey: (prompt) => new Promise((res) => {
      process.stdout.write(prompt);
      const i = process.stdin;
      if (i.isTTY && typeof i.setRawMode === 'function') { i.setRawMode(true); i.resume(); i.once('data', (d) => { i.setRawMode(false); i.pause(); process.stdout.write('\n'); if (d[0] === 3) process.exit(130); res(); }); }
      else { open(); rl.question(' (press Enter) ', () => res()); }
    }),
    ask: (q) => new Promise((res) => { open(); if (closed) return res(null); pending = res; rl.question(q, (a) => { pending = null; res(a); }); }),
    close: () => { if (rl) rl.close(); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { cmd, flags } = parseArgs(process.argv.slice(2)); const root = resolve(flags.dest || '.');
  // The single-file installer (INSTALL/Install-LDL.bat) runs this code from a temporary copy and names its own file here, so "where the installer is" is the file the user opened.
  const ownFile = process.env.LDL_INSTALLER_FILE ? resolve(process.env.LDL_INSTALLER_FILE) : null;
  const ownDir = ownFile ? dirname(ownFile) : dirname(fileURLToPath(import.meta.url));
  try {
    if ('route' in flags && flags.route === undefined) throw new Error('--route needs session or driver');
    const B = BUNDLE ?? (['inspect', 'install', 'start', 'methodology'].includes(cmd) ? await sourceBundle(resolve(dirname(fileURLToPath(import.meta.url)), '..')) : null);
    if (cmd === 'inspect') { console.log(JSON.stringify({ ...B.meta, files: Object.keys(B.files) }, null, 1)); }
    else if (cmd === 'methodology') {
      if (!flags.export) throw new Error('usage: node <this file> methodology --export <folder>');
      const e = exportMethodology({ bundle: B, dir: flags.export }); console.log(`Wrote ${e.names.length} methodology files to ${e.dir} (${e.written} new). Open README.md there first.`);
    }
    else if (cmd === 'install') { process.exitCode = installCli(B, root, flags); if (flags.apply && !process.exitCode) { const u = checkForUpdates({ root }); if (u.setting === 'on') console.error(u.message); } }
    else if (cmd === 'unregister-hooks') {
      const rec = JSON.parse(readIf(root, MANIFEST)?.toString('utf8') ?? 'null');
      const removed = []; let changed = false;
      for (const [file, key, kept] of [[SETTINGS, 'settingsHooks', null], [CODEX_HOOKS, 'codexHooks', { file: CODEX_HOOKS, entries: [] }]]) {
        const text = readIf(root, file)?.toString('utf8');
        const r = rec?.[key]?.entries?.length && text ? removeRecordedHooks(text, rec[key].entries, file) : { removed: [], changed: false };
        if (r.problem) throw new Error(r.problem);
        removed.push(...r.removed.map((e) => (file === SETTINGS ? e : `codex:${e}`)));
        // The emptied Codex record stays, so that the updater's catch-up for this same release does not add back what the owner removed. A later release registers again.
        if (r.changed) { changed = true; if (flags.apply) { writeFileSync(join(root, file), r.text); rec[key] = kept; } }
      }
      if (changed && flags.apply) writeFileSync(join(root, MANIFEST), JSON.stringify(rec, null, 2) + '\n');
      console.log(JSON.stringify({ result: changed ? (flags.apply ? 'REMOVED' : 'DRY_RUN') : 'NOTHING_TO_REMOVE', removed, note: 'Only entries LDL recorded as its own are removed.' }, null, 1));
    }
    else if (cmd === 'register-codex-hooks') { const r = registerCodexHooks({ root, apply: !!flags.apply }); console.log(JSON.stringify(r, null, 1)); process.exitCode = /^NOT/.test(r.result) ? 1 : 0; }
    else if (cmd === 'verify') process.exitCode = await verify({ root, route: flags.route ?? 'driver' });
    else if (cmd === 'start') {
      if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('`start` is interactive and needs a terminal; nothing was written. For scripted use: node <this file> install --dest DIR [--apply], then node .ldl/ldl.mjs verify --dest DIR (see `help`).'); process.exitCode = 2; }
      else { const t = terminal(); try { process.exitCode = await start({ bundle: B, bundleDir: ownDir, installerFile: ownFile, ask: t.ask, pressKey: t.pressKey }); } finally { t.close(); } }
    }
    else if (cmd === 'help' || cmd === undefined || flags.help) { console.log((BUNDLE ? '' : 'You are running the installer from the LDL repository download: double-click INSTALL/Install-LDL.bat (sh INSTALL/Install-LDL.bat elsewhere), or run node dist/installer.mjs start. Nothing needs to be built or checked first. The rest of this text describes the single-file form of the installer.\n\n') + GUIDE(BUNDLE?.meta)); }
    else { console.error('usage: node <this file> help | start | inspect | install [--dest DIR] [--apply] [--retire-legacy] [--methodology none|external|repo [--methodology-dir DIR]] | methodology --export DIR | verify [--dest DIR] | unregister-hooks [--dest DIR] [--apply] | register-codex-hooks [--dest DIR] [--apply]'); process.exitCode = 2; }
  } catch (e) { console.error(`[ldl-install] ${e.message}`); process.exitCode = 1; }
}
