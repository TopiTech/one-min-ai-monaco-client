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

  describe('Phase 1 security, SSE, web-search, and fs regressions', () => {
    test('upload fileFilter rejects unknown image/video/audio subtypes and Mach-O binaries fail mime-guard', async () => {
      const { upload } = await import('../middlewares/upload.js');
      const { validateBufferMimeType } = await import('../utils/mime-guard.js');

      const checkMime = (mimetype) =>
        new Promise((resolve) => {
          upload.fileFilter({}, { mimetype }, (err, accepted) => {
            resolve({ err, accepted });
          });
        });

      expect((await checkMime('image/png')).accepted).toBe(true);
      expect((await checkMime('video/mp4')).accepted).toBe(true);
      expect((await checkMime('audio/mpeg')).accepted).toBe(true);
      for (const spoofed of ['image/x-custom', 'video/x-custom', 'audio/x-custom']) {
        const res = await checkMime(spoofed);
        expect(res.accepted).toBe(false);
        expect(res.err?.status).toBe(415);
      }

      const machO = Buffer.from('CFFAEDFE0700000103000000', 'hex');
      expect(validateBufferMimeType(machO, 'application/octet-stream')).toBe(false);
      expect(validateBufferMimeType(machO, 'image/png')).toBe(false);
    });

    test('parseWebSearchParams treats string "false" and "0" as false', async () => {
      const { parseWebSearchParams } = await import('../utils/web-search.js');
      expect(parseWebSearchParams({ webSearch: 'false' }).parsedWebSearch).toBe(false);
      expect(parseWebSearchParams({ webSearch: ' FALSE ' }).parsedWebSearch).toBe(false);
      expect(parseWebSearchParams({ webSearch: '0' }).parsedWebSearch).toBe(false);
      expect(parseWebSearchParams({ webSearch: 'true' }).parsedWebSearch).toBe(true);
    });

    test('isAllowedOriginStr rejects origins with paths, queries, or trailing slashes', async () => {
      const { isAllowedOriginStr } = await import('../middlewares/security.js');
      expect(isAllowedOriginStr('http://localhost:3000')).toBe(true);
      expect(isAllowedOriginStr('http://localhost:3000/')).toBe(false);
      expect(isAllowedOriginStr('http://127.0.0.1:8080/path?x=1')).toBe(false);
    });

    test('atomicWriteTextFile handles long valid filenames (>213 bytes) without ENAMETOOLONG', async () => {
      const { clearAllowedRootsCache } = await import('../utils/fs-guard.js');
      const { atomicWriteTextFile } = await import('../utils/fs-utils.js');
      const prevRoots = process.env.ALLOWED_ROOTS;
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-long-name-'));
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();

      try {
        const longName = `${'a'.repeat(220)}.txt`;
        const target = path.join(tmpDir, longName);
        await atomicWriteTextFile(target, 'long-ok');
        expect(await fsp.readFile(target, 'utf8')).toBe('long-ok');
      } finally {
        if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
        else process.env.ALLOWED_ROOTS = prevRoots;
        clearAllowedRootsCache();
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    test('validatePath rejects trailing dots or spaces on Windows path segments', async () => {
      const { validatePath, clearAllowedRootsCache } = await import('../utils/fs-guard.js');
      const prevRoots = process.env.ALLOWED_ROOTS;
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-win-dot-'));
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();

      try {
        if (process.platform === 'win32') {
          expect(() => validatePath(path.join(tmpDir, 'credentials.json.'))).toThrow(/dot or space/i);
          expect(() => validatePath(path.join(tmpDir, '.npmrc '))).toThrow(/dot or space/i);
        }
        // Normal relative segments '.' and '..' must remain allowed when inside allowed root
        const subDir = path.join(tmpDir, 'sub');
        await fsp.mkdir(subDir, { recursive: true });
        // Windows can report the same directory through an 8.3 short name (e.g. RUNNER~1)
        // in one realpath call and its long form in another, so canonicalize both
        // sides with the same API before comparing.
        const resolvedSubDir = validatePath(path.join(subDir, '..', 'sub'));
        expect((await fsp.realpath(resolvedSubDir)).toLowerCase()).toBe(
          (await fsp.realpath(subDir)).toLowerCase(),
        );
      } finally {
        if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
        else process.env.ALLOWED_ROOTS = prevRoots;
        clearAllowedRootsCache();
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  });

  describe('Phase 4 frontend UI, editor, and CSS regressions', () => {
    let activeApiImpl = async () => ({});
    let activeConfirmImpl = async () => true;

    function installPhase4ModuleMocks() {
      activeApiImpl = async () => ({});
      activeConfirmImpl = async () => true;
      jest.resetModules();
      jest.unstable_mockModule('../public/js/api.js', () => ({
        api: (...args) => activeApiImpl(...args),
        assetUrl: (v) => v,
        extractImages: (data) => (Array.isArray(data?.images) ? data.images : []),
      }));
      jest.unstable_mockModule('../public/js/toast.js', () => ({
        toast: {
          success: jest.fn(),
          error: jest.fn(),
          warning: jest.fn(),
          info: jest.fn(),
          confirm: (...args) => activeConfirmImpl(...args),
        },
      }));
    }

    function createDomEnv() {
      const registry = new Map();
      const docListeners = new Map();
      const winListeners = new Map();

      function makeNode(tag = 'div', id = null) {
        const classes = new Set();
        const attrs = new Map();
        const listeners = new Map();
        const node = {
          tagName: String(tag).toUpperCase(),
          id: id || '',
          className: '',
          textContent: '',
          innerHTML: '',
          value: '',
          title: '',
          type: '',
          checked: false,
          disabled: false,
          files: [],
          dataset: {},
          style: {},
          children: [],
          parentElement: null,
          previousElementSibling: null,
          classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            contains: (n) => classes.has(n),
            toggle: (n, force) => {
              const next = force === undefined ? !classes.has(n) : Boolean(force);
              if (next) classes.add(n);
              else classes.delete(n);
              return next;
            },
          },
          setAttribute: (k, v) => attrs.set(k, String(v)),
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          removeAttribute: (k) => attrs.delete(k),
          hasAttribute: (k) => attrs.has(k),
          appendChild: (child) => {
            child.parentElement = node;
            if (node.children.length > 0) {
              child.previousElementSibling = node.children[node.children.length - 1];
            }
            node.children.push(child);
            if (child.id) registry.set(child.id, child);
            return child;
          },
          removeChild: (child) => {
            const idx = node.children.indexOf(child);
            if (idx !== -1) node.children.splice(idx, 1);
          },
          remove: () => node.parentElement?.removeChild(node),
          prepend: (child) => {
            child.parentElement = node;
            node.children.unshift(child);
            if (child.id) registry.set(child.id, child);
            return child;
          },
          get firstChild() {
            return node.children[0] || null;
          },
          addEventListener: (ev, cb) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(cb);
          },
          removeEventListener: (ev, cb) => {
            const list = listeners.get(ev);
            if (!list) return;
            const idx = list.indexOf(cb);
            if (idx !== -1) list.splice(idx, 1);
          },
          dispatchEvent: (evt) => {
            const e = typeof evt === 'string' ? { type: evt } : evt;
            for (const cb of listeners.get(e.type) || []) cb(e);
            if (e.type === 'click' && typeof node.onclick === 'function') node.onclick(e);
            if (e.type === 'change' && typeof node.onchange === 'function') node.onchange(e);
            if (e.type === 'input' && typeof node.oninput === 'function') node.oninput(e);
            return true;
          },
          click: () =>
            node.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} }),
          focus: () => {},
          pause: () => {},
          querySelectorAll: (sel) => {
            const selectors = sel
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const matchesSingle = (child, s) => {
              if (s.startsWith('#')) return child.id === s.slice(1);
              if (s.startsWith('.')) {
                const needed = s.slice(1).split('.').filter(Boolean);
                const tokenList = String(child.className || '')
                  .split(/\s+/)
                  .filter(Boolean);
                return needed.every((cls) => child.classList.contains(cls) || tokenList.includes(cls));
              }
              return s === child.tagName.toLowerCase();
            };
            const out = [];
            const visit = (cur) => {
              for (const child of cur.children || []) {
                if (selectors.some((s) => matchesSingle(child, s))) out.push(child);
                visit(child);
              }
            };
            visit(node);
            return out;
          },
          querySelector: (sel) => node.querySelectorAll(sel)[0] || null,
          closest: () => null,
        };
        if (id) registry.set(id, node);
        return node;
      }

      const body = makeNode('body');
      const head = makeNode('head');
      const docEl = makeNode('html');
      const doc = {
        body,
        head: {
          contains: (el) => head.children.includes(el),
          appendChild: (el) => head.appendChild(el),
        },
        documentElement: docEl,
        createElement: (tag) => makeNode(tag),
        getElementById: (id) => registry.get(id) || null,
        querySelector: (sel) => body.querySelector(sel),
        querySelectorAll: (sel) => body.querySelectorAll(sel),
        addEventListener: (ev, cb) => {
          if (!docListeners.has(ev)) docListeners.set(ev, []);
          docListeners.get(ev).push(cb);
        },
        removeEventListener: (ev, cb) => {
          const list = docListeners.get(ev);
          if (!list) return;
          const idx = list.indexOf(cb);
          if (idx !== -1) list.splice(idx, 1);
        },
        dispatchEvent: (evt) => {
          for (const cb of [...(docListeners.get(evt.type) || [])]) cb(evt);
          return true;
        },
      };

      const win = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: (ev, cb) => {
          if (!winListeners.has(ev)) winListeners.set(ev, []);
          winListeners.get(ev).push(cb);
        },
        removeEventListener: (ev, cb) => {
          const list = winListeners.get(ev);
          if (!list) return;
          const idx = list.indexOf(cb);
          if (idx !== -1) list.splice(idx, 1);
        },
        dispatchEvent: (evt) => {
          for (const cb of [...(winListeners.get(evt.type) || [])]) cb(evt);
          return true;
        },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      };

      return { doc, win, makeNode, registry, docListeners };
    }

    test('storage access exceptions and prototype-key lookups fail safely in i18n, theme, settings, and toolbar', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevStorage = global.localStorage;
      const { doc, win, makeNode } = createDomEnv();
      const throwingStorage = {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {
          throw new Error('SecurityError');
        },
      };

      global.document = doc;
      global.window = win;
      global.localStorage = throwingStorage;
      global.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
      );

      try {
        installPhase4ModuleMocks();
        const { initI18n, setLanguage, getLanguage, t } = await import('../public/js/i18n.js');
        const { toggleTheme, initTheme } = await import('../public/js/theme.js');
        const { getActiveProvider, setActiveProvider } = await import('../public/js/settings.js');
        const { initEditorToolbar } = await import('../public/js/editor-toolbar.js');

        await initI18n();
        expect(getLanguage()).toBe('ja');
        await setLanguage('en');
        expect(getLanguage()).toBe('en');
        expect(t('__proto__.toString')).toBe('__proto__.toString');
        expect(t('constructor.prototype')).toBe('constructor.prototype');

        expect(() => initTheme()).not.toThrow();
        expect(() => toggleTheme()).not.toThrow();
        expect(getActiveProvider()).toBe('1min');
        expect(() => setActiveProvider('1forall')).not.toThrow();

        const runBtn = makeNode('button', 'toolbarRun');
        const clearBtn = makeNode('button', 'clearOutputBtn');
        const toggleBtn = makeNode('button', 'toggleOutputBtn');
        const outputPanel = makeNode('div', 'codeOutputPanel');
        const outputContent = makeNode('pre', 'codeOutputContent');
        const outputStatus = makeNode('span', 'codeOutputStatus');
        doc.body.appendChild(runBtn);
        doc.body.appendChild(clearBtn);
        doc.body.appendChild(toggleBtn);
        doc.body.appendChild(outputPanel);
        doc.body.appendChild(outputContent);
        doc.body.appendChild(outputStatus);

        let currentPath = '/ws/src/app.ts';
        const mockEditorManager = {
          instance: {
            updateOptions: jest.fn(),
            getValue: () => 'console.log(1);',
            getModel: () => ({ getLanguageId: () => 'typescript' }),
            getSelection: () => null,
            onDidChangeCursorPosition: () => ({ dispose: () => {} }),
            onDidChangeModel: () => ({ dispose: () => {} }),
          },
          layout: () => {},
        };

        activeConfirmImpl = jest.fn(async () => true);
        const sentPayloads = [];
        activeApiImpl = jest.fn(async (_url, opts) => {
          sentPayloads.push(JSON.parse(opts.body));
          return { stdout: 'ok', exitCode: 0 };
        });

        initEditorToolbar(mockEditorManager, {
          get activeFilePath() {
            return currentPath;
          },
        });

        runBtn.click();
        await new Promise((r) => setTimeout(r, 20));
        expect(sentPayloads[0].extension).toBe('ts');

        currentPath = '/ws/src/file.x-!';
        runBtn.click();
        await new Promise((r) => setTimeout(r, 20));
        expect(sentPayloads[1].extension).toBeUndefined();
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
        global.localStorage = prevStorage;
      }
    });

    test('editor.dispose disposes completion providers and editor-diff cleans originalModel and preserves extension', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevMonaco = global.monaco;
      const prevResizeObserver = global.ResizeObserver;
      const { doc, win, makeNode } = createDomEnv();
      global.document = doc;
      global.window = win;
      global.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };

      const providerDisposables = [];
      const createdUris = [];
      const originalModelMock = { dispose: jest.fn() };
      let modelCallCount = 0;

      global.monaco = {
        KeyMod: { CtrlCmd: 2048, Shift: 1024 },
        KeyCode: { KeyS: 49, KeyI: 39 },
        Uri: {
          file: (p) => ({ path: p, toString: () => `file://${p}` }),
          from: ({ scheme, path: p }) => ({ path: p, toString: () => `${scheme}://${p}` }),
        },
        editor: {
          defineTheme: jest.fn(),
          setTheme: jest.fn(),
          create: jest.fn(() => ({ addCommand: jest.fn(), dispose: jest.fn(), onDidChangeModel: jest.fn() })),
          getModels: () => [],
          createModel: jest.fn((_val, _lang, uri) => {
            createdUris.push(uri.toString());
            modelCallCount += 1;
            if (modelCallCount === 1) return originalModelMock;
            throw new Error('mock second model failure');
          }),
          createDiffEditor: jest.fn(() => ({
            setModel: jest.fn(),
            updateOptions: jest.fn(),
            layout: jest.fn(),
            dispose: jest.fn(),
          })),
        },
        languages: {
          registerInlineCompletionsProvider: jest.fn(() => {
            const d = { dispose: jest.fn() };
            providerDisposables.push(d);
            return d;
          }),
        },
      };

      try {
        installPhase4ModuleMocks();
        const { createEditorManager, createEditorState } = await import('../public/js/editor.js');
        const mgr = createEditorManager(createEditorState());
        mgr.init(makeNode('div', 'editor'));
        expect(providerDisposables.length).toBeGreaterThan(0);

        mgr.dispose();
        for (const d of providerDisposables) {
          expect(d.dispose).toHaveBeenCalledTimes(1);
        }

        const { createDiffDialog } = await import('../public/js/editor-diff.js');
        doc.body.appendChild(makeNode('div', 'diffModal'));
        doc.body.appendChild(makeNode('div', 'diffEditorContainer'));
        doc.body.appendChild(makeNode('span', 'diffFilePath'));
        doc.body.appendChild(makeNode('input', 'diffInlineToggle'));
        doc.body.appendChild(makeNode('button', 'diffApply'));
        doc.body.appendChild(makeNode('button', 'diffCancel'));

        const diffMgr = createDiffDialog({
          getThemeName: () => 'vs-dark',
          toast: { error: jest.fn() },
          t: (k) => k,
        });
        const accepted = await diffMgr.showDiffDialog('src/example.ts', 'const a = 1;', 'const a = 2;');
        expect(accepted).toBe(false);
        expect(createdUris[0]).toMatch(/\/original\.ts$/);
        expect(createdUris[1]).toMatch(/\/modified\.ts$/);
        expect(originalModelMock.dispose).toHaveBeenCalledTimes(1);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.monaco = prevMonaco;
        if (prevResizeObserver === undefined) delete global.ResizeObserver;
        else global.ResizeObserver = prevResizeObserver;
      }
    });

    test('explorer _applyFilter reveals collapsed parent folder row alongside .is-filter-revealed children', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const { doc, win, makeNode } = createDomEnv();
      global.document = doc;
      global.window = win;

      try {
        installPhase4ModuleMocks();
        const { createExplorerManager } = await import('../public/js/explorer.js');
        const searchInput = makeNode('input', 'fileSearchInput');
        const clearBtn = makeNode('button', 'fileSearchClear');
        doc.body.appendChild(searchInput);
        doc.body.appendChild(clearBtn);

        const fileTree = makeNode('div', 'fileTree');
        const folderRow = makeNode('div');
        folderRow.classList.add('tree-node', 'folder');
        folderRow.dataset.name = 'nested';
        const childrenBox = makeNode('div');
        childrenBox.classList.add('tree-children');
        const fileRow = makeNode('div');
        fileRow.classList.add('tree-node', 'file');
        fileRow.dataset.name = 'target-match.ts';
        fileRow.dataset.path = '/ws/nested/target-match.ts';

        fileTree.appendChild(folderRow);
        fileTree.appendChild(childrenBox);
        childrenBox.appendChild(fileRow);

        createExplorerManager({ fileTree, explorerPath: makeNode('input', 'explorerPath') }, () => {});

        jest.useFakeTimers();
        try {
          searchInput.value = 'target-match';
          searchInput.dispatchEvent({ type: 'input' });
          jest.advanceTimersByTime(250);
        } finally {
          jest.useRealTimers();
        }

        expect(fileRow.style.display).toBe('');
        expect(childrenBox.classList.contains('is-filter-revealed')).toBe(true);
        expect(folderRow.style.display).toBe('');
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
      }
    });

    test('inline-chat slices >100k buffers, aborts cleanly after confirm if closed, and resets widget state synchronously', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevMonaco = global.monaco;
      const { doc, win } = createDomEnv();
      global.document = doc;
      global.window = win;
      global.monaco = {
        Range: class {
          constructor(sl, sc, el, ec) {
            this.startLineNumber = sl;
            this.startColumn = sc;
            this.endLineNumber = el;
            this.endColumn = ec;
          }
        },
        editor: { ContentWidgetPositionPreference: { BELOW: 1, ABOVE: 2 } },
      };

      try {
        installPhase4ModuleMocks();
        const { createInlineChatManager } = await import('../public/js/inline-chat.js');

        const longBuffer = Array.from(
          { length: 2500 },
          (_, i) => `const line_${i} = "${'x'.repeat(50)}";`,
        ).join('\n');
        expect(longBuffer.length).toBeGreaterThan(100000);

        const model = {
          getLanguageId: () => 'javascript',
          getValue: () => longBuffer,
          getLineCount: () => 2500,
          isDisposed: () => false,
        };
        const instance = {
          getModel: () => model,
          getValue: () => longBuffer,
          getPosition: () => ({ lineNumber: 1250, column: 5 }),
          addContentWidget: jest.fn(),
          removeContentWidget: jest.fn(),
          focus: jest.fn(),
          pushUndoStop: jest.fn(),
          executeEdits: jest.fn(),
        };
        const editorState = { activeFilePath: '/repo/big.js' };
        const manager = createInlineChatManager(
          editorState,
          { instance },
          { codeModel: { value: 'gpt-4o-mini' } },
        );
        const widgetNode = editorState.inlineChatDom;
        const input = widgetNode.querySelector('#inlineChatPrompt');

        const requestPayloads = [];
        let resolveConfirm;
        activeConfirmImpl = jest.fn(
          () =>
            new Promise((resolve) => {
              resolveConfirm = resolve;
            }),
        );
        activeApiImpl = jest.fn(async (_url, opts) => {
          requestPayloads.push(JSON.parse(opts.body));
          return { code: 'const patched = true;' };
        });

        manager.toggleInlineChat();
        input.value = 'add helper';
        const submitPromise = manager.submitInlineChat();
        await new Promise((r) => setTimeout(r, 25));

        expect(requestPayloads).toHaveLength(1);
        expect(requestPayloads[0].code.length).toBeLessThanOrEqual(100000);
        expect(requestPayloads[0].line).toBeGreaterThan(1);
        expect(requestPayloads[0].line).toBeLessThan(2500);

        // Close while toast.confirm is still awaiting user input
        manager.closeInlineChat();
        expect(input.disabled).toBe(false);

        resolveConfirm(true);
        await submitPromise;
        expect(instance.executeEdits).not.toHaveBeenCalled();
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
        global.monaco = prevMonaco;
      }
    });

    test('image manager gates generateImage during reference upload, drops stale upload on provider change, and closes lightbox on Escape', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevStorage = global.localStorage;
      const { doc, win, makeNode, docListeners } = createDomEnv();
      let provider = '1min';
      global.document = doc;
      global.window = win;
      global.localStorage = {
        getItem: (k) => (k === 'monaco_client_active_provider' ? provider : null),
        setItem: () => {},
        removeItem: () => {},
      };

      try {
        installPhase4ModuleMocks();
        const uploadRequests = [];
        activeApiImpl = jest.fn((url, opts) => {
          if (String(url).includes('/api/assets/upload')) {
            let resolveFn;
            const promise = new Promise((resolve) => {
              resolveFn = resolve;
            });
            uploadRequests.push({
              url: String(url),
              signal: opts?.signal,
              resolve: resolveFn,
            });
            return promise;
          }
          return Promise.resolve({
            capabilities: { referenceImages: { supported: true, max: 3 } },
            params: [],
            sizes: [],
          });
        });

        const { createImageManager } = await import('../public/js/image.js');

        const refInput = makeNode('input', 'referenceImageInput');
        const refList = makeNode('div', 'referenceImageList');
        const refSection = makeNode('div', 'referenceImagesSection');
        const assetInput = makeNode('input', 'assetInput');
        const uploadAssetBtn = makeNode('button', 'uploadAsset');
        const modal = makeNode('div', 'mediaLightboxModal');
        modal.classList.add('u-hidden');
        const imgEl = makeNode('img', 'mediaLightboxImage');
        const vidEl = makeNode('video', 'mediaLightboxVideo');
        doc.body.appendChild(refInput);
        doc.body.appendChild(refList);
        doc.body.appendChild(refSection);
        doc.body.appendChild(assetInput);
        doc.body.appendChild(uploadAssetBtn);
        doc.body.appendChild(modal);
        doc.body.appendChild(imgEl);
        doc.body.appendChild(vidEl);

        const generateImageBtn = makeNode('button', 'generateImage');
        const imageGallery = makeNode('div', 'imageGallery');
        const editorImageUrl = makeNode('input', 'editorImageUrl');
        const mgr = createImageManager({
          imageGallery,
          editorImageUrl,
          imagePrompt: makeNode('textarea', 'imagePrompt'),
          imageModel: makeNode('input', 'imageModel'),
          imageModelLabel: makeNode('span', 'imageModelLabel'),
          generateImage: generateImageBtn,
          uploadAsset: uploadAssetBtn,
          clearImageBtn: makeNode('button', 'clearImageBtn'),
          assetResult: makeNode('pre', 'assetResult'),
        });

        // Open lightbox by rendering a result card and clicking it, then press Escape
        mgr.renderImages({ images: ['https://asset.1min.ai/pic.png'] });
        const renderedImg = imageGallery.querySelector('img');
        expect(renderedImg).toBeTruthy();
        renderedImg.onclick();
        expect(modal.classList.contains('u-hidden')).toBe(false);
        expect((docListeners.get('keydown') || []).length).toBeGreaterThan(0);

        doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
        expect(modal.classList.contains('u-hidden')).toBe(true);
        expect((docListeners.get('keydown') || []).length).toBe(0);

        // Start reference upload, switch provider mid-upload -> aborts upload immediately
        refInput.files = [{ name: 'ref.png', size: 100 }];
        refInput.dispatchEvent({ type: 'change' });
        expect(generateImageBtn.disabled).toBe(true);
        expect(uploadRequests).toHaveLength(1);
        expect(uploadRequests[0].signal?.aborted).toBe(false);

        provider = '1forall';
        win.dispatchEvent({ type: 'provider-changed' });
        expect(uploadRequests[0].signal?.aborted).toBe(true);
        expect(generateImageBtn.disabled).toBe(false);
        uploadRequests[0].resolve({ key: 'asset-stale-key' });
        await new Promise((r) => setTimeout(r, 25));

        expect(generateImageBtn.disabled).toBe(false);
        expect(refList.children).toHaveLength(0);

        // Start performAssetUpload, switch provider mid-upload, then immediately start a new upload
        const firstUploadPromise = mgr.performAssetUpload({ name: 'first.png', size: 100 });
        expect(uploadRequests).toHaveLength(2);
        expect(uploadRequests[1].signal?.aborted).toBe(false);
        expect(uploadAssetBtn.disabled).toBe(true);
        expect(generateImageBtn.disabled).toBe(true);

        provider = '1min';
        win.dispatchEvent({ type: 'provider-changed' });
        expect(uploadRequests[1].signal?.aborted).toBe(true);
        expect(uploadAssetBtn.disabled).toBe(false);
        expect(generateImageBtn.disabled).toBe(false);

        // A new upload on the switched provider starts right away without being blocked or clobbered
        const secondUploadPromise = mgr.performAssetUpload({ name: 'second.png', size: 100 });
        expect(uploadRequests).toHaveLength(3);
        expect(uploadRequests[2].url).toContain('provider=1min');
        expect(uploadAssetBtn.disabled).toBe(true);

        // Stale first upload resolves later; must not clobber the second upload's UI state
        uploadRequests[1].resolve({ key: 'stale-editor-key' });
        await firstUploadPromise;
        expect(uploadAssetBtn.disabled).toBe(true);
        expect(editorImageUrl.value).toBe('');

        uploadRequests[2].resolve({ key: 'fresh-editor-key' });
        await secondUploadPromise;
        expect(uploadAssetBtn.disabled).toBe(false);
        expect(generateImageBtn.disabled).toBe(false);
        expect(editorImageUrl.value).toContain('fresh-editor-key');
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
        global.localStorage = prevStorage;
      }
    });

    test('model-picker loadModels drops stale out-of-order responses', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const { doc, win } = createDomEnv();
      global.document = doc;
      global.window = win;

      try {
        installPhase4ModuleMocks();
        let resolveFirst;
        let callNum = 0;
        activeApiImpl = jest.fn(() => {
          callNum += 1;
          if (callNum === 1) {
            return new Promise((resolve) => {
              resolveFirst = () => resolve({ chatModels: [{ id: 'stale-model', label: 'Stale' }] });
            });
          }
          return Promise.resolve({ chatModels: [{ id: 'fresh-model', label: 'Fresh' }] });
        });

        const { loadModels, getAllChatModels } = await import('../public/js/model-picker.js');

        const firstPromise = loadModels();
        const secondPromise = loadModels();
        await secondPromise;
        expect(getAllChatModels().map((m) => m.id)).toEqual(['fresh-model']);

        resolveFirst();
        await firstPromise;
        expect(getAllChatModels().map((m) => m.id)).toEqual(['fresh-model']);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
      }
    });

    test('chat startNewChat during in-flight stream isolates history and DOM from stale completion', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevStorage = global.localStorage;
      const { doc, win, makeNode } = createDomEnv();
      const storageMap = new Map();
      global.document = doc;
      global.window = win;
      global.localStorage = {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
      };

      try {
        installPhase4ModuleMocks();
        let resolveFetch;
        activeApiImpl = jest.fn(
          (_url, opts) =>
            new Promise((resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
              resolveFetch = resolve;
            }),
        );

        const { createChatManager, createChatState } = await import('../public/js/chat.js');

        const chatPrompt = makeNode('textarea', 'chatPrompt');
        const chatLog = makeNode('div', 'chatLog');
        const sendChatBtn = makeNode('button', 'sendChatBtn');
        const abortChatBtn = makeNode('button', 'abortChatBtn');
        const dom = {
          chatPrompt,
          chatLog,
          sendChatBtn,
          abortChatBtn,
          attachmentPreviews: makeNode('div', 'attachmentPreviews'),
          chatAttachments: makeNode('div', 'chatAttachments'),
          chatModel: { value: 'gpt-4o-mini' },
          conversationId: { value: '' },
          conversationTitle: { value: 'My AI Conversation' },
          webSearch: { checked: false },
        };
        const state = { chat: createChatState() };
        const manager = createChatManager(dom, state);

        chatPrompt.value = 'Question from Session A';
        const firstSend = manager.sendChat(() => {});
        await new Promise((r) => setTimeout(r, 10));

        // User starts a brand new session while Session A is streaming
        manager.startNewChat();
        expect(chatLog.children).toHaveLength(0);
        expect(state.chat.history).toEqual([]);

        // Resolve fetch late just in case, then await firstSend
        resolveFetch?.(
          new Response('data: {"result":"Late Session A reply"}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
        await firstSend;

        expect(state.chat.history).toEqual([]);
        expect(chatLog.children).toHaveLength(0);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
        global.localStorage = prevStorage;
      }
    });

    test('agent-core does not cache failed tokenize fallback, honors empty apply_diff preview, and propagates AbortError', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const { doc, win, makeNode } = createDomEnv();
      global.document = doc;
      global.window = win;

      try {
        installPhase4ModuleMocks();
        const { createAgentRuntime } = await import('../public/js/agent-core.js');

        const shownDiffs = [];
        doc.addEventListener('editor:show-diff', (e) => {
          shownDiffs.push(e.detail.newContent);
          e.detail.resolve(false);
        });

        let tokenizeCalls = 0;
        let chatTurn = 0;
        const apiMock = jest.fn(async (url, opts = {}) => {
          if (url === '/api/agent/sessions') return { session: { id: 'sess-p4' } };
          if (url === '/api/agent/config') return { maxLoops: 4 };
          if (url.endsWith('/project-info')) return { project: null };
          if (url.startsWith('/api/fs/list')) return { dir: '/ws', items: [] };
          if (url.includes('/find-files')) return { files: [] };
          if (url === '/api/agent/tokenize') {
            tokenizeCalls += 1;
            if (tokenizeCalls === 1) throw new Error('temporary tokenize outage');
            return { counts: [10, 10, 10], total: 30 };
          }
          if (String(url).includes('/files?path=')) {
            return { content: 'old content' };
          }
          if (url.endsWith('/diff') && JSON.parse(opts.body).dryRun) {
            return { newContent: '' };
          }
          if (url === '/api/agent/chat') {
            chatTurn += 1;
            if (chatTurn === 1) {
              return {
                text: '<call_tool name="apply_diff"><parameter name="path">empty.js</parameter><parameter name="diff">d</parameter></call_tool>',
              };
            }
            if (chatTurn === 2) {
              return {
                text: '<call_tool name="apply_diff"><parameter name="path">empty2.js</parameter><parameter name="diff">d</parameter></call_tool>',
              };
            }
            return { text: '<finish>done</finish>' };
          }
          return {};
        });

        const runtime = createAgentRuntime({
          dom: {
            explorerPath: { value: '/ws' },
            codeModel: { value: 'gpt-4o-mini' },
            startAgentBtn: makeNode('button'),
            sendAgentFeedbackBtn: makeNode('button'),
            stopAgentBtn: makeNode('button'),
            resetAgentBtn: makeNode('button'),
            agentInstruction: makeNode('textarea'),
            agentStatus: makeNode('span'),
          },
          state: { agent: { active: true, sessionId: null, history: [], abortController: null }, editor: {} },
          api: apiMock,
          t: (k) => k,
          parseXMLTags: (txt) => {
            if (txt.includes('apply_diff')) {
              return { toolCall: { name: 'apply_diff', params: { path: 'empty.js', diff: 'd' } } };
            }
            return { finish: 'done' };
          },
          setAgentStatus: () => {},
          addAgentTimelineStep: () => {},
          addAgentApprovalStep: () => {},
        });

        await runtime.runAgentLoop('empty the file');
        expect(shownDiffs).toEqual(['', '']);
        expect(tokenizeCalls).toBeGreaterThanOrEqual(2);

        // AbortError during tokenize must stop the loop instead of caching fallback estimates
        const abortState = {
          agent: { active: true, sessionId: null, history: [], abortController: null },
          editor: {},
        };
        let abortTokenizeCalls = 0;
        const abortRuntime = createAgentRuntime({
          dom: {
            explorerPath: { value: '/ws' },
            codeModel: { value: 'gpt-4o-mini' },
            startAgentBtn: makeNode('button'),
            sendAgentFeedbackBtn: makeNode('button'),
            stopAgentBtn: makeNode('button'),
            resetAgentBtn: makeNode('button'),
            agentInstruction: makeNode('textarea'),
            agentStatus: makeNode('span'),
          },
          state: abortState,
          api: async (url) => {
            if (url === '/api/agent/sessions') return { session: { id: 'sess-abort' } };
            if (url === '/api/agent/config') return { maxLoops: 4 };
            if (url.endsWith('/project-info')) return { project: null };
            if (url.startsWith('/api/fs/list')) return { dir: '/ws', items: [] };
            if (url.includes('/find-files')) return { files: [] };
            if (url === '/api/agent/tokenize') {
              abortTokenizeCalls += 1;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              throw err;
            }
            if (url === '/api/agent/chat') {
              return { text: '<call_tool name="apply_diff"></call_tool>' };
            }
            return {};
          },
          t: (k) => k,
          parseXMLTags: () => ({
            toolCall: { name: 'read_file', params: { path: 'a.js' } },
          }),
          setAgentStatus: () => {},
          addAgentTimelineStep: () => {},
          addAgentApprovalStep: () => {},
        });
        await expect(abortRuntime.runAgentLoop('abort during tokenize')).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(abortTokenizeCalls).toBe(1);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
      }
    });

    test('CSS rules preserve approval left accent border and cover default light theme under reduced transparency/contrast', async () => {
      const [agentCss, baseCss] = await Promise.all([
        fsp.readFile(new URL('../public/css/agent.css', import.meta.url), 'utf8'),
        fsp.readFile(new URL('../public/css/base.css', import.meta.url), 'utf8'),
      ]);

      const approvalRule = agentCss.match(/\.agent-step\.approval\s+\.agent-step-card\s*\{[\s\S]*?\}/);
      expect(approvalRule).toBeTruthy();
      expect(approvalRule[0].indexOf('border-color: var(--warn-border);')).toBeLessThan(
        approvalRule[0].indexOf('border-left: 2px solid var(--warn);'),
      );

      expect(baseCss).toMatch(
        /@media\s*\(prefers-reduced-transparency:\s*reduce\)\s*\{[\s\S]*:root:not\(\[data-theme='dark'\]\),\s*:root\[data-theme='light'\]/,
      );
      expect(baseCss).toMatch(
        /@media\s*\(prefers-contrast:\s*more\)\s*\{[\s\S]*:root:not\(\[data-theme='dark'\]\),\s*:root\[data-theme='light'\]/,
      );
    });
  });
});
