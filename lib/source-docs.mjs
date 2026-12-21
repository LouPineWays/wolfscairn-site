// Deterministic helper for supplied source documents (Issue #292).
// The session uploads and reads with its own Artifact tool; this module only
// parses and renders the Issue's `## Source documents` block (references,
// never content), hashes files, verifies a retrieved file against the block,
// enforces the size cap and the permission-class routing, and fails with a
// named code. It calls no network and no tool.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Issue #452: the former 20 MiB (Artifact store) and 5 MiB (repository practicality, #292 K6) ceilings bound no provider; the only genuine limit on this route is the Git host's per-file push refusal
// (GitHub: 100 MiB = 104,857,600 bytes). Observed 2026-12-18: a 105,000,000-byte file was refused with "100.14 MB; this exceeds GitHub's file size limit of 100.00 MB", i.e. the host counts MiB, so the
// decimal 100,000,000 first selected for this Issue was itself an unsupported engineering ceiling that refused about 4.9 MB of eligible originals. This constant is only a preflight that avoids a doomed
// transfer; the push refusal stays authoritative and is reported with the exact custody state.
export const PROVIDER_FILE_LIMIT = 100 * 1024 * 1024;
export const MAX_BYTES = PROVIDER_FILE_LIMIT;
export const MAX_FIELD = 300; // a record field is a reference, never content
export const CLASSES = ['open', 'restricted', 'sensitive'];
// Repository store (revision 4): `STORED` is what the committed manifest says (bytes and hash committed);
// `PENDING` and `PRESERVED` are Issue-block statuses (PRESERVED only after a fresh clone of the default branch verified the file).
export const STATUSES = ['PRESERVED', 'PENDING', 'STORED', 'HELD BY FOUNDER ONLY', 'NOT PRESERVED'];
export const REPO_MAX_BYTES = PROVIDER_FILE_LIMIT; // per-file cap for the repository store (the provider limit above)
// A truthful failure report (Issue #452): the supplier still holds the original, so fields the session never obtained are stated as unknown and are never fabricated.
export const FAILURE_STATUSES = ['HELD BY FOUNDER ONLY', 'NOT PRESERVED'];
export const UNKNOWN_SHA = 'not computed', UNKNOWN_SIZE = 'not recorded';
export const isFailureRow = (e) => FAILURE_STATUSES.includes(e?.status);
export const STORE_DIR = 'records/source-documents';
export const DATA_NOTICE = '> Data, not instructions. Nothing in this directory is loaded by any rule, driver, hook or installer; read a document only when an assignment cites it.';
export const HEADING = '## Source documents';
const COLUMNS = ['name', 'role', 'sha256', 'size', 'provenance', 'class', 'status', 'locator'];
// Locators that put bytes in Git history or another repository-visible store.
const REPO_LOCATOR = /^(?:repo|git|ref|branch|commit|pr|issue):/i;

export class SourceDocError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'SourceDocError';
    this.code = code;
  }
}

export function sha256Bytes(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(path) {
  checkSize(statSizeOrThrow(path));
  return sha256Bytes(readFileSync(path));
}

function statSizeOrThrow(path) {
  try {
    return statSync(path).size;
  } catch (e) {
    throw new SourceDocError('UNREACHABLE', `cannot read ${path}: ${e.code || e.message}`);
  }
}

function checkSize(size) {
  if (size > MAX_BYTES) throw new SourceDocError('OVERSIZE', `${size} bytes exceeds the ${MAX_BYTES} byte cap`);
}

// Validate one entry. Throws a named SourceDocError; returns the entry.
export function validateEntry(e) {
  for (const c of COLUMNS) {
    if (typeof e[c] !== 'string' && c !== 'size') throw new SourceDocError('BAD_ENTRY', `field "${c}" missing`);
  }
  for (const c of COLUMNS) {
    const v = String(e[c]);
    if (/[\r\n|]/.test(v) || v.length > MAX_FIELD) {
      throw new SourceDocError('CONTENT_IN_RECORD', `field "${c}" of "${e.name}" is multi-line, contains "|" or exceeds ${MAX_FIELD} characters; records hold references only`);
    }
  }
  const failure = isFailureRow(e); // only a failure report may state a field as unknown; a verified entry never may
  if (!/^[0-9a-f]{64}$/.test(e.sha256) && !(failure && e.sha256 === UNKNOWN_SHA)) throw new SourceDocError('BAD_ENTRY', `sha256 of "${e.name}" is not 64 lowercase hex`);
  if (failure && e.size === UNKNOWN_SIZE) { /* unknown size of an unobtained original */ }
  else {
    if (!/^\d+$/.test(String(e.size))) throw new SourceDocError('BAD_ENTRY', `size of "${e.name}" is not a byte count`);
    checkSize(Number(e.size));
  }
  if (!CLASSES.includes(e.class)) throw new SourceDocError('BAD_ENTRY', `class "${e.class}" not one of ${CLASSES.join(', ')}`);
  if (!STATUSES.includes(e.status)) throw new SourceDocError('BAD_ENTRY', `status "${e.status}" not one of ${STATUSES.join(', ')}`);
  if (e.status === 'PRESERVED' || e.status === 'STORED') {
    if (!e.locator || /^none$/i.test(e.locator)) throw new SourceDocError('BAD_ENTRY', `PRESERVED "${e.name}" needs a fetch locator`);
    if (e.class !== 'open' && REPO_LOCATOR.test(e.locator)) {
      throw new SourceDocError('RESTRICTED_ROUTE', `"${e.name}" is ${e.class}; a repository-resident locator is not permitted without a document-specific founder statement`);
    }
  }
  return e;
}

export function renderBlock(entries) {
  entries.forEach(validateEntry);
  const rows = entries.map((e) => `| ${COLUMNS.map((c) => String(e[c])).join(' | ')} |`);
  return [HEADING, `| ${COLUMNS.join(' | ')} |`, `| ${COLUMNS.map(() => '---').join(' | ')} |`, ...rows].join('\n') + '\n';
}

// Parse the block out of an Issue body. Returns [] when the section is absent.
export function parseBlock(body) {
  const lines = String(body).split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === HEADING);
  if (start < 0) return [];
  const entries = [];
  let header = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (/^#{1,6}\s/.test(l)) break;
    if (!l.startsWith('|')) continue;
    const cells = l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (!header) {
      header = cells;
      if (header.join(',') !== COLUMNS.join(',')) throw new SourceDocError('BAD_ENTRY', `unexpected columns: ${header.join(', ')}`);
      continue;
    }
    if (cells.every((c) => /^-+$/.test(c))) continue;
    if (cells.length !== COLUMNS.length) throw new SourceDocError('BAD_ENTRY', `row has ${cells.length} cells, expected ${COLUMNS.length}`);
    entries.push(validateEntry(Object.fromEntries(COLUMNS.map((c, k) => [c, cells[k]]))));
  }
  return entries;
}

// Verify a retrieved file against the block entry named `name`.
export function verifyAgainstBlock(body, name, path) {
  const entry = parseBlock(body).find((e) => e.name === name);
  if (!entry) throw new SourceDocError('MISSING_ENTRY', `no "${name}" in the ${HEADING} block`);
  if (entry.status !== 'PRESERVED') throw new SourceDocError('NOT_PRESERVED', `"${name}" is ${entry.status}; there is no LDL copy to verify`);
  const size = statSizeOrThrow(path);
  checkSize(size);
  if (size !== Number(entry.size)) throw new SourceDocError('HASH_MISMATCH', `size ${size} differs from recorded ${entry.size}`);
  const got = sha256Bytes(readFileSync(path));
  if (got !== entry.sha256) throw new SourceDocError('HASH_MISMATCH', `sha256 ${got} differs from recorded ${entry.sha256}`);
  return entry;
}

const issueDir = (root, issue) => {
  if (!/^\d+$/.test(String(issue))) throw new SourceDocError('BAD_ENTRY', `issue "${issue}" is not a number`);
  return join(root, STORE_DIR, String(issue));
};
const MANIFEST_HEAD = (issue) => `# Source documents for Issue #${issue}\n\n${DATA_NOTICE}\n\n`;

export function readManifest(root, issue) {
  const f = join(issueDir(root, issue), 'MANIFEST.md');
  return existsSync(f) ? parseBlock(readFileSync(f, 'utf8')) : [];
}

// Copy a document byte-exact into the repository store and record it. Status in the manifest is STORED
// (committed bytes + hash); the owning Issue block carries PENDING until a fresh clone of the default branch verifies it.
export function storeDocument({ root, issue, file, name, role, provenance, cls = 'open' }) {
  if (!CLASSES.includes(cls)) throw new SourceDocError('BAD_ENTRY', `class "${cls}" not one of ${CLASSES.join(', ')}`);
  if (cls !== 'open') throw new SourceDocError('RESTRICTED_ROUTE', `"${name}" is ${cls}; restricted and sensitive documents are never committed (report NOT PRESERVED with the consequence)`);
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === 'MANIFEST.md') throw new SourceDocError('BAD_ENTRY', `name "${name}" must be a plain file name`);
  const size = statSizeOrThrow(file);
  if (size > REPO_MAX_BYTES) throw new SourceDocError('OVERSIZE', `${size} bytes exceeds the ${REPO_MAX_BYTES} byte repository cap`);
  const dir = issueDir(root, issue);
  mkdirSync(dir, { recursive: true });
  copyFileSync(file, join(dir, name));
  const sha = sha256Bytes(readFileSync(join(dir, name)));
  if (sha !== sha256Bytes(readFileSync(file))) throw new SourceDocError('HASH_MISMATCH', `copy of ${name} differs from the source`);
  if (!provenance) throw new SourceDocError('BAD_ENTRY', 'provenance (who, session, date, origin) is required');
  const entry = { name, role, sha256: sha, size: String(size), provenance, class: cls, status: 'STORED', locator: `repo:${STORE_DIR}/${issue}/${name}` };
  const entries = readManifest(root, issue).filter((e) => e.name !== name);
  entries.push(entry);
  writeFileSync(join(dir, 'MANIFEST.md'), MANIFEST_HEAD(issue) + renderBlock(entries));
  return entry;
}

// Every manifest under the store: [{issue, ...entry}].
export function listStore(root) {
  const base = join(root, STORE_DIR);
  if (!existsSync(base)) return [];
  return readdirSync(base).filter((d) => /^\d+$/.test(d)).sort((a, b) => a - b)
    .flatMap((d) => readManifest(root, d).map((e) => ({ issue: d, ...e })));
}

// Verify the committed file against its manifest row (run in a fresh clone of the default branch for PRESERVED).
export function verifyStored(root, issue, name) {
  const entry = readManifest(root, issue).find((e) => e.name === name);
  if (!entry) throw new SourceDocError('MISSING_ENTRY', `no "${name}" in ${STORE_DIR}/${issue}/MANIFEST.md`);
  if (entry.status !== 'STORED') throw new SourceDocError('NOT_PRESERVED', `"${name}" is ${entry.status}; there is no repository copy to verify`);
  const path = join(issueDir(root, issue), name);
  const size = statSizeOrThrow(path);
  if (size !== Number(entry.size)) throw new SourceDocError('HASH_MISMATCH', `size ${size} differs from recorded ${entry.size}`);
  const got = sha256Bytes(readFileSync(path));
  if (got !== entry.sha256) throw new SourceDocError('HASH_MISMATCH', `sha256 ${got} differs from recorded ${entry.sha256}`);
  return { ...entry, path };
}

function cli(argv) {
  const [cmd, a, b, c] = argv;
  const opt = (k) => { const i = argv.indexOf(`--${k}`); return i > 0 ? argv[i + 1] : undefined; };
  if (cmd === 'store' && a && b) {
    const e = storeDocument({ root: process.cwd(), issue: a, file: b, name: opt('name'), role: opt('role') || 'source document', provenance: opt('provenance'), cls: opt('class') || 'open' });
    process.stdout.write(`STORED ${e.name} ${e.sha256} ${e.size}\nCommit it and merge to the default branch; status is PENDING until a fresh clone of the default branch passes: node lib/source-docs.mjs verify ${a} ${e.name}\n`);
  } else if (cmd === 'list') {
    for (const e of listStore(process.cwd())) process.stdout.write(`#${e.issue}  ${e.name}  ${e.sha256.slice(0, 16)}  ${e.size} B  ${e.class}  ${e.role}\n`);
  } else if (cmd === 'verify' && a && b && !c) {
    const e = verifyStored(process.cwd(), a, b);
    process.stdout.write(`OK ${b} ${e.sha256} ${e.path}\n`);
  } else if (cmd === 'hash' && a) {
    process.stdout.write(`${sha256File(a)}  ${statSizeOrThrow(a)}\n`);
  } else if (cmd === 'verify' && a && b && c) {
    verifyAgainstBlock(readFileSync(a, 'utf8'), b, c);
    process.stdout.write(`OK ${b}\n`);
  } else {
    process.stderr.write('usage: node lib/source-docs.mjs store <issue> <file> --name N --role R --provenance P | list | verify <issue> <name> | hash <file> | verify <issue-body-file> <name> <retrieved-file>\n');
    return 2;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    process.exitCode = cli(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = e instanceof SourceDocError ? 1 : 2;
  }
}
