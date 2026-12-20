import { t } from './i18n.js';
import { disposeRawResponse, registerRawResponseCleanup } from './utils.js';

const statusEl = typeof document !== 'undefined' ? (document.getElementById?.('status') ?? null) : null;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

// Keep data-i18n in sync with the displayed status text so a language switch
// re-translates the CURRENT status instead of resetting it to the static
// "ready" label (or vice versa). Dynamic texts without a matching key drop
// the attribute so applyTranslations leaves them untouched.
const STATUS_I18N_KEYS = ['status_ready', 'status_communicating', 'status_done', 'status_error'];

function setStatus(text, cls = '') {
  if (statusEl) {
    const matchedKey = STATUS_I18N_KEYS.find((key) => t(key) === text);
    if (matchedKey) {
      statusEl.setAttribute?.('data-i18n', matchedKey);
    } else {
      statusEl.removeAttribute?.('data-i18n');
    }
    statusEl.textContent = text;
    statusEl.className = `status ${cls}`;
  }
}

let _activeRequests = 0;

async function api(path, options = {}) {
  const hasExplicitManageStatus = Object.hasOwn(options, 'manageStatus');
  const {
    timeout = DEFAULT_REQUEST_TIMEOUT_MS,
    signal: callerSignal,
    raw = false,
    manageStatus = !raw,
    headers: optionHeaders,
    ...fetchOptions
  } = options;
  if (manageStatus) {
    _activeRequests++;
    setStatus(t('status_communicating'), 'warn');
  }

  const requestSignal = createRequestSignal({ timeout, callerSignal });

  let outcome = 'ok';
  let keepCallerAbortForRawResponse = false;
  try {
    const headers =
      typeof Headers !== 'undefined' && optionHeaders instanceof Headers
        ? Object.fromEntries(optionHeaders.entries())
        : Array.isArray(optionHeaders)
          ? Object.fromEntries(optionHeaders)
          : { ...optionHeaders };
    const csrfToken = getCookie('__bff_csrf');
    if (csrfToken) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'x-local-bff-token') {
          delete headers[key];
        }
      }
      headers['x-local-bff-token'] = csrfToken;
    }

    const res = await fetch(path, { ...fetchOptions, headers, signal: requestSignal.signal });

    if (raw) {
      if (!res.ok) {
        outcome = 'err';
      }
      // Streaming response: caller owns the body. Don't parse here.
      // Keep caller abort wired after returning so cancelling chat/agent
      // streams can still abort the in-progress response body read.
      keepCallerAbortForRawResponse = true;
      requestSignal.attachRawBodyCleanup?.(res);
      return res;
    }

    const data = await parseJsonOrTextResponse(res);
    if (!res.ok) {
      outcome = 'err';
      const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
      err.status = res.status;
      if (data?.code !== undefined) err.code = data.code;
      err.payload = data;
      throw err;
    }

    return data;
  } catch (e) {
    const normalized = normalizeRequestError(e, requestSignal);
    outcome = normalized?.name === 'AbortError' || callerSignal?.aborted ? 'abort' : 'err';
    throw normalized;
  } finally {
    requestSignal.dispose({
      keepCallerListener: keepCallerAbortForRawResponse,
      // A raw response body is read after this function returns; keep the
      // timeout armed so a server that flushes headers and then stalls cannot
      // hang the reader forever. attachRawBodyCleanup releases it on settle.
      keepTimeout: keepCallerAbortForRawResponse,
    });
    if (manageStatus) {
      _activeRequests = Math.max(0, _activeRequests - 1);
      if (_activeRequests === 0 && outcome !== 'abort') {
        setStatus(outcome === 'err' ? t('status_error') : t('status_done'), outcome === 'err' ? 'err' : 'ok');
      }
    } else if (raw && !hasExplicitManageStatus && outcome === 'err' && _activeRequests === 0) {
      setStatus(t('status_error'), 'err');
    }
  }
}

function createRequestSignal({ timeout, callerSignal }) {
  const controller = new AbortController();
  const timeoutMs = Number(timeout);
  let didTimeout = false;
  let timeoutId = null;

  const abortFromCaller = () => {
    if (controller.signal.aborted) return;
    try {
      controller.abort(callerSignal?.reason);
    } catch {
      controller.abort();
    }
  };

  // Deliberately not AbortSignal.any(): its dependent signal stays referenced
  // by the caller signal until one of them aborts, and its internal abort
  // algorithms cannot be removed, so a caller signal reused across many
  // requests would retain one dependent per request. Listening manually lets
  // dispose()/attachRawBodyCleanup() remove the listener as soon as the
  // request (or, for streams, its body) settles.
  const canListenToCaller = Boolean(callerSignal && typeof callerSignal.addEventListener === 'function');
  if (callerSignal?.aborted) {
    abortFromCaller();
  } else if (canListenToCaller) {
    callerSignal.addEventListener('abort', abortFromCaller, { once: true });
  }

  const cleanupCallerListener = () => {
    if (canListenToCaller) {
      callerSignal.removeEventListener('abort', abortFromCaller);
    }
  };

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timeoutId = null;
      didTimeout = true;
      cleanupCallerListener();
      if (!controller.signal.aborted) {
        controller.abort(createTimeoutError(timeoutMs));
      }
    }, timeoutMs);
    // Browsers return a numeric handle (no unref); Node returns a Timeout.
    // Unref keeps a kept-alive streaming timeout from pinning the event loop
    // when the response body is never consumed.
    timeoutId?.unref?.();
  }

  return {
    signal: controller.signal,
    didTimeout: () => didTimeout,
    timeoutMs,
    attachRawBodyCleanup(res) {
      if (!res) return;
      let cleaned = false;
      const cleanupListener = () => {
        if (cleaned) return;
        cleaned = true;
        cleanupCallerListener();
        // The streaming timeout must stay armed while the body is being read
        // (headers arriving is not the same as the response completing), and is
        // released here, exactly once, when the body settles.
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      };
      registerRawResponseCleanup(res, cleanupListener);
      for (const methodName of ['json', 'text', 'arrayBuffer', 'blob']) {
        if (typeof res[methodName] === 'function') {
          const origMethod = res[methodName].bind(res);
          res[methodName] = (...args) => Promise.resolve(origMethod(...args)).finally(cleanupListener);
        }
      }
      if (!res.body) return;
      if (typeof res.body.cancel === 'function') {
        const origBodyCancel = res.body.cancel.bind(res.body);
        res.body.cancel = (...cancelArgs) => {
          cleanupListener();
          return origBodyCancel(...cancelArgs);
        };
      }
      if (typeof res.body.getReader !== 'function') return;
      const origGetReader = res.body.getReader.bind(res.body);
      res.body.getReader = (...readerArgs) => {
        const reader = origGetReader(...readerArgs);
        const origRead = reader.read.bind(reader);
        const origCancel = typeof reader.cancel === 'function' ? reader.cancel.bind(reader) : null;
        reader.read = async () => {
          try {
            const chunk = await origRead();
            if (chunk?.done) cleanupListener();
            return chunk;
          } catch (err) {
            cleanupListener();
            throw err;
          }
        };
        if (origCancel) {
          reader.cancel = async (...cancelArgs) => {
            cleanupListener();
            return origCancel(...cancelArgs);
          };
        }
        return reader;
      };
    },
    dispose({ keepCallerListener = false, keepTimeout = false } = {}) {
      if (timeoutId && !keepTimeout) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (canListenToCaller && !keepCallerListener) {
        cleanupCallerListener();
      }
    },
  };
}

function normalizeRequestError(error, requestSignal) {
  if (requestSignal.didTimeout()) {
    return createTimeoutError(requestSignal.timeoutMs);
  }
  return error;
}

function createTimeoutError(timeoutMs) {
  const err = new Error(`Request timed out after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  err.status = 408;
  err.code = 'REQUEST_TIMEOUT';
  return err;
}

async function parseJsonOrTextResponse(res) {
  const text = await res.text();
  if (!text) return {};

  const contentType = res.headers.get('content-type') || '';
  const isJsonType = contentType.toLowerCase().includes('application/json') || /\+json\b/i.test(contentType);
  const trimmed = text.trim();

  if (!isJsonType && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { message: text };
  }

  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function assetUrl(path) {
  if (typeof path !== 'string' || !path) return '';
  if (
    /^data:(?:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)|video\/(?:mp4|webm|quicktime|ogg));base64,[A-Za-z0-9+/=\s]+$/i.test(
      path,
    ) ||
    /^blob:https?:\/\/[^\s"'<>]+$/i.test(path) ||
    path.startsWith('/api/assets/proxy?')
  ) {
    return path;
  }
  // クエリパラメータに BFF トークンを載せないようにし、Cookie 認証のみにする
  if (/^https?:\/\//.test(path)) {
    return `/api/assets/proxy?url=${encodeURIComponent(path)}`;
  }
  return `/api/assets/proxy?key=${encodeURIComponent(path)}`;
}

export { api, assetUrl, disposeRawResponse, extractImages };

function extractUrlFromImageItem(item) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed || null;
  }
  if (item && typeof item === 'object') {
    const candidate =
      item.url || item.temporaryUrl || item.url_file || item.path || item.key || item.location || null;
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      return trimmed || null;
    }
    return candidate || null;
  }
  return null;
}

function extractUrlsFromCandidate(candidate) {
  if (candidate == null) return [];
  if (typeof candidate === 'string') {
    const single = extractUrlFromImageItem(candidate);
    return single ? [single] : [];
  }
  if (Array.isArray(candidate)) {
    return candidate.map(extractUrlFromImageItem).filter(Boolean);
  }
  if (typeof candidate === 'object') {
    for (const key of ['images', 'output', 'urls']) {
      if (Array.isArray(candidate[key])) {
        const nested = candidate[key].map(extractUrlFromImageItem).filter(Boolean);
        if (nested.length > 0) return nested;
      }
    }
    const direct = extractUrlFromImageItem(candidate);
    return direct ? [direct] : [];
  }
  return [];
}

function extractImages(data) {
  // 1min.ai: resultObject is a string[] of URLs (most providers), but some
  // Google/Flow providers wrap them in { images: [...] } or { output: [...] }.
  // Newer responses (post-2025) also surface generated URLs directly under
  // aiRecord.output, so check that path too.
  const candidates = [
    data?.aiRecord?.aiRecordDetail?.resultObject,
    data?.aiRecord?.output,
    data?.aiRecord?.resultObject,
    // temporaryUrl is the signed representative asset URL documented as a
    // primary result source. It is kept after the resultObject paths (which
    // may hold every image of a multi-image job) but before the generic
    // text/result fields so a finished asset is never mistaken for JSON.
    data?.aiRecord?.temporaryUrl,
    data?.temporaryUrl,
    data?.resultObject,
    data?.result,
    data?.images,
    data?.urls,
  ];
  for (const candidate of candidates) {
    const urls = extractUrlsFromCandidate(candidate);
    if (urls.length > 0) return urls;
  }
  return [];
}

function getCookie(name) {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') return null;
  // SECURITY: Reject cookies that are missing OR duplicated in the
  // document.cookie string. A duplicated CSRF cookie is a sign of cookie
  // injection by a sibling subdomain or an extension, and we must NOT
  // forward an attacker-controlled value as the x-local-bff-token.
  // (The match regex is built from a fixed name string, so no user input
  // ever feeds into the regex itself — see taste note on RegExp construction.)
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const occurrences = document.cookie.split(new RegExp('(?:^|;\\s*)' + escapedName + '=', 'g'));
  // document.cookie always has a leading empty string before the first ';'-prefixed
  // entry, so we expect `occurrences.length` to be `matchCount + 1`.
  if (occurrences.length !== 2) return null;
  const rawValue = occurrences[1].split(';')[0];
  if (!rawValue) return null;
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return rawValue;
  }
}
