// Issue #329: expose, deterministically, whether Codex will actually run this repository's guard hooks.
// Codex skips a project hook that is untrusted, and skips every project hook of an untrusted project, without any visible signal; a committed file cannot trust
// itself (trust is the user's own decision in their Codex config). So absence is detected here, from Codex's own hook engine (`app-server` `hooks/list`), never inferred.
//   node lib/codex-hooks.mjs check [--cwd DIR]    exit 0 ACTIVE; exit 1 NOT_PROTECTED (UNTRUSTED | NOT_LOADED | PARTIAL); exit 2 UNAVAILABLE (could not check: treat as unprotected)
// Issue #381 (subtractive redesign): an OPTIONAL read-only diagnostic. It is no launch gate and no startup requirement: the `exec` launcher (repository binding, probe-before-start, stop on non-ACTIVE) was removed. A session starts with plain `codex`;
// the guard hook decides each covered action, and this command only answers "will Codex run the guard hooks?" when someone wants to know. UNAVAILABLE says the question could not be answered, not that Codex cannot work.
// Read-only: it starts `codex app-server`, asks it to list hooks, and stops it. It changes no Codex configuration, trust, repository or GitHub state.
import { spawn, execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const COMMAND = 'node "$(git rev-parse --show-toplevel)/lib/claim-guard.mjs"';
const MATCHER = 'Bash|apply_patch|Edit|Write|MultiEdit|NotebookEdit|mcp__github__create_pull_request';
// The events whose hook runs lib/claim-guard.mjs, with the tools each must cover. PostToolUse delivers the correction after a change no earlier check could see (Issue #544).
const NEED = { userPromptSubmit: null, preToolUse: MATCHER.split('|'), postToolUse: ['Bash', 'apply_patch'] };
// On Windows Codex runs the installer's `commandWindows` form and may report that as the command.
const WINDOWS = `node -e "const c=require('child_process'),r=c.execFileSync('git',['rev-parse','--show-toplevel'],{encoding:'utf8'}).trim();process.exit(c.spawnSync(process.execPath,[r+'/lib/claim-guard.mjs'],{stdio:'inherit'}).status??1)"`;

// Pure: classify a `hooks/list` result for one workspace. `hooks` is that cwd's `hooks` array.
export function classify(hooks, cwd) {
  const mine = hooks.filter((h) => h.source === 'project' && h.sourcePath === join(cwd, '.codex', 'hooks.json') && (h.command === COMMAND || h.command === WINDOWS) && h.handlerType === 'command' && h.async === false);
  const good = (h) => h.enabled === true && h.trustStatus === 'trusted';
  // A consumer file may split one event's tools over several matcher groups, so coverage is judged over all of them together.
  const covers = (hs, tools) => (tools === null ? hs.some((h) => h.matcher === null) : tools.every((t) => hs.some((h) => String(h.matcher ?? '').split('|').includes(t))));
  const events = Object.entries(NEED);
  const by = Object.fromEntries(events.map(([event]) => [event, mine.filter((h) => h.eventName === event)]));
  const missing = events.filter(([e, tools]) => !covers(by[e], tools)).map(([e]) => e), inactive = events.filter(([e, tools]) => covers(by[e], tools) && !covers(by[e].filter(good), tools)).map(([e]) => e);
  const all = events.flatMap(([e]) => by[e]);
  if (!mine.length) return { state: 'NOT_LOADED', protected: false, why: 'Codex lists no guard hook for this workspace: the project is not trusted in Codex, or .codex/hooks.json is absent', fix: 'Trust this project in Codex (accept the trust prompt on launch, or set [projects."<path>"] trust_level = "trusted" in ~/.codex/config.toml), then trust the hooks (/hooks), then run this check again' };
  if (missing.length) return { state: 'PARTIAL', protected: false, why: `no guard hook for ${missing.join(', ')}`, fix: 'Restore .codex/hooks.json from the repository' };
  if (inactive.length) return { state: 'UNTRUSTED', protected: false, why: `guard hook not trusted or disabled for ${inactive.join(', ')}; Codex skips it silently and shell/file operations run with no entry check`, fix: 'In Codex run /hooks and trust the project hooks, then run this check again (or add [hooks.state."<key>"] trusted_hash = "<currentHash>" per hook to ~/.codex/config.toml)', hooks: all.map((h) => ({ key: h.key, currentHash: h.currentHash, trustStatus: h.trustStatus, enabled: h.enabled })) };
  return { state: 'ACTIVE', protected: true, why: 'Codex lists the expected project hooks as enabled and trusted', hooks: all.map((h) => ({ key: h.key, trustStatus: h.trustStatus })) };
}

export function listHooks(cwd, { bin = process.env.CODEX_BIN || 'codex', timeoutMs = 20000, env = process.env } = {}) {
  return new Promise((done) => {
    let child, out = '', settled = false;
    const end = (r) => { if (settled) return; settled = true; clearTimeout(t); try { child?.kill(); } catch { /* already gone */ } done(r); };
    const t = setTimeout(() => end({ error: `codex app-server did not answer within ${timeoutMs / 1000}s` }), timeoutMs);
    try { child = spawn(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { return end({ error: String(e.message || e) }); }
    child.on('error', (e) => end({ error: e.code === 'ENOENT' ? `Codex binary "${bin}" not found (set CODEX_BIN or put codex on PATH)` : String(e.message || e) }));
    child.on('close', () => end({ error: 'codex app-server exited before answering' }));
    child.stdout.on('data', (c) => {
      out += c;
      const m = out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x?.id === 2);
      if (m) {
        const hooks = m.result?.data?.[0]?.hooks;
        end(Array.isArray(hooks) ? { hooks } : { error: `hooks/list returned no hook inventory: ${JSON.stringify(m.error || '').slice(0, 200)}` });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.write([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ldl-codex-hooks-check', version: '1' } } }, { jsonrpc: '2.0', method: 'initialized' }, { jsonrpc: '2.0', id: 2, method: 'hooks/list', params: { cwds: [cwd] } }].map((m) => JSON.stringify(m)).join('\n') + '\n');
  });
}

export async function check(cwd, opts) {
  const r = await listHooks(cwd, opts);
  if (r.error) return { state: 'UNAVAILABLE', protected: false, why: `could not ask Codex which hooks it will run: ${r.error}; treat this workspace as UNPROTECTED`, fix: 'Install Codex >= 0.170 (hook engine) or run this on the machine that runs Codex' };
  const result = classify(r.hooks, cwd);
  if (result.protected) {
    try {
      if (statSync(join(cwd, 'lib', 'claim-guard.mjs')).isFile()) return result;
    } catch { /* missing guard */ }
    return { state: 'PARTIAL', protected: false, why: 'the trusted hook command has no guard script in this checkout', fix: 'Restore lib/claim-guard.mjs from the repository' };
  }
  return result;
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function main([mode, arg, value, ...rest]) {
  if (mode === 'check' && (arg === undefined || (arg === '--cwd' && value && !rest.length))) {
    let cwd = resolve(value || process.cwd());
    try { cwd = realpathSync(git(cwd, ['rev-parse', '--show-toplevel'])); } catch { /* report missing hooks */ }
    const result = await check(cwd);
    console.log(JSON.stringify({ ...result, cwd }));
    return result.protected ? 0 : result.state === 'UNAVAILABLE' ? 2 : 1;
  }
  console.error('usage: node lib/codex-hooks.mjs check [--cwd DIR]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
