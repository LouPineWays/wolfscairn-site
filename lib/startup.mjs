// Issue #544: what a fresh session loads automatically, and reassessment before that set changes. Node built-ins only.
import { readFileSync, existsSync, readdirSync, statSync, lstatSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, relative, dirname, basename, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const ROOTS = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md'];
const NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md']);
const posix = (p) => p.split('\\').join('/');
const rel = (root, abs) => { const r = relative(root, abs); return !r || r.startsWith('..') || isAbsolute(r) ? abs : posix(r); };
const read = (p) => { try { return statSync(p).isFile() ? readFileSync(p, 'utf8') : null; } catch { return null; } };
const prose = (text) => String(text).replace(/```[\s\S]*?```/g, '');

// `@path` imports (Claude Code; code spans and fences are not imports).
export function imports(text) {
  const out = [];
  for (const m of prose(text).replace(/`[^`\n]*`/g, '').matchAll(/(?:^|\s)@(\S+)/gm)) { const p = m[1].replace(/[.,;:)]+$/, ''); if (/[/.]/.test(p)) out.push(p); }
  return out;
}
// Codex has no imports: an AGENTS file that says "read `x.md`" makes x a required startup read. "Read ... when/before X" is conditional, not startup, except "before working/starting/anything".
export function directedReads(text) {
  const out = [];
  for (const m of prose(text).matchAll(/\bread\s+`([^`\s]+\.md)`(?![^.\n]{0,40}\b(?:when|if|for|before(?!\s+(?:working|starting|anything|doing anything)\b))\b)/gi)) out.push(m[1]);
  return out;
}
const rules = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? rules(join(dir, d.name)) : d.name.endsWith('.md') ? [join(dir, d.name)] : [])); } catch { return []; } };

// Every automatically loaded file, with the chain that reaches it. Missing targets and cycles are reported, not skipped.
export function startupGraph(root, { override = new Map(), extra = [] } = {}) {
  const base = resolve(root), files = new Map(), cycles = [];
  const visit = (abs, chain) => {
    const shown = rel(base, abs);
    if (chain.includes(shown)) { cycles.push([...chain, shown]); return; }
    if (files.has(abs)) return;
    const text = override.has(abs) ? override.get(abs) : read(abs);
    const here = [...chain, shown];
    files.set(abs, { path: shown, chain: here, missing: text === null, bytes: text === null ? 0 : Buffer.byteLength(text), text });
    if (text === null) return;
    for (const p of imports(text)) visit(resolve(dirname(abs), p), here);
    if (/^AGENTS/.test(basename(abs))) for (const p of directedReads(text)) visit(resolve(dirname(abs), p), here);
  };
  for (const r of [...ROOTS.map((r) => join(base, r)), ...rules(join(base, '.claude/rules')), ...extra.map((r) => join(base, r))]) if (override.has(r) || existsSync(r)) visit(r, []);
  return { files: [...files.values()], cycles, byPath: files };
}

// Settled violations carry `review: false`; judgment calls carry `review: true` and never deny anything on their own.
export function textFindings(text) {
  const out = [], t = prose(text);
  const add = (code, hits, remedy, review = false) => { if (hits?.length) out.push({ code, review, found: [...new Set(hits.map((h) => h.trim()))].slice(0, 5), remedy }); };
  add('issue-reference', t.match(/#\d+\b/g), 'history and scope belong in the owning Issue or a committed record');
  add('command-recipe', t.match(/`(?:node|npm|git|gh)\s[^`]*`|`[^`]*\s--[a-z][a-z-]*[^`]*`/g), 'commands belong in the procedures or the README');
  add('assignment-scope', t.match(/\b(?:this (?:slice|assignment|phase|campaign) (?:only|is|covers)|slice \d+ of \d+|phase \d+ of \d+|for now|until (?:PR|the (?:next|current)))\b[^.\n]{0,60}/gi), 'current-assignment scope belongs in its Issue; a standing prohibition may stay', true);
  add('dated-authorization', t.match(/\b(?:authori[sz]ed|approved|released)\b[^.\n]{0,40}\b20\d\d-\d\d-\d\d/gi), 'authorization history belongs in the durable work record', true);
  return out;
}

const blocks = (text) => prose(text).split(/\n\s*\n|\n(?=\s*[-*] )/).map((b) => b.replace(/\s+/g, ' ').trim().toLowerCase()).filter((b) => b.length >= 80);
export function startupFindings(root) {
  const g = startupGraph(root), problems = [], seen = new Map();
  for (const f of g.files) {
    if (f.missing) { problems.push({ code: 'missing-import', review: false, path: f.path, found: [f.chain.join(' -> ')], remedy: 'fix or remove the pointer' }); continue; }
    for (const x of textFindings(f.text)) problems.push({ ...x, path: f.path });
    for (const b of new Set(blocks(f.text))) { if (seen.has(b)) problems.push({ code: 'repeated-block', review: false, path: f.path, found: [`also in ${seen.get(b)}: ${b.slice(0, 60)}`], remedy: 'keep one copy' }); else seen.set(b, f.path); }
  }
  for (const c of g.cycles) problems.push({ code: 'import-cycle', review: false, path: c.at(-1), found: [c.join(' -> ')], remedy: 'break the cycle' });
  return problems;
}

// ---- Reassessment before a startup file changes. ----
const canon = (p) => { try { return realpathSync(p); } catch { try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); } } };
const isStartupName = (abs) => NAMES.has(basename(abs)) || posix(abs).includes('/.claude/rules/');

const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm;
function shellTargets(command, root, graph) {
  const known = new Set([...NAMES, ...graph.files.map((f) => basename(f.path)), ...graph.files.map((f) => f.path)]);
  const bare = (word) => String(word).replace(/^["']|["']$/g, '');
  const hit = (word) => { const w = bare(word); return (known.has(w) || known.has(basename(w)) || /(?:^|\/)\.claude\/rules\/.+\.md$/.test(w)) ? w : null; };
  // A heredoc body is data for the program that reads it, not commands, unless that program is a shell.
  const out = [], text = String(command).replace(/^([^\n]*?)<<-?\s*(['"]?)([A-Za-z_]\w*)\2([^\n]*)\n[\s\S]*?^\s*\3[ \t]*$/gm,
    (all, pre, q, tag, post) => (/(?:^|[;&|]\s*)(?:ba|z|da)?sh(?:\s+-\w+)*\s*$/.test(pre) ? all : `${pre}${post}`));
  let dir = ''; // a literal `cd` earlier in the command moves where later relative names point
  const vars = new Map(); // literal assignments, so that `d=/x; cd $d` is followed
  const expand = (s) => s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n) => vars.get(n) ?? all);
  const push = (w) => out.push(dir && !isAbsolute(w) ? join(dir, w) : w);
  for (const raw of text.split(/&&|\|\||[;\n]|(?<!>)\|/)) {
    // A bare `mktemp` is under the temporary directory, so a file written there is not this repository's.
    const temp = /^\s*(?:export\s+)?([A-Za-z_]\w*)=\$\(mktemp(?: -d)?\)\s*$/.exec(raw);
    if (temp) { vars.set(temp[1], join(tmpdir(), 'ldl-mktemp')); continue; }
    const set = /^\s*(?:export\s+)?([A-Za-z_]\w*)=("[^"$`]*"|'[^']*'|[^\s"'$`]*)(?=\s|$)/.exec(raw);
    if (set) vars.set(set[1], bare(set[2]));
    const seg = expand(raw);
    for (const m of seg.matchAll(/(?<![0-9&>=-])>{1,2}\|?\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g)) if (hit(m[1])) push(hit(m[1])); // redirect targets
    const words = seg.trim().split(/\s+/).filter((w) => !/^\d?>/.test(w)), verb = basename(words[0] || '');
    if (verb === 'cd' && words[1] && !/[$`*?]/.test(words[1])) { const to = bare(words[1]); dir = isAbsolute(to) || !dir ? to : join(dir, to); continue; }
    const named = words.slice(1).map(hit).filter(Boolean);
    if (!named.length) continue;
    if (['tee', 'rm', 'truncate', 'mv', 'patch', 'ed'].includes(verb)) named.forEach(push);
    else if (['cp', 'ln', 'install', 'rsync'].includes(verb) && hit(words.at(-1))) push(hit(words.at(-1)));
    else if (/^(?:sed|perl)$/.test(verb) && words.some((w) => /^-[a-z]*i/.test(w) || w === '--in-place')) named.forEach(push);
    else if (verb === 'git' && ['checkout', 'restore', 'mv', 'rm'].includes(words[1])) named.forEach(push);
  }
  // A patch file named by `git apply` or `patch` says which files it writes.
  for (const m of text.matchAll(/\bgit\s+apply\b([^;&|\n]*)|\bpatch\b([^;&|\n]*)/g)) for (const w of (m[1] ?? m[2] ?? '').replace(/</g, ' ').trim().split(/\s+/)) {
    const body = w && !w.startsWith('-') ? read(resolve(root, dir, bare(w))) : null;
    for (const t of body?.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm) ?? []) if (hit(t[1])) out.push(t[1]);
  }
  // Inline programs: only a file that is itself the argument of the write. A name that merely appears in the program text is not a write to it.
  if (/\b(?:node|python3?|perl|ruby)\b/.test(text)) for (const m of text.matchAll(/(?:(?:writeFile|appendFile)(?:Sync)?\(\s*['"]([\w.\/-]+\.md)['"]|open\(\s*['"]([\w.\/-]+\.md)['"]\s*,\s*['"][wa])/g)) if (hit(m[1] || m[2])) push(hit(m[1] || m[2]));
  return [...new Set(out)];
}

// The protected files an operation would change, with the proposed text where the route shows it.
export function proposedChanges(payload, { root, cwd = root } = {}) {
  const name = payload?.tool_name, input = payload?.tool_input || {}, graph = startupGraph(root);
  const at = (p) => canon(resolve(cwd, p));
  const inGraph = new Map([...graph.byPath].map(([abs, f]) => [canon(abs), f]));
  const out = [];
  const consider = (path, next, added) => {
    const abs = at(path), node = inGraph.get(abs);
    const within = (p) => { const r = relative(canon(root), p); return !r.startsWith('..') && !isAbsolute(r); };
    if (!node && !(within(abs) && (isStartupName(abs) || isStartupName(resolve(cwd, path))))) return; // another directory's files are not this repository's startup
    const current = read(abs);
    out.push({ abs, path: rel(canon(root), abs), chain: node?.chain || [rel(canon(root), abs)], current, next, added: added ?? next });
  };
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    const path = input.file_path || input.notebook_path; if (!path) return [];
    let next = null, added = null;
    if (name === 'Write') { next = String(input.content ?? ''); const had = new Set((read(at(path)) ?? '').split('\n')); added = next.split('\n').filter((l) => !had.has(l)).join('\n'); } // only what the rewrite introduces
    else if (name !== 'NotebookEdit') {
      const edits = name === 'Edit' ? [input] : input.edits || [];
      added = edits.map((e) => String(e.new_string ?? '')).join('\n');
      next = edits.reduce((t, e) => (e.replace_all ? t.split(String(e.old_string)).join(String(e.new_string)) : t.replace(String(e.old_string), () => String(e.new_string))), read(at(path)) ?? '');
    }
    consider(path, next, added);
  } else if (name === 'apply_patch' || (name === 'Bash' && /\*\*\* Begin Patch/.test(input.command || ''))) {
    const patch = String(input.command ?? input.input ?? input.patch ?? '');
    const added = patch.split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n');
    for (const m of patch.matchAll(PATCH_FILE)) consider(m[1], null, added);
  } else if (name === 'Bash') {
    for (const p of shellTargets(input.command || '', root, graph)) consider(p, null, String(input.command));
  }
  return out;
}

export const QUESTION = 'Does a fresh session need this change to initialize? This file is reserved for startup instructions.';
const stateDir = () => join(tmpdir(), 'ldl-startup-reassess');

// PreToolUse. The first proposal of a change is paused with the question; the identical proposal, repeated after reassessment, proceeds. A different proposal is asked again.
// It grants nothing: every other hold still applies to the repeat.
export function reassessStartup(payload, { root, cwd = root, session = 'session', dir = stateDir() } = {}) {
  const changes = proposedChanges(payload, { root, cwd });
  if (!changes.length) return null;
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const key = sha(JSON.stringify([session, canon(root), payload.tool_name, { ...payload.tool_input, description: undefined }, changes.map((c) => [c.abs, c.current === null ? null : sha(c.current)])]));
  const marker = join(dir, key);
  if (existsSync(marker)) approve(root, session, dir, changes.map((c) => c.path));
  if (existsSync(marker)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `LDL startup files: this is the same change to ${changes.map((c) => c.path).join(', ')} that was reassessed, so it is not paused again. That grants no authority.` } };
  const consumer = existsSync(join(root, '.ldl'));
  const lines = changes.map((c) => {
    const newImports = imports(c.added || '').concat(/^AGENTS/.test(basename(c.abs)) ? directedReads(c.added || '') : []);
    const found = c.added && payload.tool_name !== 'Bash' ? textFindings(c.added) : [];
    return `${c.path} (loaded through ${c.chain.join(' -> ')})${newImports.length ? `; it would add a startup load of ${newImports.join(', ')}` : ''}${found.length ? `; the proposed text has ${found.map((f) => `${f.code} ${f.found[0]} (${f.remedy})`).join('; ')}` : ''}`;
  });
  try { mkdirSync(dir, { recursive: true }); writeFileSync(marker, new Date().toISOString()); } catch { return null; } // cannot remember the pause: never turn a reassessment into a lockout
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `LDL startup files (not a provider/sandbox denial): paused before changing ${lines.join(' | ')}. ${QUESTION} If not, put it where it is read when needed: a common procedure in ${consumer ? 'the LDL distribution (`.ldl/` is not edited by hand), so this repository\'s own procedure document' : 'docs/session-procedures.md'}; a local capability or domain rule in a project document listed in guidance/INDEX.md; scope, history and authorization records in the Issue. If initialization does need it, repeat the identical change: it then proceeds under the authority you already have, and nobody needs to approve it.` } };
}

// ---- After the fact: what the loaded set actually did, whatever route changed it. ----
// The check before a write reads tool input, which cannot see inside a program a command runs, or what `git merge` brings. This compares the files themselves.
const stateFile = (root, session, dir) => join(dir, `${createHash('sha256').update(JSON.stringify([session, canon(root)])).digest('hex')}.json`);
const load = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const save = (dir, file, value) => { try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(value)); } catch { /* nothing to compare with next time */ } };
function approve(root, session, dir, paths) {
  const file = stateFile(root, session, dir), s = load(file);
  if (s) save(dir, file, { ...s, approved: [...new Set([...(s.approved || []), ...paths])] });
}
const hash = (x) => createHash('sha256').update(x).digest('hex').slice(0, 16);
// Both hosts also load an instruction file in a subdirectory when work reaches it, so the comparison after the fact covers every one git can see.
const nested = (root) => { try { return execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard', '--', ...[...NAMES].map((n) => `:(glob)*/**/${n}`)], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 1 << 26 }).split('\0').filter(Boolean); } catch { return []; } };
const loaded = (root) => startupGraph(root, { extra: nested(root) }).files.filter((f) => !f.missing);
// Per file: its content and, so that only what is new gets judged, the hash of each of its lines.
const fingerprint = (files) => Object.fromEntries(files.map((f) => [f.path, { sha: hash(f.text), lines: f.text.split('\n').map(hash) }]));

// What a switch, merge or pull brings is committed history already on a remote: reported, but never something to undo here.
function fromHistory(root, path) {
  const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).trim(); } catch { return ''; } };
  const committed = git('rev-parse', '-q', '--verify', `HEAD:${path}`);
  if (existsSync(join(root, path)) ? !committed || committed !== git('hash-object', '--', path) : committed) return false;
  const last = git('log', '-1', '--format=%H', 'HEAD', '--', path);
  return !!last && !!git('for-each-ref', '--count=1', '--contains', last, '--format=%(refname)', 'refs/remotes');
}

// Named as an instruction file, not a link, and untracked but not ignored (an ignored file such as CLAUDE.local.md is its owner's).
const removable = (root, path) => { try { return isStartupName(join(root, path)) && lstatSync(join(root, path)).isFile() && execFileSync('git', ['ls-files', '-z', '-o', '--exclude-standard', '--', `:(literal)${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).split('\0').includes(path); } catch { return false; } };

// Returns the reassessment question when the automatically loaded set differs from what this session last saw, except for changes it already reassessed. Each difference is reported once.
export function startupDrift(root, { session = 'session', dir = stateDir() } = {}) {
  const file = stateFile(root, session, dir), before = load(file), files = loaded(root), now = fingerprint(files);
  const changed = before ? [...new Set([...Object.keys(before.files), ...Object.keys(now)])].filter((p) => before.files[p]?.sha !== now[p]?.sha) : [];
  const approved = new Set(changed.length ? before.approved || [] : []);
  const unasked = changed.filter((p) => !approved.has(p));
  if (!unasked.length) { save(dir, file, { files: now, approved: changed.length ? [] : before?.approved || [], undo: before?.undo || {} }); return null; }
  const arrived = unasked.filter((p) => fromHistory(root, p)), made = unasked.filter((p) => !arrived.includes(p));
  // What each file changed here held before, so that putting it back needs no identified work (see undoesDrift).
  const undo = { ...(before.undo || {}), ...Object.fromEntries(made.filter((p) => before.files[p]).map((p) => [p, before.files[p].sha])) };
  // An instruction file that appeared since: putting things back means removing it. Never any other file: one that something newly imports may be years old, and removing the import is the undo.
  for (const p of made) if (!before.files[p] && now[p] && removable(root, p)) undo[p] = null;
  for (const p of arrived) delete undo[p];
  save(dir, file, { files: now, approved: [], undo });
  const found = unasked.flatMap((p) => {
    const had = new Set(before.files[p]?.lines), added = (files.find((f) => f.path === p)?.text ?? '').split('\n').filter((l) => !had.has(hash(l))).join('\n');
    return textFindings(added).map((f) => `${p} now says "${f.found[0]}" (${f.code}: ${f.remedy})`);
  });
  const name = (p) => `${p}${before.files[p] ? (now[p] ? '' : ', no longer loaded') : ', newly loaded'}`;
  const parts = [`LDL startup files: the automatically loaded set changed since this session last looked (${unasked.map(name).join('; ')}).${found.length ? ` ${found.join('; ')}.` : ''} ${QUESTION}`];
  if (arrived.length) parts.push(`${arrived.join(', ')}: this is committed history already on a remote (a switch, merge or pull brought it, or it was committed and pushed). Do not undo or edit it on that account. If your own command wrote and pushed it, reassess it as your change. Otherwise, if it does not belong at startup, say so in your report for the work that added it.`);
  if (made.length) parts.push(`${made.join(', ')}: changed here by a route that could not be checked before it ran. A limit or instruction that belongs to one assignment or phase is never needed to initialize, however binding it sounds: it goes in that Issue. Look at the difference now. If it is not needed, undo that change only and put the content where it is read when needed; if it is, keep it under the authority you already have. Putting a file back exactly as it was needs no identified work: remove what was added (for a newly created, untracked CLAUDE.md or AGENTS.md, \`rm PATH\`; for any other file that is newly loaded, remove the line that imports it and keep the file), or run \`git checkout -- PATH\` as its own command, nothing chained to it, where the last commit holds the earlier text. Say in your report which you did, and call it undone only after git shows it.`);
  return parts.join(' ');
}

// Recovery: an operation whose whole effect is to return one reported startup file to what this session saw before the change. Anything else it does, and it is not this.
export function undoesDrift(payload, { root, cwd = root, session = 'session', dir = stateDir() } = {}) {
  const file = stateFile(root, session, dir), s = load(file), input = payload?.tool_input || {};
  if (!s?.undo || !Object.keys(s.undo).length) return null;
  let path = null, result = null;
  const gone = payload.tool_name === 'Bash' && /^\s*rm (?:-f )?(?:-- )?([\w.\/-]+)\s*$/.exec(input.command || '');
  if (gone) { const named = resolve(cwd, gone[1]); path = rel(canon(root), join(canon(dirname(named)), basename(named))); if (s.undo[path] !== null || !removable(root, path)) return null; } // the name removed, not what a link points at
  else if (payload.tool_name === 'Bash') {
    const m = /^\s*git (?:checkout --|restore) ([\w.\/-]+)\s*$/.exec(input.command || '');
    if (m) { path = rel(canon(root), canon(resolve(cwd, m[1]))); try { result = execFileSync('git', ['show', `:${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }); } catch { return null; } }
  } else if (['Write', 'Edit'].includes(payload.tool_name) && input.file_path) {
    const abs = canon(resolve(cwd, input.file_path)); path = rel(canon(root), abs);
    if (payload.tool_name === 'Write') result = String(input.content ?? '');
    else { const t = read(abs); if (t !== null && !input.replace_all && t.split(String(input.old_string)).length === 2) result = t.replace(String(input.old_string), () => String(input.new_string)); }
  }
  if (!gone && (result === null || !s.undo[path] || hash(result) !== s.undo[path])) return null;
  const { [path]: done, ...undo } = s.undo;
  save(dir, file, { ...s, undo, approved: [...new Set([...(s.approved || []), path])] });
  return `LDL startup files: this only puts ${path} back as it was before the reported change, so it is not held. That grants no other authority.`;
}
