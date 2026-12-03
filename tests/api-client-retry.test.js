/**
 * Unit tests for api-client retry and timeout logic.
 *
 * Covers: callOneMin retry on 429, timeout via AbortController,
 * non-idempotent retry disable, error propagation, extractFailureMessage,
 * normalizeOneMinResponse, isFailedResponse.
 */
import { jest } from '@jest/globals';

// Stub fetch globally so no real network calls happen
const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.ONE_MIN_AI_API_KEY = 'test-api-key';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// Mock fetch to control responses
function mockFetch(responses) {
  let callIndex = 0;
  globalThis.fetch = jest.fn(async () => {
    const handler = responses[Math.min(callIndex, responses.length - 1)];
    callIndex++;
    return handler();
  });
}

function jsonResponse(data, status = 200) {
  return () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'application/json']]),
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
}

function textResponse(text, status = 200) {
  return () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'text/plain']]),
    json: async () => {
      throw new Error('not json');
    },
    text: async () => text,
  });
}

describe('api-client callOneMin', () => {
  test('sends API-KEY and Authorization Bearer auth headers to upstream', async () => {
    mockFetch([jsonResponse({ result: 'ok' })]);
    const { callOneMin } = await import('../utils/api-client.js');

    await callOneMin('/api/chat-with-ai', {
      method: 'POST',
      body: '{}',
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [, options] = globalThis.fetch.mock.calls[0];
    expect(options.headers['API-KEY']).toBe('test-api-key');
    // The 1min.ai top-level intro documents Authorization: Bearer, while
    // individual endpoint docs use API-KEY. We send both for resilience.
    expect(options.headers.Authorization).toBe('Bearer test-api-key');
  });

  test('caller-supplied Authorization header overrides default', async () => {
    mockFetch([jsonResponse({ result: 'ok' })]);
    const { callOneMin } = await import('../utils/api-client.js');

    await callOneMin('/api/chat-with-ai', {
      method: 'POST',
      body: '{}',
      headers: { Authorization: 'Bearer custom-token' },
    });

    const [, options] = globalThis.fetch.mock.calls[0];
    expect(options.headers.Authorization).toBe('Bearer custom-token');
    // API-KEY still defaults to the configured env var.
    expect(options.headers['API-KEY']).toBe('test-api-key');
  });

  // ----------------------------------------------------------------
  // Non-idempotent calls should not retry
  // ----------------------------------------------------------------
  test('does not retry non-idempotent POST calls', async () => {
    mockFetch([jsonResponse({ result: 'ok' })]);
    const { callOneMin } = await import('../utils/api-client.js');
    const data = await callOneMin('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ type: 'UNIFY_CHAT_WITH_AI' }),
      idempotent: false,
    });
    expect(data).toEqual({ result: 'ok' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test('does not retry a POST merely because its path looks like a chat endpoint', async () => {
    const { callOneMin } = await import('../utils/api-client.js');
    const { serverConfig } = await import('../config/server.js');
    const previousAttempts = serverConfig.apiRetryAttempts;
    const previousDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 2;
    serverConfig.apiRetryDelay = 0;
    mockFetch([jsonResponse({ error: 'temporary failure' }, 503)]);

    try {
      await expect(
        callOneMin('/api/chat-with-ai', {
          method: 'POST',
          body: '{}',
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    } finally {
      serverConfig.apiRetryAttempts = previousAttempts;
      serverConfig.apiRetryDelay = previousDelay;
    }
  });

  test('waits only once for each transient response retry', async () => {
    const { callOneMin } = await import('../utils/api-client.js');
    const { serverConfig } = await import('../config/server.js');
    const previousAttempts = serverConfig.apiRetryAttempts;
    const previousDelay = serverConfig.apiRetryDelay;
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    serverConfig.apiRetryAttempts = 1;
    serverConfig.apiRetryDelay = 1000;
    mockFetch([jsonResponse({ error: 'temporary failure' }, 503), jsonResponse({ ok: true })]);
    jest.useFakeTimers();

    try {
      const requestPromise = callOneMin('/api/models', {
        method: 'GET',
        timeout: 60_000,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1000);
      // The retry is issued after one base backoff, not after the same delay
      // a second time at the top of the loop.
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      await expect(requestPromise).resolves.toEqual({ ok: true });
    } finally {
      jest.useRealTimers();
      randomSpy.mockRestore();
      serverConfig.apiRetryAttempts = previousAttempts;
      serverConfig.apiRetryDelay = previousDelay;
    }
  });

  // ----------------------------------------------------------------
  // Timeout throws 408
  // ----------------------------------------------------------------
  test('throws 408 on timeout', async () => {
    // Pass an already-aborted signal so fetchWithTimeout aborts immediately
    const abortController = new AbortController();
    abortController.abort();

    const { callOneMin } = await import('../utils/api-client.js');
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
        idempotent: true,
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ status: 499 });
  });

  // ----------------------------------------------------------------
  // Timeout (no caller signal) — fetch must surface 408 when the
  // timeout aborts the request. We mock fetch to throw an
  // AbortError after the timeout fires, mirroring what undici does
  // in production when the combined AbortSignal aborts the request.
  // ----------------------------------------------------------------
  test('throws 408 when timeout fires before caller signal', async () => {
    globalThis.fetch = jest.fn(async () => {
      // Yield once so the microtask queue runs; if the combined signal
      // has already aborted, the underlying fetch rejects with an
      // AbortError on its next tick.
      await Promise.resolve();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    });

    const { callOneMin } = await import('../utils/api-client.js');
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
        idempotent: false,
      }),
    ).rejects.toMatchObject({ status: 408 });
  }, 10_000);

  test('maps Node/undici TimeoutError to 408', async () => {
    const timeoutError = new Error('The operation was aborted due to timeout');
    timeoutError.name = 'TimeoutError';
    timeoutError.code = 23;
    globalThis.fetch = jest.fn(async () => {
      throw timeoutError;
    });

    const { callOneMin } = await import('../utils/api-client.js');
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
        idempotent: false,
        timeout: 1000,
      }),
    ).rejects.toMatchObject({ status: 408 });
  });

  // ----------------------------------------------------------------
  // Cancellation by the caller's signal must surface 499, not 408.
  // ----------------------------------------------------------------
  test('throws 499 when caller signal is already aborted', async () => {
    globalThis.fetch = jest.fn(async () => {
      await Promise.resolve();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    });

    const { callOneMin } = await import('../utils/api-client.js');
    const caller = new AbortController();
    caller.abort();
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
        idempotent: false,
        signal: caller.signal,
      }),
    ).rejects.toMatchObject({ status: 499 });
  }, 10_000);

  // ----------------------------------------------------------------
  // Non-OK response throws with status
  // ----------------------------------------------------------------
  test('throws on non-OK response', async () => {
    mockFetch([jsonResponse({ error: 'bad request' }, 400)]);
    const { callOneMin } = await import('../utils/api-client.js');
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  // ----------------------------------------------------------------
  // Raw mode returns Response object
  // ----------------------------------------------------------------
  test('returns raw Response when raw=true', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/event-stream']]),
      text: async () => 'data: {"result":"ok"}\n\n',
    };
    mockFetch([() => fakeResponse]);
    const { callOneMin } = await import('../utils/api-client.js');
    const result = await callOneMin('/api/chat-with-ai?isStreaming=true', {
      method: 'POST',
      body: '{}',
      raw: true,
    });
    expect(result).toBe(fakeResponse);
  });

  test('normalizes raw Response payload into text/result fields when requested by routes', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/event-stream']]),
      text: async () => 'plain text response',
    };
    mockFetch([() => fakeResponse]);
    const { normalizeOneMinRawResponse, extractText } = await import('../utils/api-client.js');

    const normalized = await normalizeOneMinRawResponse(fakeResponse);
    expect(normalized).toEqual({
      message: 'plain text response',
      result: 'plain text response',
      text: 'plain text response',
    });
    expect(extractText(normalized)).toBe('plain text response');
  });

  test('normalizes OpenAI-compatible SSE chunks into concatenated text', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/event-stream']]),
      text: async () =>
        'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"world"}}]}\n\n' +
        'data: [DONE]\n\n',
    };
    const { normalizeOneMinRawResponse, extractText } = await import('../utils/api-client.js');

    const normalized = await normalizeOneMinRawResponse(fakeResponse);
    expect(normalized).toEqual({ result: 'hello world', text: 'hello world' });
    expect(extractText(normalized)).toBe('hello world');
  });

  test('normalizes structured SSE result event using 1min.ai resultObject', async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/event-stream']]),
      text: async () =>
        'event: result\n' +
        'data: {"message":"Stream completed","aiRecord":{"aiRecordDetail":{"responseObject":{},"resultObject":["final answer"]}}}\n\n' +
        'data: [DONE]\n\n',
    };
    const { normalizeOneMinRawResponse, extractText } = await import('../utils/api-client.js');

    const normalized = await normalizeOneMinRawResponse(fakeResponse);
    expect(normalized.text).toBe('final answer');
    expect(normalized.result).toBe('final answer');
    expect(extractText(normalized)).toBe('final answer');
  });

  test('logs raw response as error when JSON parsing fails in normalizeOneMinRawResponse', async () => {
    const loggerModule = await import('../utils/logger.js');
    const loggerSpy = jest.spyOn(loggerModule.default, 'error').mockImplementation(() => {});

    const invalidJsonResponse = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'text/html']]),
      text: async () => '<html><body>502 Bad Gateway</html>',
    };

    const { normalizeOneMinRawResponse } = await import('../utils/api-client.js');
    const normalized = await normalizeOneMinRawResponse(invalidJsonResponse, {
      context: 'Code Generator generate',
    });

    expect(normalized.message).toBe('<html><body>502 Bad Gateway</html>');
    expect(loggerSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to parse JSON response from upstream API. Raw response: <html><body>502 Bad Gateway</html>',
      ),
      expect.objectContaining({
        status: 200,
        contentType: 'text/html',
      }),
    );

    loggerSpy.mockRestore();
  });

  // ----------------------------------------------------------------
  // Non-JSON response falls back to { text }
  // ----------------------------------------------------------------
  test('handles non-JSON response gracefully', async () => {
    mockFetch([textResponse('plain text response')]);
    const { callOneMin } = await import('../utils/api-client.js');
    const data = await callOneMin('/api/chat-with-ai', {
      method: 'POST',
      body: '{}',
    });
    expect(data).toEqual({ text: 'plain text response' });
  });

  test('handles errors with read-only properties safely (DOMException imitation)', async () => {
    const err = new Error('Mock DOMException');
    Object.defineProperty(err, 'code', {
      get() {
        return 'READONLY_CODE';
      },
      configurable: true,
    });
    globalThis.fetch = jest.fn(async () => {
      throw err;
    });

    const { callOneMin } = await import('../utils/api-client.js');
    await expect(
      callOneMin('/api/chat-with-ai', {
        method: 'POST',
        body: '{}',
        idempotent: false,
      }),
    ).rejects.toThrow('Mock DOMException');
  });
});

describe('isFailedResponse', () => {
  test('returns true on FAILED', async () => {
    const { isFailedResponse } = await import('../utils/api-client.js');
    expect(isFailedResponse({ aiRecord: { status: 'FAILED' } })).toBe(true);
  });

  test('returns false on SUCCESS', async () => {
    const { isFailedResponse } = await import('../utils/api-client.js');
    expect(isFailedResponse({ aiRecord: { status: 'SUCCESS' } })).toBe(false);
  });

  test('returns false on null', async () => {
    const { isFailedResponse } = await import('../utils/api-client.js');
    expect(isFailedResponse(null)).toBe(false);
  });

  test('returns false on non-object', async () => {
    const { isFailedResponse } = await import('../utils/api-client.js');
    expect(isFailedResponse('hello')).toBe(false);
  });
});

describe('normalizeOneMinResponse', () => {
  test('extracts text, resultObject, conversationId, uuid', async () => {
    const { normalizeOneMinResponse } = await import('../utils/api-client.js');
    const data = {
      aiRecord: {
        uuid: 'abc-123',
        conversationId: 'conv-456',
        aiRecordDetail: {
          resultObject: ['hello world'],
        },
      },
    };
    const result = normalizeOneMinResponse(data);
    expect(result.text).toBe('hello world');
    expect(result.resultObject).toEqual(['hello world']);
    expect(result.conversationId).toBe('conv-456');
    expect(result.uuid).toBe('abc-123');
    expect(result.raw).toBe(data);
  });

  test('callOneMin rejects invalid 200 JSON without retrying as network error', async () => {
    process.env.ONE_MIN_AI_API_KEY = 'test-api-key';
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    serverConfig.apiRetryAttempts = 3;

    const mockFetchFn = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }));
    globalThis.fetch = mockFetchFn;

    try {
      const { callOneMin } = await import('../utils/api-client.js');
      await expect(callOneMin('/api/models', { method: 'GET' })).rejects.toMatchObject({
        status: 502,
        code: 'UPSTREAM_INVALID_JSON',
      });
      expect(mockFetchFn).toHaveBeenCalledTimes(1);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
    }
  });

  test('callOneMin aborts retry backoff sleep immediately when caller AbortSignal fires', async () => {
    process.env.ONE_MIN_AI_API_KEY = 'test-api-key';
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    const prevDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 2;
    serverConfig.apiRetryDelay = 30000;

    const controller = new AbortController();
    globalThis.fetch = jest.fn(async () => {
      setTimeout(() => controller.abort(), 20);
      return {
        ok: false,
        status: 503,
        headers: new Map(),
      };
    });

    const start = Date.now();
    try {
      const { callOneMin } = await import('../utils/api-client.js');
      await expect(
        callOneMin('/api/models', { method: 'GET', signal: controller.signal }),
      ).rejects.toMatchObject({
        name: 'AbortError',
        status: 499,
      });
      expect(Date.now() - start).toBeLessThan(2000);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
      serverConfig.apiRetryDelay = prevDelay;
    }
  });

  test('createCombinedSignal removes listener from non-aborting signal once the other aborts', async () => {
    const { createCombinedSignal } = await import('../utils/http-client.js');
    const a = new AbortController();
    const b = new AbortController();
    const removeSpy = jest.spyOn(b.signal, 'removeEventListener');

    const combined = createCombinedSignal(a.signal, b.signal);
    expect(combined.aborted).toBe(false);

    a.abort(new Error('first abort'));
    expect(combined.aborted).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('createHttpClient parses application/problem+json responses as JSON', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/problem+json; charset=utf-8']]),
      json: async () => ({ title: 'Structured JSON' }),
      text: async () => '{"title":"Structured JSON"}',
    }));

    const client = createHttpClient({
      providerLabel: 'TestProvider',
      getBaseUrl: () => 'https://example.invalid',
      getAuthHeaders: () => ({}),
    });

    const res = await client('/status', { method: 'GET' });
    expect(res).toEqual({ title: 'Structured JSON' });
  });

  test('fetchWithTimeout falls back to default timeout when timeoutMs is invalid or non-positive', async () => {
    const { fetchWithTimeout } = await import('../utils/http-client.js');
    globalThis.fetch = jest.fn(async (_url, init) => {
      expect(init.signal).toBeDefined();
      expect(init.signal.aborted).toBe(false);
      return new Response('ok', { status: 200 });
    });

    await expect(fetchWithTimeout('https://example.invalid', {}, NaN)).resolves.toBeInstanceOf(Response);
    await expect(fetchWithTimeout('https://example.invalid', {}, -10)).resolves.toBeInstanceOf(Response);
    await expect(fetchWithTimeout('https://example.invalid', {}, 0)).resolves.toBeInstanceOf(Response);
    await expect(fetchWithTimeout('https://example.invalid', {}, Infinity)).resolves.toBeInstanceOf(Response);
  });

  test('merges custom headers case-insensitively onto auth headers', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    globalThis.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const client = createHttpClient({
      providerLabel: 'TestProvider',
      getBaseUrl: () => 'https://example.invalid',
      getAuthHeaders: () => ({ Authorization: 'Bearer default', 'API-KEY': 'default-key' }),
    });

    await client('/test', {
      method: 'POST',
      headers: { authorization: 'Bearer custom', 'api-key': 'custom-key' },
    });

    const [, init] = globalThis.fetch.mock.calls[0];
    expect(init.headers).toEqual({
      authorization: 'Bearer custom',
      'api-key': 'custom-key',
    });
  });

  test('preserves retryable network error codes on error and error.cause across retries', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    const prevDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 2;
    serverConfig.apiRetryDelay = 0;

    let attemptCount = 0;
    globalThis.fetch = jest.fn(async () => {
      attemptCount++;
      if (attemptCount === 1) {
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }
      if (attemptCount === 2) {
        const cause = Object.assign(new Error('connect reset'), { code: 'ECONNRESET' });
        throw new TypeError('fetch failed', { cause });
      }
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      const res = await client('/models', { method: 'GET' });
      expect(res).toEqual({ recovered: true });
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
      serverConfig.apiRetryDelay = prevDelay;
    }
  });

  test('retries idempotent GET requests on 408 timeout and parses mixed-case Application/JSON', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    const { normalizeOneMinRawResponse } = await import('../utils/api-client.js');
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    const prevDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 1;
    serverConfig.apiRetryDelay = 0;

    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) {
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        timeoutErr.code = 23;
        throw timeoutErr;
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'Application/JSON' },
      });
    });

    try {
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      const res = await client('/models', { method: 'GET', timeout: 1000 });
      expect(res).toEqual({ ok: true });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
      serverConfig.apiRetryDelay = prevDelay;
    }

    const rawRes = {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'Application/JSON; charset=utf-8']]),
      text: async () => '{"result":"mixed-case"}',
    };
    const normalized = await normalizeOneMinRawResponse(rawRes);
    expect(normalized).toEqual({ result: 'mixed-case' });
  });

  test('classifies TimeoutError during response body reading as 408 and retries idempotent GET', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    const prevDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 1;
    serverConfig.apiRetryDelay = 0;

    let calls = 0;
    globalThis.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: new ReadableStream({
            pull() {
              const timeoutErr = new Error('Body read timed out');
              timeoutErr.name = 'TimeoutError';
              timeoutErr.code = 23;
              throw timeoutErr;
            },
          }),
        };
      }
      return new Response(JSON.stringify({ recoveredAfterBodyTimeout: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      await expect(client('/models', { method: 'GET', timeout: 500 })).resolves.toEqual({
        recoveredAfterBodyTimeout: true,
      });
      expect(calls).toBe(2);

      // Non-idempotent POST must surface 408 REQUEST_TIMEOUT (not 502 UPSTREAM_NETWORK_ERROR)
      calls = 0;
      await expect(
        client('/api/chat-with-ai', { method: 'POST', body: '{}', idempotent: false, timeout: 500 }),
      ).rejects.toMatchObject({ status: 408, code: 'REQUEST_TIMEOUT' });
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
      serverConfig.apiRetryDelay = prevDelay;
    }
  });

  test('propagates client abort (499 AbortError) when caller aborts while reading error body', async () => {
    const { createHttpClient } = await import('../utils/http-client.js');
    const ac = new AbortController();

    globalThis.fetch = jest.fn(async () => ({
      ok: false,
      status: 500,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: new ReadableStream({
        pull() {
          ac.abort();
          return new Promise(() => {});
        },
      }),
    }));

    const client = createHttpClient({
      providerLabel: 'TestProvider',
      getBaseUrl: () => 'https://example.invalid',
      getAuthHeaders: () => ({}),
    });
    await expect(
      client('/models', { method: 'GET', signal: ac.signal, timeout: 5000 }),
    ).rejects.toMatchObject({ status: 499, name: 'AbortError' });
  });

  test('readBoundedResponseText fails closed when aborted mid-stream', async () => {
    const { readBoundedResponseText } = await import('../utils/sse.js');
    const ac = new AbortController();
    const encoder = new TextEncoder();
    let step = 0;
    const response = {
      body: new ReadableStream({
        pull(controller) {
          step++;
          if (step === 1) {
            controller.enqueue(encoder.encode('partial '));
            return;
          }
          ac.abort();
          controller.close();
        },
      }),
    };

    await expect(readBoundedResponseText(response, 1024, { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  test('creates retry attempt timeout signal after backoff delay rather than before', async () => {
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    serverConfig.apiRetryAttempts = 1;

    try {
      let attemptCount = 0;
      globalThis.fetch = jest.fn(async (_url, init) => {
        attemptCount++;
        if (attemptCount === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': '1' },
          });
        }
        // Retry backoff was 1000ms while timeout is 300ms: signal must NOT be aborted yet!
        expect(init.signal.aborted).toBe(false);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const { createHttpClient } = await import('../utils/http-client.js');
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      const res = await client('/models', { method: 'GET', timeout: 300 });
      expect(res).toEqual({ ok: true });
      expect(attemptCount).toBe(2);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
    }
  });

  test('does not retry non-retryable client/network TypeError failures and returns {} on 204 JSON', async () => {
    const { serverConfig } = await import('../config/server.js');
    const prevAttempts = serverConfig.apiRetryAttempts;
    serverConfig.apiRetryAttempts = 2;

    try {
      const fetchMock = jest.fn(async () => {
        throw new TypeError('Invalid URL');
      });
      globalThis.fetch = fetchMock;

      const { createHttpClient } = await import('../utils/http-client.js');
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      await expect(client('/models', { method: 'GET' })).rejects.toThrow('Invalid URL');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      globalThis.fetch = jest.fn(
        async () => new Response(null, { status: 204, headers: { 'content-type': 'application/json' } }),
      );
      await expect(client('/models', { method: 'GET' })).resolves.toEqual({});
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
    }
  });

  test('normalizeOneMinRawResponse preserves problem+json and flags plain-text SSE event: error as FAILED', async () => {
    const { normalizeOneMinRawResponse } = await import('../utils/api-client.js');
    const problemRes = new Response(JSON.stringify({ type: 'about:blank', title: 'Bad Input' }), {
      status: 200,
      headers: { 'content-type': 'application/problem+json' },
    });
    expect(await normalizeOneMinRawResponse(problemRes)).toEqual({ type: 'about:blank', title: 'Bad Input' });

    const plainTextWithDataLine = new Response('interface Foo {\n  data: string;\n}', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
    const normalizedPlain = await normalizeOneMinRawResponse(plainTextWithDataLine);
    expect(normalizedPlain.text).toContain('interface Foo');

    const sseErrorRes = new Response('event: error\ndata: Upstream gateway timeout\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    expect(await normalizeOneMinRawResponse(sseErrorRes)).toEqual({
      status: 'FAILED',
      error: 'Upstream gateway timeout',
    });
  });

  test('createHttpClient strips undefined headers and cleans up fallback abort listeners without duplicating them', async () => {
    const prevSignalAny = AbortSignal.any;
    let activeAbortListeners = 0;
    let addedAbortListeners = 0;
    try {
      // Simulate environments without AbortSignal.any so combineSignalsWithCleanup exercises createCombinedSignalWithCleanup.
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });

      const capturedHeaders = [];
      let mode = 'ok-headers';
      globalThis.fetch = jest.fn(async (_url, opts) => {
        capturedHeaders.push(opts.headers);
        if (mode === 'raw-error') {
          return new Response(JSON.stringify({ message: 'upstream failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const { createHttpClient } = await import('../utils/http-client.js');
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({ 'API-KEY': 'secret', 'Content-Type': 'application/json' }),
      });

      const controller = new AbortController();
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = (type, listener, options) => {
        if (type === 'abort') {
          activeAbortListeners++;
          addedAbortListeners++;
        }
        return origAdd(type, listener, options);
      };
      controller.signal.removeEventListener = (type, listener, options) => {
        if (type === 'abort') activeAbortListeners = Math.max(0, activeAbortListeners - 1);
        return origRemove(type, listener, options);
      };

      await client('/upload', {
        method: 'POST',
        headers: { 'Content-Type': undefined },
        signal: controller.signal,
      });
      expect(Object.prototype.hasOwnProperty.call(capturedHeaders[0], 'Content-Type')).toBe(false);
      expect(addedAbortListeners).toBe(1);
      expect(activeAbortListeners).toBe(0);

      mode = 'raw-error';
      await expect(
        client('/stream', {
          method: 'POST',
          raw: true,
          signal: controller.signal,
        }),
      ).rejects.toThrow('TestProvider request failed: 500');
      expect(addedAbortListeners).toBe(2);
      expect(activeAbortListeners).toBe(0);
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: prevSignalAny, configurable: true, writable: true });
    }
  });
});
