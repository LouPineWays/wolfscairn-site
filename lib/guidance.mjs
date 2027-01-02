import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path, { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startupGraph, startupFindings } from './startup.mjs';

const cells = (line) => {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
};

const tokens = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function parseIndex(text) {
  const entries = [];
  for (const line of String(text).split('\n')) {
    if (!line.includes('|')) continue;
    const c = cells(line);
    if (c.every((x) => /^:?-{3,}:?$/.test(x))) continue;
    if (c[0].toLowerCase() === 'path') continue;
    if (typeof c[0] !== 'string' || !c[0]) throw new Error('index row has no path: ' + line);
    entries.push({ path: c[0], purpose: c[1] ?? '', terms: tokens(c[2] ?? ''), ...(c[3] ? { when: c[3].replace(/`/g, '') } : {}) });
  }
  return entries;
}

export function parseExclusions(text) {
  const m = String(text).split(/^## Exclusions\s*$/m)[1];
  if (!m) return [];
  return [...m.matchAll(/^[-*]\s+`?([^\s`]+)`?/gm)].map((x) => x[1]);
}

export function findGuidance(entries, query) {
  const q = new Set(tokens(Array.isArray(query) ? query.join(' ') : query ?? ''));
  if (!q.size) return [];
  const ranked = [];
  for (const e of entries) {
    const terms = new Set(Array.isArray(e.terms) ? e.terms.flatMap(tokens) : tokens(e.terms ?? ''));
    const purpose = new Set(tokens(e.purpose ?? ''));
    let score = 0;
    for (const t of q) score += (terms.has(t) ? 2 : 0) + (purpose.has(t) ? 1 : 0);
    if (score) ranked.push({ path: e.path, purpose: e.purpose, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return ranked.map(({ path, purpose }) => ({ path, purpose }));
}

// Repo-relative path with '/' separators (the form the index and the docs use) on every platform; a path outside `base` stays absolute.
export function relPosix(base, abs, p = path) {
  const rel = p.relative(base, abs);
  return rel === '' || rel === '..' || rel.startsWith('..' + p.sep) || p.isAbsolute(rel) ? abs : rel.split(p.sep).join('/');
}

// Everything a fresh session loads, through imports and required reads, on any supported host (Issue #544).
export function mandatorySources(root) {
  return startupGraph(root).files.map((f) => (f.missing ? { path: f.path, missing: true } : { path: f.path, bytes: f.bytes }));
}

// One section of the procedures document, so that a lookup does not load the whole file.
export function procedureSection(root, name) {
  const file = ['.ldl/PROCEDURES.md', 'docs/session-procedures.md'].find((f) => existsSync(join(root, f)));
  if (!file) return { ok: false, why: 'no procedures document here' };
  const parts = readFileSync(join(root, file), 'utf8').split(/^(?=## )/m).filter((p) => p.startsWith('## '));
  const title = (p) => p.slice(3, p.indexOf('\n')).trim(), want = String(name || '').toLowerCase();
  const hit = parts.find((p) => title(p).toLowerCase() === want) || (want && parts.find((p) => title(p).toLowerCase().includes(want)));
  return hit ? { ok: true, file, text: hit.trimEnd() } : { ok: false, why: `no section "${name || ''}" in ${file}; sections: ${parts.map(title).join(' | ')}` };
}

export function briefGuidance(root, entries, query) {
  const lines = ['Mandatory (read before changing anything):'];
  for (const s of mandatorySources(root)) lines.push('- ' + s.path + ' (' + (s.missing ? 'MISSING' : s.bytes + ' bytes') + ')');
  lines.push('', 'Supplemental (fetch only what you need):');
  const found = findGuidance(entries, query);
  if (!found.length) lines.push('- (no matches)');
  for (const r of found) lines.push('- ' + r.path + ': ' + r.purpose);
  lines.push('', 'Note: matching is not proof that mandatory context is complete.');
  return lines.join('\n');
}

function mdFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? mdFiles(join(dir, d.name)) : d.name.endsWith('.md') ? [join(dir, d.name)] : []);
}

// Global instruction files carry general principles only: no Issue/PR numbers, no comment ids, bounded size.
export const GLOBAL_FILE_MAX_BYTES = 3000;
// dist/CONSUMER.md is the always-loaded rule file of every installed repository; its procedures live in the shipped dist/CONSUMER-PROCEDURES.md.
export const CONSUMER_FILE_MAX_BYTES = 2600;
export function checkGlobalInstructions(root) {
  const problems = [];
  for (const f of ['CLAUDE.md', 'AGENTS.md', 'dist/CONSUMER.md']) {
    const p = join(resolve(root), f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf8');
    const refs = text.match(/#\d+/g) ?? [];
    if (refs.length) problems.push(f + ' has Issue/PR references (' + [...new Set(refs)].join(', ') + '); procedures and history belong in indexed sources');
    if (/\d{9,}/.test(text)) problems.push(f + ' contains a 9+ digit comment id; settled-decision evidence belongs in the committed record');
    const recipes = text.match(/`(?:node|npm|git|gh)\s[^`]*`|`[^`]*\s--[a-z][a-z-]*[^`]*`/g) ?? [];
    if (recipes.length) problems.push(f + ' contains command recipes (' + [...new Set(recipes)].join(', ') + '); commands belong in procedures or the README');
    const bytes = Buffer.byteLength(text);
    const max = f === 'dist/CONSUMER.md' ? CONSUMER_FILE_MAX_BYTES : GLOBAL_FILE_MAX_BYTES;
    if (bytes > max) problems.push(f + ' is ' + bytes + ' bytes, over the ' + max + ' byte bound for general principles');
  }
  return problems;
}

export function checkGuidance(root) {
  const base = resolve(root);
  const problems = [];
  const indexPath = join(base, 'guidance/INDEX.md');
  if (!existsSync(indexPath)) return { ok: false, problems: ['guidance/INDEX.md missing'] };
  const text = readFileSync(indexPath, 'utf8');
  let entries = [];
  try { entries = parseIndex(text); } catch (e) { problems.push(e.message); }
  const excluded = new Set(parseExclusions(text));
  const indexed = new Set(entries.map((e) => e.path));
  for (const p of indexed) if (!existsSync(join(base, p))) problems.push('indexed path does not exist: ' + p);
  for (const d of ['docs', 'campaigns-src']) {
    for (const f of mdFiles(join(base, d))) {
      const rel = relPosix(base, f);
      if (!indexed.has(rel) && !excluded.has(rel)) problems.push('not indexed or excluded: ' + rel);
    }
  }
  for (const s of mandatorySources(base)) if (s.missing) problems.push('mandatory source missing: ' + s.path);
  problems.push(...checkGlobalInstructions(base));
  problems.push(...startupFindings(base).filter((p) => !p.review && ['repeated-block', 'import-cycle'].includes(p.code)).map((p) => `${p.path}: ${p.code} (${p.found.join(', ')}); ${p.remedy}`));
  return { ok: problems.length === 0, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'find') {
    const entries = parseIndex(readFileSync(join(root, 'guidance/INDEX.md'), 'utf8'));
    for (const r of findGuidance(entries, rest.join(' '))) console.log(r.path + '\t' + r.purpose);
  } else if (cmd === 'brief') {
    const entries = parseIndex(readFileSync(join(root, 'guidance/INDEX.md'), 'utf8'));
    console.log(briefGuidance(root, entries, rest.join(' ')));
  } else if (cmd === 'mandatory') {
    for (const s of mandatorySources(root)) console.log(s.path + '\t' + (s.missing ? 'MISSING' : s.bytes));
  } else if (cmd === 'section') {
    const r = procedureSection(process.cwd(), rest.join(' '));
    console.log(r.ok ? r.text : r.why);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === 'startup') { // works in any repository, installed or not: what loads, and what in it should move
    const at = rest[0] ? resolve(rest[0]) : process.cwd();
    for (const f of mandatorySources(at)) console.log(f.path + '\t' + (f.missing ? 'MISSING' : f.bytes));
    const found = startupFindings(at);
    for (const p of found) console.log(`${p.review ? 'REVIEW' : 'VIOLATION'}\t${p.path}\t${p.code}: ${p.found.join(', ')} -> ${p.remedy}`);
    process.exit(found.some((p) => !p.review) ? 1 : 0);
  } else if (cmd === 'check') {
    const r = checkGuidance(root);
    for (const p of r.problems) console.error(p);
    console.log(r.ok ? 'guidance ok' : 'guidance check failed');
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error('usage: node lib/guidance.mjs find <terms...> | brief <terms...> | mandatory | section <name> | startup [root] | check');
    process.exit(2);
  }
}
