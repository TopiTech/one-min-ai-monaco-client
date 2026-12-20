import { serverConfig } from '../config/server.js';
import logger from './logger.js';
import { extractTextFromOneMinResponse, findTextCandidate } from './one-min-response.js';
import { sanitizeLogText } from './sanitize.js';
import { HttpError } from './errors.js';
import { getApiKey } from '../services/key-store.js';
import {
  createHttpClient,
  parseResponsePayloadWithInfo,
  parseResponsePayload,
  translateErrorMessage,
} from './http-client.js';

export { parseResponsePayloadWithInfo, parseResponsePayload, translateErrorMessage };

function requireApiKey() {
  const apiKey = getApiKey('1min');
  if (!apiKey) {
    throw new HttpError(
      400,
      'ONE_MIN_AI_API_KEY is not configured. Copy .env.example to .env and set your key.',
      'PROVIDER_NOT_CONFIGURED',
    );
  }
  return apiKey;
}

const oneMinHttpClient = createHttpClient({
  providerLabel: '1min.ai',
  getBaseUrl: () => serverConfig.apiBaseUrl,
  getAuthHeaders: () => {
    const apiKey = requireApiKey();
    // 1min.ai's documentation lists `API-KEY` for /api/* and `Authorization: Bearer`
    // at the top-level /openai/v1/* endpoints. Sending both keeps compatibility
    // unless caller overrides either header explicitly.
    return {
      'API-KEY': apiKey,
      Authorization: `Bearer ${apiKey}`,
    };
  },
  quietParseErrorPaths: new Set(['/api/models']),
});

/**
 * Normalizes a raw Response returned from callOneMin(..., { raw: true })
 * into the usual object shape consumed by the route handlers.
 */
export async function normalizeOneMinRawResponse(response, options = {}) {
  if (!response || (typeof response.text !== 'function' && typeof response.body?.getReader !== 'function')) {
    return response;
  }

  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  const mimeType = contentType.split(';')[0].trim();
  const { payload, jsonParseError, readError, rawText } = await parseResponsePayloadWithInfo(response, {
    signal: options.signal,
  });
  if (readError) {
    throw readError;
  }

  if (!jsonParseError && payload !== null && typeof payload === 'object') {
    return payload;
  }

  const text = rawText || payload?.message || payload?.text || '';
  if (!text) return payload;

  // SSE classification must not hinge on the first line alone: a plain-text
  // body starting with `data:` would otherwise lose every following line.
  // Require the event-stream MIME type, or every non-empty line to be an SSE
  // field/comment line (the shape spec-compliant SSE always has).
  const nonEmptyLines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const looksLikeSse =
    mimeType === 'text/event-stream' ||
    (nonEmptyLines.length > 0 &&
      nonEmptyLines.every((line) => /^(?:event:|data:|id:|retry:|:)/.test(line.trim())));
  if (looksLikeSse) {
    const sse = parseSseResponseText(text, options);
    if (sse) return sse;
  }

  if (
    jsonParseError &&
    rawText &&
    (!response.ok ||
      mimeType === 'application/json' ||
      mimeType.endsWith('+json') ||
      contentType.includes('html'))
  ) {
    const context = options.context || 'Code Generator';
    logger.error(
      `[${context}] Failed to parse JSON response from upstream API. Raw response: ${sanitizeLogText(rawText)}`,
      {
        error: jsonParseError.message,
        status: response.status,
        contentType,
      },
    );
  }

  return {
    ...(payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}),
    result: text,
    text,
  };
}

function parseSseResponseText(text, options = {}) {
  if (typeof text !== 'string' || !/^\s*(event:|data:)/m.test(text)) return null;

  const chunks = [];
  const resultPayloads = [];
  let currentEvent = 'content';
  // One SSE event can carry several `data:` lines forming a single payload
  // (joined with '\n' per spec). Parsing line-by-line corrupts payloads
  // split across lines and discards everything after a framing prefix.
  let currentDataLines = [];
  let sawDataPayload = false;

  const flushEvent = () => {
    if (currentDataLines.length === 0) return null;
    const joined = currentDataLines.join('\n');
    currentDataLines = [];
    const dataStr = joined.trim();
    if (!dataStr) return null;
    // Even a bare `[DONE]` counts: the body was SSE, so an empty completion
    // (not the raw framing) is the correct normalization.
    sawDataPayload = true;
    if (dataStr === '[DONE]') return null;

    let data;
    try {
      data = JSON.parse(dataStr);
    } catch (err) {
      if (currentEvent === 'error') {
        return { status: 'FAILED', error: dataStr };
      }
      if (dataStr.startsWith('{') || dataStr.startsWith('[')) {
        const context = options.context || 'Code Generator';
        logger.error(`[${context}] Failed to parse SSE JSON chunk. Raw chunk: ${sanitizeLogText(dataStr)}`, {
          error: err.message,
        });
        return null;
      }
      chunks.push(joined);
      return null;
    }

    const isPlainObj = data !== null && typeof data === 'object' && !Array.isArray(data);

    if (currentEvent === 'error') {
      const streamError = typeof data === 'string' ? data : (data?.error ?? data?.message ?? 'Stream error');
      return { ...(isPlainObj ? data : {}), status: 'FAILED', error: streamError };
    }

    if (currentEvent === 'result' || currentEvent === 'final-result') {
      resultPayloads.push(data);
      return null;
    }

    const content =
      data?.content ||
      data?.choices?.[0]?.delta?.content ||
      data?.choices?.[0]?.message?.content ||
      data?.message?.content ||
      data?.delta?.content ||
      data?.text;
    if (typeof content === 'string' && content.length > 0) chunks.push(content);
    return null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine;
    if (!line.trim()) {
      const flushed = flushEvent();
      if (flushed) return flushed;
      currentEvent = 'content';
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      const flushed = flushEvent();
      if (flushed) return flushed;
      currentEvent = line.slice(6).trim() || 'content';
      continue;
    }
    if (!line.startsWith('data:')) continue;
    currentDataLines.push(line.replace(/^data: ?/, ''));
  }
  const tailFlushed = flushEvent();
  if (tailFlushed) return tailFlushed;

  const resultPayload = resultPayloads.at(-1);
  if (resultPayload) {
    const isPlainObj =
      resultPayload !== null && typeof resultPayload === 'object' && !Array.isArray(resultPayload);
    const target = resultPayload?.aiRecord || resultPayload;
    const candidate = findTextCandidate(target);
    const streamedText = chunks.length > 0 ? chunks.join('') : undefined;
    const extracted =
      candidate !== undefined
        ? candidate
        : streamedText !== undefined
          ? streamedText
          : extractTextFromOneMinResponse(target);
    return {
      ...(isPlainObj ? resultPayload : {}),
      ...(extracted ? { result: extracted, text: extracted } : {}),
    };
  }

  if (chunks.length > 0) {
    const result = chunks.join('');
    return { result, text: result };
  }

  // The body was SSE-shaped and carried data payloads, but none produced
  // content (e.g. only `[DONE]`): report an empty completion instead of
  // letting the caller fall back to the raw SSE framing as result text.
  if (sawDataPayload) {
    return { result: '', text: '' };
  }

  return null;
}

/**
 * Calls the 1min.ai API with retry logic for 429/5xx errors and timeout support.
 * @param {string} pathname
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {any} [options.body]
 * @param {Record<string, string>} [options.headers]
 * @param {boolean} [options.raw]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.idempotent]
 * @param {number} [options.timeout]
 * @param {boolean} [options.suppressJsonParseErrorLog]
 */
export async function callOneMin(pathname, options = {}) {
  return oneMinHttpClient(pathname, options);
}

/**
 * Extracts text content from a 1min.ai API response.
 */
export function extractText(data) {
  return extractTextFromOneMinResponse(data);
}

const PENDING_STATUSES = new Set(['PROCESSING', 'PENDING', 'QUEUED', 'IN_PROGRESS']);
const SUCCESS_STATUSES = new Set(['SUCCESS', 'COMPLETED']);

/**
 * Returns true if the response represents an in-flight asynchronous job.
 * @param {any} data
 * @returns {boolean}
 */
export function isPendingResponse(data) {
  if (!data || typeof data !== 'object') return false;
  const status = data?.aiRecord?.status ?? data?.status ?? data?.aiRecordDetail?.status;
  if (!status) return false;
  return PENDING_STATUSES.has(String(status).toUpperCase());
}

/**
 * Returns true if the 1min.ai response indicates a logical failure
 * (e.g. status: "FAILED" or "FAILURE"). Async pending statuses ("PROCESSING")
 * are NOT treated as failures.
 */
export function isFailedResponse(data) {
  if (!data || typeof data !== 'object') return false;
  const status = data?.aiRecord?.status ?? data?.status ?? data?.aiRecordDetail?.status;
  if (!status) {
    return Boolean(data?.error);
  }
  const upper = String(status).toUpperCase();
  return !SUCCESS_STATUSES.has(upper) && !PENDING_STATUSES.has(upper);
}

export function extractFailureMessage(data) {
  if (!data || typeof data !== 'object') return 'Upstream returned a failure status';
  const resultObject = data?.aiRecord?.aiRecordDetail?.resultObject ?? data?.aiRecordDetail?.resultObject;
  const resultObjectErrorMsg =
    resultObject && typeof resultObject === 'object' && !Array.isArray(resultObject)
      ? resultObject.message || resultObject.error
      : undefined;

  // M-14: Do NOT fall back to data.message — 1min.ai uses that field for
  // generic lifecycle messages like "Stream completed" even on success.
  const rawMsg =
    data?.aiRecord?.aiRecordDetail?.errorMessage ||
    data?.aiRecord?.errorMessage ||
    resultObjectErrorMsg ||
    data?.error?.message ||
    (typeof data?.error === 'string' ? data.error : undefined) ||
    data?.detail ||
    'Upstream returned a failure status';

  return translateErrorMessage(String(rawMsg));
}

/**
 * Normalizes common 1min.ai response shapes for frontend consumers.
 */
export function normalizeOneMinResponse(data) {
  const resultObject =
    data?.aiRecord?.aiRecordDetail?.resultObject ?? data?.aiRecord?.resultObject ?? data?.resultObject;

  return {
    text: extractTextFromOneMinResponse(data) ?? '',
    resultObject,
    conversationId:
      data?.aiRecord?.conversationId ??
      data?.aiRecord?.aiRecordDetail?.conversationId ??
      data?.conversationId,
    uuid: data?.uuid ?? data?.aiRecord?.uuid,
    raw: data,
  };
}

/**
 * Normalizes asset API responses into a stable key/url shape.
 */
export function normalizeAssetResponse(data) {
  const asset = data?.asset || {};
  const key = asset.key || data?.fileContent?.path || data?.path || '';
  const location = asset.location || '';
  const url =
    location ||
    (key && !/^https?:\/\//.test(key) ? `${serverConfig.assetBaseUrl}/${key.replace(/^\//, '')}` : key);
  return { key, url, raw: data };
}
