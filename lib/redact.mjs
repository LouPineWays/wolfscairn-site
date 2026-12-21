// Replaces credentials in text with [REDACTED] before it is logged or posted.
// Every pattern is linear-time: no nested quantifiers and no unbounded
// backtracking, so large inputs cannot stall the driver.

const MARK = '[REDACTED]';

const TOKEN_PATTERNS = [
  // GitHub classic/OAuth/user/server/refresh tokens and fine-grained PATs.
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  // Anthropic API keys.
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  // AWS access key ids; the lookarounds stop matches inside a longer alphanumeric run.
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  // Slack bot/user/app/refresh/socket tokens; the lookbehind stops matches inside a longer word.
  /(?<![A-Za-z0-9])xox[bpars]-[A-Za-z0-9-]{10,}/g,
];

// Authorization: Bearer|Basic <token>, as an HTTP header or as a JSON field
// ("Authorization": "Bearer <token>", also inside one or more levels of escaped JSON
// string: {\"Authorization\":\"Bearer <token>\"}). Keep the name and scheme, redact the token.
// A token ends at whitespace, a quote, or a delimiter. A backslash escapes the next
// character (so \/, \n and \uXXXX stay inside the token), but a run of backslashes
// before a quote, or before a \n \r \t or \u0022/\u0027 escape, is not part of it, so the
// closing \" of an escaped string and a following line break survive.
// A header dump inside a JSON string follows a literal \n, \r or \t escape, where there is
// no word boundary, so that lookbehind also anchors the name (a bare trailing n/r/t does not).
const AUTH_HEADER = /((?:\b|(?<=\\[nrt]))Authorization(?:\\*["'])?[ \t]*:(?:[ \t]*|\s*\\*["'])(?:Bearer|Basic)[ \t]+)(?:[^\s"'`<>,;()\\]|\\+(?![\\"'nrt]|u00[23][27])[^\s"'])+/gi;

// Cookie / Set-Cookie headers. Cookie: every value in the list is redacted; the
// names, '=', '; ' separators and the header name are kept. A value ends at ';', a line
// break or a double quote, so a header inside a JSON string keeps its closing quote.
// Set-Cookie: only the first name=value pair holds the secret, the attributes
// (Path=/, Max-Age=60, ...) are kept. The name class excludes ':' so that a run of
// "Set-Cookie:" text cannot make each attempt scan far ahead (keeps this linear-time).
const COOKIE_HEADER = /(?<![^\s"'])(Cookie:[ \t]*)([^\r\n"]*)/gi;
// The value ends at its last character that is not a space or tab, so blanks before ';' or a line break are kept.
const SET_COOKIE_HEADER = /(?<![^\s"'])(Set-Cookie:[ \t]*[^=;:\s"]+=[ \t]*)([^\s;"](?:[^;\r\n"]*[^ \t;\r\n"])?)/gi;

// scheme://user:password@host. Keep the scheme, user and host, redact the password.
// The user may be empty (redis://:password@host), so it is matched with `*`.
const URL_CREDENTIALS = /((?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/?#@]*:)[^\s/?#]+(?=@)/g;

// Redacts the value of one "name=value" pair; anything without a non-blank value is kept.
// Blanks before and after the value are kept as they are.
function redactCookiePair(pair) {
  const eq = pair.indexOf('=');
  if (eq < 0) return pair;
  let start = eq + 1;
  while (pair[start] === ' ' || pair[start] === '\t') start++;
  let end = pair.length;
  while (end > start && (pair[end - 1] === ' ' || pair[end - 1] === '\t')) end--;
  return end === start ? pair : pair.slice(0, start) + MARK + pair.slice(end);
}

/**
 * Return `text` with every recognised secret replaced by `[REDACTED]`.
 * All other characters are returned unchanged. Redacting twice equals once.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (typeof text !== 'string') {
    throw new TypeError(`redactSecrets expects a string, got ${text === null ? 'null' : typeof text}`);
  }
  let out = text;
  for (const re of TOKEN_PATTERNS) out = out.replace(re, MARK);
  out = out.replace(AUTH_HEADER, (_, prefix) => prefix + MARK);
  out = out.replace(COOKIE_HEADER, (_, prefix, list) => prefix + list.split(';').map(redactCookiePair).join(';'));
  out = out.replace(SET_COOKIE_HEADER, (_, prefix) => prefix + MARK);
  out = out.replace(URL_CREDENTIALS, (_, prefix) => prefix + MARK);
  return out;
}
