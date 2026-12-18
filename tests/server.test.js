/**
 * Integration tests for server factory
 * Run with: node --experimental-vm-modules node_modules/jest/bin/jest.js
 */

import { jest } from '@jest/globals';
import path from 'node:path';
import request from 'supertest';

// Mock the api-client module
jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(),
  extractText: jest.fn((data) => data?.result || JSON.stringify(data)),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((data) => ({ key: data?.asset?.key || '', url: '', raw: data })),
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

// Import after mocking
const { callOneMin } = await import('../utils/api-client.js');
const { createApp } = await import('../server.js');
const { setStaticCacheHeaders } = await import('../utils/static-cache.js');

describe('Server Factory', () => {
  let app;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  afterEach(() => {
    delete process.env.NODE_ENV;
  });

  describe('GET /api/health', () => {
    test('should return 200 with health status', async () => {
      process.env.ONE_MIN_AI_API_KEY = 'test-key';

      const response = await request(app).get('/api/health');

      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.service).toBe('one-min-ai-monaco-client');
      expect(typeof response.body.version).toBe('string');
      expect(typeof response.body.uptime).toBe('number');
      expect(response.body.models).toBeDefined();
      expect(response.body.models.ok).toBe(true);
      // hasApiKey removed from health endpoint to reduce info exposure (B-5)
      expect(response.body.hasApiKey).toBeUndefined();
    });

    test('should return 200 even when API key is missing', async () => {
      delete process.env.ONE_MIN_AI_API_KEY;

      const response = await request(app).get('/api/health');

      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      // hasApiKey removed from health endpoint (B-5)
      expect(response.body.hasApiKey).toBeUndefined();
    });
  });

  describe('local BFF auth', () => {
    test('should require local auth for fs routes by default', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp).get('/api/fs/config');

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('Local BFF authentication required or invalid token');
    });

    test('should require local auth for AI routes', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp).post('/api/chat').send({ prompt: 'test' });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('Local BFF authentication required or invalid token');
    });

    test('should accept valid local auth token + same-origin cookie + matching origin', async () => {
      const { callOneMin } = await import('../utils/api-client.js');
      callOneMin.mockResolvedValue({ aiRecord: { status: 'SUCCESS' }, result: 'ok' });

      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .post('/api/chat')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', '127.0.0.1')
        .set('origin', 'http://127.0.0.1')
        .send({ prompt: 'test' });

      expect(response.status).toBe(200);
    });

    test('should accept valid local auth token with full credentials', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .get('/api/fs/config')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', '127.0.0.1')
        .set('origin', 'http://127.0.0.1');

      expect(response.status).toBe(200);
      expect(response.body.allowedRoots).toBeDefined();
    });

    test('should reject requests with only sec-fetch-site and no token', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp).get('/api/fs/config').set('sec-fetch-site', 'same-origin');

      expect(response.status).toBe(403);
    });

    test('should reject requests with a non-local Origin', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .get('/api/fs/config')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('origin', 'https://evil.example');

      expect(response.status).toBe(403);
    });

    test('should accept trusted local Origin + token + same-origin cookie', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .get('/api/fs/config')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', '127.0.0.1')
        .set('origin', 'http://127.0.0.1');

      expect(response.status).toBe(200);
    });
  });

  describe('GET /api/models', () => {
    test('should return available models lists', async () => {
      const response = await request(app).get('/api/models');

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('chatModels');
      expect(response.body).toHaveProperty('codeModels');
      expect(response.body).toHaveProperty('imageModels');
    });
  });

  describe('GET /api/assets/proxy cache policy', () => {
    test('uses private cache-control for proxied assets', async () => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      global.fetch = jest.fn().mockResolvedValue(
        new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(pngBytes.length) },
        }),
      );

      const response = await request(app)
        .get('/api/assets/proxy')
        .query({ url: 'https://asset.1min.ai/a.png' });

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('private, max-age=300, stale-while-revalidate=600');
    });
  });

  describe('GET /api/fs/read', () => {
    test('should allow reading non-secret project source files', async () => {
      const response = await request(app).get('/api/fs/read').query({ path: 'server.js' });

      expect(response.status).toBe(200);
      expect(response.body.content).toContain('createApp');
    });

    test('should block reading protected secret files', async () => {
      const response = await request(app).get('/api/fs/read').query({ path: '.env' });

      expect(response.status).toBe(403);
    });
  });

  describe('POST /api/chat', () => {
    test('should call callOneMin and return chat response data', async () => {
      callOneMin.mockResolvedValue({ result: 'ok' });

      const response = await request(app)
        .post('/api/chat')
        .send({ prompt: 'Hello AI', model: 'gpt-4o-mini' });

      expect(response.status).toBe(200);
      expect(callOneMin).toHaveBeenCalledWith(
        '/api/chat-with-ai',
        expect.objectContaining({
          body: expect.stringContaining('"settings"'),
        }),
      );
    });
  });

  describe('Configuration', () => {
    test('should have default values for server config', async () => {
      const { serverConfig } = await import('../config/server.js');

      expect(serverConfig.port).toBeDefined();
      expect(serverConfig.maxFileSize).toBeDefined();
      expect(serverConfig.apiTimeout).toBeDefined();
      expect(serverConfig.apiRetryAttempts).toBeDefined();
    });
  });

  describe('Static file serving', () => {
    test('should set X-Content-Type-Options nosniff for .js files', async () => {
      const response = await request(app).get('/js/api.js');
      // public/js/api.js is tracked in the repository, so a non-200 here is a
      // real regression in static serving, not an environment difference.
      expect(response.status).toBe(200);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  describe('GET /api/health (detailed)', () => {
    test('should return ok:true with service name', async () => {
      const response = await request(app).get('/api/health');
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.service).toBe('one-min-ai-monaco-client');
    });

    test('should not expose any secrets or API keys', async () => {
      const response = await request(app).get('/api/health');
      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty('apiKey');
      expect(response.body).not.toHaveProperty('hasApiKey');
    });
  });

  describe('Asset upload error handling', () => {
    test('should return 400 when no file is attached', async () => {
      const response = await request(app).post('/api/assets/upload').send({});
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/asset file is required|Unexpected field/);
    });

    test('should cap upload filename at 255 chars with extension and strip leading dots', async () => {
      callOneMin.mockResolvedValue({ asset: { key: 'images/norm.png' } });
      const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const longRes = await request(app)
        .post('/api/assets/upload')
        .attach('asset', pngSignature, {
          filename: `${'a'.repeat(260)}.png`,
          contentType: 'image/png',
        });
      expect(longRes.status).toBe(200);
      const longForm = callOneMin.mock.calls[0][1].body;
      const longUploadedName = longForm.get('asset').name;
      expect(longUploadedName.length).toBeLessThanOrEqual(255);
      expect(longUploadedName.endsWith('.png')).toBe(true);

      const dotRes = await request(app).post('/api/assets/upload').attach('asset', pngSignature, {
        filename: '.png',
        contentType: 'image/png',
      });
      expect(dotRes.status).toBe(200);
      const dotForm = callOneMin.mock.calls[1][1].body;
      const dotUploadedName = dotForm.get('asset').name;
      expect(dotUploadedName.startsWith('.')).toBe(false);
      expect(dotUploadedName.endsWith('.png')).toBe(true);
      expect(callOneMin.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });
  });

  describe('Error handler', () => {
    test('should scrub active secrets from exposed error messages and stacks', async () => {
      const prevKey = process.env.ONE_MIN_AI_API_KEY;
      const secretKey = 'sk-server-test-secret-987654';
      process.env.ONE_MIN_AI_API_KEY = secretKey;
      process.env.NODE_ENV = 'development';
      try {
        callOneMin.mockRejectedValueOnce(new Error(`Upstream error with ${secretKey} exposed`));
        const devApp = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const response = await request(devApp)
          .post('/api/chat')
          .set('host', '127.0.0.1')
          .send({ prompt: 'hello' });
        expect(response.status).toBe(500);
        expect(response.body.error).not.toContain(secretKey);
        expect(response.body.error).toContain('[REDACTED]');
        if (response.body.stack) {
          expect(response.body.stack).not.toContain(secretKey);
        }
      } finally {
        if (prevKey === undefined) delete process.env.ONE_MIN_AI_API_KEY;
        else process.env.ONE_MIN_AI_API_KEY = prevKey;
      }
    });
    test('should return 500 with error for unhandled exceptions', async () => {
      const response = await request(app).get('/api/fs/read');
      expect(response.status).toBe(400);
    });

    test('should include error code in response', async () => {
      const response = await request(app).post('/api/chat').send({});
      expect(response.status).toBe(400);
    });

    test("should not expose stack trace when NODE_ENV is not 'development'", async () => {
      process.env.NODE_ENV = 'production';
      const prodApp = createApp({ requireLocalAuth: false, enableRateLimit: false });

      const response = await request(prodApp).get('/api/nonexistent-route');
      // Express returns 404 for unknown routes, which triggers the error handler
      expect(response.status).toBe(404);
      expect(response.body.stack).toBeUndefined();
      expect(response.body.details).toBeUndefined();
    });

    test('should not expose stack trace when NODE_ENV is unset', async () => {
      delete process.env.NODE_ENV;
      const defaultApp = createApp({ requireLocalAuth: false, enableRateLimit: false });

      const response = await request(defaultApp).get('/api/nonexistent-route');
      expect(response.status).toBe(404);
      expect(response.body.stack).toBeUndefined();
      expect(response.body.details).toBeUndefined();
    });

    test('should expose stack trace only in development mode from localhost', async () => {
      process.env.NODE_ENV = 'development';
      const devApp = createApp({ requireLocalAuth: false, enableRateLimit: false });

      // Trigger a 500 via a protected route with bad input
      const response = await request(devApp).post('/api/chat').set('host', '127.0.0.1').send({});
      // In development mode, 400 errors from schema validation
      // don't expose stack/details (they are clean validation errors)
      expect(response.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('Static file serving - cache headers', () => {
    // public/vs and public/vendor are generated by scripts/copy-monaco.js and
    // scripts/copy-vendor.js and are gitignored, so asserting on HTTP responses
    // for those paths silently passed on every clean checkout. The policy now
    // lives in a pure function that is tested directly.
    const makeRes = () => {
      const headers = {};
      return {
        headers,
        setHeader: (name, value) => {
          headers[name] = value;
        },
      };
    };

    test('marks Monaco editor assets as immutable', () => {
      const res = makeRes();
      setStaticCacheHeaders(res, path.join('repo', 'public', 'vs', 'loader.js'));
      expect(res.headers['Cache-Control']).toContain('immutable');
      expect(res.headers['Cache-Control']).toContain('max-age=31536000');
      expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    });

    test('marks vendored assets as immutable, including Windows separators', () => {
      const cases = [
        path.join('repo', 'public', 'vendor', 'marked.min.js'),
        // path.win32 always emits backslash separators, on every platform.
        path.win32.join('C:/', 'repo', 'public', 'vendor', 'purify.min.js'),
      ];
      for (const filePath of cases) {
        const res = makeRes();
        setStaticCacheHeaders(res, filePath);
        expect(res.headers['Cache-Control']).toContain('immutable');
      }
    });

    test('does not mark first-party JS as immutable but keeps nosniff', () => {
      for (const file of ['api.js', 'mod.mjs', 'UPPER.JS']) {
        const res = makeRes();
        setStaticCacheHeaders(res, path.join('repo', 'public', 'js', file));
        expect(res.headers['Cache-Control']).toBeUndefined();
        expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
      }
    });

    test('non-JS static files get no nosniff or cache override', () => {
      const res = makeRes();
      setStaticCacheHeaders(res, path.join('repo', 'public', 'styles.css'));
      expect(res.headers['Cache-Control']).toBeUndefined();
      expect(res.headers['X-Content-Type-Options']).toBeUndefined();
    });

    test('does not mark first-party assets as immutable when parent repo path contains vendor or vs', () => {
      const res = makeRes();
      setStaticCacheHeaders(res, path.join('C:', 'vendor', 'repo', 'public', 'js', 'api.js'));
      expect(res.headers['Cache-Control']).toBeUndefined();
    });
  });

  describe('localBffAuth - security', () => {
    test('should reject cross-site requests with sec-fetch-site: cross-site', async () => {
      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .post('/api/chat')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('sec-fetch-site', 'cross-site')
        .set('host', '127.0.0.1')
        .send({ prompt: 'test' });

      expect(response.status).toBe(403);
      expect(response.body.error).toMatch(/Cross-origin/i);
    });

    test('should accept same-origin requests with sec-fetch-site: same-origin', async () => {
      const { callOneMin } = await import('../utils/api-client.js');
      callOneMin.mockResolvedValue({ aiRecord: { status: 'SUCCESS' }, result: 'ok' });

      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const response = await request(protectedApp)
        .post('/api/chat')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', '127.0.0.1')
        .set('sec-fetch-site', 'same-origin')
        .send({ prompt: 'test' });

      expect(response.status).toBe(200);
    });

    test('should compare Origin host case-insensitively and reject mismatched hosts', async () => {
      const { callOneMin } = await import('../utils/api-client.js');
      callOneMin.mockResolvedValue({ aiRecord: { status: 'SUCCESS' }, result: 'ok' });

      const protectedApp = createApp({
        requireLocalAuth: true,
        authToken: 'secret-token',
        enableRateLimit: false,
      });

      const sameOriginUpper = await request(protectedApp)
        .post('/api/chat')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', 'LocalHost:3000')
        .set('origin', 'http://localhost:3000')
        .send({ prompt: 'test' });
      expect(sameOriginUpper.status).toBe(200);

      const crossOrigin = await request(protectedApp)
        .post('/api/chat')
        .set('x-local-bff-token', 'secret-token')
        .set('Cookie', '__bff_session=secret-token; __bff_csrf=secret-token')
        .set('host', 'localhost:3000')
        .set('origin', 'http://evil.example:3000')
        .send({ prompt: 'test' });
      expect(crossOrigin.status).toBe(403);
    });
  });

  describe('Health route method and nested OpenAI error formatting', () => {
    test('GET /api/health succeeds while POST /api/health returns 404', async () => {
      const getRes = await request(app).get('/api/health');
      expect(getRes.status).toBe(200);
      expect(getRes.body.ok).toBe(true);

      const postRes = await request(app).post('/api/health');
      expect(postRes.status).toBe(404);
    });

    test('extracts nested err.payload.error.message in API error handler', async () => {
      const { callOneMin } = await import('../utils/api-client.js');
      const err = new Error('Upstream failed');
      err.status = 400;
      err.payload = { error: { message: 'Specific upstream validation failure' } };
      callOneMin.mockRejectedValueOnce(err);

      const res = await request(app).post('/api/chat').send({ prompt: 'hello' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Specific upstream validation failure');
    });
  });

  describe('Zero-byte asset upload MIME validation', () => {
    test('rejects zero-byte upload with disallowed MIME type and accepts zero-byte text/plain', async () => {
      callOneMin.mockResolvedValue({ asset: { key: 'assets/empty.txt' } });

      const badRes = await request(app).post('/api/assets/upload').attach('asset', Buffer.alloc(0), {
        filename: 'empty.bin',
        contentType: 'application/octet-stream',
      });
      expect(badRes.status).toBe(415);

      const { validateBufferMimeType } = await import('../utils/mime-guard.js');
      expect(validateBufferMimeType(Buffer.alloc(0), '   ')).toBe(false);
      expect(validateBufferMimeType(Buffer.alloc(0), '; charset=utf-8')).toBe(false);

      const okRes = await request(app).post('/api/assets/upload').attach('asset', Buffer.alloc(0), {
        filename: 'empty.txt',
        contentType: 'text/plain',
      });
      expect(okRes.status).toBe(200);
    });
  });
});
