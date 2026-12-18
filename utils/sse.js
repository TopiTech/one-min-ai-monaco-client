import logger from './logger.js';
import { sanitizeLogText } from './sanitize.js';
import { HttpError } from './errors.js';

export const DEFAULT_MAX_SSE_BYTES = 50 * 1024 * 1024;

/**
 * Iterates raw SSE event blocks (`\r?\n\r?\n`-delimited) from a Fetch Response body.
 * Enforces a byte budget and handles aborted readers cleanly.
 *
 * @param {Response} response
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {AsyncGenerator<string, { truncated: boolean, totalBytes: number }, void>}
 */
export async function* readSseBlocks(response, { maxBytes = DEFAULT_MAX_SSE_BYTES, signal } = {}) {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    return { truncated: false, totalBytes: 0 };
  }
  const decoder = new TextDecoder();
  let carry = '';
  let totalBytes = 0;
  let truncated = false;
  let reachedEof = false;
  // SSE allows LF, CRLF and lone CR line terminators. Normalising to LF makes
  // the block/line splitters below work for all three; a CR at the end of a
  // chunk is held back because the next chunk may start with its LF partner.
  let pendingCr = false;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      totalBytes += value?.byteLength ?? value?.length ?? 0;
      if (totalBytes > maxBytes) {
        logger.warn('SSE stream exceeded max size, aborting', { totalBytes });
        truncated = true;
        break;
      }
      let decoded = decoder.decode(value, { stream: true });
      if (pendingCr) {
        decoded = '\r' + decoded;
        pendingCr = false;
      }
      if (decoded.endsWith('\r')) {
        pendingCr = true;
        decoded = decoded.slice(0, -1);
      }
      carry += decoded.replace(/\r\n?/g, '\n');
      const blocks = carry.split(/\n\n/);
      carry = blocks.pop() || '';
      for (const block of blocks) {
        if (block.trim()) yield block.trim();
      }
    }
    let tail = decoder.decode();
    if (pendingCr) {
      tail = '\r' + tail;
      pendingCr = false;
    }
    tail = tail.replace(/\r\n?/g, '\n');
    if (tail) carry += tail;
    if (carry.trim() && !truncated && !signal?.aborted) {
      yield carry.trim();
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    if (!reachedEof) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return { truncated, totalBytes };
}

/**
 * Throws the underlying abort/timeout Error when an AbortSignal is aborted.
 * @param {AbortSignal | undefined} signal
 * @returns {never}
 */
function throwSignalAbort(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) throw reason;
  const err = new Error('Request aborted');
  err.name = reason?.name || 'AbortError';
  throw err;
}

/**
 * Reads a response body as text while enforcing a byte budget and abort signal.
 *
 * Used where the body is a complete SSE or JSON payload that has to be read
 * safely, so the size cap and cancellation semantics match `readSseBlocks`.
 *
 * When the budget is exceeded the read stops and `truncated` is true; `text`
 * is then empty, so a caller can never forward a partial body by accident.
 * When `signal` is aborted during reading, the pending read is cancelled and
 * an abort/timeout error is thrown so partial text is never treated as complete.
 * `totalBytes` counts every byte read, including the chunk that overflowed.
 *
 * @param {Response} response
 * @param {number} [maxBytes]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ text: string, truncated: boolean, totalBytes: number }>}
 */
export async function readBoundedResponseText(response, maxBytes = DEFAULT_MAX_SSE_BYTES, { signal } = {}) {
  if (signal?.aborted) {
    throwSignalAbort(signal);
  }

  const reader = response?.body?.getReader?.();
  if (!reader) {
    return { text: '', truncated: false, totalBytes: 0 };
  }

  const decoder = new TextDecoder();
  let text = '';
  let totalBytes = 0;
  let truncated = false;
  let reachedEof = false;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throwSignalAbort(signal);
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throwSignalAbort(signal);
      }
      if (done) {
        reachedEof = true;
        break;
      }
      totalBytes += value?.byteLength ?? value?.length ?? 0;
      if (totalBytes > maxBytes) {
        truncated = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!truncated) {
      text += decoder.decode();
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    if (!reachedEof) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (truncated) {
    // Fail closed: the body was cut short, so no caller may treat what was
    // read so far as a complete payload.
    text = '';
    logger.warn('Upstream text response exceeded max size', { totalBytes, maxBytes });
  }
  return { text, truncated, totalBytes };
}

/**
 * Parses an OpenAI-compatible SSE stream (`data: {...}` / `data: [DONE]`) and
 * forwards normalized chunks to callbacks.
 *
 * Both 1min.ai (/openai/v1/chat/completions) and 1forall.ai (/v1/chat/completions)
 * specify that a stream terminating without `[DONE]` (unless explicitly errored)
 * should be treated as incomplete.
 *
 * @param {Response} response
 * @param {object} callbacks
 * @param {(text: string) => void} callbacks.onContent
 * @param {(errMsg: string) => void} [callbacks.onError]
 * @param {(meta: { usage?: any, finishReason?: string | null, sawDone: boolean }) => void} [callbacks.onDone]
 * @param {AbortSignal} [callbacks.signal]
 * @param {number} [callbacks.maxBytes]
 */
export async function consumeOpenAiSseStream(
  response,
  { onContent, onError, onDone, signal, maxBytes = DEFAULT_MAX_SSE_BYTES },
) {
  let sawDone = false;
  let truncated = false;
  let finishReason = null;
  let usage = null;
  const fullChunks = [];

  const blocks = readSseBlocks(response, { maxBytes, signal });
  try {
    while (true) {
      const step = await blocks.next();
      if (step.done) {
        truncated = Boolean(step.value?.truncated);
        break;
      }
      const block = typeof step.value === 'string' ? step.value : '';
      // One SSE event may carry several `data:` lines; per spec they are a
      // single payload joined with '\n'. Parsing each line independently
      // drops payloads split across lines (fragments fail JSON.parse).
      const dataLines = [];
      for (const rawLine of block.replace(/\r\n?/g, '\n').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr) dataLines.push(dataStr);
      }
      if (dataLines.length > 0) {
        const joined = dataLines.join('\n');
        if (joined === '[DONE]') {
          sawDone = true;
        } else {
          let parsed;
          try {
            parsed = JSON.parse(joined);
          } catch {
            logger.warn(`Failed to parse OpenAI SSE JSON chunk: ${sanitizeLogText(joined, 256)}`);
            parsed = null;
          }

          if (parsed?.error) {
            const msg =
              parsed.error?.message || (typeof parsed.error === 'string' ? parsed.error : 'Stream error');
            onError?.(msg);
            return { text: fullChunks.join(''), sawDone, sawError: true, finishReason, usage };
          }

          if (parsed?.usage) {
            usage = parsed.usage;
          }

          const choice = parsed?.choices?.[0];
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice?.delta?.content ?? choice?.message?.content ?? '';
          if (typeof delta === 'string' && delta.length > 0) {
            fullChunks.push(delta);
            onContent?.(delta);
          }
        }
      }
      if (sawDone) break;
    }
  } finally {
    await blocks.return?.({ truncated: false, totalBytes: 0 }).catch(() => {});
  }

  if (truncated) {
    onError?.('Stream exceeded maximum size');
    return {
      text: fullChunks.join(''),
      sawDone: false,
      sawError: true,
      truncated: true,
      finishReason,
      usage,
    };
  }

  if (!sawDone && signal?.aborted) {
    return {
      text: fullChunks.join(''),
      sawDone: false,
      sawError: false,
      aborted: true,
      finishReason,
      usage,
    };
  }

  if (!sawDone && !signal?.aborted) {
    onError?.('Upstream OpenAI-compatible stream ended without [DONE]');
    return { text: fullChunks.join(''), sawDone: false, sawError: true, finishReason, usage };
  }

  const text = fullChunks.join('');
  onDone?.({ usage, finishReason, sawDone });
  return { text, sawDone, sawError: false, finishReason, usage };
}

/**
 * Normalizes a non-streaming OpenAI-style text answer into 1min-compatible SSE frames
 * so the frontend SSE parser handles both streaming and fallback responses identically.
 *
 * @param {string} text
 * @param {{ model?: string, usage?: any }} [meta]
 * @returns {string}
 */
export function buildSyntheticSseBody(text, meta = {}) {
  const safeText = typeof text === 'string' ? text : '';
  const resultRecord = {
    aiRecord: {
      status: 'SUCCESS',
      model: meta.model || '',
      aiRecordDetail: {
        resultObject: [safeText],
      },
      ...(meta.usage ? { usage: meta.usage } : {}),
    },
  };
  return (
    `event: content\ndata: ${JSON.stringify({ content: safeText })}\n\n` +
    `event: final-result\ndata: ${JSON.stringify(resultRecord)}\n\n` +
    `data: [DONE]\n\n`
  );
}

/**
 * Parses a JSON Response body using a bounded stream/text read when available,
 * preventing unbounded memory allocation while preserving abort/timeout propagation
 * and supporting minimal `{ json() }` response mocks.
 *
 * @param {Response} response
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: true, data: any } | { ok: false, error: unknown }>}
 */
export async function readBoundedJsonResponse(response, { maxBytes = DEFAULT_MAX_SSE_BYTES, signal } = {}) {
  const isCancellationError = (err) =>
    Boolean(
      signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError' || err?.code === 23,
    );

  if (signal?.aborted) {
    throwSignalAbort(signal);
  }

  let rawText;
  if (typeof response?.body?.getReader === 'function') {
    const { text, truncated } = await readBoundedResponseText(response, maxBytes, { signal });
    if (truncated) {
      throw new HttpError(
        502,
        `Upstream response exceeded maximum buffered size (${maxBytes} bytes)`,
        'UPSTREAM_RESPONSE_TOO_LARGE',
      );
    }
    rawText = text;
  } else if (typeof response?.text === 'function') {
    rawText = await response.text();
    if (signal?.aborted) {
      throwSignalAbort(signal);
    }
    if (typeof rawText === 'string' && Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      throw new HttpError(
        502,
        `Upstream response exceeded maximum buffered size (${maxBytes} bytes)`,
        'UPSTREAM_RESPONSE_TOO_LARGE',
      );
    }
  } else if (typeof response?.json === 'function') {
    try {
      const data = await response.json();
      if (signal?.aborted) {
        throwSignalAbort(signal);
      }
      return { ok: true, data };
    } catch (error) {
      if (isCancellationError(error)) {
        throw error;
      }
      return { ok: false, error };
    }
  } else {
    return { ok: false, error: new SyntaxError('Response has no readable JSON body') };
  }

  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch (error) {
    return { ok: false, error };
  }
}
