import { jest } from '@jest/globals';
import request from 'supertest';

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

const { createApp } = await import('../server.js');

describe('security header regression', () => {
  test('CORS preflight advertises only the headers the browser client actually uses', async () => {
    process.env.NODE_ENV = 'test';
    const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

    const res = await request(app)
      .options('/api/chat')
      .set('host', '127.0.0.1')
      .set('origin', 'http://127.0.0.1');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers']).toBe('Content-Type, x-local-bff-token');
  });

  test('uses Helmet default X-XSS-Protection=0 instead of legacy block mode', async () => {
    process.env.NODE_ENV = 'test';
    const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

    const res = await request(app).get('/').set('host', '127.0.0.1');

    expect(res.status).toBe(200);
    expect(res.headers['x-xss-protection']).toBe('0');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  test('does not emit Strict-Transport-Security in development or test environments', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      for (const env of ['development', 'test']) {
        process.env.NODE_ENV = env;
        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const res = await request(app).get('/').set('host', '127.0.0.1');
        expect(res.status).toBe(200);
        expect(res.headers['strict-transport-security']).toBeUndefined();
      }
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  test('shouldExposeErrorText rejects spoofed localhost Host headers from non-loopback peers', async () => {
    const { shouldExposeErrorText } = await import('../utils/errors.js');
    const { isAllowedOriginStr, isAllowedHostHeader } = await import('../middlewares/security.js');
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const spoofedReq = {
        get: (h) => (h.toLowerCase() === 'host' ? 'localhost:3000' : ''),
        socket: { remoteAddress: '203.0.113.10' },
      };
      expect(shouldExposeErrorText(500, spoofedReq)).toBe(false);

      const xffReq = {
        get: (h) => {
          const lower = h.toLowerCase();
          if (lower === 'host') return '127.0.0.1:3000';
          if (lower === 'x-forwarded-for') return '203.0.113.10';
          return '';
        },
        socket: { remoteAddress: '127.0.0.1' },
      };
      expect(shouldExposeErrorText(500, xffReq)).toBe(false);

      expect(isAllowedHostHeader('localhost:99999')).toBe(false);
      expect(isAllowedOriginStr('http://localhost:99999')).toBe(false);
      expect(isAllowedOriginStr('http://localhost:38517')).toBe(true);

      // IPv6 loopback [::1] must match isLocalRequest() in utils/errors.js
      expect(isAllowedHostHeader('[::1]')).toBe(true);
      expect(isAllowedHostHeader('[::1]:3000')).toBe(true);
      expect(isAllowedHostHeader('[::1]:99999')).toBe(false);
      expect(isAllowedHostHeader('[::1]:')).toBe(false);
      expect(isAllowedOriginStr('http://[::1]')).toBe(true);
      expect(isAllowedOriginStr('http://[::1]:3000')).toBe(true);
      expect(isAllowedOriginStr('https://[::1]:8443')).toBe(true);
      expect(isAllowedOriginStr('http://[::1]:99999')).toBe(false);
      expect(isAllowedOriginStr('http://[::1]:3000/path')).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
