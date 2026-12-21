// Classifies a failure so the driver knows whether an ordinary retry is safe. Pure and total: never throws.
// authority > transient > unknown; only transient may be retried, and authority is never retried.
const AUTHORITY = [/not enabled for this session/i, /allow ceiling/i, /protected/i, /\bHTTP 40[13]\b/i];
// An unlaunchable executable (claude, sh) is the host's fault: retrying cannot help.
const ENVIRONMENT = [/environment fault/i, /\bspawn(?:Sync)? \S+ (?:ENOENT|EACCES)\b/i];
const TRANSIENT = [
  /claude produced no JSON/i, /claude error:.*(?:overloaded|rate.?limit)/i, /time(?:d)? ?out/i, /ECONNRESET|ETIMEDOUT|EAI_AGAIN/i,
  /connection reset/i, /\bHTTP (?:429|5\d\d)\b/, /non-fast-forward[\s\S]*lock|lock[\s\S]*non-fast-forward/i,
];

export function classifyFailure(input) {
  let text = '';
  let code = NaN;
  try {
    const { message, status } = input && typeof input === 'object' ? input : {};
    text = typeof message === 'string' ? message : '';
    code = Number(status);
  } catch { return { kind: 'unknown', retry: false }; } // throwing getter/valueOf or a Symbol status: total, never throws
  if (code === 401 || code === 403 || AUTHORITY.some((r) => r.test(text))) return { kind: 'authority', retry: false };
  if (ENVIRONMENT.some((r) => r.test(text))) return { kind: 'environment', retry: false };
  if (code === 429 || (code >= 500 && code <= 599) || TRANSIENT.some((r) => r.test(text))) return { kind: 'transient', retry: true };
  return { kind: 'unknown', retry: false };
}

// A stop is the founder's only when it concerns authority, spending, or a claim the founder must weigh; reaching a bounded
// technical recovery limit (retries exhausted, correction rounds, unclassified errors, a worker/verifier that returned nothing)
// is engineering's to resolve and is reported as such. Unknown stops default to technical.
const FOUNDER = [/authority failure/i,/allow ceiling|outside the campaign ceiling|protected/i, /not authori[sz]ed|authorization/i, /campaign verification failed:.*autonomy:/i, /\bHTTP 40[13]\b|not enabled for this session/i];
export const escalationClass = (reason) => (FOUNDER.some((r) => r.test(typeof reason === 'string' ? reason : '')) ? 'founder' : 'technical');
