// Issue #377. One shared reader for paginated GitHub array reads.
// `gh api --paginate --slurp` is rejected by GitHub CLI 2.46.0 (the version shipped on supported hosts), so every paginated array
// read frames each page on its own line with `--jq '@json'` instead, which that CLI supports. The whole output is parsed and
// validated as array pages BEFORE any row is returned, and the CLI's exit status is preserved by the caller's runner (a throwing
// subprocess runner means a later-page failure can never yield partial rows). No retry, no partial result, no stale fallback.
export const PAGE_ARGS = Object.freeze(['--paginate', '--jq', '@json']);

// Parses line-framed pages into one flat row array. Throws on empty, malformed, truncated or non-array pages.
export function parsePages(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error('paginated read returned no pages');
  const rows = [];
  for (const line of lines) {
    let page;
    try { page = JSON.parse(line); } catch { throw new Error('malformed or truncated paginated response'); }
    if (!Array.isArray(page)) throw new Error('paginated response page is not an array');
    rows.push(...page);
  }
  return rows;
}

// `call(path, ...extraArgs)` runs `gh api path ...extraArgs` and returns stdout, throwing on a non-zero exit.
export function ghPages(call, path) {
  return parsePages(call(path, ...PAGE_ARGS));
}
