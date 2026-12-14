import { serverConfig } from '../config/server.js';
import logger from './logger.js';
import { sanitizeLogText, sanitizePayload } from './sanitize.js';
import { HttpError } from './errors.js';
import { readBoundedResponseText } from './sse.js';

const MAX_RESPONSE_TEXT_BYTES = 50 * 1024 * 1024;

export const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/**
 * Creates a combined AbortSignal and cleanup callback for environments without AbortSignal.any.
 * @param {AbortSignal | undefined} a
 * @param {AbortSignal | undefined} b
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createCombinedSignalWithCleanup(a, b) {
  const controller = new AbortController();
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (a) a.removeEventListener('abort', onAbort);
    if (b) b.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    if (!controller.signal.aborted) {
      const reason = (a && a.aborted && a.reason) || (b && b.aborted && b.reason) || undefined;
      controller.abort(reason);
    }
    cleanup();
  };
  if (a?.aborted || b?.aborted) {
    onAbort();
    return { signal: controller.signal, cleanup };
  }
  if (a) a.addEventListener('abort', onAbort, { once: true });
  if (b) b.addEventListener('abort', onAbort, { once: true });
  return { signal: controller.signal, cleanup };
}

/**
 * Polyfill for environments without AbortSignal.any (Node 18.0-18.16).
 * Forwards whichever of the two source signals aborts first.
 * @param {AbortSignal | undefined} a
 * @param {AbortSignal | undefined} b
 * @returns {AbortSignal}
 */
export function createCombinedSignal(a, b) {
  return createCombinedSignalWithCleanup(a, b).signal;
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
function getErrorName(err) {
  const val = err && typeof err === 'object' ? Reflect.get(err, 'name') : undefined;
  return typeof val === 'string' ? val : undefined;
}

/**
 * @param {unknown} err
 * @returns {string | number | undefined}
 */
function getErrorCode(err) {
  const val = err && typeof err === 'object' ? Reflect.get(err, 'code') : undefined;
  return typeof val === 'string' || typeof val === 'number' ? val : undefined;
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
function getErrorCauseCode(err) {
  const cause = err && typeof err === 'object' ? Reflect.get(err, 'cause') : undefined;
  const code = getErrorCode(cause);
  return typeof code === 'string' ? code : undefined;
}

/**
 * @param {unknown} err
 * @returns {number | undefined}
 */
function getErrorStatus(err) {
  const val = err && typeof err === 'object' ? Reflect.get(err, 'status') : undefined;
  return typeof val === 'number' ? val : undefined;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function getErrorMessageText(err) {
  const val = err && typeof err === 'object' ? Reflect.get(err, 'message') : undefined;
  return typeof val === 'string' && val ? val : String(err);
}

function resolveTimeoutMs(timeoutMs = serverConfig.apiTimeout) {
  const fallbackTimeoutMs =
    Number.isFinite(serverConfig.apiTimeout) && serverConfig.apiTimeout > 0
      ? Math.max(1, Math.round(serverConfig.apiTimeout))
      : 30_000;
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.round(timeoutMs)) : fallbackTimeoutMs;
}

/**
 * @param {AbortSignal | undefined} callerSignal
 * @param {AbortSignal} timeoutSignal
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function combineSignalsWithCleanup(callerSignal, timeoutSignal) {
  // Deliberately not AbortSignal.any(): its dependent signal stays referenced
  // by every source signal until one of them aborts, and its internal abort
  // algorithms cannot be removed. A caller signal reused across many requests
  // (e.g. one agent run) would retain one dependent per successful request for
  // its whole lifetime. The manual combiner exposes cleanup() so the listeners
  // are removed as soon as the request settles.
  return createCombinedSignalWithCleanup(callerSignal, timeoutSignal);
}

/**
 * `raw` (streaming) responses outlive `callUpstream`'s own scope, so the
 * combined abort signal — and every listener it registered on the caller's
 * long-lived signal — must stay alive until the body is consumed or cancelled.
 * Wrapping the body in a pass-through stream releases the listeners exactly
 * once, on completion, cancellation, or error, instead of leaking one listener
 * (and one retained AbortController) per streamed request.
 *
 * @param {Response} response
 * @param {() => void} release
 * @returns {Response}
 */
function releaseSignalWhenBodySettles(response, release) {
  if (!response || !response.body || typeof ReadableStream !== 'function' || typeof Response !== 'function') {
    release();
    return response;
  }
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };
  let reader = null;
  try {
    reader = response.body.getReader();
    const wrappedBody = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            releaseOnce();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          releaseOnce();
          controller.error(err);
        }
      },
      cancel(reason) {
        releaseOnce();
        return reader.cancel(reason);
      },
    });
    // Deriving a new Response keeps `.ok/.status/.headers` intact while letting
    // the stream owner observe our wrapper.
    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    // The source was locked but the wrapper could not be built (null-body
    // status, missing stream constructor): unlock it so the caller can still
    // consume the original response.
    try {
      reader?.releaseLock?.();
    } catch {
      // Already released.
    }
    releaseOnce();
    return response;
  }
}

/**
 * @param {unknown} error
 * @param {{ callerSignal?: AbortSignal, timeoutSignal?: AbortSignal }} [options]
 * @returns {boolean}
 */
function isAbortOrTimeoutError(error, { callerSignal, timeoutSignal } = {}) {
  const name = getErrorName(error);
  const code = getErrorCode(error);
  return Boolean(
    callerSignal?.aborted ||
    timeoutSignal?.aborted ||
    name === 'TimeoutError' ||
    code === 23 ||
    name === 'AbortError' ||
    code === 'ABORT_ERR',
  );
}

/**
 * Classifies errors raised while initiating `fetch()` (including undici aborts).
 *
 * @param {unknown} error
 * @param {{ callerSignal?: AbortSignal, timeoutSignal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {unknown}
 */
function classifyFetchError(error, { callerSignal, timeoutSignal, timeoutMs } = {}) {
  if (error instanceof HttpError) {
    return error;
  }
  if (!isAbortOrTimeoutError(error, { callerSignal, timeoutSignal })) {
    return error;
  }
  if (callerSignal && callerSignal.aborted) {
    return createClientAbortError();
  }
  const effectiveMs = resolveTimeoutMs(timeoutMs);
  return new HttpError(408, `Request timeout after ${effectiveMs}ms`, 'REQUEST_TIMEOUT');
}

/**
 * Classifies errors raised while reading a received response body: preserves plain
 * stream `AbortError`s when neither caller nor timeout signals triggered, while
 * mapping timeout/caller signals cleanly to 408 or 499.
 *
 * @param {unknown} error
 * @param {{ callerSignal?: AbortSignal, timeoutSignal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {unknown}
 */
function classifyBodyError(error, { callerSignal, timeoutSignal, timeoutMs } = {}) {
  if (error instanceof HttpError) {
    return error;
  }
  if (callerSignal && callerSignal.aborted) {
    return createClientAbortError();
  }
  const name = getErrorName(error);
  const code = getErrorCode(error);
  if (timeoutSignal?.aborted || name === 'TimeoutError' || code === 23) {
    const effectiveMs = resolveTimeoutMs(timeoutMs);
    return new HttpError(408, `Request timeout after ${effectiveMs}ms`, 'REQUEST_TIMEOUT');
  }
  return error;
}

/**
 * @param {string} url
 * @param {RequestInit & { isStreaming?: boolean }} fetchOpts
 * @param {number} effectiveTimeoutMs
 * @param {AbortSignal | undefined} callerSignal
 * @param {AbortSignal} timeoutSignal
 * @param {AbortSignal | null} [preCombinedSignal]
 */
async function fetchWithSignals(
  url,
  fetchOpts,
  effectiveTimeoutMs,
  callerSignal,
  timeoutSignal,
  preCombinedSignal = null,
) {
  const { isStreaming = false, ...requestInit } = fetchOpts;
  const ownedCombined = preCombinedSignal ? null : combineSignalsWithCleanup(callerSignal, timeoutSignal);
  const signalToUse = preCombinedSignal || ownedCombined.signal;
  const cleanup = ownedCombined ? ownedCombined.cleanup : () => {};
  try {
    // Manual redirect handling: fetch's default following strips the
    // standard Authorization header cross-origin but NOT custom credential
    // headers such as 1min.ai's `API-KEY` (verified against Undici), which
    // would leak the provider key to a redirect target. Follow at most 3
    // same-origin redirects; anything else is returned to the caller, whose
    // !ok handling surfaces it as an upstream error.
    const MAX_SAME_ORIGIN_REDIRECTS = 3;
    let currentUrl = url;
    /** @type {RequestInit} */
    let currentInit = { ...requestInit, redirect: 'manual' };
    for (let redirects = 0; ; redirects++) {
      const response = await fetch(currentUrl, { ...currentInit, signal: signalToUse });
      if (![301, 302, 303, 307, 308].includes(response?.status)) {
        return response;
      }
      const location = response.headers?.get?.('location');
      if (!location || redirects >= MAX_SAME_ORIGIN_REDIRECTS) {
        return response;
      }
      let target;
      try {
        target = new URL(location, currentUrl);
      } catch {
        return response;
      }
      let currentOrigin;
      try {
        currentOrigin = new URL(currentUrl).origin;
      } catch {
        return response;
      }
      if (target.origin !== currentOrigin) {
        return response;
      }
      await response.body?.cancel?.().catch(() => {});
      if (
        [301, 302, 303].includes(response.status) &&
        currentInit.method &&
        !['GET', 'HEAD'].includes(String(currentInit.method).toUpperCase())
      ) {
        const headers = { ...(currentInit.headers || {}) };
        for (const key of Object.keys(headers)) {
          if (/^content-(type|length)$/i.test(key)) delete headers[key];
        }
        currentInit = { ...currentInit, method: 'GET', body: undefined, headers };
      }
      currentUrl = target.toString();
    }
  } catch (error) {
    cleanup();
    throw classifyFetchError(error, {
      callerSignal,
      timeoutSignal,
      timeoutMs: effectiveTimeoutMs,
    });
  } finally {
    if (!isStreaming) {
      cleanup();
    }
  }
}

/**
 * Fetch with timeout and caller cancellation support.
 * @param {string} url
 * @param {RequestInit & { isStreaming?: boolean }} [options]
 * @param {number} [timeoutMs]
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = serverConfig.apiTimeout) {
  const { signal: callerSignal, ...fetchOpts } = options;
  const effectiveTimeoutMs = resolveTimeoutMs(timeoutMs);
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  return fetchWithSignals(url, fetchOpts, effectiveTimeoutMs, callerSignal, timeoutSignal);
}

function safeDefineProperty(obj, key, value) {
  try {
    obj[key] = value;
  } catch {
    try {
      Object.defineProperty(obj, key, { value, writable: true, configurable: true });
    } catch {
      // ignore if sealed/frozen
    }
  }
}

function createClientAbortError() {
  const err = new HttpError(499, 'Request aborted by client');
  err.name = 'AbortError';
  return err;
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createClientAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createClientAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function translateErrorMessage(msg) {
  if (typeof msg !== 'string') return msg;
  const lowerMsg = msg.toLowerCase();
  if (
    lowerMsg.includes('invalid_api_key') ||
    lowerMsg.includes('invalid api key') ||
    lowerMsg.includes('authentication_error') ||
    lowerMsg.includes('not a valid api key') ||
    lowerMsg.includes('revoked')
  ) {
    return 'APIキーが無効です。設定を確認してください。';
  }
  if (
    lowerMsg.includes('insufficient_quota') ||
    lowerMsg.includes('quota exceeded') ||
    lowerMsg.includes('not enough credits') ||
    lowerMsg.includes('billing')
  ) {
    return 'クレジット残高またはAPIの利用可能枠が不足しています。';
  }
  if (lowerMsg.includes('content_policy_violation') || lowerMsg.includes('content filter')) {
    return 'コンテンツポリシーの制限によりリクエストが拒否されました。';
  }
  if (
    lowerMsg.includes('model not found') ||
    lowerMsg.includes('invalid_model') ||
    lowerMsg.includes('model not available')
  ) {
    return '指定されたモデルが存在しないか利用できません。';
  }
  return msg;
}

const PENDING_STATUSES = new Set(['PROCESSING', 'PENDING', 'QUEUED', 'IN_PROGRESS']);

export function isPendingStatusResponse(data) {
  if (!data || typeof data !== 'object') return false;
  const status = data?.aiRecord?.status ?? data?.status ?? data?.aiRecordDetail?.status;
  if (!status) return false;
  return PENDING_STATUSES.has(String(status).toUpperCase());
}

/**
 * @param {Response} response
 * @param {{ signal?: AbortSignal }} [options]
 */
async function readSafeResponseText(response, { signal } = {}) {
  if (typeof response?.body?.getReader === 'function') {
    const { text, truncated } = await readBoundedResponseText(response, MAX_RESPONSE_TEXT_BYTES, { signal });
    if (truncated) {
      throw new HttpError(
        502,
        `Upstream response exceeded maximum buffered size (${MAX_RESPONSE_TEXT_BYTES} bytes)`,
        'UPSTREAM_RESPONSE_TOO_LARGE',
      );
    }
    return text;
  }
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    const abortErr = new Error('Request aborted');
    abortErr.name = reason?.name || 'AbortError';
    throw abortErr;
  }
  const text = await response.text();
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_TEXT_BYTES) {
    throw new HttpError(
      502,
      `Upstream response exceeded maximum buffered size (${MAX_RESPONSE_TEXT_BYTES} bytes)`,
      'UPSTREAM_RESPONSE_TOO_LARGE',
    );
  }
  return text;
}

/**
 * @param {Response} response
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function parseResponsePayloadWithInfo(response, { signal } = {}) {
  if (!response || (typeof response.text !== 'function' && typeof response.body?.getReader !== 'function')) {
    return { payload: {}, jsonParseError: null, readError: null, rawText: '' };
  }
  let text;
  try {
    text = await readSafeResponseText(response, { signal });
  } catch (err) {
    return { payload: {}, jsonParseError: null, readError: err, rawText: '' };
  }
  if (!text) return { payload: {}, jsonParseError: null, readError: null, rawText: '' };
  try {
    return { payload: JSON.parse(text), jsonParseError: null, readError: null, rawText: text };
  } catch (err) {
    return { payload: { message: text }, jsonParseError: err, readError: null, rawText: text };
  }
}

/**
 * @param {Response} response
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function parseResponsePayload(response, options) {
  const { payload } = await parseResponsePayloadWithInfo(response, options);
  return payload;
}

function retryAfterDelay(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.min(seconds * 1000 + 1000, 60000);
  }

  const retryAt = Date.parse(trimmed);
  if (Number.isFinite(retryAt)) {
    return Math.min(Math.max(retryAt - Date.now() + 1000, 1000), 60000);
  }
  return null;
}

/**
 * Creates a provider-isolated HTTP client with retry, timeout, and error normalization.
 * @param {object} config
 * @param {string} config.providerLabel - Label used in error messages (e.g. '1min.ai', '1forall.ai')
 * @param {() => string} config.getBaseUrl
 * @param {() => Record<string, string>} config.getAuthHeaders
 * @param {Set<string>} [config.quietParseErrorPaths]
 */
export function createHttpClient({
  providerLabel,
  getBaseUrl,
  getAuthHeaders,
  quietParseErrorPaths = new Set(['/api/models']),
}) {
  /**
   * @param {string} pathname
   * @param {{
   *   method?: string,
   *   body?: any,
   *   headers?: Record<string, string>,
   *   raw?: boolean,
   *   signal?: AbortSignal,
   *   idempotent?: boolean,
   *   timeout?: number,
   *   suppressJsonParseErrorLog?: boolean,
   * }} [options]
   */
  return async function callUpstream(
    pathname,
    {
      method = 'POST',
      body,
      headers = {},
      raw = false,
      signal,
      idempotent = ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()),
      timeout,
      suppressJsonParseErrorLog = quietParseErrorPaths.has(pathname),
    } = {},
  ) {
    const authHeaders = getAuthHeaders();
    const { apiRetryAttempts: maxRetries, apiRetryDelay: retryDelay } = serverConfig;
    const effectiveRetries = idempotent ? maxRetries : 0;

    const baseHeaders = { ...authHeaders };
    for (const k of Object.keys(headers)) {
      const lowerKey = k.toLowerCase();
      for (const existingKey of Object.keys(baseHeaders)) {
        if (existingKey !== k && existingKey.toLowerCase() === lowerKey) {
          delete baseHeaders[existingKey];
        }
      }
      if (headers[k] === undefined) {
        delete baseHeaders[k];
      } else {
        baseHeaders[k] = headers[k];
      }
    }

    const baseUrl = getBaseUrl().replace(/\/$/, '');
    const effectiveTimeoutMs = resolveTimeoutMs(timeout);

    /** @type {unknown} */
    let lastError = new Error(`All ${effectiveRetries + 1} retry attempts failed for ${pathname}`);
    let scheduledRetryDelay = null;

    // Cap exponential backoff at the same 60s ceiling retryAfterDelay()
    // applies: with API_RETRY_ATTEMPTS=10 / API_RETRY_DELAY=600000 the raw
    // exponential would otherwise stall one logical request for days.
    const exponentialRetryDelay = (attempt) =>
      Math.min(60_000, Math.round(retryDelay * Math.pow(2, attempt) * (1 + (Math.random() * 0.2 - 0.1))));

    for (let attempt = 0; attempt <= effectiveRetries; attempt++) {
      let timeoutSignal;
      let attemptSignal;
      let attemptCleanup = () => {};
      let keepStreamingSignalAlive = false;
      try {
        if (attempt > 0) {
          const waitTime = scheduledRetryDelay ?? exponentialRetryDelay(attempt - 1);
          scheduledRetryDelay = null;
          logger.warn(`Retry ${attempt}/${effectiveRetries} for ${pathname} after ${waitTime}ms`);
          await delay(waitTime, signal);
        }

        // Start the per-attempt timeout after any retry backoff delay so long
        // Retry-After / exponential waits do not consume the network timeout.
        timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
        const combined = combineSignalsWithCleanup(signal, timeoutSignal);
        attemptSignal = combined.signal;
        attemptCleanup = combined.cleanup;

        const response = await fetchWithSignals(
          `${baseUrl}${pathname}`,
          {
            method,
            headers: baseHeaders,
            body,
            isStreaming: raw,
          },
          effectiveTimeoutMs,
          signal,
          timeoutSignal,
          attemptSignal,
        );

        if ((response.status === 429 || response.status >= 500) && attempt < effectiveRetries) {
          attemptCleanup();
          const retryAfter = response.headers?.get?.('Retry-After');
          const waitTime = retryAfterDelay(retryAfter) ?? exponentialRetryDelay(attempt);
          try {
            await response.body?.cancel?.();
          } catch {
            /* ignore */
          }
          scheduledRetryDelay = waitTime;
          logger.warn(
            `Upstream transient error (${response.status}) on ${pathname}. Retrying attempt ${attempt + 1}/${effectiveRetries} in ${waitTime}ms...`,
          );
          continue;
        }

        if (!response.ok) {
          const { payload, jsonParseError, readError, rawText } = await parseResponsePayloadWithInfo(
            response,
            {
              signal: attemptSignal,
            },
          );
          if (
            readError &&
            (readError instanceof HttpError ||
              isAbortOrTimeoutError(readError, { callerSignal: signal, timeoutSignal }))
          ) {
            throw readError;
          }
          if (
            jsonParseError &&
            rawText &&
            !suppressJsonParseErrorLog &&
            !quietParseErrorPaths.has(pathname)
          ) {
            logger.error(
              `Failed to parse JSON error response from upstream API (${pathname}). Raw response: ${sanitizeLogText(rawText)}`,
              {
                error: jsonParseError.message,
                status: response.status,
              },
            );
          }
          throw new HttpError(
            response.status,
            `${providerLabel} request failed: ${response.status}`,
            'UPSTREAM_API_ERROR',
            sanitizePayload(payload),
          );
        }

        if (raw) {
          keepStreamingSignalAlive = true;
          return releaseSignalWhenBodySettles(response, attemptCleanup);
        }
        if (response.status === 204 || response.status === 205) {
          attemptCleanup();
          return {};
        }
        const contentType = response.headers.get('content-type') || '';
        const mimeType = contentType.split(';')[0].trim().toLowerCase();
        if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
          if (typeof response?.body?.getReader === 'function' || typeof response?.text === 'function') {
            const text = await readSafeResponseText(response, { signal: attemptSignal });
            try {
              return JSON.parse(text);
            } catch {
              throw new HttpError(
                502,
                `${providerLabel} returned invalid JSON response`,
                'UPSTREAM_INVALID_JSON',
              );
            }
          }
          try {
            return await response.json();
          } catch (err) {
            if (isAbortOrTimeoutError(err, { callerSignal: signal, timeoutSignal })) throw err;
            throw new HttpError(
              502,
              `${providerLabel} returned invalid JSON response`,
              'UPSTREAM_INVALID_JSON',
            );
          }
        }
        return { text: await readSafeResponseText(response, { signal: attemptSignal }) };
      } catch (error) {
        lastError = classifyBodyError(error, {
          callerSignal: signal,
          timeoutSignal,
          timeoutMs: effectiveTimeoutMs,
        });
        const isUpstreamHttpError = lastError instanceof HttpError && lastError.code === 'UPSTREAM_API_ERROR';
        const rawCode = getErrorCode(lastError) ?? getErrorCauseCode(lastError);
        const errName = getErrorName(lastError);
        if (
          lastError &&
          typeof lastError === 'object' &&
          !getErrorStatus(lastError) &&
          errName !== 'AbortError'
        ) {
          safeDefineProperty(lastError, 'status', 502);
          if (!getErrorCode(lastError)) {
            safeDefineProperty(lastError, 'code', rawCode || 'UPSTREAM_NETWORK_ERROR');
          }
        }
        const errCode = getErrorCode(lastError);
        if (
          errName === 'AbortError' ||
          errCode === 'UPSTREAM_INVALID_JSON' ||
          errCode === 'UPSTREAM_RESPONSE_TOO_LARGE'
        ) {
          throw lastError;
        }
        const causeCode = getErrorCauseCode(lastError);
        const errStatus = getErrorStatus(lastError);
        const isRetryableNetworkError = Boolean(
          (typeof errCode === 'string' && RETRYABLE_NETWORK_CODES.has(errCode)) ||
          (causeCode && RETRYABLE_NETWORK_CODES.has(causeCode)),
        );
        const isRetryableTimeout = errStatus === 408 && idempotent;
        const isRetryableUpstreamHttp =
          isUpstreamHttpError && (errStatus === 429 || (errStatus !== undefined && errStatus >= 500));
        if (!isRetryableUpstreamHttp && !isRetryableNetworkError && !isRetryableTimeout) {
          throw lastError;
        }
        if (attempt < effectiveRetries) {
          scheduledRetryDelay = exponentialRetryDelay(attempt);
          const errorMessage = sanitizeLogText(getErrorMessageText(lastError));
          logger.warn(
            `Request failed for ${pathname}, will retry after ${scheduledRetryDelay}ms: ${errorMessage}`,
          );
        }
      } finally {
        if (!keepStreamingSignalAlive) {
          attemptCleanup();
        }
      }
    }

    throw lastError;
  };
}
