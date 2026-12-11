/**
 * API error envelope.
 *
 * Every JSON error the API returns must carry a machine-readable `code` next to
 * the human-readable `error` message, regardless of which layer produced the
 * failure (host/CORS guard, asset proxy, agent routes, model routes, or the
 * global error handler). Several paths used to return `{ error }` only, so
 * callers had to parse English text to branch on the failure kind.
 */
import { jest } from '@jest/globals';
import request from 'supertest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { clearAllowedRootsCache } from '../utils/fs-guard.js';

jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(),
  extractText: jest.fn((d) => d?.result || ''),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((d) => ({ key: d?.asset?.key || '', url: '', raw: d })),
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

/**
 * Asserts the canonical error envelope and returns the body for more checks.
 * @param {import('supertest').Response} res
 * @param {number} status
 * @param {string} [code]
 */
function expectErrorEnvelope(res, status, code) {
  expect(res.status).toBe(status);
  expect(typeof res.body.error).toBe('string');
  expect(res.body.error.length).toBeGreaterThan(0);
  expect(typeof res.body.code).toBe('string');
  expect(res.body.code.length).toBeGreaterThan(0);
  if (code) expect(res.body.code).toBe(code);
  return res.body;
}

describe('API error envelope', () => {
  let app;
  let tmpDir;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'api-error-envelope-'));
    process.env.ALLOWED_ROOTS = tmpDir;
    clearAllowedRootsCache();
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  afterEach(async () => {
    delete process.env.NODE_ENV;
    delete process.env.ALLOWED_ROOTS;
    clearAllowedRootsCache();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe('edge guards', () => {
    test('rejects a foreign Host header with a code', async () => {
      const res = await request(app).get('/api/health').set('Host', 'evil.example');
      expectErrorEnvelope(res, 403, 'INVALID_HOST_HEADER');
    });

    test('rejects a foreign CORS origin with a code', async () => {
      const res = await request(app)
        .get('/api/health')
        .set('Origin', 'http://evil.example')
        .set('Host', '127.0.0.1');
      expectErrorEnvelope(res, 403, 'CORS_ORIGIN_NOT_ALLOWED');
    });
  });

  describe('unknown routes and validation failures', () => {
    test('unknown API routes keep the exact { error, code } body', async () => {
      const res = await request(app).get('/api/does-not-exist');
      expect(res.body).toEqual({ error: 'Not Found', code: 'NOT_FOUND' });
    });

    test('schema validation failures carry INVALID_REQUEST', async () => {
      const res = await request(app).post('/api/fs/write').send({});
      expectErrorEnvelope(res, 400, 'INVALID_REQUEST');
    });
  });

  describe('asset proxy', () => {
    test('rejects an unsafe asset key with a code', async () => {
      const res = await request(app).get('/api/assets/proxy').query({ key: '../../etc/passwd' });
      expectErrorEnvelope(res, 400, 'INVALID_ASSET_KEY');
    });

    test('rejects an untrusted asset host with a code', async () => {
      const res = await request(app).get('/api/assets/proxy').query({ url: 'http://evil.example/image.png' });
      expectErrorEnvelope(res, 403, 'UNTRUSTED_ASSET_HOST');
    });

    test('rejects a missing query with a code', async () => {
      const res = await request(app).get('/api/assets/proxy');
      expectErrorEnvelope(res, 400, 'INVALID_ASSET_QUERY');
    });
  });

  describe('agent routes', () => {
    test('reports a duplicate session id with SESSION_EXISTS', async () => {
      const first = await request(app).post('/api/agent/sessions').send({ id: 'dup-session' });
      expect(first.status).toBe(200);

      const second = await request(app).post('/api/agent/sessions').send({ id: 'dup-session' });
      expectErrorEnvelope(second, 409, 'SESSION_EXISTS');
    });

    test('reports an invalid working directory with INVALID_WORKING_DIR', async () => {
      const missing = path.join(tmpDir, 'missing-agent-dir');
      const res = await request(app).post('/api/agent/sessions').send({ cwd: missing });
      expectErrorEnvelope(res, 404, 'INVALID_WORKING_DIR');
    });

    test('reports an oversized tokenize batch with INVALID_REQUEST', async () => {
      // Each entry is under the per-text limit; the aggregate exceeds the batch cap.
      const texts = Array.from({ length: 6 }, () => 'a'.repeat(100000));
      const res = await request(app).post('/api/agent/tokenize').send({ texts });
      expectErrorEnvelope(res, 400, 'INVALID_REQUEST');
      expect(res.body.error).toContain('Total tokenize input exceeds');
    });
  });

  describe('directory listings', () => {
    test('classifies a symlinked directory as a directory and hides broken links', async () => {
      const targetDir = path.join(tmpDir, 'link-target');
      await fs.mkdir(targetDir, { recursive: true });
      await fs.writeFile(path.join(targetDir, 'inside.txt'), 'x', 'utf8');

      const linkDir = path.join(tmpDir, 'link-to-target');
      try {
        await fs.symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        // Some environments forbid links; the guard behaviour is covered elsewhere.
        return;
      }

      const fsList = await request(app).get('/api/fs/list').query({ dir: tmpDir });
      expect(fsList.status).toBe(200);
      const linkedEntry = fsList.body.items.find((item) => item.name === 'link-to-target');
      expect(linkedEntry).toBeTruthy();
      expect(linkedEntry.isDirectory).toBe(true);

      const sessionRes = await request(app).post('/api/agent/sessions').send({ cwd: tmpDir });
      expect(sessionRes.status).toBe(200);
      const agentList = await request(app)
        .get(`/api/agent/sessions/${sessionRes.body.session.id}/dir`)
        .query({ path: tmpDir });
      expect(agentList.status).toBe(200);
      const agentLinked = agentList.body.items.find((item) => item.name === 'link-to-target');
      expect(agentLinked).toBeTruthy();
      expect(agentLinked.isDirectory).toBe(true);

      const missingTarget = path.join(tmpDir, 'missing-link-target');
      const brokenLink = path.join(tmpDir, 'broken-link');
      const brokenCreated = await fs
        .symlink(missingTarget, brokenLink, process.platform === 'win32' ? 'junction' : 'dir')
        .then(() => true)
        .catch(() => false);
      if (brokenCreated) {
        const afterBroken = await request(app).get('/api/fs/list').query({ dir: tmpDir });
        expect(afterBroken.status).toBe(200);
        expect(afterBroken.body.items.find((item) => item.name === 'broken-link')).toBeUndefined();
      }
    });
  });
});
