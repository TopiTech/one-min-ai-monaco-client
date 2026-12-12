/**
 * Regression tests for the cross-cutting review round 3 fixes.
 *
 * - Error envelope: failures without an explicit code still carry the
 *   canonical status-derived code (malformed JSON 400, oversized body 413,
 *   unhandled 500).
 * - Asset upload: a 200 from the provider without key or URL is reported as
 *   an upstream contract violation instead of a fake success.
 * - Asset proxy: percent-encoded dot segments cannot escape the asset path
 *   space the key guard is documented to enforce.
 * - HTTP client: the caller-signal listener is removed once a request
 *   settles even when the runtime provides AbortSignal.any().
 */
import { jest } from '@jest/globals';
import request from 'supertest';

// Deterministic body limit for the 413 test: dotenv never overrides an
// already-set variable, so a developer's .env cannot change this.
process.env.MAX_JSON_BODY_SIZE = '1mb';

jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(),
  extractText: jest.fn((data) => data?.result || ''),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'upstream failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((data) => ({
    key: data?.asset?.key || '',
    url: '',
    raw: data,
  })),
  parseResponsePayload: jest.fn(async (response) => {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { message: text };
    }
  }),
}));

const { callOneMin } = await import('../utils/api-client.js');
const { createApp } = await import('../server.js');
const { isSafeAssetProxyKey } = await import('../services/asset-proxy.js');
const { createHttpClient } = await import('../utils/http-client.js');

describe('Review round 3: server boundary fixes', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  describe('error envelope keeps a canonical code for every failure', () => {
    test('malformed JSON body returns 400 INVALID_REQUEST', async () => {
      const res = await request(app)
        .post('/api/conversations')
        .set('Content-Type', 'application/json')
        .send('{"title": ');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REQUEST');
      expect(typeof res.body.error).toBe('string');
    });

    test('oversized JSON body returns 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await request(app)
        .post('/api/conversations')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024) }));
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
    });

    test('unhandled error returns 500 INTERNAL_ERROR', async () => {
      callOneMin.mockRejectedValueOnce(new Error('boom from upstream'));
      const res = await request(app).post('/api/chat').send({ prompt: 'hello' });
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('INTERNAL_ERROR');
    });

    test('an explicit error code is preserved', async () => {
      const res = await request(app).post('/api/chat').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REQUEST');
    });
  });

  describe('asset upload success contract', () => {
    test('a provider response without key or URL is a 502, not a fake success', async () => {
      callOneMin.mockResolvedValueOnce({});
      const res = await request(app)
        .post('/api/assets/upload')
        .attach('asset', Buffer.from('hello'), { filename: 'note.txt', contentType: 'text/plain' });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('UPSTREAM_INVALID_RESPONSE');
    });

    test('a provider response with only a URL still succeeds', async () => {
      callOneMin.mockResolvedValueOnce({});
      const { normalizeAssetResponse } = await import('../utils/api-client.js');
      normalizeAssetResponse.mockReturnValueOnce({
        key: '',
        url: 'https://example.com/library.png',
        raw: {},
      });
      const res = await request(app)
        .post('/api/assets/upload')
        .attach('asset', Buffer.from('hello'), { filename: 'note.txt', contentType: 'text/plain' });
      expect(res.status).toBe(200);
      expect(res.body.url).toBe('https://example.com/library.png');
    });
  });

  describe('asset proxy key traversal', () => {
    test.each([
      ['images/%2e%2e/secret.png'],
      ['%2E%2E/secret.png'],
      ['a/%2e/b.png'],
      ['images/%252e%252e/secret.png'],
      ['images/%2e%2e%2fsecret.png'],
    ])('rejects encoded dot segments: %s', (key) => {
      expect(isSafeAssetProxyKey(key)).toBe(false);
    });

    test.each([['images/abc.png'], ['abc.png'], ['/images/abc.png'], ['images/a%20b.png']])(
      'still accepts a plain asset key: %s',
      (key) => {
        expect(isSafeAssetProxyKey(key)).toBe(true);
      },
    );
  });

  describe('HTTP client signal hygiene', () => {
    test('removes the caller listener after a successful request when AbortSignal.any exists', async () => {
      expect(typeof AbortSignal.any).toBe('function');
      const prevFetch = globalThis.fetch;
      globalThis.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      try {
        const client = createHttpClient({
          providerLabel: 'TestProvider',
          getBaseUrl: () => 'https://example.invalid',
          getAuthHeaders: () => ({ 'API-KEY': 'secret' }),
        });
        const controller = new AbortController();
        const origAdd = controller.signal.addEventListener.bind(controller.signal);
        const origRemove = controller.signal.removeEventListener.bind(controller.signal);
        let active = 0;
        let added = 0;
        controller.signal.addEventListener = (type, listener, options) => {
          if (type === 'abort') {
            active++;
            added++;
          }
          return origAdd(type, listener, options);
        };
        controller.signal.removeEventListener = (type, listener, options) => {
          if (type === 'abort') active = Math.max(0, active - 1);
          return origRemove(type, listener, options);
        };

        await client('/models', { method: 'GET', signal: controller.signal });
        expect(added).toBe(1);
        expect(active).toBe(0);
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });
});
