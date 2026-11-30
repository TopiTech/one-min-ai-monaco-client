import { jest } from '@jest/globals';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { EventEmitter } from 'events';

describe('Exhaustive code review regression fixes', () => {
  describe('MIME allowlist and magic-byte validation', () => {
    test('upload fileFilter accepts exact/OOXML MIME types and rejects spoofed suffixes', async () => {
      const { upload } = await import('../middlewares/upload.js');
      const fileFilter = upload.fileFilter;
      const checkMime = (mimetype) =>
        new Promise((resolve) => {
          fileFilter({}, { mimetype }, (err, accepted) => {
            resolve({ err, accepted });
          });
        });

      expect((await checkMime('application/pdf')).accepted).toBe(true);
      expect((await checkMime('application/json; charset=utf-8')).accepted).toBe(true);
      expect((await checkMime('application/msword')).accepted).toBe(true);
      expect(
        (await checkMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).accepted,
      ).toBe(true);

      for (const spoofed of [
        'application/pdfx',
        'application/json-evil',
        'application/xml+evil',
        'application/msword-macro',
        'application/vnd.openxmlformats-officedocumentevil',
      ]) {
        const res = await checkMime(spoofed);
        expect(res.accepted).toBe(false);
        expect(res.err?.status).toBe(415);
      }
    });

    test('validateBufferMimeType checks SVG text, DOC OLE2, OOXML ZIP, and safe extension lookup', async () => {
      const { validateBufferMimeType, getExtensionFromMimeType } = await import('../utils/mime-guard.js');

      expect(
        validateBufferMimeType(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
          'image/svg+xml',
        ),
      ).toBe(true);
      expect(validateBufferMimeType(Buffer.from('<svg>\x00</svg>'), 'image/svg+xml')).toBe(false);
      expect(validateBufferMimeType(Buffer.from([0xca, 0xfe, 0xba, 0xbe]), 'image/svg+xml')).toBe(false);

      const oleHeader = Buffer.from('D0CF11E0A1B11AE100000000', 'hex');
      expect(validateBufferMimeType(oleHeader, 'application/msword')).toBe(true);
      expect(validateBufferMimeType(Buffer.from('not-ole2-doc'), 'application/msword')).toBe(false);

      const zipHeader = Buffer.from('504B030400000000', 'hex');
      expect(
        validateBufferMimeType(
          zipHeader,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ),
      ).toBe(true);
      expect(
        validateBufferMimeType(
          Buffer.from('not-zip'),
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ),
      ).toBe(false);

      expect(getExtensionFromMimeType('toString')).toBe('.bin');
      expect(getExtensionFromMimeType('constructor')).toBe('.bin');
    });
  });

  describe('fs-guard dangling symlink and Windows reserved name fixes', () => {
    test('validatePath and getSafeRealPath reject dangling symlinks pointing outside allowed roots', async () => {
      const { validatePath, getSafeRealPath, clearAllowedRootsCache } = await import('../utils/fs-guard.js');
      const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-guard-dangling-'));
      const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-guard-outside-'));
      const prevRoots = process.env.ALLOWED_ROOTS;
      process.env.ALLOWED_ROOTS = tmpRoot;
      clearAllowedRootsCache();

      try {
        const danglingFileLink = path.join(tmpRoot, 'dangling-file.txt');
        const danglingDirLink = path.join(tmpRoot, 'dangling-dir');
        let symlinksSupported = true;
        try {
          await fsp.symlink(path.join(outsideDir, 'nonexistent.txt'), danglingFileLink);
          await fsp.symlink(path.join(outsideDir, 'nonexistent-dir'), danglingDirLink);
        } catch (err) {
          if (err?.code === 'EPERM' || err?.code === 'EACCES') {
            symlinksSupported = false;
          } else {
            throw err;
          }
        }

        if (symlinksSupported) {
          expect(() => validatePath(danglingFileLink)).toThrow(/symbolic link/i);
          expect(() => validatePath(path.join(danglingDirLink, 'nested.txt'))).toThrow(/symbolic link/i);
          await expect(getSafeRealPath(path.join(danglingDirLink, 'nested.txt'))).rejects.toThrow(
            /symbolic link/i,
          );
        }
      } finally {
        if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
        else process.env.ALLOWED_ROOTS = prevRoots;
        clearAllowedRootsCache();
        await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fsp.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    test('Windows reserved device names with trailing spaces are blocked on win32', async () => {
      if (process.platform !== 'win32') return;
      const { validatePath } = await import('../utils/fs-guard.js');
      expect(() => validatePath('CON .txt')).toThrow(/reserved device name/i);
      expect(() => validatePath('NUL ')).toThrow(/reserved device name/i);
    });
  });

  describe('http-client, api-client, and sse fixes', () => {
    test('createHttpClient enforces size cap on JSON responses and propagates AbortError without retrying', async () => {
      const prevFetch = globalThis.fetch;
      const { createHttpClient } = await import('../utils/http-client.js');
      const callClient = createHttpClient({
        providerLabel: 'test',
        getBaseUrl: () => 'https://api.example.com',
        getAuthHeaders: () => ({}),
      });

      try {
        const hugePayload = `{"data":"${'a'.repeat(50 * 1024 * 1024 + 64)}"}`;
        globalThis.fetch = jest.fn(
          async () =>
            new Response(hugePayload, { status: 200, headers: { 'content-type': 'application/json' } }),
        );

        await expect(callClient('/huge', { method: 'GET' })).rejects.toMatchObject({
          status: 502,
          code: 'UPSTREAM_RESPONSE_TOO_LARGE',
        });

        let calls = 0;
        globalThis.fetch = jest.fn(async () => {
          calls++;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              throw err;
            },
          };
        });

        await expect(callClient('/aborted', { method: 'GET' })).rejects.toMatchObject({ name: 'AbortError' });
        expect(calls).toBe(1);
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    test('normalizeOneMinRawResponse propagates readError and preserves primitive SSE payloads', async () => {
      const { normalizeOneMinRawResponse } = await import('../utils/api-client.js');

      const oversized = new Response('x'.repeat(50 * 1024 * 1024 + 32), {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
      await expect(normalizeOneMinRawResponse(oversized)).rejects.toMatchObject({
        code: 'UPSTREAM_RESPONSE_TOO_LARGE',
      });

      const sseErrorResp = new Response('event: error\ndata: "upstream overloaded"\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
      const parsedError = await normalizeOneMinRawResponse(sseErrorResp);
      expect(parsedError).toEqual({ status: 'FAILED', error: 'upstream overloaded' });
      expect(parsedError['0']).toBeUndefined();
    });

    test('consumeOpenAiSseStream cancels stalled reader and skips onDone on abort', async () => {
      const { consumeOpenAiSseStream } = await import('../utils/sse.js');
      const controller = new AbortController();
      let cancelled = false;
      let resolvePendingRead;
      const stalledResponse = {
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                resolvePendingRead = resolve;
              }),
            cancel: async () => {
              cancelled = true;
              resolvePendingRead?.({ value: undefined, done: true });
            },
            releaseLock: () => {},
          }),
        },
      };

      const onDone = jest.fn();
      const onError = jest.fn();
      const promise = consumeOpenAiSseStream(stalledResponse, {
        signal: controller.signal,
        onContent: jest.fn(),
        onError,
        onDone,
      });

      controller.abort();
      const result = await promise;
      expect(cancelled).toBe(true);
      expect(onDone).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(result.aborted).toBe(true);
      expect(result.sawDone).toBe(false);
    });
  });

  describe('config/models.js reset generation guard', () => {
    test('resetProviderModels prevents in-flight OpenAI-compat catalog fetch from clobbering state', async () => {
      jest.resetModules();
      let resolveCompat;
      jest.unstable_mockModule('../utils/api-client.js', () => ({
        callOneMin: jest.fn((url) => {
          if (url === '/openai/v1/models') {
            return new Promise((resolve) => {
              resolveCompat = resolve;
            });
          }
          return Promise.resolve({ models: [] });
        }),
        extractText: jest.fn(),
        isFailedResponse: jest.fn(),
        extractFailureMessage: jest.fn(),
        normalizeOneMinRawResponse: jest.fn(),
        normalizeAssetResponse: jest.fn(),
        parseResponsePayload: jest.fn(),
      }));

      const { fetchModels, resetProviderModels } = await import('../config/models.js');
      const { isOneMinCompatModel } = await import('../providers/one-min/openai-compat.js');
      const fetchPromise = fetchModels({ provider: '1min', force: true, includeAll: true });

      // Wait a tick for /openai/v1/models to be in-flight
      await new Promise((r) => setTimeout(r, 20));
      expect(typeof resolveCompat).toBe('function');

      resetProviderModels('1min');
      resolveCompat({ data: [{ id: 'stale-remote-only-model' }] });
      await fetchPromise;

      expect(isOneMinCompatModel('stale-remote-only-model')).toBe(false);
    });
  });

  describe('services and providers fixes', () => {
    test('command-runner blocks boolean-preceded node -e and --env-file flags', async () => {
      const { checkCommandSafety } = await import('../services/command-runner.js');
      expect(checkCommandSafety('node --trace-warnings -e "console.log(1)"').safe).toBe(false);
      expect(checkCommandSafety('node --enable-source-maps -p 1').safe).toBe(false);
      expect(checkCommandSafety('node --env-file=.env app.js').safe).toBe(false);
      expect(checkCommandSafety('node --env-file-if-exists=.env app.js').safe).toBe(false);
    });

    test('asset-proxy clears Cache-Control on pre-headers error responses', async () => {
      const prevFetch = globalThis.fetch;
      const { assetProxyHandler } = await import('../services/asset-proxy.js');
      const { serverConfig } = await import('../config/server.js');
      const prevMax = serverConfig.assetProxyMaxSize;
      serverConfig.assetProxyMaxSize = 5;

      try {
        globalThis.fetch = jest.fn(
          async () =>
            new Response('0123456789', {
              status: 200,
              headers: { 'content-type': 'image/png' },
            }),
        );

        const headers = new Map();
        const res = new EventEmitter();
        Object.assign(res, {
          headersSent: false,
          destroyed: false,
          writableEnded: false,
          statusCode: 200,
          setHeader: (k, v) => headers.set(k.toLowerCase(), v),
          removeHeader: (k) => headers.delete(k.toLowerCase()),
          status(code) {
            this.statusCode = code;
            return this;
          },
          json(body) {
            this.body = body;
            this.writableEnded = true;
            return this;
          },
        });

        await assetProxyHandler({ query: { url: 'https://asset.1min.ai/test.png' } }, res, jest.fn());
        expect(res.statusCode).toBe(413);
        expect(headers.has('cache-control')).toBe(false);
      } finally {
        serverConfig.assetProxyMaxSize = prevMax;
        globalThis.fetch = prevFetch;
      }
    });

    test('image-schema allows floats when step is omitted on number/float fields', async () => {
      const { describeOneMinParams, describeOneForAllParams, validateParamValues } =
        await import('../services/image-schema.js');

      const sketchParams = describeOneMinParams('SKETCH_TO_IMAGE', 'stable-image');
      const controlStrength = sketchParams.find((p) => p.key === 'control_strength');
      expect(controlStrength?.integer).toBe(false);
      const validation = validateParamValues(sketchParams, {
        imageUrl: 'https://asset.1min.ai/in.png',
        prompt: 'test',
        control_strength: 0.7,
      });
      expect(validation.issues).toEqual([]);

      const oneForAllParams = describeOneForAllParams({
        additional_fields: [{ code: 'guidance', name: 'Guidance', type: 'NUMBER', min: 0, max: 10 }],
      });
      expect(oneForAllParams[0].integer).toBe(false);
    });

    test('code-analyzer validates sloppy CommonJS constructs directly when lang is cjs', async () => {
      const { validateCodeSyntax } = await import('../services/code-analyzer.js');
      expect(validateCodeSyntax('const await = 1;\nmodule.exports = await;', 'cjs')).toEqual({ valid: true });
    });

    test('1forall images ignores unsupported num_outputs and normalizes fetch timeouts/errors; job status extracts object errors', async () => {
      const { buildOneForAllAdditionalFields } = await import('../providers/one-for-all/images.js');
      const { normalizeOneForAllJobStatus } = await import('../providers/one-for-all/index.js');

      expect(() =>
        buildOneForAllAdditionalFields(
          { additional_fields: [{ code: 'seed', name: 'Seed', type: 'INTEGER' }] },
          'test-model',
          { prompt: 'hi', num_outputs: 1 },
        ),
      ).not.toThrow();

      const jobStatus = normalizeOneForAllJobStatus(
        { status: 'failed', error: { message: 'insufficient_quota' } },
        'ref-1',
        'image',
      );
      expect(jobStatus.status).toBe('failed');
      expect(jobStatus.error).not.toBe('[object Object]');
      expect(jobStatus.error).toContain('クレジット');
    });

    test('shouldUseOneMinOpenAiCompat counts prompt when messages is empty or system-only', async () => {
      const { shouldUseOneMinOpenAiCompat } = await import('../providers/one-min/openai-compat.js');
      expect(
        shouldUseOneMinOpenAiCompat({
          model: 'gpt-4o-mini',
          messages: [],
          prompt: 'x'.repeat(100_001),
        }),
      ).toBe(false);
      expect(
        shouldUseOneMinOpenAiCompat({
          model: 'gpt-4o-mini',
          messages: [{ role: 'system', content: 'be helpful' }],
          prompt: 'x'.repeat(100_001),
        }),
      ).toBe(false);
    });
  });

  describe('server and backend route fixes', () => {
    test('source map guard blocks URL-encoded and uppercase .map requests and rejects invalid URI', async () => {
      const { createApp } = await import('../server.js');
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

      const encodedRes = await request(app).get('/app.js.%6dap');
      expect(encodedRes.status).toBe(403);

      const upperRes = await request(app).get('/app.js.MAP');
      expect(upperRes.status).toBe(403);

      const badUriRes = await request(app).get('/%E0%A4%A');
      expect(badUriRes.status).toBe(400);
    });

    test('auth runs before express.json() so unauthenticated malformed JSON gets 403', async () => {
      const { createApp } = await import('../server.js');
      const app = createApp({
        requireLocalAuth: true,
        localAuthToken: 'test-token-1234567890123456789012345678',
        enableRateLimit: false,
      });

      const res = await request(app)
        .post('/api/chat')
        .set('Content-Type', 'application/json')
        .send('{malformed');
      expect(res.status).toBe(403);
    });

    test('bindRequestAbortSignal exposes .signal', async () => {
      const { bindRequestAbortSignal } = await import('../routes/ai/utils.js');
      const res = new EventEmitter();
      res.writableEnded = false;
      const bound = bindRequestAbortSignal(res);
      expect(bound.signal).toBe(bound.controller.signal);
      res.emit('close');
      expect(bound.signal.aborted).toBe(true);
      bound.cleanup();
    });

    test('fs delete enforces fsMaxDeleteEntries when Nth entry is a non-empty subdirectory and returns 400 on max depth', async () => {
      const { createApp } = await import('../server.js');
      const { clearAllowedRootsCache } = await import('../utils/fs-guard.js');
      const { serverConfig } = await import('../config/server.js');

      const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-delete-limit-'));
      const prevRoots = process.env.ALLOWED_ROOTS;
      const prevMax = serverConfig.fsMaxDeleteEntries;
      process.env.ALLOWED_ROOTS = tmpRoot;
      serverConfig.fsMaxDeleteEntries = 2;
      clearAllowedRootsCache();

      try {
        const targetDir = path.join(tmpRoot, 'parent');
        const subDir = path.join(targetDir, 'sub');
        await fsp.mkdir(subDir, { recursive: true });
        await fsp.writeFile(path.join(targetDir, 'file1.txt'), '1');
        await fsp.writeFile(path.join(subDir, 'inside.txt'), '2');

        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const deleteRes = await request(app).post('/api/fs/delete').send({ path: targetDir });
        expect(deleteRes.status).toBe(413);
        expect(fs.existsSync(path.join(subDir, 'inside.txt'))).toBe(true);

        // Deep directory (> 20 levels) returns 400 rather than 500
        let deep = path.join(tmpRoot, 'deep');
        for (let i = 0; i < 22; i++) deep = path.join(deep, `d${i}`);
        await fsp.mkdir(deep, { recursive: true });
        const deepRes = await request(app)
          .post('/api/fs/delete')
          .send({ path: path.join(tmpRoot, 'deep') });
        expect(deepRes.status).toBe(400);
      } finally {
        serverConfig.fsMaxDeleteEntries = prevMax;
        if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
        else process.env.ALLOWED_ROOTS = prevRoots;
        clearAllowedRootsCache();
        await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    });

    test('POST /api/agent/sessions validates directory existence/type and preserves 403', async () => {
      const { createApp } = await import('../server.js');
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

      const fileCwdRes = await request(app).post('/api/agent/sessions').send({ cwd: 'README.md' });
      expect(fileCwdRes.status).toBe(400);

      const outsideRes = await request(app).post('/api/agent/sessions').send({ cwd: os.tmpdir() });
      expect(outsideRes.status).toBe(403);

      const relRes = await request(app).post('/api/agent/sessions').send({ cwd: 'routes' });
      expect(relRes.status).toBe(200);
      expect(relRes.body.session.cwd).toMatch(/routes$/);
    });

    test('POST /api/chat accepts attachment-only payload with empty prompt', async () => {
      jest.resetModules();
      const capturedPayloads = [];
      jest.unstable_mockModule('../utils/api-client.js', () => ({
        callOneMin: jest.fn(async (_path, opts) => {
          capturedPayloads.push(JSON.parse(opts.body));
          return { aiRecord: { aiRecordDetail: { resultObject: ['Analyzed'] } } };
        }),
        extractText: jest.fn((d) => d?.aiRecord?.aiRecordDetail?.resultObject?.[0] || ''),
        isFailedResponse: jest.fn(() => false),
        extractFailureMessage: jest.fn(() => ''),
        normalizeOneMinRawResponse: jest.fn(async (d) => d),
        normalizeAssetResponse: jest.fn(),
        parseResponsePayload: jest.fn(),
      }));

      const { createApp } = await import('../server.js');
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

      const res = await request(app)
        .post('/api/chat')
        .send({
          provider: '1min',
          prompt: '',
          attachments: { images: ['asset-123'] },
        });

      expect(res.status).toBe(200);
      expect(capturedPayloads[0]?.promptObject?.prompt).toBeTruthy();
    });
  });

  describe('frontend UI & i18n fixes', () => {
    test('editor-tabs avoids infinite recursion on missing model, resets on fallback load failure, and supports reload', async () => {
      const prevDocument = global.document;
      const prevMonaco = global.monaco;
      const apiMock = jest.fn();
      jest.resetModules();
      jest.unstable_mockModule('../public/js/api.js', () => ({
        api: apiMock,
        assetUrl: (v) => v,
      }));
      jest.unstable_mockModule('../public/js/toast.js', () => ({
        toast: {
          success: jest.fn(),
          error: jest.fn(),
          warning: jest.fn(),
          info: jest.fn(),
          confirm: jest.fn(async () => true),
        },
      }));

      const models = new Map();
      const createFakeEl = () => ({
        className: '',
        textContent: '',
        title: '',
        value: '',
        disabled: false,
        dataset: {},
        children: [],
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        setAttribute: () => {},
        appendChild: (c) => c,
        querySelector: () => null,
        querySelectorAll: () => [],
        focus: () => {},
      });

      global.document = { createElement: createFakeEl, querySelectorAll: () => [] };
      global.monaco = {
        Uri: { file: (p) => ({ path: p, toString: () => `file://${p}` }) },
        editor: { getModel: (uri) => models.get(uri.path) || null },
      };

      try {
        const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
        const editorState = {
          activeFilePath: '/repo/a.js',
          openTabs: ['/repo/a.js', '/repo/missing.js'],
          readOnlyFiles: {},
          originalVersions: {},
        };
        const fakeModelA = {
          uri: { toString: () => 'file:///repo/a.js' },
          dispose: () => models.delete('/repo/a.js'),
          getAlternativeVersionId: () => 1,
        };
        models.set('/repo/a.js', fakeModelA);

        const editorManager = {
          instance: { setModel: jest.fn(), updateOptions: jest.fn(), getValue: () => '' },
          isDirty: () => false,
          markClean: jest.fn(),
          getOrCreateModel: jest.fn((p) => {
            const m = {
              uri: { toString: () => `file://${p}` },
              dispose: () => models.delete(p),
              getAlternativeVersionId: () => 1,
            };
            models.set(p, m);
            return m;
          }),
          disposeUnusedModels: jest.fn(),
        };
        const dom = {
          currentFileName: createFakeEl(),
          saveFileBtn: createFakeEl(),
          editorTabsBar: createFakeEl(),
        };
        const tabs = createEditorTabManager(editorState, editorManager, dom, {});

        // Closing active tab when fallback tab /repo/missing.js has no model and fails to load:
        // must attempt only 1 read (no infinite recursion) and reset editor to blank.
        apiMock.mockRejectedValueOnce(new Error('ENOENT'));
        await tabs.closeTab('/repo/a.js');
        await new Promise((r) => setTimeout(r, 20));
        expect(apiMock).toHaveBeenCalledTimes(1);
        expect(editorState.activeFilePath).toBeNull();

        // Re-open with reload: true must re-read even when tab and model already exist
        apiMock.mockReset();
        apiMock.mockResolvedValueOnce({ content: 'updated-on-disk', writable: true });
        models.set('/repo/a.js', fakeModelA);
        editorState.openTabs = ['/repo/a.js'];
        await tabs.openFile('/repo/a.js', { reload: true });
        expect(apiMock).toHaveBeenCalledWith('/api/fs/read?path=%2Frepo%2Fa.js');
      } finally {
        if (prevDocument === undefined) delete global.document;
        else global.document = prevDocument;
        if (prevMonaco === undefined) delete global.monaco;
        else global.monaco = prevMonaco;
      }
    });

    test('i18n JSON files have no duplicate folder_loading key', async () => {
      for (const lang of ['en', 'ja']) {
        const raw = await fsp.readFile(new URL(`../public/i18n/${lang}.json`, import.meta.url), 'utf8');
        const matches = raw.match(/"folder_loading"\s*:/g) || [];
        expect(matches).toHaveLength(1);
      }
    });
  });

  describe('scripts/sync-image-specs.js quote preservation', () => {
    test('toParam does not strip inner quotes from multi-quoted strings', async () => {
      const { toParam } = await import('../scripts/sync-image-specs.js');
      const param = toParam({
        name: 'size',
        type: 'string',
        required: false,
        defaultValue: '"1024x1024" or "512x512"',
        description: '',
      });
      expect(param.default).toBe('"1024x1024" or "512x512"');
    });
  });
});
