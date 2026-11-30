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
 * Polyfill for environments without AbortSignal.any (Node 18.0-18.16).
 * Forwards whichever of the two source signals aborts first.
 * @param {AbortSignal | undefined} a
 * @param {AbortSignal | undefined} b
 * @returns {AbortSignal}
 */
export function createCombinedSignal(a, b) {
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
    return controller.signal;
  }
  if (a) a.addEventListener('abort', onAbort, { once: true });
  if (b) b.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

/**
 * Fetch with timeout and caller cancellation support.
 * @param {string} url
 * @param {RequestInit & { isStreaming?: boolean }} [options]
 * @param {number} [timeoutMs]
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = serverConfig.apiTimeout) {
  const { signal: callerSignal, ...fetchOpts } = options;
  const fallbackTimeoutMs =
    Number.isFinite(serverConfig.apiTimeout) && serverConfig.apiTimeout > 0
      ? Math.max(1, Math.round(serverConfig.apiTimeout))
      : 30_000;
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.round(timeoutMs)) : fallbackTimeoutMs;
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  const combinedSignal =
    typeof AbortSignal.any === 'function'
      ? AbortSignal.any(callerSignal ? [callerSignal, timeoutSignal] : [timeoutSignal])
      : createCombinedSignal(callerSignal, timeoutSignal);

  try {
    const response = await fetch(url, { ...fetchOpts, signal: combinedSignal });
    return response;
  } catch (error) {
    const isTimeout = timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.code === 23;
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || isTimeout) {
      if (callerSignal && callerSignal.aborted) {
        const err = new HttpError(499, 'Request aborted by client');
        err.name = 'AbortError';
        throw err;
      }
      throw new HttpError(408, `Request timeout after ${effectiveTimeoutMs}ms`, 'REQUEST_TIMEOUT');
    }
    throw error;
  }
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

async function readSafeResponseText(response) {
  if (typeof response?.body?.getReader === 'function') {
    const { text, truncated } = await readBoundedResponseText(response, MAX_RESPONSE_TEXT_BYTES);
    if (truncated) {
      throw new HttpError(
        502,
        `Upstream response exceeded maximum buffered size (${MAX_RESPONSE_TEXT_BYTES} bytes)`,
        'UPSTREAM_RESPONSE_TOO_LARGE',
      );
    }
    return text;
  }
  const text = await response.text();
  if (typeof text === 'string' && text.length > MAX_RESPONSE_TEXT_BYTES) {
    throw new HttpError(
      502,
      `Upstream response exceeded maximum buffered size (${MAX_RESPONSE_TEXT_BYTES} bytes)`,
      'UPSTREAM_RESPONSE_TOO_LARGE',
    );
  }
  return text;
}

export async function parseResponsePayloadWithInfo(response) {
  if (!response || (typeof response.text !== 'function' && typeof response.body?.getReader !== 'function')) {
    return { payload: {}, jsonParseError: null, readError: null, rawText: '' };
  }
  let text;
  try {
    text = await readSafeResponseText(response);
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

export async function parseResponsePayload(response) {
  const { payload } = await parseResponsePayloadWithInfo(response);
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
      baseHeaders[k] = headers[k];
    }

    const baseUrl = getBaseUrl().replace(/\/$/, '');
    const makeRequest = () =>
      fetchWithTimeout(
        `${baseUrl}${pathname}`,
        {
          method,
          headers: baseHeaders,
          body,
          signal,
          isStreaming: raw,
        },
        timeout,
      );

    let lastError = new Error(`All ${effectiveRetries + 1} retry attempts failed for ${pathname}`);
    let scheduledRetryDelay = null;

    const exponentialRetryDelay = (attempt) =>
      Math.round(retryDelay * Math.pow(2, attempt) * (1 + (Math.random() * 0.2 - 0.1)));

    for (let attempt = 0; attempt <= effectiveRetries; attempt++) {
      try {
        if (attempt > 0) {
          const waitTime = scheduledRetryDelay ?? exponentialRetryDelay(attempt - 1);
          scheduledRetryDelay = null;
          logger.warn(`Retry ${attempt}/${effectiveRetries} for ${pathname} after ${waitTime}ms`);
          await delay(waitTime, signal);
        }

        const response = await makeRequest();

        if ((response.status === 429 || response.status >= 500) && attempt < effectiveRetries) {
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
          const { payload, jsonParseError, rawText } = await parseResponsePayloadWithInfo(response);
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

        if (raw) return response;
        const contentType = response.headers.get('content-type') || '';
        const mimeType = contentType.split(';')[0].trim().toLowerCase();
        if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
          if (typeof response?.body?.getReader === 'function' || typeof response?.text === 'function') {
            const text = await readSafeResponseText(response);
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
            if (err?.name === 'AbortError') throw err;
            throw new HttpError(
              502,
              `${providerLabel} returned invalid JSON response`,
              'UPSTREAM_INVALID_JSON',
            );
          }
        }
        return { text: await readSafeResponseText(response) };
      } catch (error) {
        lastError = error;
        const err = /** @type {any} */ (lastError);
        const rawCode = err && typeof err === 'object' ? err.code || err.cause?.code : undefined;
        if (err && typeof err === 'object' && !err.status && err.name !== 'AbortError') {
          safeDefineProperty(err, 'status', 502);
          if (!err.code) {
            safeDefineProperty(err, 'code', rawCode || 'UPSTREAM_NETWORK_ERROR');
          }
        }
        if (
          error?.name === 'AbortError' ||
          error?.code === 'UPSTREAM_INVALID_JSON' ||
          error?.code === 'UPSTREAM_RESPONSE_TOO_LARGE'
        ) {
          throw error;
        }
        const networkCode = error && typeof error === 'object' ? error.code || error.cause?.code : undefined;
        const isRetryableNetworkError = Boolean(networkCode && RETRYABLE_NETWORK_CODES.has(networkCode));
        const isRetryableTimeout = error?.status === 408 && idempotent;
        const isNonRetryableHttpError =
          error?.status &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429 &&
          !isRetryableTimeout;
        if (isNonRetryableHttpError && !isRetryableNetworkError) throw error;
        if (attempt < effectiveRetries) {
          scheduledRetryDelay = exponentialRetryDelay(attempt);
          const errorMessage = sanitizeLogText(error?.message || String(error));
          logger.warn(
            `Request failed for ${pathname}, will retry after ${scheduledRetryDelay}ms: ${errorMessage}`,
          );
        }
      }
    }

    throw lastError;
  };
}
