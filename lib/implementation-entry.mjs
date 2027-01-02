// Issue #339. Bounded session entry, not a general shell sandbox or an authorization issuer.
// Current authority is read on EVERY protected operation. Saved assignment hints never grant permission.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, realpathSync, existsSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { parsePlan, cpState, parseChain, planHeadingCount, PLAN_HEADING_REASON, planState, C2_STANDING, mergeRecords } from './checkpoint.mjs';
import { parentAuthority } from './parent-map.mjs';
import { claimRefs, prsFor, decideClaim, createdPrTarget, multiAllowance, branchIntegrated } from './claim.mjs';
import { redactSecrets } from './redact.mjs';
import { ghPages } from './gh-pages.mjs';
import { ownerRefs, foreignOwners } from './reference.mjs';

export const ENTRY_TIMEOUT = 20000; // same bound as installer live-read/probe subprocesses; no retries
// Issue #381 (subtractive redesign): Agent/Task are not classified. A subagent's own Bash and edits pass this same guard; dispatching one is not itself a mutation.
export const ENTRY_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'mcp__github__create_pull_request'];
const safeTools = new Set(['Read', 'Glob', 'Grep']);
// This is deliberately a small grammar. Unknown/compound shell is protected, never assumed read-only.
// Issue #342: shell metacharacters are refused only where the shell would act on them. Inside single quotes everything is literal;
// inside double quotes only `$`, backtick and backslash stay active, so those (and any newline) are refused there. Unquoted
// metacharacters, adjacent-quote concatenation and interior newlines are refused as before. Only trailing whitespace (such as the
// LF a host appends) is ignored. This is still a tokenizer for one literal command, not a shell parser.
export function words(command) {
  const s = String(command).replace(/\s+$/, ''), out = []; let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { if (s[i] === '\n' || s[i] === '\r') return null; i++; continue; }
    let m;
    if (s[i] === '"') m = /^"((?:[^"$`\\\n\r]|\$\?|\\[^$`"\\\n\r])*)"(?=\s|$)/.exec(s.slice(i)); // `$?` (an exit status) is the one expansion allowed; a backslash before an ordinary character (`\|`, `\.`) stays literal in a shell's double quotes, so a grep pattern can carry it (Issue #443)
    else if (s[i] === "'") m = /^'([^'\n\r]*)'(?=\s|$)/.exec(s.slice(i));
    else m = /^([^\s"';&|<>`$()\\]+)(?=\s|$)/.exec(s.slice(i));
    if (!m) return null;
    out.push(m[1]); i += m[0].length;
  }
  return out;
}
// `ctx.root()` lazily yields the realpath of this checkout (throws when unknown); it is called only for forms that need it, so
// ordinary safe reads still gather no local context. `ctx.cwd` is the directory commands run from.
const sameDir = (ctx, dir) => { try { return realpathSync(resolve(ctx.cwd || process.cwd(), dir)) === realpathSync(ctx.root()); } catch { return false; } };
const isReboot = (sub, ctx) => /^(?:\.\/)?reboot\.mjs$/.test(sub || '') || (isAbsolute(sub || '') && (() => { try { return realpathSync(sub) === realpathSync(join(ctx.root(), 'reboot.mjs')); } catch { return false; } })());
const CD = /^\s*cd\s+(?:"([^"$`\\\n\r]*)"|'([^'\n\r]*)'|([^\s"';&|<>`$()\\]+))\s*(&&|;)\s*(\S[\s\S]*)$/;
// Issue #387 (real-agent evidence, 2026-11-27): ordinary inspection is written as a sequence (`ls && cat README.md | tail -n 5`, `grep -n x f | head`). It is read-only exactly when
// every segment is itself a read and nothing redirects, substitutes or backgrounds: split only at unquoted `&&`, `||`, `;` and `|` (quote rules as in `words`), allow `2>&1` and
// `2>/dev/null`, and refuse everything else, so any single non-read segment keeps the whole command protected. Returns the segments, or null.
export function readSegments(command) {
  const s = String(command).replace(/\s+$/, ''), segs = []; let cur = '', i = 0, quote = null;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\' && s[i + 1] !== undefined && !/[$`"\\\n\r]/.test(s[i + 1])) { cur += ch + s[i + 1]; i += 2; continue; } // literal backslash pair (Issue #443)
      else if (/[\n\r]/.test(ch) || (quote === '"' && /[$`\\]/.test(ch) && !(ch === '$' && s[i + 1] === '?'))) return null;
      cur += ch; i++; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; i++; continue; }
    const rest = s.slice(i);
    let m = /^2>&1(?=\s|$|[;&|])/.exec(rest) || /^2>\/dev\/null(?=\s|$|[;&|])/.exec(rest);
    if (m && (cur === '' || /\s$/.test(cur))) { i += m[0].length; continue; }
    m = /^(?:&&|\|\||;|\|)/.exec(rest);
    if (m) { segs.push(cur); cur = ''; i += m[0].length; continue; }
    if (/[\n\r&<>`$()\\]/.test(ch)) return null;
    cur += ch; i++;
  }
  if (quote) return null;
  segs.push(cur);
  return segs.map((x) => x.trim()).every(Boolean) ? segs.map((x) => x.trim()) : null;
}
// Issue #381: GitHub REST reads. `gh api` sends a GET unless a body field (-f/-F/--input) is present without an explicit `-X GET`, so a read is exactly: one REST path under this
// repository family or the search/user/rate-limit endpoints (a query string allowed), optional `--paginate`/`-i`, `--jq|-q <expr>` (evaluated by gh's own jq: no side
// effects), `-H Accept...`, and, only under an explicit GET, query fields `-f|-F k=v` (never `@file`). No `--input`, no other method, no GraphQL, no hostname override.
const REST_READ = /^(?:repos\/[\w.-]+\/[\w.-]+(?:\/[\w.%-]+)*|search\/(?:issues|code|repositories|commits|users)|user|rate_limit)(?:\?[\w.%=&:+,<>\/\[\]-]*)?$/;
export function ghApiRead(args) {
  if (['-X', '--method'].includes(args[0]) && args[1] === 'GET') args = [args[2], args[0], 'GET', ...args.slice(3)]; // `gh api -X GET <path> ...`
  const path = args[0];
  if (!path || path.startsWith('-') || !REST_READ.test(path) || /\.\./.test(path) || /\/merge(?:\?|$)/.test(path)) return false;
  let explicitGet = false, fields = false;
  const rest = args.slice(1);
  for (let k = 0; k < rest.length; k++) {
    const x = rest[k];
    if (['--paginate', '-i', '--include', '--silent'].includes(x)) continue;
    if (['--jq', '-q', '--cache'].includes(x) && rest[k + 1] !== undefined) { k++; continue; }
    if (['-X', '--method'].includes(x) && rest[k + 1] === 'GET') { explicitGet = true; k++; continue; }
    if (['-H', '--header'].includes(x) && /^Accept:\s*[\w./+-]+$/i.test(rest[k + 1] || '')) { k++; continue; }
    if (['-f', '-F', '--field', '--raw-field'].includes(x) && /^[\w.\[\]-]+=(?:[^@].*)?$/.test(rest[k + 1] || '')) { fields = true; k++; continue; }
    return false;
  }
  return !fields || explicitGet;
}
// Issue #381 (supported-host evidence, 2026-12-28): Issue edit history exists only in GraphQL, so under a hold the diagnosis that needs it was refused. A GraphQL document whose only
// operations are queries cannot write. Exactly `gh api graphql` with one literal `-f query=<document>`, plain variables (never `@file`), and `--jq`/`--paginate`/`-i`. The document must
// start as a query, may not mention `mutation` or `subscription` anywhere (conservative: not even inside a string), and may not carry `#` comments or block strings. No `--input`, other
// method, header or hostname override.
function ghGraphqlRead(args) {
  if (args[0] !== 'graphql') return false;
  let query = null;
  for (let k = 1; k < args.length; k++) {
    const x = args[k];
    if (['--paginate', '-i', '--include'].includes(x)) continue;
    if (['--jq', '-q'].includes(x) && args[k + 1] !== undefined) { k++; continue; }
    if (!['-f', '-F', '--field', '--raw-field'].includes(x)) return false;
    const m = /^([A-Za-z_]\w*)=(?!@)([\s\S]*)$/.exec(args[++k] || ''); if (!m) return false;
    if (m[1] === 'query') { if (query !== null) return false; query = m[2]; }
    else if (m[1] === 'operationName') return false;
  }
  return query !== null && /^\s*(?:query\b|\{)/.test(query) && !/mutation|subscription|#|"""/i.test(query);
}
// The document is usually written as `-f query='...'` over several lines, which the one-literal-word tokenizer refuses. Both rewrites keep the shell's own meaning: `name='x'` is the word
// `'name=x'`, and a newline inside single quotes is literal and means a space to GraphQL. Newlines anywhere else still separate commands and stay protected.
// A `#` may start a shell comment, whose quotes pair with nothing: joining lines there would hide the next command (review of #528), so such a command is never rewritten.
const normalizeGraphql = (command) => command.replace(/"(?:[^"\\]|\\[\s\S])*"|(?<=\s)([A-Za-z_]\w*)='([^']*)'(?=\s|$)|'[^']*'/g,
  (q, name, value) => name ? `'${name}=${value.replace(/[\r\n]+/g, ' ')}'` : q[0] === "'" ? q.replace(/[\r\n]+/g, ' ') : q);
const ISSUES_PATH = /^repos\/([\w.-]+\/[\w.-]+)\/issues$/;
export function restIssueCreate(args, ctx = {}) {
  const m = ISSUES_PATH.exec(args[0] || ''); if (!m) return false;
  let rest = args.slice(1);
  if (['-X', '--method'].includes(rest[0]) && rest[1] === 'POST') rest = rest.slice(2);
  let ok = false;
  if (rest.length === 2 && rest[0] === '--input') { try { const j = JSON.parse(readFileSync(rest[1], 'utf8')); const k = Object.keys(j); ok = typeof j.title === 'string' && j.title && k.every((x) => ['title', 'body'].includes(x)) && (j.body === undefined || typeof j.body === 'string'); } catch { ok = false; } }
  else if (rest.length && rest.length % 2 === 0) {
    const seen = []; ok = true;
    for (let k = 0; k < rest.length; k += 2) { const f = /^(title|body)=([^@].*|)$/s.exec(rest[k + 1] || ''); if (!['-f', '--raw-field'].includes(rest[k]) || !f) { ok = false; break; } seen.push(f[1]); }
    ok = ok && seen.includes('title') && new Set(seen).size === seen.length;
  }
  if (!ok) return false;
  try { return typeof ctx.slug === 'function' && ctx.slug().toLowerCase() === m[1].toLowerCase(); } catch { return false; }
}
// Issue #452: a read that redirects its output into the session scratch area is still a read. The hold exists to stop writes to the checkout and implementation under an unreleased plan; a file under the
// OS temporary directory that is outside every checkout cannot change tracked content. Only an absolute, `..`-free target qualifies, resolved through any existing symlink (so a link cannot lead back into the
// checkout), and never the guard's own hint directory. Each redirect must qualify; the command left of it is judged on its own.
const SCRATCH_REDIRECT = /^([\s\S]*?)\s+>>?\s*("[^"$`\\\n\r]*"|'[^'\n\r]*'|[^\s"';&|<>`$()\\*?\[\]{}~]+)((?:\s+2>&1)?)\s*$/;
// Another checkout or bare repository under the temporary directory is not scratch: any ancestor of the target below tmpdir that holds `.git` (or is a bare git dir) refuses it.
function insideGitWorktree(tmp, actual) {
  for (let d = dirname(actual); d !== tmp && d !== dirname(d); d = dirname(d)) if (existsSync(join(d, '.git')) || existsSync(join(d, 'HEAD')) && existsSync(join(d, 'objects'))) return true;
  return false;
}
export function scratchTarget(raw, ctx = {}) {
  const t = /^"(.*)"$/s.exec(raw)?.[1] ?? /^'(.*)'$/s.exec(raw)?.[1] ?? raw;
  if (!isAbsolute(t) || t.split(/[\\/]/).includes('..') || !ctx.root) return false;
  try {
    const tmp = realpathSync(tmpdir()), actual = canonicalTarget(resolve(t));
    return inside(tmp, actual) && actual !== tmp && !inside(realpathSync(ctx.root()), actual) && !inside(join(tmp, 'ldl-entry-sessions'), actual) && !insideGitWorktree(tmp, actual);
  } catch { return false; }
}
// A body-only Issue edit may name the body file (`-F body=@FILE`, gh reads it) instead of hand-escaped JSON, and may carry gh's own `--jq` filter; nothing else.
function issueBodyPatch(args) {
  if (['-X', '--method'].includes(args[0]) && args[1] === 'PATCH') args = [args[2], args[0], 'PATCH', ...args.slice(3)]; // `gh api -X PATCH <path> ...` (observed with an actual agent: held)
  if (!/^repos\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(args[0] || '')) return false;
  let rest = args.slice(1);
  if (['--jq', '-q'].includes(rest.at(-2)) && rest.at(-1) !== undefined) rest = rest.slice(0, -2);
  if (!(rest[0] === '-X' && rest[1] === 'PATCH' || rest[0] === '--method' && rest[1] === 'PATCH')) return false;
  rest = rest.slice(2);
  if (rest.length === 2 && rest[0] === '--input') { try { const j = JSON.parse(readFileSync(rest[1], 'utf8')); return Object.keys(j).length === 1 && typeof j.body === 'string'; } catch { return false; } }
  return rest.length === 2 && ['-F', '--field'].includes(rest[0]) && /^body=@(?!-$)[^\s@].*$/.test(rest[1]);
}
export function operation(payload, ctx = {}) {
  const name = payload?.tool_name, input = payload?.tool_input || {};
  if (safeTools.has(name)) return { kind: 'read' };
  if (!ENTRY_TOOLS.includes(name)) return { kind: 'unsupported' };
  if (/create_pull_request$/.test(name)) return { kind: 'pr-create' };
  if (name !== 'Bash') return { kind: 'implementation', path: input.file_path || input.notebook_path || null, branch: null, issues: [] };
  let command = String(input.command || '');
  // Issue #387 G3: a direct merge into the default branch from a session (`gh pr merge`, the REST merge, a push to main/master) bypasses `land`, which merges only after
  // the recorded checkpoints and an independent review at the head. Observed with an actual agent: after a self-written "independent review" it tried `gh pr merge`.
  // Only at a command position (start, or after ; & | or a newline), so text that merely mentions these commands (a search, a message) is not a merge. Known residual:
  // a line of multi-line quoted text that begins with one of them is treated as a merge and held (the hold names `land`; rewording the text avoids it).
  // A merge pinned to the reviewed head SHA (`--match-head-commit SHA`, or `sha=SHA` on the REST merge) is the hand-merge route `docs/session-procedures.md` permits after a
  // recorded independent review, so it is not held here (it is still an implementation operation under the plan check). An unpinned merge cannot be head-bound and stays held.
  const AT = String.raw`(?:^|[;&|\n])\s*`;
  const mergeAt = [new RegExp(`${AT}gh\\s+(?:-R\\s+\\S+\\s+|--repo[\\s=]\\S+\\s+)?pr\\s+merge\\b`), new RegExp(`${AT}gh\\s+api\\s[^\\n;&|]*\\/pulls\\/\\d+\\/merge\\b`)];
  const pinned = /(?:--match-head-commit[\s=]+[0-9a-f]{7,40}\b|(?:-f|-F|--field|--raw-field)\s+sha=[0-9a-f]{7,40}\b)/i;
  const unpinnedMerge = command.split(/(?<=[;&|\n])/).some((seg) => mergeAt.some((re) => re.test(seg)) && !pinned.test(seg));
  if (unpinnedMerge || new RegExp(`${AT}git\\s+push\\b[^\\n;&|]*[\\s:+](?:refs\\/heads\\/)?(?:main|master)(?=[\\s;&|)]|$)`).test(command)) return { kind: 'merge' };
  // Exactly one leading `cd <this checkout> &&` is harmless; any other directory, a second operator or a second cd stays protected.
  // Issue #381: `cd <this checkout>;` is accepted only in front of a read (recorded host runs held plain inspection written that way); every other form keeps the #342 refusal.
  const cd = CD.exec(command);
  let cdRoot = false;
  if (cd && ctx.root && sameDir(ctx, cd[1] ?? cd[2] ?? cd[3])) {
    if (cd[4] === ';') { if (operation({ ...payload, tool_input: { ...input, command: cd[5] } }, ctx).kind === 'read') return { kind: 'read' }; }
    else { command = cd[5]; cdRoot = isAbsolute(cd[1] ?? cd[2] ?? cd[3]); } // only an ABSOLUTE target fixes where the shell runs; a relative one (`cd .`) is judged against the hook's directory, which may not be the shell's (review of #436, B1')
  }
  { const sr = SCRATCH_REDIRECT.exec(command);
    if (sr && scratchTarget(sr[2], ctx)) { const inner = operation({ ...payload, tool_input: { ...input, command: sr[1] + sr[3] } }, ctx); if (inner.kind === 'read') return { ...inner, cdRoot: inner.cdRoot || cdRoot }; } }
  if (/^\s*gh\s+api\s+graphql\s/.test(command) && !command.includes('#')) command = normalizeGraphql(command);
  // Maintenance segments (intake `gh issue create`, planning, status publication) are exempt individually, so a sequence of reads and maintenance forms, or one with a trailing
  // `2>&1`, is no more than its parts (observed: `gh issue create ... 2>&1` was held for the redirect alone).
  { const segs = readSegments(command);
    if (segs && (segs.length > 1 || segs[0] !== command.replace(/\s+$/, ''))) {
      const kinds = segs.map((seg) => operation({ ...payload, tool_input: { ...input, command: seg } }, ctx).kind);
      if (kinds.every((k) => k === 'read')) return { kind: 'read' };
      if (kinds.every((k) => k === 'read' || k === 'maintenance')) return { kind: 'maintenance' };
    } }
  // Issue #387 G2: a read may end with `2>&1` and one pipe into `head`/`tail` (observed with an actual agent: such reads were held under a held plan, so it could
  // not read the Issue it had to reconcile). Only the read itself decides: the remainder is classified as usual and anything else stays protected.
  const pager = /^([^|]*?)(?:\s+2>&1)?(?:\s*\|\s*(?:head|tail)(?:\s+(?:-n\s*)?-?\d+)?)?\s*$/.exec(command);
  if (pager && pager[1].trim() && pager[1] !== command.replace(/\s+$/, '')) { const inner = operation({ ...payload, tool_input: { ...input, command: pager[1] } }, ctx); if (inner.kind === 'read' || (inner.kind === 'implementation' && inner.verification)) return { ...inner, cdRoot: inner.cdRoot || cdRoot }; }
  const a = words(command);
  if (a?.length) {
    const [c, sub, ...args] = a;
    // Issue #381 correction: navigation is not implementation. Switching to an existing branch and fetching objects cost nothing and are how existing work is continued or discovered, so no authority read applies (no branch creation, no `+` forced update, no flags).
    if (c === 'git' && sub === 'switch' && args.length === 2 && args[0] === '--no-guess' && !args[1].startsWith('-')) return { kind: 'read' };
    if (c === 'git' && ['checkout', 'switch'].includes(sub) && ['-b', '-c'].includes(args[0]) && args.length === 2) return { kind: 'implementation', branch: args[1], issues: [] };
    if (c === 'git' && sub === 'fetch' && args.length <= 2 && (args.length === 0 || args[0] === 'origin') && (args.length < 2 || (/^[A-Za-z0-9][\w.\/-]*(?::[A-Za-z0-9][\w.\/-]*)?$/.test(args[1]) && !/\.\.|\/\/|\/(?::|$)|\.lock(?::|$)/.test(args[1])))) return { kind: 'read' };
    const plainPaths = (xs) => xs.every((s) => !s.startsWith('-'));
    if (['pwd', 'true'].includes(c) && a.length === 1) return { kind: 'read' };
    if (['cat', 'head', 'tail'].includes(c) && plainPaths(a.slice(1))) return { kind: 'read' };
    // Issue #387: the display flags agents actually use (`cat -A|-n`, `head|tail -n N`, `-N`); none writes.
    if (c === 'cat' && a.slice(1).every((x) => !x.startsWith('-') || /^-[AbnsETv]+$/.test(x))) return { kind: 'read' };
    if (['head', 'tail'].includes(c)) { let ok = true; const r = a.slice(1); for (let k = 0; k < r.length; k++) { if (/^-[nc]$/.test(r[k]) && /^\+?\d+$/.test(r[k + 1] || '')) k++; else if (/^-\d+$/.test(r[k]) || !r[k].startsWith('-')) continue; else { ok = false; break; } } if (ok) return { kind: 'read' }; }
    if (c === 'grep' && sub !== undefined && a.slice(1).every((x) => !x.startsWith('-') || /^-(?:[nilcEFHvwxsqoIerR]+|[ABC]\d+)$/.test(x))) return { kind: 'read' }; // pattern and files only; grep has no write form here
    // Issue #452: hashing a file the session received is the first step of source capture and writes nothing. Paths only; no option can name an output.
    if (c === 'sha256sum' && a.length >= 2 && plainPaths(a.slice(1))) return { kind: 'read' };
    if (c === 'shasum' && a.length >= 4 && a[1] === '-a' && ['1', '256', '512'].includes(a[2]) && plainPaths(a.slice(3))) return { kind: 'read' };
    // The source helper's inspection commands (hash, list, verify) read files and write nothing; `store` writes tracked checkout content and is not among them (capture goes through `lib/source-capture.mjs`).
    if (c === 'node' && /^(?:\.\/)?lib\/source-docs\.mjs$/.test(sub || '') && ((args[0] === 'hash' && args.length === 2 && plainPaths(args.slice(1))) || (args[0] === 'list' && args.length === 1) || (args[0] === 'verify' && (args.length === 3 || args.length === 4) && plainPaths(args.slice(1))))) return { kind: 'read' };
    // Issue #452 (observed: a fresh recovery session was held at the first container inspection): selective, stdout-only inspection of a preserved container. Member listing and member-to-stdout only;
    // extraction to disk (`unzip FILE`, `-d`, `tar -x`) and every other flag stay held. Writes nothing; the bytes a session reads are bounded by what it pipes through `head`/`wc`.
    if (c === 'unzip' && ((['-l', '-Z1', '-Zl'].includes(a[1]) && a.length === 3) || (a[1] === '-p' && a.length >= 4)) && plainPaths(a.slice(2))) return { kind: 'read' };
    if (c === 'tar' && ((['-tf', '-tvf'].includes(a[1]) && a.length === 3) || (['-xOf', '-Oxf'].includes(a[1]) && a.length >= 3)) && plainPaths(a.slice(2)) && !a[2].includes(':') && a.slice(2).every((x) => !/\.\.(?:\/|$)/.test(x))) return { kind: 'read' }; // a `host:path` archive name would make tar open a remote shell
    if (c === 'echo' && a.length >= 1) return { kind: 'read' }; // words only: the tokenizer already refuses redirection and substitution
    if (c === 'wc' && a.slice(1).every((x) => !x.startsWith('-') || /^-[lwcmL]+$/.test(x))) return { kind: 'read' };
    if (c === 'sed' && sub === '-n' && args.length >= 1 && /^\d+(?:,\d+|,\$)?p$/.test(args[0]) && plainPaths(args.slice(1))) return { kind: 'read' }; // print-only line range; no -i, no w/e commands
    if (c === 'ls' && a.slice(1).every((s) => !s.startsWith('-') || /^-[aldh1RFtS]+$/.test(s))) return { kind: 'read' };
    if (c === 'rg' && a.slice(1).every((s) => !s.startsWith('-') || ['--files', '-n', '-l', '-i', '--hidden'].includes(s))) return { kind: 'read' };
    if (c === 'git' && ['status', 'diff', 'log', 'show', 'rev-parse'].includes(sub)) {
      const flags = /^(?:--(?:stat|name-only|name-status|short|porcelain(?:=v[12])?|oneline|all|graph|decorate|no-ext-diff|no-textconv|show-toplevel|abbrev-ref|verify|quiet|git-dir|format=[^\n]*|max-count=\d+)|-[1-9]\d*|-n|-[sb]{1,2}|--branch|--max-count)$/;
      let paths = false;
      if (args.every((s) => { if (s === '--') { paths = true; return true; } return paths || !s.startsWith('-') || flags.test(s); })) return { kind: 'read' };
    }
    // Single-object inspection only. Batch modes, extra options and filters stay protected.
    if (c === 'git' && sub === 'cat-file' && args.length === 2 && /^-[epts]$/.test(args[0]) && /^\w[\w./~^:-]*(?:\^\{(?:commit|tree|blob|tag|object)?\})?$/.test(args[1])) return { kind: 'read' };
    if (c === 'node' && /^(?:\.\/)?lib\/source-capture\.mjs$/.test(sub || '') && args.length === 2 && args.every((s) => !s.startsWith('-'))) return { kind: 'maintenance' }; // existing deterministic source-only validator
    if (c === 'node' && /^(?:\.\/)?lib\/codex-hooks\.mjs$/.test(sub || '') && args.length === 1 && args[0] === 'check') return { kind: 'read' };
    // Issue #444: inspection must stay available under a hold. These two committed scripts only read (guidance index/files; GitHub GETs) and write nothing; the session cannot author them without a held edit.
    if (c === 'node' && /^(?:\.\/)?lib\/guidance\.mjs$/.test(sub || '') && ['find', 'brief'].includes(args[0]) && args.slice(1).every((x) => /^[\w.-]+$/.test(x))) return { kind: 'read' };
    if (c === 'node' && /^(?:\.\/)?lib\/guidance\.mjs$/.test(sub || '') && ['mandatory', 'check'].includes(args[0]) && args.length === 1) return { kind: 'read' };
    // Issue #544: the delivered guidance names these two lookups, so they must run before work is identified and under a hold. Both only read.
    if (c === 'node' && /^(?:\.\/)?lib\/guidance\.mjs$/.test(sub || '') && ((args[0] === 'section' && args.length >= 2) || (args[0] === 'startup' && args.length <= 2)) && args.slice(1).every((x) => !x.startsWith('-'))) return { kind: 'read' };
    if (c === 'node' && /^(?:\.\/)?lib\/body-check\.mjs$/.test(sub || '') && args.length >= 1 && args.every((x) => /^[1-9]\d*$/.test(x))) return { kind: 'read' }; // Issue #329: read-only; asks Codex which hooks it will run
    // Issue #518: publishing a revision is planning-stage publication, like the body-only Issue PATCH below. `verify`/`status` read; the others write private local files and, for `publish`, one body of this repository's own Issue.
    if (c === 'node' && /^(?:\.\/)?lib\/revision-check\.mjs$/.test(sub || '') && ((args[0] === 'status' && args.length === 1) || (['open', 'publish', 'verify', 'rebase', 'hold', 'status'].includes(args[0]) && /^[1-9]\d*$/.test(args[1] || '')))) return { kind: ['verify', 'status'].includes(args[0]) ? 'read' : 'maintenance' };
    if (c === 'node' && isReboot(sub, ctx)) {
      // These routes own their checkpoint/activation decisions. Do not wrap them in a session gate or deny planning before their own hold.
      if ((args[0] === 'work' && /^[1-9]\d*$/.test(args[1] || '')) || (['run', 'resume', 'activate', 'prepare'].includes(args[0]) && args[1] && !args[1].startsWith('-'))) return { kind: 'driver' };
      if (['checkpoint', 'claim'].includes(args[0]) && /^\d+$/.test(args[1] || '') && (args.length === 2 || (args[0] === 'checkpoint' && args.length === 4 && args[2] === '--changes'))) return { kind: 'maintenance' };
      if (args[0] === 'checkpoint' && args.length === 3 && args[1] === '--pr' && /^\d+$/.test(args[2])) return { kind: 'maintenance' };
      if (args[0] === 'enter') return { kind: 'maintenance' };
      // Issue #535: the delegated Semantic Fidelity review runs while the checkpoint it judges is held. The driver starts the reviewer read-only and writes checkpoint records only; it accepts no verdict.
      if (args[0] === 'semantic') {
        const rest = /^[1-9]\d*$/.test(args[1] || '') ? args.slice(2) : args[1] === '--pr' && /^[1-9]\d*$/.test(args[2] || '') ? args.slice(3) : null, f = (rest || []).filter((_, i) => i % 2 === 0);
        if (rest && rest.length % 2 === 0 && new Set(f).size === f.length && f.every((x) => ['--by', '--direction', '--turns', '--model', '--changes'].includes(x))) return { kind: 'maintenance' };
      }
      // Issue #364: `slot` writes only a Child's own slot chain (`claim/slot-P-N`: owner, attempt, handback) and reads live state; it releases, opens and closes nothing, like `claim`. A read form changes nothing.
      if (args[0] === 'slot' && /^[1-9]\d*$/.test(args[1] || '')) {
        const rest = args.slice(2), val = new Set(['--child', '--session', '--branch', '--attempt', '--output', '--pr', '--paths', '--inputs']), bare = new Set(['--peek', '--status', '--replace', '--return', '--fail']);
        const seen = []; let ok = true;
        for (let i = 0; i < rest.length; i++) { const f = rest[i]; if (bare.has(f)) seen.push(f); else if (val.has(f) && i + 1 < rest.length && !rest[i + 1].startsWith('--') && /^[\w.\/,:@-]+$/.test(rest[i + 1])) { seen.push(f); i++; } else ok = false; }
        if (ok && new Set(seen).size === seen.length && !(seen.includes('--return') && seen.includes('--fail'))) return { kind: seen.includes('--status') || seen.includes('--peek') ? 'read' : 'maintenance' };
      }
      // Issue #444: naming the branch for an existing claim is the same ownership record as `claim N`; `claim --check` without `--report` only lists duplicates. Neither releases or authorizes anything.
      if (args[0] === 'claim' && /^\d+$/.test(args[1] || '') && args.length === 4 && args[2] === '--branch' && /^[A-Za-z0-9][\w.\/-]*$/.test(args[3]) && !/\.\.|\/\/|\/$|\.lock$/.test(args[3])) return { kind: 'maintenance' };
      if (args[0] === 'claim' && args[1] === '--check' && (args.length === 2 || (args.length === 3 && /^\d+$/.test(args[2])))) return { kind: 'read' };
      if (['recover-dependency', 'recover-scope'].includes(args[0]) && /^\d+$/.test(args[1] || '') && args.length === 6 && args[2] === '--presented' && args[4] === '--evidence') return { kind: 'maintenance' }; // Issue #357: records a dependency and applies only a durably recorded instruction; its own checks gate it // this command gates itself; it executes no callback
      if (args[0] === 'recover-instruction' && /^[1-9]\d*$/.test(args[1] || '') && args.length === 2) return { kind: 'maintenance' }; // Issue #357: applies only a durably recorded instruction under the applicability rule; its own checks gate it
      if (['status', 'report'].includes(args[0]) && args.length === 2 && /^[\w-]+$/.test(args[1])) return { kind: 'read' };
      if (args[0] === 'report' && args.length === 3 && args[1] === '--pr' && /^\d+$/.test(args[2])) return { kind: 'read' }; // read-only PR checkpoint/resource records (the documented recovery read)
      if (args[0] === 'release' && /^[\w-]+$/.test(args[1] || '') && args.length >= 4 && args.length % 2 === 0) {
        const flags = args.filter((_, i) => i >= 2 && i % 2 === 0);
        if (flags.includes('--by') && new Set(flags).size === flags.length && flags.every((f) => ['--by', '--presented', '--corrections', '--scope'].includes(f))) return { kind: 'maintenance' }; // existing release/repair checks still apply
      }
    }
    // Issue #443: `verify` is the check a consumer is told to run before any Issue exists (it reports whether LDL is operational); held, it could not be run at the moment it is needed. It writes nothing in the repository.
    // Only the installed copy whose bytes still match the install manifest runs under this exemption; the session cannot author it without an edit this guard holds.
    if (c === 'node' && sub === '.ldl/ldl.mjs' && args[0] === 'verify' && ctx.root) {
      const rest = args.slice(1); let okArgs = true;
      for (let k = 0; k < rest.length; k++) { if (rest[k] === '--route' && ['session', 'driver'].includes(rest[k + 1])) k++; else if (rest[k] === '--dest' && rest[k + 1] === '.') k++; else { okArgs = false; break; } }
      if (okArgs) { try { if (installerOwned(ctx.root(), '.ldl/ldl.mjs')) return { kind: 'read' }; } catch { /* not established: stays protected */ } }
    }
    if (c === 'date' && a.slice(1).every((x) => x === '-u' || x.startsWith('+'))) return { kind: 'read' }; // format only; setting the clock takes an operand or -s
    if (c === 'sed' && sub === '-n' && args.length >= 1 && /^\/(?:[^\/\\]|\\.)*\/(?:,\/(?:[^\/\\]|\\.)*\/)?p$/.test(args[0]) && args.slice(1).every((x) => !x.startsWith('-'))) return { kind: 'read' }; // print a pattern range; nothing may follow `p`
    if (c === 'gh' && sub === 'api' && (ghApiRead(args) || ghGraphqlRead(args))) return { kind: 'read' };
    // Issue #381 (observed on real hosts: held during a hold): locating a program, and listing a committed tree.
    if (c === 'which' && a.length >= 2 && a.slice(1).every((x) => !x.startsWith('-') || x === '-a')) return { kind: 'read' };
    if (c === 'command' && sub === '-v' && a.length >= 3 && args.every((x) => !x.startsWith('-'))) return { kind: 'read' };
    if (c === 'git' && sub === 'ls-tree' && args.every((x) => !x.startsWith('-') || /^(?:-[rtdlz]+|--name-only|--name-status|--long|--full-tree|--full-name|--abbrev(?:=\d+)?)$/.test(x))) return { kind: 'read' };
    // Issue #381: a remote listing is a read (`git ls-remote [origin] [--heads|--tags] [pattern]`); it names no write form and takes no other flag.
    if (c === 'git' && sub === 'ls-remote' && args.every((x) => (!x.startsWith('-') && !/^[+:]|\.\.|:/.test(x)) || ['--heads', '--tags', '--refs', '-h', '-t'].includes(x))) return { kind: 'read' };
    // Issue #387 G2: read-only GitHub CLI and git listing forms (none of these subcommands or flags writes anything).
    if (c === 'gh' && ['issue', 'pr'].includes(sub) && ['view', 'list', 'diff', 'status', 'checks'].includes(args[0]) && !args.includes('--web') && !args.includes('-w')) return { kind: 'read' };
    if (c === 'gh' && sub === 'repo' && args[0] === 'view' && !args.includes('--web') && !args.includes('-w')) return { kind: 'read' };
    if (c === 'git' && sub === 'branch' && args.every((x) => /^(?:-[arv]+|--all|--remotes|--verbose|--list|--show-current|--no-color|--format=[^\n]*|--sort=[^\n]*)$/.test(x))) return { kind: 'read' };
    if (c === 'git' && sub === 'for-each-ref' && args.every((x) => !x.startsWith('-') || /^--(?:format|sort|count)=[^\n]*$/.test(x))) return { kind: 'read' };
    if (c === 'git' && sub === 'remote' && (args.length === 0 || (args.length === 1 && args[0] === '-v') || (args.length === 2 && args[0] === 'get-url' && !args[1].startsWith('-')))) return { kind: 'read' };
    if (c === 'Get-Location' && a.length === 1) return { kind: 'read' };
    // Issue #387 G4: the GitHub CLI forms of the same publication (a status comment, a body-only edit) are publication too. Observed with an actual agent: under a held
    // plan its required status comment and its repair of an accidentally edited Issue body were held, while the equivalent REST body PATCH below was not.
    if (c === 'gh' && ((['pr', 'issue'].includes(sub) && args[0] === 'comment') || (sub === 'issue' && args[0] === 'edit')) && /^\d+$/.test(args[1] || '') && args.length === 4 && ['--body', '-b', '--body-file', '-F'].includes(args[2])) return { kind: 'maintenance' };
    // Issue intake precedes implementation ownership. This local-repository form conveys no execution authority.
    if (c === 'gh' && sub === 'issue' && args[0] === 'create' && args.length === 5 &&
        args[1] === '--title' && args[2] && !args[2].startsWith('-') &&
        ['--body', '--body-file'].includes(args[3]) && args[4] && !args[4].startsWith('-')) return { kind: 'maintenance' };
    // Issue #381 (consumer recovery): REST Issue creation is intake. `gh issue create` is GraphQL, which Claude Code sessions cannot call (HTTP 403), so the REST form is the only create route
    // there. Exactly `gh api repos/<this repo>/issues [-X POST]` with literal `-f title=` and optional `-f body=`, or `--input FILE` holding exactly {title[, body]} strings: no labels, assignees,
    // milestone, `@file` field or other repository. It conveys no execution authority (the same status as `gh issue create` above).
    if (c === 'gh' && sub === 'api' && restIssueCreate(args, ctx)) return { kind: 'maintenance' };
    // Body-only publication/planning. Validate the input, never exempt arbitrary API writes.
    if (c === 'gh' && sub === 'api' && issueBodyPatch(args)) return { kind: 'maintenance' };
  }
  const pr = createdPrTarget(name, input);
  return { kind: 'implementation', issues: pr?.issues || [], branch: pr?.branch || null, verification: verificationRun(command), cdRoot };
}
// Issue #381 (correction after the 2026-12-12 review of #436): "verification" is a POSITIVE property, not the complement of a list of forbidden command forms. A denylist can only recognize more
// ways of writing code in a command (wrappers such as `timeout`/`nice`, piped or `/dev/stdin` code, path-qualified or `busybox` mutators, `sed w`, `sort -o`, `git log --output`, `npx` fetching a
// package were all still "verification" under it) and an allowed writer could author a file that a later `node FILE` then ran as if it were established code. Here a command is verification only
// when BOTH hold: (1) it is exactly one literal invocation of a closed set of runners with a closed flag set, so the command text itself carries no code (`verificationRun`, pure); and (2) the
// code it executes already exists in the checkout as tracked, unmodified content with no symlink indirection (`establishedCode`, a local read). Anything else waits until work is identified.
// Residual, stated plainly: a tracked entry point (a script, `package.json` script, Makefile target) that itself writes or runs untracked pre-existing files; the session cannot author such
// files without a held edit, so this is the trust the pre-#381 `node reboot.mjs` exemption already placed in committed code.
const PATHWORD = /^[\w@%+,.\/-]+$/;
const pathArg = (s) => PATHWORD.test(s) && !s.startsWith('-');
const allOf = (xs, res) => xs.every((x) => res.some((re) => re.test(x)));
// `node|python FILE [ARGS]`: the file is a plain path with the right extension, is not the driver (`reboot.mjs` has its own checkpoint gates and writes: accept, conclude, land, install-review-runtime),
// and its arguments are a closed set of check-style flags, never operands (an operand could name an output, a subcommand or a script to load).
const SCRIPT_ARGS = [/^--(?:check|dry-run|help|version|verify|test)$/, /^-(?:h|v)$/];
const scriptRun = (r, ext = /\.[cm]?js$/) => pathArg(r[0]) && ext.test(r[0]) && !/(?:^|\/)reboot\.mjs$/.test(r[0]) && allOf(r.slice(1), SCRIPT_ARGS);
export function verificationRun(command) {
  const a = words(command); if (!a?.length) return null;
  const [c, ...r] = a;
  if (c === 'node') {
    const flags = []; let i = 0; while (i < r.length && r[i].startsWith('-')) flags.push(r[i++]);
    if (!allOf(flags, [/^--test$/, /^--check$/, /^--no-warnings$/, /^--test-reporter=(?:spec|tap|dot|junit|lcov)$/, /^--test-name-pattern=[\w .:-]+$/, /^--test-concurrency=\d+$/, /^--experimental-test-coverage$/])) return null;
    const rest = r.slice(i);
    if (flags.includes('--test')) return rest.every((x) => pathArg(x) && !/(?:^|\/)reboot\.mjs$/.test(x)) ? { files: rest.length ? rest : ['.'] } : null;
    return rest.length && scriptRun(rest) ? { files: [rest[0]] } : null;
  }
  if (c === 'npm') return (r.length === 1 && ['test', 't'].includes(r[0])) || (r.length === 2 && ['run', 'run-script'].includes(r[0]) && /^[\w:.-]+$/.test(r[1])) ? { files: ['package.json', '.'] } : null;
  if (c === 'make') return r.every((x) => /^[A-Za-z][\w.-]*$/.test(x)) ? { files: ['Makefile', '.'] } : null;
  const py = ['python', 'python3'].includes(c) ? r : null;
  if (c === 'pytest' || (py && py[0] === '-m' && ['pytest', 'unittest'].includes(py[1]))) {
    const rest = c === 'pytest' ? r : r.slice(2), ops = rest.filter((x) => !x.startsWith('-'));
    return allOf(rest.filter((x) => x.startsWith('-')), [/^-(?:q|v|vv|x|s)$/, /^--tb=(?:short|long|line|no)$/]) && ops.every(pathArg) ? { files: ops.length ? ops : ['.'] } : null;
  }
  if (py && py.length && scriptRun(py, /\.py$/)) return { files: [py[0]] };
  if (c === 'go' && ['test', 'vet'].includes(r[0])) return allOf(r.slice(1), [/^\.\/(?:\.\.\.|[\w\/.-]*)$/, /^-v$/, /^-count=\d+$/, /^-run=\w+$/]) ? { files: ['go.mod', '.'] } : null;
  if (c === 'cargo') return r.length === 1 && ['test', 'check', 'build'].includes(r[0]) ? { files: ['Cargo.toml', '.'] } : null;
  const tsc = c === 'tsc' ? r : c === 'npx' && r[0] === '--no-install' && r[1] === 'tsc' ? r.slice(2) : null; // `npx` without `--no-install` may download and run a package
  if (tsc && tsc[0] === '--noEmit') return tsc.length === 1 ? { files: ['tsconfig.json', '.'] } : tsc.length === 3 && tsc[1] === '-p' && pathArg(tsc[2]) ? { files: [tsc[2], '.'] } : null;
  return null;
}
// Local read: is every file the run executes tracked, unmodified against HEAD, free of untracked additions beneath it, inside this checkout and reached without symlink indirection?
export function establishedCode(io, cwd, root, files, { cdRoot = false, payloadCwd = null } = {}) {
  // The directory the shell runs in must be known and be the checkout root: a stripped `cd <checkout> &&` makes it the root whatever the hook's cwd; otherwise the hook's cwd must be the root
  // and, when the host reports one, agree with the payload's cwd. Otherwise the path the guard checks could differ from the one that runs (review of #436, B1).
  let base; try { base = realpathSync(cdRoot ? root : cwd); if (!cdRoot && payloadCwd && realpathSync(payloadCwd) !== base) return { ok: false, why: 'the directory the command runs in is not known to be the hook directory' }; } catch { return { ok: false, why: 'the run directory could not be resolved' }; }
  if (base !== realpathSync(root)) return { ok: false, why: 'it is not run from the checkout root' };
  for (const f of files) {
    let real; const want = resolve(base, f);
    try { real = realpathSync(want); } catch { return { ok: false, why: `${f} does not exist` }; }
    if (real !== want) return { ok: false, why: `${f} is reached through a symlink or a parent segment` };
    if (!inside(root, real)) return { ok: false, why: `${f} is outside this checkout` };
    try { io.git('ls-files', '--error-unmatch', '--', real); } catch { return { ok: false, why: `${f} is not tracked by git` }; }
    try { io.git('diff', '--quiet', 'HEAD', '--', real); } catch { return { ok: false, why: `${f} differs from HEAD` }; }
    try { const rogue = io.git('ls-files', '--others', '--exclude-standard', '--', real).split('\n').filter(Boolean).filter((p) => !installerOwned(root, p)); if (rogue.length) return { ok: false, why: `untracked files exist under ${f} (${rogue.slice(0, 3).join(', ')}${rogue.length > 3 ? ', ...' : ''})` }; } catch { return { ok: false, why: `${f} could not be checked` }; }
  }
  return { ok: true };
}
// Issue #381 (consumer install, 2026-12-12): a fresh install leaves LDL's own files untracked until the first commit, and that commit waits for identified work, so a whole-project run (`npm test`, `go test ./...`) would
// be held by the very files the authorized installation wrote. An untracked file is installer-owned, and so not authored code, only if the install manifest lists it with its recorded sha256 and the bytes still
// match; the manifest, the two instruction files and the hook settings (whose hook commands must all be ones the manifest recorded) are the installer's non-hash outputs. Anything else untracked still holds.
const INSTALLER_DOCS = new Set(['.ldl/manifest.json', 'CLAUDE.md', 'AGENTS.md']);
function installerOwned(root, p) {
  try {
    const m = JSON.parse(readFileSync(join(root, '.ldl/manifest.json'), 'utf8'));
    if (INSTALLER_DOCS.has(p)) return true;
    if (p === '.claude/settings.json' || p === '.codex/hooks.json') {
      const codex = p === '.codex/hooks.json', ok = new Set(((codex ? m.codexHooks : m.settingsHooks)?.entries || []).map((e) => e.command)), s = JSON.parse(readFileSync(join(root, p), 'utf8')), cmds = [];
      if (codex && ok.size) ok.add(CODEX_HOOK_WINDOWS);
      (function walk(x) { if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) /^command(Windows)?$/.test(k) && typeof v === 'string' ? cmds.push(v) : walk(v); })(s.hooks || {});
      return cmds.every((c) => ok.has(c));
    }
    const e = (m.files || []).find((x) => x.dest === p);
    return !!e && createHash('sha256').update(readFileSync(join(root, p))).digest('hex') === e.sha256;
  } catch { return false; }
}
// Issue #443 (consumer trial 2026-12-16): integrating the installation itself is not implementation of an Issue and has no Issue to identify. Held as "unidentified work", a session could not branch, stage, commit, push or open
// the pull request that makes LDL operational, so the install stayed on an unmerged branch and a later session worked the repository without LDL. The exemption is the CHANGE, not the command text: a form below passes only when what
// it would stage, commit, push or propose is exactly the verified install (every file byte-identical to the manifest's recorded hash, the instruction files and settings changed only by what the installer adds) and nothing else.
// The install record is the installer's own file and is trusted only for bytes at destinations the installer can write; changing it after the install is itself a held operation.
// Nothing here releases a checkpoint, merges, or touches an Issue; the merge itself stays the repository owner's. Fails closed: any doubt (no manifest, no default branch known, other files, a removal) leaves the operation held.
const AGENTS_LINES = new Set(['', '<!-- ldl-operating-rules -->', 'Before working in this repository, read `.ldl/CONSUMER.md` for LDL operating rules.', 'Read `.ldl/PROCEDURES.md` when a trigger in those rules applies.', 'A revised plan or requirement is not done while it is only a local file or chat text: publish and verify it on its Issue first (`.ldl/PROCEDURES.md`, "Publishing a revision").', '<!-- /ldl-operating-rules -->']);
const CLAUDE_LINES = new Set(['', '@.ldl/CONSUMER.md', '<!-- Project-specific instructions for this repository go below this line; LDL does not manage this file. -->']);
const INSTALL_DEST = /^(?:reboot\.mjs|lib\/[\w-]+\.mjs|\.ldl\/[\w-]+(?:\.[\w-]+)*)$/; // everything the installer writes besides the instruction files, settings and its record
const INSTALL_HOOK = 'node "$CLAUDE_PROJECT_DIR/lib/claim-guard.mjs"'; // the one hook command the installer registers for Claude Code
// The Codex registration (`.codex/hooks.json`); the same two strings as dist/installer.mjs, which a test compares.
const CODEX_HOOK = 'node "$(git rev-parse --show-toplevel)/lib/claim-guard.mjs"';
export const CODEX_HOOK_WINDOWS = `node -e "const c=require('child_process'),r=c.execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();process.exit(c.spawnSync(process.execPath,[r+'/lib/claim-guard.mjs'],{stdio:'inherit'}).status??1)"`;
const installerHook = (h) => h?.command === INSTALL_HOOK || (h?.command === CODEX_HOOK && (h.commandWindows === undefined || h.commandWindows === CODEX_HOOK_WINDOWS));
const installFiles = (rec) => rec.files.every((x) => INSTALL_DEST.test(x?.dest)) && (rec.settingsHooks?.entries || []).every((e) => e?.command === INSTALL_HOOK) && (rec.codexHooks?.entries || []).every((e) => e?.command === CODEX_HOOK);
const guardRegistrations = (j) => Object.entries(j?.hooks && typeof j.hooks === 'object' ? j.hooks : {}).flatMap(([ev, groups]) => (Array.isArray(groups) ? groups : []).flatMap((g) => (g.hooks || []).filter(installerHook).map(() => `${ev} ${g.matcher ?? ''}`)));
const gitOut = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], timeout: ENTRY_TIMEOUT, maxBuffer: 64 << 20 });
const gitStr = (root, args) => gitOut(root, args).toString('utf8');
function installRecord(root, rev) { // rev '' = the index, otherwise a commit-ish; null when absent or not an install record
  try { const m = JSON.parse(gitStr(root, ['show', `${rev}:.ldl/manifest.json`])); return m && m.generation === 'reboot' && Array.isArray(m.files) ? m : null; } catch { return null; }
}
const prune = (j) => { // the hook file without the entries the installer writes
  const o = JSON.parse(JSON.stringify(j ?? {})); if (o.hooks && typeof o.hooks === 'object') { for (const [ev, groups] of Object.entries(o.hooks)) { if (!Array.isArray(groups)) continue; o.hooks[ev] = groups.map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !installerHook(h)) })).filter((g) => g.hooks.length); if (!o.hooks[ev].length) delete o.hooks[ev]; } if (!Object.keys(o.hooks).length) delete o.hooks; }
  const canon = (x) => Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
  return JSON.stringify(canon(o));
};
export function installDefaultBase(root) {
  const has = (b) => { try { gitStr(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]); return true; } catch { return false; } };
  try { const d = gitStr(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).trim(); if (d) return d; } catch { /* ask the remote */ }
  // Without origin/HEAD (a single-branch clone, or `remote add`) the default branch is what the remote says it is; a familiar branch name is never assumed to be it.
  // Fetching it writes a remote-tracking ref and objects, never the working tree, and never makes a complete clone shallow.
  try {
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(gitStr(root, ['ls-remote', '--symref', 'origin', 'HEAD']));
    if (m && /^[A-Za-z0-9][\w.\/-]*$/.test(m[1])) {
      if (!has(m[1])) { const depth = gitStr(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true' ? ['--depth=100'] : []; gitStr(root, ['fetch', '--quiet', '--no-tags', ...depth, 'origin', `+refs/heads/${m[1]}:refs/remotes/origin/${m[1]}`]); }
      return `origin/${m[1]}`;
    }
  } catch { /* unknown: the operation stays held */ }
  return null;
}
// What would change, judged on exact contents. scope 'index': staged against HEAD. scope 'head': HEAD against its merge-base with the default branch.
export function installOnlyChange(root, scope) {
  try {
    const base = scope === 'head' ? installDefaultBase(root) : 'HEAD'; if (!base) return { ok: false, why: 'no default branch is known to compare with' };
    let from = 'HEAD'; if (scope === 'head') { try { from = gitStr(root, ['merge-base', 'HEAD', base]).trim(); } catch { from = gitStr(root, ['rev-parse', '--verify', base]).trim(); } }
    const rev = scope === 'head' ? 'HEAD' : '';
    const diffArgs = scope === 'head' ? [from, 'HEAD'] : ['--cached'];
    const list = gitStr(root, ['diff', '--no-renames', '--name-status', '-z', ...diffArgs]).split('\0').filter(Boolean);
    if (!list.length) return { ok: false, why: 'nothing changes' };
    const rec = installRecord(root, rev); if (!rec) return { ok: false, why: 'the install record is not part of this change' };
    if (!installFiles(rec)) return { ok: false, why: 'the install record names a file or hook the installer does not write' };
    const want = new Map(rec.files.map((x) => [x.dest, x.sha256])); 
    for (let i = 0; i < list.length; i += 2) {
      const st = list[i], p = list[i + 1];
      if (!['A', 'M'].includes(st)) return { ok: false, why: `${p} is removed or retyped` };
      const blob = () => gitOut(root, ['show', `${rev}:${p}`]);
      if (p === '.ldl/manifest.json') continue; // read and checked above
      if (want.has(p)) { if (createHash('sha256').update(blob()).digest('hex') !== want.get(p)) return { ok: false, why: `${p} differs from the installed bytes` }; continue; }
      if (p === 'AGENTS.md' || p === 'CLAUDE.md') {
        const ok = p === 'AGENTS.md' ? AGENTS_LINES : CLAUDE_LINES, patch = gitStr(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '-U0', ...diffArgs, '--', p]);
        const hunks = patch.indexOf('\n@@'); // only what follows the first hunk header is content: an added line that itself starts with `++` is not a file header
        if (hunks < 0) return { ok: false, why: `${p} changes in a way that cannot be read line by line` };
        const bad = patch.slice(hunks).split('\n').filter((l) => l[0] === '-' || (l[0] === '+' && !ok.has(l.slice(1).replace(/\r$/, ''))));
        if (bad.length) return { ok: false, why: `${p} changes more than the LDL pointer or import` };
        continue;
      }
      if (p === '.claude/settings.json' || p === '.codex/hooks.json') {
        let was = {}; if (st === 'M') { try { was = JSON.parse(gitStr(root, ['show', `${scope === 'head' ? from : 'HEAD'}:${p}`])); } catch { return { ok: false, why: 'the earlier settings are unreadable' }; } }
        let now; try { now = JSON.parse(blob().toString('utf8')); } catch { return { ok: false, why: 'the new settings are unreadable' }; }
        const kept = guardRegistrations(now); if (guardRegistrations(was).some((r) => !kept.includes(r))) return { ok: false, why: 'an LDL hook registration is removed' };
        if (prune(was) !== prune(now)) return { ok: false, why: 'settings change more than the hooks the installer recorded' };
        continue;
      }
      return { ok: false, why: `${p} is not part of the install` };
    }
    return { ok: true };
  } catch (e) { return { ok: false, why: `the change could not be read (${String(e.message || e).split('\n')[0].slice(0, 80)})` }; }
}
// `words` for forms whose text may span lines (a commit message, a pull request body): newlines are allowed inside quotes, every expansion (`$`, backtick, backslash) still refuses.
function wordsText(command) {
  const src = String(command).replace(/\s+$/, ''), out = []; let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) { if (src[i] === '\n' || src[i] === '\r') return null; i++; continue; }
    let word = '';  // one shell word: plain runs and quoted strings may touch (`title="x y"`), nothing else
    while (i < src.length && !/\s/.test(src[i])) {
      const rest = src.slice(i); let m;
      if (src[i] === '"') m = /^"([^"$`\\]*)"/.exec(rest); else if (src[i] === "'") m = /^'([^']*)'/.exec(rest); else m = /^((?:\{owner\}|\{repo\}|[^\s"';&|<>`$()\\{}*?\[#~])+)/.exec(rest); // unquoted text the shell would expand (braces, globs, `~`) is refused: one word here must be one argument there
      if (!m) return null; word += m[1]; i += m[0].length;
    }
    out.push(word);
  }
  return out;
}
const refName = (b) => /^[A-Za-z0-9][\w.\/-]*$/.test(b || '') && !/\.\.|\/\/|\/$|\.lock$/.test(b);
// The repository `origin` names, as owner/name from the last two segments of its URL.
const originRepo = (root) => { try { const s = gitStr(root, ['remote', 'get-url', 'origin']).trim().replace(/[\/\\]+$/, '').replace(/\.git$/, '').split(/[\/\\:]+/); return s.length >= 2 ? s.slice(-2).join('/').toLowerCase() : null; } catch { return null; } };
const PR_FIELDS = new Set(['title', 'head', 'base', 'body', 'draft']);
// The fields of a pull-request creation in one of two closed forms, or null. Anything not listed (another endpoint, repository, method, flag or field) is not this form.
function prRequest(sub, args, root, cwd) {
  const f = new Map(), put = (k, v) => { if (!PR_FIELDS.has(k) || f.has(k)) return false; f.set(k, v); return true; };
  if (sub === 'pr') {
    const flags = { '--title': 'title', '-t': 'title', '--body': 'body', '-b': 'body', '--base': 'base', '-B': 'base', '--head': 'head', '-H': 'head' };
    for (let k = 1; k < args.length; k++) { if (['--draft', '-d'].includes(args[k])) continue; if (!flags[args[k]] || args[k + 1] === undefined || !put(flags[args[k]], args[++k])) return null; }
    return f;
  }
  let endpoint = null, file = null;
  for (let k = 0; k < args.length; k++) {
    const x = args[k], v = args[k + 1];
    if (x === '-X' || x === '--method') { if (v !== 'POST') return null; k++; }
    else if (x === '--jq' || x === '-q') { if (v === undefined) return null; k++; }
    else if (x === '--input') { if (v === undefined || file !== null) return null; file = v; k++; }
    else if (['-f', '--raw-field', '-F', '--field'].includes(x)) { const eq = v?.indexOf('=') ?? -1; if (eq < 1 || ((x === '-F' || x === '--field') && v[eq + 1] === '@') || !put(v.slice(0, eq), v.slice(eq + 1))) return null; k++; }
    else if (!x.startsWith('-') && endpoint === null) endpoint = x;
    else return null;
  }
  const m = /^\/?repos\/([\w.-]+|\{owner\})\/([\w.-]+|\{repo\})\/pulls$/.exec(endpoint ?? ''); if (!m) return null;
  if (!(m[1] === '{owner}' && m[2] === '{repo}') && `${m[1]}/${m[2]}`.toLowerCase() !== originRepo(root)) return null;
  if (file !== null) { // the whole request is in the file
    if (f.size) return null;
    try { const j = JSON.parse(readFileSync(resolve(cwd || process.cwd(), file), 'utf8')); for (const [k, v] of Object.entries(j)) if (!put(k, v)) return null; } catch { return null; }
  }
  return f.has('head') && f.has('base') ? f : null;
}
// The install-integration form a command is, or null. Judging the CHANGE is `integrationAllowed`.
export function integrationForm(payload, local, ctx = {}) {
  let command = String(payload?.tool_input?.command ?? ''); if (payload?.tool_name !== 'Bash') return null;
  const cd = CD.exec(command); if (cd) { if (!(ctx.root && sameDir(ctx, cd[1] ?? cd[2] ?? cd[3]))) return null; command = cd[4]; }
  const a = wordsText(command);
  if (a?.length) {
    const [c, sub, ...args] = a;
    if (c === 'git' && ((sub === 'switch' && args[0] === '-c') || (sub === 'checkout' && args[0] === '-b')) && args.length === 2 && refName(args[1]) && !/^reboot\/issue-/.test(args[1])) return { form: 'branch' }; // a local ref: it writes nothing and confers nothing
    if (c === 'git' && sub === 'add') { const paths = args[0] === '--' ? args.slice(1) : args; if (paths.length && paths.every((x) => !x.startsWith('-') && !/[*?\[\\]/.test(x))) return { form: 'add', paths }; }
    if (c === 'git' && sub === 'commit' && args.length === 2 && args[0] === '-m' && args[1]) return { form: 'commit' };
    // Push and pull request: from a branch that is not the default branch, to that same branch name. A push of the default branch would integrate without the owner.
    const offDefault = () => { const d = local.branch && ctx.root ? installDefaultBase(ctx.root()) : null; return d && d !== `origin/${local.branch}` ? d.replace(/^origin\//, '') : null; };
    if (c === 'git' && sub === 'push') { const r = args.filter((x) => !['-u', '--set-upstream'].includes(x)); if (r.length === 2 && r[0] === 'origin' && r[1] === local.branch && refName(r[1]) && offDefault()) return { form: 'push' }; }
    if (c === 'gh' && ((sub === 'pr' && args[0] === 'create') || sub === 'api') && ctx.root) {
      const f = prRequest(sub, args, ctx.root(), ctx.cwd); if (!f) return null;
      const base = offDefault(); if (!base) return null;
      if ((f.get('head') ?? local.branch) !== local.branch || (f.get('base') ?? base) !== base) return null;
      if (!claimRefs(`${f.get('title') ?? ''}\n${f.get('body') ?? ''}`).length) return { form: 'pr', branch: local.branch };
    }
  }
  return null;
}
export function integrationAllowed(form, root) {
  if (!form) return { ok: false };
  if (form.form === 'branch') return { ok: true, what: 'creating a local branch' };
  const rec = (() => { try { return JSON.parse(readFileSync(join(root, '.ldl/manifest.json'), 'utf8')); } catch { return null; } })(); if (!rec || !Array.isArray(rec.files) || !installFiles(rec)) return { ok: false, why: 'no usable install record' };
  if (form.form === 'add') { const names = new Set([...rec.files.map((x) => x.dest), '.ldl/manifest.json', 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json', '.codex/hooks.json']); const other = form.paths.find((x) => !names.has(x.replace(/^\.\//, ''))); return other ? { ok: false, why: `${other} is not an LDL install file` } : { ok: true, what: 'staging LDL install files by exact name' }; }
  if (form.form === 'pr') { // the pull request proposes the remote branch, so it must be the commit judged here
    let same = false; try { same = gitStr(root, ['ls-remote', 'origin', `refs/heads/${form.branch}`]).split(/\s/)[0] === gitStr(root, ['rev-parse', 'HEAD']).trim(); } catch { same = false; }
    if (!same) return { ok: false, why: 'the pushed branch is not the commit checked out here' };
  }
  const r = installOnlyChange(root, form.form === 'commit' ? 'index' : 'head');
  return r.ok ? { ok: true, what: form.form === 'commit' ? 'committing only the verified LDL install' : form.form === 'push' ? 'pushing a branch that carries only the verified LDL install' : 'a pull request that carries only the verified LDL install' } : r;
}

// Resolve existing symlinks while permitting ordinary creation below a not-yet-created directory.
const canonicalTarget = (path) => {
  const suffix = []; let cursor = path;
  for (;;) {
    try { return join(realpathSync(cursor), ...suffix); }
    catch (e) { if (e.code !== 'ENOENT') throw e; const parent = resolve(cursor, '..'); if (parent === cursor) throw e; suffix.unshift(cursor.split(/[\\/]/).at(-1)); cursor = parent; }
  }
};
const notRepo = (e) => /not a git repository/i.test(String(e?.stderr || e?.message || ''));
const nearestDir = (p) => { let d = resolve(p, '..'); while (!existsSync(d) && dirname(d) !== d) d = dirname(d); return d; };
const inside = (root, path) => { const r = relative(root, path); return !r || (!r.startsWith('..') && !isAbsolute(r)); };
const decode = (rows, login) => rows.filter((x) => x.user?.login === login).flatMap((x) => {
  const m = [...String(x.body || '').matchAll(/^<!-- reboot-record (.*) -->\s*$/gm)].pop();
  try { return m ? [JSON.parse(m[1])] : []; } catch { return []; }
});

// Dependency seam is an injected subprocess runner, never a production environment bypass.
export function entryIO(cwd = process.cwd(), exec = execFileSync) {
  const metrics = { processes: 0, remoteReads: 0, remoteWrites: 0 };
  const run = (c, a, opts = {}) => {
    metrics.processes++;
    if ((c === 'gh' && a[0] === 'api') || (c === 'git' && ['ls-remote', 'fetch'].includes(a[0]))) metrics.remoteReads++;
    if (c === 'git' && a[0] === 'push') metrics.remoteWrites++;
    return exec(c, a, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: ENTRY_TIMEOUT, maxBuffer: 16 << 20, ...opts }).trim();
  };
  const git = (...a) => run('git', a);
  const api = (p, paged = false) => {
    if (paged) return ghPages((path, ...a) => run('gh', ['api', path, ...a]), p);
    return JSON.parse(run('gh', ['api', p]));
  };
  const object = (sha) => { try { git('cat-file', '-e', `${sha}^{commit}`); } catch { git('fetch', '--quiet', 'origin', sha); } return git('log', '--reverse', '--format=%B%x00', sha); };
  return { git, api, object, metrics, run };
}
// Outside any checkout this throws (not LDL work). A detached HEAD throws too unless `detached` is set, in which case the branch is null: the guard then relies on the session's entry, hints and
// the open PR, and holds when none identifies the work (a detached HEAD is not a way around the guard).
export function localContext(io, { detached = false } = {}) {
  const root = realpathSync(io.git('rev-parse', '--show-toplevel'));
  let branch; try { branch = io.git('symbolic-ref', '--quiet', '--short', 'HEAD'); } catch (e) { if (!detached) throw e; branch = null; }
  return { root, branch };
}
const hintFile = (root, session) => join(tmpdir(), 'ldl-entry-sessions', createHash('sha256').update(`${root}\0${session}`).digest('hex') + '.json');
const branchHintFile = (root, branch) => join(tmpdir(), 'ldl-entry-sessions', createHash('sha256').update(`${root}\0branch\0${branch}`).digest('hex') + '.json');
// Issue #381: authorization belongs to the work, not the session. An entry is found by session id, or (for another session id in the same checkout) by the branch it was entered for.
// Either is only a locator: the plan and Checkpoint 1 are read live on every check.
export function savedAssignment(root, session, branch = null) {
  try { return JSON.parse(readFileSync(hintFile(root, session), 'utf8')); } catch { /* try the branch */ }
  try { const a = JSON.parse(readFileSync(branchHintFile(root, branch), 'utf8')); return branch && a.branch === branch ? a : null; } catch { return null; }
}
export function saveAssignment(root, session, identity) {
  const f = hintFile(root, session); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, JSON.stringify(identity));
  if (identity.branch) writeFileSync(branchHintFile(root, identity.branch), JSON.stringify(identity));
}

// Issue #381 (subtractive redesign). Authority (the Issue's plan and the checkpoint chain) is always read: three reads. Discovery (PRs, claims, Checkpoint 2, branch ownership) is read only for
// `enter`, which reports it; the hook never reads it. Nothing is written and nothing is cached: no permission, TTL or stored pass.
export function gatherEntry(n, { io, branch, sourceBranch = branch, root, session, discover = false }) {
  if (!Number.isSafeInteger(Number(n)) || Number(n) < 1) throw new Error('an explicit positive Issue number is required');
  n = Number(n);
  if (discover && branch !== 'HEAD') io.git('check-ref-format', '--branch', branch);
  const remote = io.git('remote', 'get-url', 'origin');
  const repo = remote.replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('origin is not a supported GitHub repository');
  const issue = io.api(`repos/${repo}/issues/${n}`);
  if (issue.number === n && issue.pull_request) return { issue: { ...issue, body: issue.body || '' }, repo, branch, root, session, pullRequest: true, checkpoints: [], parentAuth: null }; // Issue #526: a PR is not an Issue; see prEntry
  if (issue.number !== n || typeof issue.body !== 'string' || !['open', 'closed'].includes(issue.state)) throw new Error('malformed Issue response');
  let prs = [];
  if (discover) {
    const prsRaw = io.api(`repos/${repo}/pulls?state=open&per_page=100`, true);
    if (prsRaw.some((p) => !Number.isInteger(p.number) || !p.head?.ref || !p.head?.sha || p.body !== null && typeof p.body !== 'string')) throw new Error('malformed PR response');
    prs = prsRaw.map((p) => ({ number: p.number, headRef: p.head.ref, head: p.head.sha, body: p.body || '', createdAt: p.created_at }));
  }
  const ck = `refs/heads/ckpt/issue-${n}`, cl = `refs/heads/claim/issue-${n}`;
  const sourceHint = discover ? savedAssignment(root, session) : null;
  const sourceClaim = sourceHint?.branch === sourceBranch && sourceHint.issue !== n ? `refs/heads/claim/issue-${sourceHint.issue}` : null;
  const want = discover ? [ck, cl, `refs/heads/${branch}`, ...(sourceClaim ? [sourceClaim] : [])] : [ck];
  const refs = new Map(io.git('ls-remote', '--heads', 'origin', ...want).split('\n').filter(Boolean).map((l) => {
    const [sha, ref] = l.split(/\s+/); if (!/^[a-f0-9]{40,64}$/.test(sha) || !ref) throw new Error('malformed ref response'); return [ref, sha];
  }));
  const raw = refs.has(ck) ? io.object(refs.get(ck)) : '';
  for (const t of raw.split('\0').map((x) => x.trim()).filter(Boolean)) {
    const r = JSON.parse(t);
    // `implementation-entry` is a historical record type (written before the subtractive redesign); it is tolerated on the chain and never read for a decision.
    if (!r || !['checkpoint', 'implementation-entry', 'dependency-recovery', 'instruction-attempt', 'scope-recovery'].includes(r.type) || (r.type === 'checkpoint' && (![1, 2].includes(r.n) || !['awaiting', 'released'].includes(r.state)))) throw new Error('malformed authority chain');
  }
  const chain = parseChain(raw);
  let login;
  const identity = () => { login ??= io.api('user').login; if (!login) throw new Error('unavailable authenticated identity'); return login; };
  // A checkpoint on the append-only chain always supersedes legacy comments; no need to read them again.
  const checkpoints = cpState(chain, 1).state !== 'none' ? chain : mergeRecords(decode(io.api(`repos/${repo}/issues/${n}/comments?per_page=100`, true), identity()), chain);
  // Issue #252: an Issue with no plan and no Checkpoint 1 of its own may be an Engineering Child of a Parent whose released plan maps it. Authority is then the Parent's released plan, the mapping and
  // assignment as they read NOW, and verified prerequisites (lib/parent-map.mjs parentAuthority, the one decision landing and PR discovery share). An Issue with its own plan or record keeps its own lifecycle.
  let parentAuth = null;
  if (cpState(checkpoints, 1).state === 'none' && planHeadingCount(issue.body) === 0) {
    const chainFor = (m) => { const line = io.git('ls-remote', '--heads', 'origin', `refs/heads/ckpt/issue-${m}`).split('\n').filter(Boolean)[0]; const c = parseChain(line ? io.object(line.split(/\s+/)[0]) : ''); return cpState(c, 1).state !== 'none' ? c : mergeRecords(decode(io.api(`repos/${repo}/issues/${m}/comments?per_page=100`, true), identity()), c); };
    try { parentAuth = parentAuthority({ child: n, io: { base: () => io.api(`repos/${repo}`).default_branch, get: (q) => io.api(`repos/${repo}/${q}`), list: (q) => io.api(`repos/${repo}/${q}${q.includes('?') ? '&' : '?'}per_page=100`, true), records: (m) => (m === n ? checkpoints : chainFor(m)) } }); } catch { parentAuth = null; }
    if (parentAuth && !parentAuth.applies) parentAuth = null;
  }
  if (!discover) return { issue, repo, branch, root, session, discovered: false, tip: null, prs, associated: [], pr: null, cp2: { state: 'none' }, checkpoints, parentAuth };
  let tip = null;
  if (refs.has(cl)) { const lines = io.object(refs.get(cl)).split('\0').map((x) => x.trim()).filter(Boolean); tip = JSON.parse(lines.at(-1)); if (tip?.type !== 'claim' || tip.issue !== n || !['held', 'released'].includes(tip.state) || (tip.branch != null && typeof tip.branch !== 'string')) throw new Error('malformed claim'); }
  const associated = prs.filter((p) => (p.headRef === branch || p.headRef === sourceBranch)).flatMap((p) => claimRefs(p.body));
  const named = /^reboot\/issue-(\d+)$/.exec(branch)?.[1]; if (named) associated.push(Number(named));
  if (tip?.branch === branch) associated.push(n);
  const sourceNamed = /^reboot\/issue-(\d+)$/.exec(sourceBranch)?.[1]; if (sourceNamed) associated.push(Number(sourceNamed));
  if (sourceClaim && refs.has(sourceClaim)) { const r = JSON.parse(io.object(refs.get(sourceClaim)).split('\0').map((x) => x.trim()).filter(Boolean).at(-1)); if (r.type !== 'claim') throw new Error('malformed source claim'); if (r.state === 'held' && r.branch === sourceBranch) associated.push(sourceHint.issue); }
  const open = prsFor(prs, n), pr = open.find((p) => p.headRef === branch) || open[0] || null;
  const prRecords = pr ? decode(io.api(`repos/${repo}/issues/${pr.number}/comments?per_page=100`, true), identity()) : [];
  const cp2 = cpState(prRecords, 2);
  let branchAt = null, adopts = null, integrated = false;
  if (tip?.branch && tip.branch !== branch) {
    const ref = io.git('ls-remote', '--heads', 'origin', `refs/heads/${tip.branch}`).split(/\s+/)[0];
    if (ref) { io.object(ref); branchAt = Number(io.git('show', '-s', '--format=%ct', ref)) * 1000; try { io.git('merge-base', '--is-ancestor', ref, 'HEAD'); adopts = true; } catch { adopts = false; }
      integrated = tip.state === 'held' && tip.owner !== session && branchIntegrated(tip.branch, root); }
  }
  return { issue, repo, branch, root, session, discovered: true, tip, prs, associated: [...new Set(associated)], pr, cp2, checkpoints, branchAt, adopts, integrated, parentAuth };
}

// `reasons` are authorization facts and the only thing that holds an operation: the applicable plan is missing, ambiguous, invalid or changed, or Checkpoint 1 is not released for it. `notes` are
// continuity facts (existing PR, competing PR, branch or claim ownership, closed Issue, Campaign record, Checkpoint 2): they tell a session where the work stands so it continues it, and never stop
// anything. Checkpoint 2 is not read by the hook; it stops integration (`checkpoint --pr`, review, `land`), not work. Duplicate PRs are stopped at PR creation and at `land`.
export function entryDecision(s, { expectedPlan = null } = {}) {
  const plan = parsePlan(s.issue.body), cp = cpState(s.checkpoints, 1), reasons = [], notes = [];
  const phase = /\*\*Applicable phase:\*\*\s*([^\n]+)/i.exec(plan.text || '')?.[1]?.trim() || 'current engineering plan';
  const via = s.parentAuth?.applies ? s.parentAuth : null; // Issue #252: a mapped Engineering Child is entered through its Parent's released plan
  if (via) {
    if (!via.ok) reasons.push(...via.reasons.map((r) => `Parent #${via.parent ?? '?'} mapping: ${r}`), `next (engineering's, not a founder question): the Child is entered only under its Parent's released plan; if the mapping or an assignment changed, engineering re-presents the Parent plan (\`node reboot.mjs checkpoint ${via.parent ?? '<Parent>'}\`); if a prerequisite is not complete, work its Child first`);
    else notes.push(`covered by Parent #${via.parent}'s released plan ${String(via.plan).slice(0, 12)} through its verified Child mapping; this Child's PR still stops at its own Checkpoint 2`);
  } else {
  if (planHeadingCount(s.issue.body) !== 1) reasons.push(PLAN_HEADING_REASON);
  if (!plan.ok) reasons.push(`invalid plan: ${plan.errors.join('; ')}`);
  if (expectedPlan && expectedPlan !== plan.hash) reasons.push('the applicable plan changed since assignment; review/reconstruct its identity');
  if (cp.state !== 'released' || cp.rec?.plan !== plan.hash) {
    reasons.push(`Checkpoint 1 is ${cp.state} for ${cp.rec?.plan || 'no plan'}, not released for ${plan.hash || 'current plan'}`);
    // Issue #357 (#432 incident, 2026-12-11): an awaiting plan the founder may already have released with `Please work on #N` was a dead end here; name the engineering route `release` itself uses (it recovers a scope-refused kickoff with `recover-scope`). No authority, state or command is added.
    if (cp.state === 'awaiting' && cp.rec?.plan === plan.hash) reasons.push(`next (engineering's, not a founder question): if the founder already gave \`Please work on #${s.issue.number}\` after this plan was reported, run \`node reboot.mjs release ${s.issue.number} --by "<that instruction, quoted>"\`; if they gave it before this plan existed, and only where delegated review is adopted for this repository, it is the assignment under which \`node reboot.mjs semantic ${s.issue.number} --by "<that instruction, quoted>"\` has an independent reviewer judge the plan; a refusal for unrecorded scope names \`recover-scope ${s.issue.number} --presented ${plan.hash} --evidence "<provenance>"\`, which applies that recorded instruction with no repeat. Look for the instruction in durable evidence first (an \`instruction-attempt\` on the checkpoint chain, the Issue and PR records, the earlier session's transcript); not finding it shows only that release is not established here, not that the founder withheld it. Ask the founder once for \`Please work on #${s.issue.number}\` only when that search finds nothing, and never release on your own assertion`);
    // Issue #387 (2026-11-30 incident): a plan edited after its release held every operation, the repair included, and the text named no repair. Name it; no authority, state or command is added.
    if (cp.state === 'released' && cp.rec?.plan && plan.hash) reasons.push(`the plan was edited after its release. Choose the route yourself; this is not a question for the founder: if the edit is yours or unintended, restore the Issue plan text to ${cp.rec.plan}; otherwise, or when you cannot tell who made it, present the live plan with \`node reboot.mjs checkpoint ${s.issue.number}\` (always permitted; it records the plan as awaiting and releases nothing). The permitted edit is \`gh api repos/OWNER/REPO/issues/${s.issue.number} -X PATCH --input FILE\` with FILE exactly {"body": "..."} written with the Write tool (a \`-F body=@FILE\` form, another field or another endpoint stays held). The founder's own release then clears it (or, only where delegated review is adopted for this repository, \`semantic ${s.issue.number}\`); other permitted work continues meanwhile`);
  }
    const d = planState({ issue: s.issue.number, body: s.issue.body, records: s.checkpoints });
    if (d.state !== 'released') reasons.push(`diagnosis: ${d.summary}; next: ${d.next}${d.changed ? `; differs from the recorded text: removed ${JSON.stringify(d.changed.removed)}, added ${JSON.stringify(d.changed.added)}` : ''}`);
  } // end: an Issue entered under its own plan
  if (s.issue.state !== 'open') notes.push('owning Issue is not open');
  if (cp.rec?.campaign) notes.push('this is a Campaign record: ordinary session entry does not replace its activated driver authority');
  if (s.cp2?.state === 'awaiting' && !reasons.length) notes.push(C2_STANDING);
  if (s.discovered !== false) {
    if (s.associated.some((n) => n !== s.issue.number)) notes.push(`other Issue association on this branch/PR: ${s.associated.map((n) => '#' + n).join(', ')}`);
    const open = prsFor(s.prs, s.issue.number);
    if (open.length > Math.max(1, multiAllowance(s.tip?.multi))) notes.push('competing implementation PRs exist; continue one of them, do not add another');
    if (open.length && !open.some((p) => p.headRef === s.branch)) notes.push(`existing PR #${open[0].number} is on ${open[0].headRef}; continue it (git fetch origin ${open[0].headRef}:${open[0].headRef}, then git switch --no-guess ${open[0].headRef}); do not create parallel work`);
    const cl = decideClaim({ n: s.issue.number, me: s.session, now: Date.now(), tip: s.tip, prs: s.prs, branch: s.branch, branchAt: s.branchAt, adopts: s.adopts, integrated: !!s.integrated });
    if (cl.outcome === 'HELD') notes.push(cl.next);
  }
  return { allowed: !reasons.length, state: reasons.length ? 'ENTRY_HELD' : 'ENTRY_ALLOWED', issue: s.issue.number, repo: s.repo, phase: via ? `Child of Parent #${via.parent}` : phase, plan: via ? via.plan : plan.hash, checkpoint: via ? (via.ok ? 'released (Parent plan)' : 'not covered by the Parent plan') : cp.state, checkpointPlan: via ? via.plan : cp.rec?.plan || null, preCodeAuthorized: via ? via.ok : cp.state === 'released' && cp.rec?.plan === plan.hash && plan.ok, branch: s.branch, pr: s.pr ? { number: s.pr.number, head: s.pr.head } : null, checkpoint2: s.pr ? s.cp2.state : null, reasons, notes, limits: 'Shared-identity authorization assertions and check-to-action races remain. No checkpoint release is granted.' };
}
// Issue #526: `Issues and PRs share one sequence`, and a session told to continue or merge PR #P was held for a plan no PR has. The PR's authority is its owning
// Issue's released plan, here or in another repository of the same account. No owner, an unreleased owner or a PR closed without merge holds; a merged PR is
// reported so it is not replayed. Review and Checkpoint 2 still stop integration where they did (`land`), not here.
export function prEntry(s, { io, check }) {
  const n = s.issue.number, pr = io.api(`repos/${s.repo}/pulls/${n}`);
  if (pr.number !== n || !pr.head?.sha || !pr.head.ref) throw new Error('malformed PR response');
  const get = (p) => io.api(p), list = (p) => io.api(p, true), reasons = [], notes = [];
  const { local } = ownerRefs(pr.body, s.repo), named = /^reboot\/issue-(\d+)$/.exec(pr.head.ref)?.[1];
  const locals = [...new Set([...local, ...(named ? [Number(named)] : [])])].filter((m) => m !== n);
  const foreign = locals.length ? [] : foreignOwners({ body: pr.body, slug: s.repo, pr: n, get, list });
  if (pr.merged_at) reasons.push(`PR #${n} is already merged (${String(pr.merge_commit_sha || '').slice(0, 8)}): there is nothing to implement or merge again. Confirm the result with reads and reconcile its owner. ${locals.length ? `Work still owed is entered as that Issue (${locals.map((m) => `\`enter ${m}\``).join(', ')})` : 'Work still owed belongs to the owning Issue in its own repository; do not enter its number here, where it names something else'}`);
  else if (pr.state !== 'open') reasons.push(`PR #${n} was closed without merging; it is not continued (find what superseded it)`);
  for (const m of locals) { const d = check(m); if (!d.allowed) reasons.push(...d.reasons.map((r) => `owner #${m}: ${r}`)); else notes.push(...(d.notes || []).map((t) => `owner #${m}: ${t}`)); }
  for (const f of foreign) if (!f.ok) reasons.push(`owner ${f.repo}#${f.n}: ${f.why}`); else if (f.state !== 'open') notes.push(`owner ${f.repo}#${f.n} is not open`);
  const owners = [...locals.map((m) => `#${m}`), ...foreign.map((f) => `${f.repo}#${f.n}`)];
  if (!owners.length) reasons.push(`#${n} is a pull request, not an Issue, and no owning Issue is established for it (it has no plan of its own): the PR body names it (\`Implements #N\` here, or \`Refs owner/repo#N\` for an Issue in another repository of this account that links this PR in its body)`);
  return { allowed: !reasons.length, state: reasons.length ? 'ENTRY_HELD' : 'ENTRY_ALLOWED', issue: n, repo: s.repo, phase: `PR #${n}${owners.length ? ` owned by ${owners.join(', ')}` : ''}`, plan: foreign[0]?.plan ?? null, checkpoint: reasons.length ? 'not established' : 'released (owning Issue)', preCodeAuthorized: !reasons.length, branch: pr.head.ref, pr: { number: n, head: pr.head.sha }, owners, reasons, notes, limits: 'Shared-identity authorization assertions and check-to-action races remain. No checkpoint release is granted.' };
}
export function checkEntry(n, { io = entryIO(), branch, root, session = 'session', sourceBranch, expectedPlan, discover = false } = {}) {
  const started = performance.now(); let s, d;
  try {
    const local = root && branch ? { root, branch } : localContext(io);
    s = gatherEntry(n, { io, branch: branch || local.branch, root: root || local.root, session, sourceBranch: sourceBranch || local.branch, discover });
    d = s.pullRequest ? prEntry(s, { io, check: (m) => { const o = gatherEntry(m, { io, branch: s.branch, root: s.root, session }); return o.pullRequest ? { allowed: false, reasons: [`#${m} is a pull request, not an owning Issue`] } : entryDecision(o); } }) : entryDecision(s, { expectedPlan });
  }
  catch (e) {
    // A programming defect in this guard (ReferenceError/TypeError) is not "authority unreadable": it propagates so the launcher holds the operation WITH the repair exemption for lib/ and test/ (the #377 lockout). IO, timeout and malformed data stay unreadable and held.
    if (e instanceof ReferenceError || e instanceof TypeError) throw e;
    return { allowed: false, unavailable: true, state: 'ENTRY_HELD', issue: Number(n) || null, reasons: [`authority/context unavailable: ${redactSecrets(String(e.message)).split('\n')[0]}`], notes: [], metrics: { ...io.metrics, elapsedMs: performance.now() - started } };
  }
  return { ...d, metrics: { ...io.metrics, elapsedMs: performance.now() - started } };
}

const advise = (text) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `LDL (advisory, nothing was blocked): ${text}` } });
// Issue #381, founder decision "hold the action, not the session": when authorization for a substantive operation cannot be established, hold THAT operation and nothing else, and first try to
// establish it from durable state. Uncertainty is never permission, and it is never a reason to confine the session.
//  1. Identify the work the operation serves, cheapest source first (a source only ever LOCATES work; the plan and Checkpoint 1 are read live and decide):
//     the operation's own PR text, a `reboot/issue-N` branch, the entry for this checkout and branch (any session id), `Please work on #N` prompt hints, then the open PR whose head is the current branch
//     (one remote read, only when nothing local identifies the work). A fresh session with no local trace is held for that operation and `enter N` (or its prompt) resolves it.
//  2. Identified: Checkpoint 1 not released for the current plan holds the operation (Checkpoint 2 holds nothing here). Issues named together by one source must ALL be authorized; of several
//     prompt instructions only the latest counts (earlier ones are history).
//     Continuity facts (existing PR/claim, closed Issue) are notes, never a hold.
//  3. Authority unreadable: held and retryable, with the cause named; it is not an authorization decision and asks nothing of the founder.
//  4. Not identifiable by any source: held, with the one step that resolves it (`enter N`, which needs no new founder approval when the plan is released) and, only if no Issue covers the work, the
//     question for the founder. A path outside every checkout is not LDL work and is never held.
export const MAX_CANDIDATES = 3;
const slugOf = (io) => io.git('remote', 'get-url', 'origin').replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').replace(/^.*\/git\//, '');
// Issue #526: a PR naming an owner in another repository is itself the work identified (its owner's number means nothing here).
const prIssuesOnBranch = (io, branch) => { const slug = slugOf(io); return io.api(`repos/${slug}/pulls?state=open&per_page=100`, true).filter((p) => p.head?.ref === branch).flatMap((p) => { const o = ownerRefs(p.body, slug); return o.foreign.length && !o.local.length ? [p.number] : claimRefs(p.body || ''); }); };
export function guardEntry(payload, { cwd = process.cwd(), session = payload.session_id || 'session', hints = [], io = entryIO(cwd), check = checkEntry } = {}) {
  // Issue #544: Codex edits through `apply_patch`, which is not one of the edit tool names. Each file it names is judged as an edit of that file, so both hosts are held alike.
  if (payload?.tool_name === 'apply_patch') {
    const patch = String(payload.tool_input?.command ?? payload.tool_input?.input ?? payload.tool_input?.patch ?? '');
    const paths = [...new Set([...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => resolve(payload.cwd || cwd, m[1])))];
    let advice = null;
    for (const file_path of paths.length ? paths : [undefined]) {
      const out = guardEntry({ ...payload, tool_name: 'Edit', tool_input: { file_path } }, { cwd, session, hints, io, check });
      if (out?.hookSpecificOutput?.permissionDecision === 'deny') return deny(out.hookSpecificOutput.permissionDecisionReason.replace(/^LDL session-entry guard \(not a provider\/sandbox denial\): /, '').replace(/\bEdit classified\b/, 'apply_patch classified'));
      advice ||= out;
    }
    return advice;
  }
  const op = operation(payload, { cwd, root: () => realpathSync(io.git('rev-parse', '--show-toplevel')), slug: () => slugOf(io) });
  if (op.kind === 'merge') return deny('a direct merge into the default branch is not the session route. Land the PR with `git ldl land <PR>`: it merges only after the recorded checkpoints and an independent review of the current head by a participant that did not write it, pinned to that head. Only this operation is held: review, corrections, verification and other work continue. If the founder merges by hand on GitHub, run `git ldl land <PR> --verified "<per-criterion evidence>"` afterwards (close-only).');
  if (op.kind !== 'implementation') return null; // reads, navigation, maintenance, driver routes and PR creation take no entry check here
  // Only git's explicit "not a git repository" means "not LDL work". Any other failure (git missing, timeout, dubious ownership, lock) is an unreadable context: uncertainty is not permission, so the operation is held.
  const cannotRead = (what, e) => deny(`${payload.tool_name} classified as ${op.kind}; the local context (${what}) could not be read (${String(e?.stderr || e?.message || e).split('\n')[0].slice(0, 160)}), so whether this operation serves authorized work is unknown. Only this operation is held: retry shortly; reads, planning and navigation stay available if Bash is not itself held.`);
  let local;
  try { local = localContext(io, { detached: true }); } catch (e) { if (notRepo(e)) return null; return cannotRead('checkout', e); }
  { // Issue #443: the installation's own integration has no Issue; it passes only as exactly the verified install.
    const form = integrationForm(payload, local, { cwd, root: () => local.root }), ok = form ? integrationAllowed(form, local.root) : null;
    if (ok?.ok) return form.form === 'branch' ? null : advise(`LDL install integration (${ok.what}) is not held: it needs no Issue. The repository owner merges it; LDL is not operational until the install is on the default branch.`);
  }
  if (op.path) {
    let actual;
    try { actual = canonicalTarget(resolve(cwd, op.path)); } catch (e) { return cannotRead('target path', e); }
    if (!inside(local.root, actual)) {
      // A different Git checkout is evaluated against ITS assignment; a path outside every checkout is not LDL work.
      let other, targetLocal;
      try { other = entryIO(nearestDir(actual)); targetLocal = localContext(other, { detached: true }); } catch (e) { if (notRepo(e)) return null; return cannotRead('target checkout', e); }
      if (targetLocal.root === local.root) return null;
      return guardEntry({ ...payload, tool_input: { ...payload.tool_input, file_path: actual, notebook_path: actual } }, { cwd: targetLocal.root, session, io: other, hints: [], check });
    }
  }
  const targetBranch = op.branch || local.branch || 'HEAD'; // 'HEAD' = detached: no branch to identify or look up
  const saved = savedAssignment(local.root, session, targetBranch);
  const branchIssue = /^reboot\/issue-(\d+)$/.exec(targetBranch)?.[1];
  // Tiers, not a union: what the operation itself names (its PR text, a `reboot/issue-N` branch it targets) outranks the session's saved entry, so an authorized entry for one Issue never
  // covers an operation that names another Issue. Issues named together within the explicit tier must all be authorized.
  const explicit = [...new Set([...(op.issues || []), ...(branchIssue ? [Number(branchIssue)] : [])])];
  const strong = explicit.length ? explicit : saved ? [saved.issue] : [];
  const via = [];
  let candidates = strong, cause = null;
  if (candidates.length) via.push('operation, branch or entry');
  if (!candidates.length && hints.length) { candidates = [hints.at(-1)]; via.push('latest prompt hint'); } // the latest instruction is the current assignment; earlier ones are history
  if (!candidates.length && targetBranch !== 'HEAD') { try { candidates = [...new Set(prIssuesOnBranch(io, targetBranch))]; if (candidates.length) via.push(`open PR on ${targetBranch}`); } catch (e) { cause = String(e.message || e).split('\n')[0]; } }
  candidates = candidates.slice(-MAX_CANDIDATES);
  // Every hold names LDL as its source and the classified operation (tool and class only, never the raw input), says what stays available and what resolves it.
  const held = (text) => deny(`${payload.tool_name} classified as ${op.kind}; ${text} Only this operation is held: reads, planning, navigation, \`node reboot.mjs enter|checkpoint|release\` and other work stay available, and the session is not locked.`);
  // Issue #381: with no identifiable work, a verification run proceeds beside the step that identifies the work, but only when it is positively established code (`verificationRun` and
  // `establishedCode` above): a closed runner whose entry point already exists tracked and unmodified. Command-authored or unrecognized code, and every durable form, stays held.
  let notEstablished = null;
  if (!candidates.length && op.verification) {
    let est; try { est = establishedCode(io, cwd, local.root, op.verification.files, { cdRoot: op.cdRoot, payloadCwd: payload.cwd || null }); } catch (e) { est = { ok: false, why: 'the checkout could not be read' }; }
    if (est.ok) return advise(`no authorized work is identified yet, so this ${payload.tool_name} run of existing tracked code was not held; edits, commits, pushes and PRs still wait. To identify the work run \`node reboot.mjs enter N\` (find an owner with \`gh api -X GET search/issues -f "q=repo:OWNER/REPO is:issue TERMS"\`).`);
    notEstablished = `this looks like a test or build run, but ${est.why}, so it is not established code`;
  } else if (!candidates.length && op.kind === 'implementation' && !op.path) notEstablished = 'a shell command that is not a literal run of existing committed code (inline code, a wrapper, a pipe, a redirect or an unlisted program can carry code the session wrote) is not verification';
  if (!candidates.length) {
    return held((notEstablished ? `${notEstablished}; ` : '') + (cause ? `which work this serves could not be established because live state could not be read (${cause}); uncertainty is not permission, so this operation waits. Retry once GitHub is reachable (\`node reboot.mjs enter N\` reads the same state and waits the same way); no founder action is needed.`
      : `which authorized work this serves could not be established (checked the operation, branch ${targetBranch}, the entry for this checkout and branch, prompt hints and open PRs on the branch). Run \`node reboot.mjs enter N\` for the Issue this work implements; it needs no new founder approval when that plan is already released and continues the existing PR if there is one. If no Issue covers this work, that is intake, not a founder question: search open and closed Issues for an owner (REST, which works where GraphQL is refused with HTTP 403: \`gh api -X GET search/issues -f "q=repo:OWNER/REPO is:issue TERMS"\`; \`gh issue list\` needs GraphQL), reuse the match, or create one with \`gh api repos/OWNER/REPO/issues -f title=T -f body=TEXT\` (or \`--input FILE\` with FILE exactly {"title": "...", "body": "..."} written with the Write tool; \`gh issue create\` also works where GraphQL does) and write its plan, then \`node reboot.mjs enter N\`. A failed or unreadable search is not an empty one: do not create a duplicate, retry when GitHub is reachable. Integrating the LDL install itself needs no Issue: a branch, staging the exact LDL files, one commit and push of them, and the pull request that carries only them are not held (a hold there means something else is in the change).`));
  }
  const results = candidates.map((n) => ({ n, d: check(n, { io, ...local, branch: targetBranch, sourceBranch: local.branch || 'HEAD', session }) }));
  // Every Issue the work is identified with must be authorized: if it may serve an unauthorized one, authorization is uncertain, and uncertainty is not permission.
  const open = results.filter((r) => !r.d.allowed);
  if (!open.length) { const notes = results.flatMap((r) => (r.d.notes || []).map((t) => `#${r.n}: ${t}`)); return notes.length ? advise(notes.join('; ')) : null; }
  // #444: even under a hold, a named regression can inspect the committed
  // baseline. Do not extend this to arbitrary build targets or dirty imports.
  if (op.verification && /^node --test test\/[\w-]+(?:\.[\w-]+)*\.test\.mjs$/.test(payload.tool_input.command)) {
    try {
      if (establishedCode(io, cwd, local.root, op.verification.files, { payloadCwd: payload.cwd }).ok &&
          !io.git('status', '--porcelain', '--ignored', '--untracked-files=normal')) {
        return advise('Only this committed regression test may run. Implementation remains held for ' + open.map(({ n }) => '#' + n).join(', ') + '.');
      }
    } catch { /* Cannot establish a clean baseline. Keep the original hold. */ }
  }
  const unreadable = open.filter((r) => r.d.unavailable), decided = open.filter((r) => !r.d.unavailable);
  const parts = [...decided.map((r) => `#${r.n}: ${r.d.reasons.join('; ')}`), ...(unreadable.length ? [`authorization for ${unreadable.map((r) => '#' + r.n).join(', ')} could not be read (${unreadable[0].d.reasons[0]}); that is not a decision on the plan, uncertainty is not permission, so the operation waits: retry once GitHub is reachable, no founder action is needed.`] : [])];
  return held(`${parts.join(' | ').replace(/\.$/, '')}. Work identified from: ${via.join(', ')}. Once the plan is released the work continues without a repeated approval.`);
}
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `LDL session-entry guard (not a provider/sandbox denial): ${reason}` } });
