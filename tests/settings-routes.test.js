import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { resetKeyStoreCache, setKeyStoreFilePath, setApiKey } from '../services/key-store.js';

const { createApp } = await import('../server.js');

describe('Settings API routes (/api/settings)', () => {
  let app;
  let tmpDir;
  let originalFetch;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-routes-'));
    setKeyStoreFilePath(path.join(tmpDir, 'api_keys.json'));
    delete process.env.ONE_MIN_AI_API_KEY;
    delete process.env.ONE_FOR_ALL_API_KEY;
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setKeyStoreFilePath(null);
    resetKeyStoreCache();
    process.env = { ...savedEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test('GET /api/settings/providers returns masked status and capabilities', async () => {
    process.env.ONE_MIN_AI_API_KEY = 'secret_1min_abcdef1234';
    const res = await request(app).get('/api/settings/providers');

    expect(res.status).toBe(200);
    expect(res.body.defaultProvider).toBeDefined();
    expect(res.body.providers['1min']).toMatchObject({
      id: '1min',
      configured: true,
      source: 'env',
      masked: 'secr...1234',
      capabilities: expect.objectContaining({ webSearch: true, videoGeneration: true }),
    });
    expect(res.body.providers['1forall']).toMatchObject({
      id: '1forall',
      configured: false,
      source: 'none',
      masked: null,
      capabilities: expect.objectContaining({ webSearch: false, videoGeneration: true }),
    });
    expect(JSON.stringify(res.body)).not.toContain('secret_1min_abcdef1234');
  });

  test('POST /api/settings/keys verifies key and saves without returning plaintext', async () => {
    globalThis.fetch = jest.fn(async (url) => {
      if (String(url).includes('/v1/external/llm/models/')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const saveRes = await request(app).post('/api/settings/keys').send({
      provider: '1forall',
      apiKey: 'Bearer sk_live_my_secret_token_9876',
      verify: true,
    });

    expect(saveRes.status).toBe(200);
    expect(saveRes.body.ok).toBe(true);
    expect(saveRes.body.provider).toEqual({
      provider: '1forall',
      configured: true,
      source: 'ui',
      masked: 'sk_l...9876',
    });
    expect(JSON.stringify(saveRes.body)).not.toContain('sk_live_my_secret_token_9876');

    const delRes = await request(app).delete('/api/settings/keys/1forall');
    expect(delRes.status).toBe(200);
    expect(delRes.body.provider.configured).toBe(false);
  });

  test('POST /api/settings/keys rejects 401 unauthorized key during verification', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ error: { message: 'Invalid key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await request(app).post('/api/settings/keys').send({
      provider: '1forall',
      apiKey: 'sk_live_revoked_key_0000',
      verify: true,
    });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('INVALID_API_KEY');
  });

  test('POST /api/settings/keys supports verify: false when offline', async () => {
    globalThis.fetch = jest.fn(async () => new Response('[]', { status: 200 }));

    const res = await request(app).post('/api/settings/keys').send({
      provider: '1min',
      apiKey: 'onemin_offline_key_1234',
      verify: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.verification).toEqual({ verified: false, skipped: true });
    expect(res.body.provider.masked).toBe('onem...1234');
  });

  test('POST /api/settings/keys cancels verification response body to avoid socket leaks', async () => {
    const cancelSpy = jest.fn(async () => {});
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ data: [] }),
      json: async () => ({ data: [] }),
      body: { cancel: cancelSpy },
    }));

    const res = await request(app).post('/api/settings/keys').send({
      provider: '1min',
      apiKey: 'onemin_valid_key_12345',
      verify: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.verification.verified).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    const cancelErrSpy = jest.fn(async () => {});
    globalThis.fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ error: { message: 'Invalid key' } }),
      json: async () => ({ error: { message: 'Invalid key' } }),
      body: { cancel: cancelErrSpy },
    }));

    const failRes = await request(app).post('/api/settings/keys').send({
      provider: '1forall',
      apiKey: 'sk_live_invalid_99999',
      verify: true,
    });

    expect(failRes.status).toBe(401);
    expect(cancelErrSpy).toHaveBeenCalledTimes(1);
  });

  test('POST /api/settings/keys rejects non-401 upstream 5xx/429 errors without overwriting existing key', async () => {
    await setApiKey('1forall', 'sk_live_existing_working_key');
    globalThis.fetch = jest.fn(async () => new Response('Service Unavailable', { status: 503 }));

    const res = await request(app).post('/api/settings/keys').send({
      provider: '1forall',
      apiKey: 'sk_live_unverified_replacement',
      verify: true,
    });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('KEY_VERIFICATION_FAILED');
    const providersRes = await request(app).get('/api/settings/providers');
    expect(providersRes.body.providers['1forall'].masked).toBe('sk_l..._key');
  });

  test('POST /api/settings/keys aborts with 409 if key was deleted while verification was in flight', async () => {
    let resolveVerify;
    globalThis.fetch = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const postPromise = request(app)
      .post('/api/settings/keys')
      .send({
        provider: '1forall',
        apiKey: 'sk_live_raced_verification',
        verify: true,
      })
      .then((res) => res);

    for (let i = 0; i < 20 && !resolveVerify; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(resolveVerify).toBeDefined();

    const delRes = await request(app).delete('/api/settings/keys/1forall');
    expect(delRes.status).toBe(200);

    resolveVerify(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    const postRes = await postPromise;
    expect(postRes.status).toBe(409);
  });

  test('POST /api/settings/keys returns 409 and skips fetchModels if superseded while persisting key', async () => {
    const fsp = await import('fs/promises');
    const fetchSpy = jest.fn(
      async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    globalThis.fetch = fetchSpy;

    let pauseRename = true;
    let notifyRenameEntered;
    let releaseRename;
    const renameEntered = new Promise((r) => {
      notifyRenameEntered = r;
    });
    const origRename = fsp.default.rename;
    const renameSpy = jest.spyOn(fsp.default, 'rename').mockImplementation(async (...args) => {
      if (pauseRename) {
        pauseRename = false;
        notifyRenameEntered();
        await new Promise((r) => {
          releaseRename = r;
        });
      }
      return origRename.apply(fsp.default, args);
    });

    try {
      const postPromise = request(app)
        .post('/api/settings/keys')
        .send({
          provider: '1forall',
          apiKey: 'sk_live_raced_persist_1234',
          verify: false,
        })
        .then((r) => r);

      await renameEntered;
      const delPromise = request(app)
        .delete('/api/settings/keys/1forall')
        .then((r) => r);
      await new Promise((r) => setTimeout(r, 10));

      releaseRename();
      const [postRes, delRes] = await Promise.all([postPromise, delPromise]);
      expect(postRes.status).toBe(409);
      expect(delRes.status).toBe(200);
      expect(delRes.body.provider.configured).toBe(false);
      // Stale POST must not fire background model refresh after deletion superseded it
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      renameSpy.mockRestore();
    }
  });
});
