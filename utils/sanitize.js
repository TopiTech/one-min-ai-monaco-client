/** @type {Set<() => string[]>} */
const secretProviders = new Set();

/**
 * Registers a callback supplying active secret values for output scrubbing.
 * Keeps `utils/sanitize.js` free of runtime dependencies on `services/key-store.js`.
 * @param {() => string[]} provider
 */
export function registerSecretProvider(provider) {
  if (typeof provider === 'function') {
    secretProviders.add(provider);
  }
}

const MIN_REDACTED_SECRET_LENGTH = 6;

/**
 * Collects currently registered runtime secrets meeting the minimum length threshold.
 * @returns {string[]}
 */
export function getTrackedSecrets() {
  /** @type {string[]} */
  const secrets = [];
  for (const provider of secretProviders) {
    try {
      const items = provider();
      if (Array.isArray(items)) {
        for (const item of items) {
          if (typeof item === 'string' && item.length >= MIN_REDACTED_SECRET_LENGTH) {
            secrets.push(item);
          }
        }
      }
    } catch {
      // Never break logging or error handling if a secret provider throws
    }
  }
  return secrets;
}

/**
 * Returns the maximum length among registered secrets (0 when none).
 * @returns {number}
 */
export function getMaxTrackedSecretLength() {
  let maxLen = 0;
  for (const secret of getTrackedSecrets()) {
    if (secret.length > maxLen) maxLen = secret.length;
  }
  return maxLen;
}

/**
 * Scrubs any active runtime secrets supplied by registered providers from a string.
 * @param {string} value
 * @param {string} [replacement='[REDACTED]']
 * @returns {string}
 */
export function redactSecrets(value, replacement = '[REDACTED]') {
  if (typeof value !== 'string' || !value) return value;
  const secrets = getTrackedSecrets();
  if (secrets.length === 0) return value;
  secrets.sort((a, b) => b.length - a.length);
  let result = value;
  for (const secret of secrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join(replacement);
    }
  }
  return result;
}

export function sanitizePayload(payload) {
  // Only null/undefined collapse to null; falsy scalars (0, false, '') must
  // survive — the non-object branch below already preserves/redacts them.
  if (payload === null || payload === undefined) return null;
  if (typeof payload !== 'object') {
    return typeof payload === 'string' ? redactSecrets(payload) : payload;
  }
  try {
    const sensitiveKeys = new Set([
      'api_key',
      'api-key',
      'apikey',
      'x-api-key',
      'x-api_key',
      'x-local-bff-token',
      'csrf-token',
      'x-csrf-token',
      '__bff_session',
      '__bff_csrf',
      'session',
      'bearer',
      'id_token',
      'key',
      'token',
      'access_token',
      'refresh_token',
      'auth',
      'authorization',
      'cookie',
      'set-cookie',
      'secret',
      'client_secret',
      'private_key',
      'password',
      'credential',
      'prompt',
      'messages',
      'query',
      'input',
      'content',
      'cwd',
      'path',
      'dir',
      'file',
      'filepath',
      'filename',
      'url',
      'origin',
      'referer',
      'location',
    ]);
    const sensitiveValueKeys = new Set(['result', 'resultobject', 'result_object', 'raw']);
    const seen = new WeakSet();
    const walk = (obj) => {
      if (!obj || typeof obj !== 'object') {
        return typeof obj === 'string' ? redactSecrets(obj) : obj;
      }
      if (obj instanceof Date) {
        return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
      }
      if (seen.has(obj)) return '[Circular]';
      seen.add(obj);
      try {
        if (Array.isArray(obj)) {
          return obj.map((item) => walk(item));
        }
        const result = {};
        if (obj instanceof Error) {
          result.name = typeof obj.name === 'string' ? obj.name : 'Error';
          result.message = redactSecrets(String(obj.message || ''));
        }
        // Use own enumerable keys only. Apart from avoiding inherited data in
        // logs, defining the property explicitly prevents a JSON field named
        // `__proto__` from changing the prototype of the sanitized object.
        for (const key of Object.keys(obj)) {
          const lowerKey = key.toLowerCase();
          const assign = (value) => {
            Object.defineProperty(result, key, {
              value,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          };
          if (sensitiveKeys.has(lowerKey)) {
            assign('[MASKED]');
          } else if (sensitiveValueKeys.has(lowerKey)) {
            assign('[REDACTED]');
          } else {
            assign(walk(obj[key]));
          }
        }
        return result;
      } finally {
        seen.delete(obj);
      }
    };
    return walk(payload);
  } catch {
    return '[Unable to sanitize details]';
  }
}

/**
 * Credential-looking `name=value` / `"name": "value"` pairs that must never be
 * written to a log. `key`, `sig`, `signature` and the signed-URL family are
 * included because presigned S3 URLs (`X-Amz-Signature=`, `X-Amz-Credential=`)
 * and this app's own `/api/assets/proxy?key=...` capability URLs are real
 * credentials: anyone holding them can read the referenced asset.
 *
 * The negative lookbehind stops `key` from matching the tail of an unrelated
 * word (`monkey=`), and the value class deliberately stops at `&` so the rest
 * of a query string survives for diagnostics.
 */
const CREDENTIAL_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_-])(["']?(?:x-amz-signature|x-amz-credential|x-amz-security-token|access[-_]?token|refresh[-_]?token|private[-_]?key|secret[-_]?key|api[-_ ]?key|authorization|signature|credential|password|secret|token|sig|key)["']?\s*[:=]\s*["']?)(?!Bearer\b|Api-Key\b)([^\s,;"'<>\\}&]+)/gi;

/**
 * C0 control bytes (except tab/newline, handled before this runs) and DEL, which
 * can forge terminal/log-file structure. Built from char codes so the source
 * file itself contains no control characters.
 */
const CONTROL_CHARS_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  'g',
);

/**
 * Keep arbitrary upstream text out of log messages where it could expose a
 * credential, forge log lines, or create an unbounded log entry. This is
 * intentionally separate from sanitizePayload because callers still need to
 * return the original response body to the API consumer.
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeLogText(value, maxLength = 2048) {
  if (typeof value !== 'string') return '';

  let text = value.replace(/[\r\n]/g, '\\n').replace(CONTROL_CHARS_RE, '');
  text = text
    .replace(/(["']?authorization["']?\s*[:=]\s*["']?)Bearer\s+[^\s,;"'<>\\]+/gi, '$1Bearer [REDACTED]')
    .replace(/(["']?authorization["']?\s*[:=]\s*["']?)Api-Key\s+[^\s,;"'<>\\]+/gi, '$1Api-Key [REDACTED]')
    .replace(CREDENTIAL_ASSIGNMENT_RE, '$1[REDACTED]')
    .replace(/\bBearer\s+[^\s,;"'<>\\]+/gi, 'Bearer [REDACTED]')
    .replace(/\bApi-Key\s+[^\s,;"'<>\\]+/gi, 'Api-Key [REDACTED]');

  text = redactSecrets(text);
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 2048;
  if (text.length <= limit) return text;
  let cut = limit;
  const lastCodeUnit = text.charCodeAt(cut - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    cut = Math.max(0, cut - 1);
  }
  return text.slice(0, cut) + '...[truncated]';
}
