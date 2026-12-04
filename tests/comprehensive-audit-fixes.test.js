/**
 * Comprehensive regression tests covering all verified findings from the
 * full-repository audit across utils, middlewares, services, providers,
 * routes, frontend UI, scripts, and Android native code.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import http from 'http';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { jest } from '@jest/globals';
import request from 'supertest';

const apiMock = jest.fn();
jest.unstable_mockModule('../public/js/api.js', () => ({
  api: apiMock,
  assetUrl: (v) => v,
  extractImages: () => [],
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

const { createApp } = await import('../server.js');
const { detectBinaryContent } = await import('../utils/mime-guard.js');
const { Logger } = await import('../utils/logger.js');
const { createHttpClient } = await import('../utils/http-client.js');
const { getAllowedRoots, clearAllowedRootsCache } = await import('../utils/fs-guard.js');
const { unwrapAssetProxyUrl, extractAssetKey } = await import('../utils/asset-utils.js');
const { SessionLock } = await import('../utils/async-lock.js');
const { checkCommandSafety, collectProcessOutput } = await import('../services/command-runner.js');
const { normalizeReferenceImages } = await import('../services/image-schema.js');
const { buildOneForAllAdditionalFields } = await import('../providers/one-for-all/images.js');
const { oneForAllProvider } = await import('../providers/one-for-all/index.js');
const { buildOneMinVideoPayload } = await import('../providers/one-min/video.js');
const { serverConfig } = await import('../config/server.js');

describe('Phase 1: Foundation utils and security middleware regressions', () => {
  test('detectBinaryContent does not misclassify UTF-8 source files containing "ftyp" at offset 4', () => {
    expect(detectBinaryContent(Buffer.from('let ftype = "mp4";\nconsole.log(ftype);\n', 'utf8'))).toBe(false);
    expect(detectBinaryContent(Buffer.from('def ftype():\n    return 1\n', 'utf8'))).toBe(false);
    expect(detectBinaryContent(Buffer.from('var ftype = 0;\n', 'utf8'))).toBe(false);

    // Real ISO BMFF MP4 header: 24-byte ftyp box (0x00000018) + 'ftyp' + 'isom'
    const realMp4 = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    ]);
    expect(detectBinaryContent(realMp4)).toBe(true);
  });

  test('Logger._formatMessage preserves Error and Date meta and escapes bare carriage returns', () => {
    const tmpLogger = new Logger({ level: 'debug', logToFile: false });

    const errLine = tmpLogger._formatMessage('error', 'Failure\rspoofed', new Error('boom\rline'));
    expect(errLine).not.toContain('\r');
    expect(errLine).toContain('Failure\\nspoofed');
    expect(errLine).toContain('"name":"Error"');
    expect(errLine).toContain('"message":"boom\\rline"');

    const date = new Date('2026-01-02T03:04:05.000Z');
    const dateLine = tmpLogger._formatMessage('info', 'Time', date);
    expect(dateLine).toContain('2026-01-02T03:04:05.000Z');
  });

  test('http-client retries when outer error has non-retryable string code but cause has retryable code', async () => {
    const origFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = jest.fn(async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error('wrapped socket error');
        err.code = 'WRAPPER_ERROR';
        err.cause = { code: 'ECONNRESET' };
        throw err;
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => '{"ok":true}',
      };
    });

    const prevAttempts = serverConfig.apiRetryAttempts;
    const prevDelay = serverConfig.apiRetryDelay;
    serverConfig.apiRetryAttempts = 1;
    serverConfig.apiRetryDelay = 0;

    try {
      const client = createHttpClient({
        providerLabel: 'TestProvider',
        getBaseUrl: () => 'https://example.invalid',
        getAuthHeaders: () => ({}),
      });
      const data = await client('/test', { method: 'GET' });
      expect(data).toEqual({ ok: true });
      expect(attempts).toBe(2);
    } finally {
      serverConfig.apiRetryAttempts = prevAttempts;
      serverConfig.apiRetryDelay = prevDelay;
      globalThis.fetch = origFetch;
    }
  });

  test('getAllowedRoots returns a defensive copy so caller mutations do not poison the cache', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevRoots = process.env.ALLOWED_ROOTS;
    process.env.NODE_ENV = 'production';
    process.env.ALLOWED_ROOTS = '';
    clearAllowedRootsCache();
    try {
      const first = getAllowedRoots();
      const snapshot = [...first];
      first.push('/attacker/root');
      const second = getAllowedRoots();
      expect(second).toEqual(snapshot);
      expect(second).not.toContain('/attacker/root');
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
      else process.env.ALLOWED_ROOTS = prevRoots;
      clearAllowedRootsCache();
    }
  });

  test('unwrapAssetProxyUrl and extractAssetKey only unwrap exact /api/assets/proxy pathname', () => {
    const fakeProxy = '/api/assets/proxy-v2?url=https%3A%2F%2Fexample.com%2Fa.png&key=assets%2Fk.png';
    expect(unwrapAssetProxyUrl(fakeProxy)).toBe(fakeProxy);
    expect(extractAssetKey(fakeProxy)).toBe(fakeProxy.replace(/^\//, ''));
    expect(extractAssetKey(fakeProxy)).not.toBe('assets/k.png');

    const realProxy = '/api/assets/proxy?key=assets%2Fimg.png';
    expect(extractAssetKey(realProxy)).toBe('assets/img.png');
  });

  test('SessionLock.isLocked accurately reflects lock ownership', async () => {
    const lock = new SessionLock();
    expect(lock.isLocked('k1')).toBe(false);
    await lock.acquire('k1', async () => {
      expect(lock.isLocked('k1')).toBe(true);
    });
    expect(lock.isLocked('k1')).toBe(false);
  });

  test('CSP media-src permits self, data:, and blob: to match frontend assetUrl()', async () => {
    const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
    const res = await request(app).get('/').set('host', '127.0.0.1');
    expect(res.status).toBe(200);
    const csp = res.headers['content-security-policy'] || '';
    const mediaSrc = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('media-src'));
    expect(mediaSrc).toBe("media-src 'self' data: blob:");
  });
});

describe('Phase 2: Services and provider adapters regressions', () => {
  test('checkCommandSafety blocks git clone -u, bisect run, submodule foreach, and filter-branch while keeping safe -u', () => {
    expect(checkCommandSafety('git clone -u evil https://example.com/repo.git').safe).toBe(false);
    expect(checkCommandSafety('git clone -qu evil https://example.com/repo.git').safe).toBe(false);
    expect(checkCommandSafety('git bisect run ./pwn.sh').safe).toBe(false);
    expect(checkCommandSafety('git submodule foreach "echo pwn"').safe).toBe(false);
    expect(checkCommandSafety('git filter-branch --all').safe).toBe(false);

    expect(checkCommandSafety('git status -u').safe).toBe(true);
    expect(checkCommandSafety('git add -u').safe).toBe(true);
    expect(checkCommandSafety('git push -u origin main').safe).toBe(true);
    expect(checkCommandSafety('git fetch -u').safe).toBe(true);
    expect(checkCommandSafety('git bisect good').safe).toBe(true);
    expect(checkCommandSafety('git submodule status').safe).toBe(true);
  });

  test('collectProcessOutput keeps aborted=false when signal aborts after timeout kill, and defaults null exitCode to 1', async () => {
    jest.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: undefined,
        exitCode: null,
        kill: jest.fn(),
      });
      const controller = new AbortController();
      const promise = collectProcessOutput(child, {
        timeoutMs: 100,
        signal: controller.signal,
      });

      jest.advanceTimersByTime(110);
      controller.abort();
      child.emit('close', null);

      const res = await promise;
      expect(res.timedOut).toBe(true);
      expect(res.aborted).toBe(false);
      expect(res.exitCode).toBe(124);
    } finally {
      jest.useRealTimers();
    }

    const killedChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      exitCode: null,
      kill: jest.fn(),
    });
    const killedPromise = collectProcessOutput(killedChild, { timeoutMs: 5000 });
    killedChild.emit('close', null);
    const killedRes = await killedPromise;
    expect(killedRes.exitCode).toBe(1);
  });

  test('normalizeReferenceImages splits data: URI followed by https:// or proxy URL on the same line', () => {
    const input = 'data:image/png;base64,AAA, https://example.com/b.png, /api/assets/proxy?key=k1';
    expect(normalizeReferenceImages(input)).toEqual([
      'data:image/png;base64,AAA',
      'https://example.com/b.png',
      '/api/assets/proxy?key=k1',
    ]);
  });

  test('resolveOneForAllExtraImageFields enforces max array bound before uploading', async () => {
    const origFetch = globalThis.fetch;
    const fetchSpy = jest.fn();
    globalThis.fetch = fetchSpy;
    try {
      const entry = {
        meta: {
          sizes: [{ code: '1:1', default: true, enabled: true }],
          additionalFields: [
            { code: 'extra_refs', type: 'ARRAY', itemsType: 'IMAGE', required: false, enabled: true },
          ],
        },
      };
      const tooMany = Array.from({ length: 33 }, (_, i) => `https://example.com/${i}.png`);
      await expect(
        oneForAllProvider.generateImage({
          prompt: 'test',
          model: 'test-model',
          entry,
          extra: { extra_refs: tooMany },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_IMAGE_PARAMS' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('buildOneForAllAdditionalFields preserves n when num_outputs is empty string', () => {
    const entry = {
      meta: {
        additionalFields: [
          { code: 'num_outputs', type: 'INTEGER', min: 1, max: 4, required: false, enabled: true },
        ],
      },
    };
    const fields = buildOneForAllAdditionalFields(entry, 'flux', { num_outputs: '', n: 2 });
    expect(fields.num_outputs).toBe(2);
  });

  test('buildOneMinVideoPayload fallback branch sanitizes non-positive or non-finite duration', () => {
    expect(
      buildOneMinVideoPayload({ prompt: 'a', model: 'luma-ray', duration: -5 }).promptObject.duration,
    ).toBe(5);
    expect(
      buildOneMinVideoPayload({ prompt: 'a', model: 'luma-ray', duration: Infinity }).promptObject.duration,
    ).toBe(5);
    expect(
      buildOneMinVideoPayload({ prompt: 'a', model: 'luma-ray', duration: 8 }).promptObject.duration,
    ).toBe(8);
  });
});

describe('Phase 3: Backend routes regressions', () => {
  let app;

  beforeEach(() => {
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  test('POST /api/images/generate and /text-editor return standard validation error shape', async () => {
    const genRes = await request(app).post('/api/images/generate').send({});
    expect(genRes.status).toBe(400);
    expect(genRes.body).toEqual({
      error: expect.any(String),
      code: 'INVALID_REQUEST',
      details: null,
    });

    const editRes = await request(app).post('/api/images/text-editor').send({});
    expect(editRes.status).toBe(400);
    expect(editRes.body).toEqual({
      error: expect.any(String),
      code: 'INVALID_REQUEST',
      details: null,
    });
  });

  test('POST /api/fs/rename rejects moving a directory into a "..child" descendant', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-rename-dotdot-'));
    const prevRoots = process.env.ALLOWED_ROOTS;
    process.env.ALLOWED_ROOTS = tmpDir;
    clearAllowedRootsCache();

    try {
      const parentDir = path.join(tmpDir, 'parent');
      await fs.mkdir(parentDir);
      const res = await request(app)
        .post('/api/fs/rename')
        .send({ oldPath: parentDir, newPath: path.join(parentDir, '..child') });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/into itself/i);
    } finally {
      if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
      else process.env.ALLOWED_ROOTS = prevRoots;
      clearAllowedRootsCache();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('POST /api/code/run reports non-zero exitCode when process terminates via signal', async () => {
    const prevEnable = serverConfig.enableCodeRun;
    serverConfig.enableCodeRun = true;
    try {
      const res = await request(app)
        .post('/api/code/run')
        .send({ language: 'javascript', code: "process.kill(process.pid, 'SIGKILL');" });
      expect(res.status).toBe(200);
      expect(res.body.exitCode).not.toBe(0);
    } finally {
      serverConfig.enableCodeRun = prevEnable;
    }
  });

  test('POST /api/agent/sessions evicts multiple idle sessions when exceeding lowered agentMaxSessions', async () => {
    const prevMax = serverConfig.agentMaxSessions;
    try {
      const createdIds = [];
      for (let i = 0; i < 3; i++) {
        const r = await request(app).post('/api/agent/sessions').send({ cwd: process.cwd() });
        expect(r.status).toBe(200);
        createdIds.push(r.body.session.id);
      }

      serverConfig.agentMaxSessions = 2;
      const newRes = await request(app).post('/api/agent/sessions').send({ cwd: process.cwd() });
      expect(newRes.status).toBe(200);

      const listRes = await request(app).get('/api/agent/sessions');
      expect(listRes.status).toBe(200);
      expect(listRes.body.sessions.length).toBeLessThanOrEqual(2);
    } finally {
      serverConfig.agentMaxSessions = prevMax;
      await request(app).delete('/api/agent/sessions/all');
    }
  });

  test('POST /api/agent/sessions/:id/commands and /approve handle premature client abort cleanly', async () => {
    const prevEnable = serverConfig.enableCommandExecution;
    const prevAuto = serverConfig.agentAutoApprove;
    serverConfig.enableCommandExecution = true;
    serverConfig.agentAutoApprove = false;

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (server.address()).port;

    try {
      const sessRes = await request(app).post('/api/agent/sessions').send({ cwd: process.cwd() });
      const sid = sessRes.body.session.id;

      // Queue an approval token
      const cmdRes = await request(app)
        .post(`/api/agent/sessions/${sid}/commands`)
        .send({ command: 'git status' });
      expect(cmdRes.status).toBe(200);
      expect(cmdRes.body.requiresApproval).toBe(true);
      const token = cmdRes.body.approvalToken;

      // Send approve and abort socket before request completes
      await new Promise((resolve) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: `/api/agent/sessions/${sid}/approve?stream=true`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Connection: 'close' },
        });
        req.on('error', () => resolve());
        req.write('{"approvalToken":');
        req.destroy();
        setTimeout(resolve, 40);
      });

      // Token must still be usable because client aborted before execution
      const { pendingCommands } = await import('../routes/agent.js');
      expect(pendingCommands.has(token)).toBe(true);
      pendingCommands.delete(token);
    } finally {
      serverConfig.enableCommandExecution = prevEnable;
      serverConfig.agentAutoApprove = prevAuto;
      await request(app).delete('/api/agent/sessions/all').set('Connection', 'close');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Phase 4: Frontend UI regressions', () => {
  test('public/index.html loads ./css/responsive.css after ./css/agent.css', async () => {
    const html = await fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8');
    const agentIdx = html.indexOf('./css/agent.css');
    const respIdx = html.indexOf('./css/responsive.css');
    expect(agentIdx).toBeGreaterThan(-1);
    expect(respIdx).toBeGreaterThan(agentIdx);
  });

  test('closeTab preserves in-flight async fallback tab loading when fallback model is not cached', async () => {
    const prevDoc = global.document;
    const prevMonaco = global.monaco;

    const makeEl = () => ({
      className: '',
      textContent: '',
      title: '',
      disabled: false,
      type: '',
      dataset: {},
      children: [],
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains: () => false,
      },
      setAttribute() {},
      getAttribute: () => null,
      appendChild(c) {
        this.children.push(c);
        return c;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      focus() {},
    });

    const modelB = {
      uri: { toString: () => 'file:///repo/b.js' },
      getAlternativeVersionId: () => 1,
      dispose: jest.fn(),
    };
    const modelA = {
      uri: { toString: () => 'file:///repo/a.js' },
      getAlternativeVersionId: () => 1,
      setValue: jest.fn(),
      dispose: jest.fn(),
    };
    const blankModel = {
      uri: { toString: () => 'inmemory:///__blank__' },
      setValue: jest.fn(),
      dispose: jest.fn(),
    };

    let currentModel = modelB;
    const modelsByUri = new Map([
      ['file:///repo/b.js', modelB],
      ['inmemory:///__blank__', blankModel],
    ]);

    global.document = {
      createElement: () => makeEl(),
      querySelectorAll: () => [],
      getElementById: () => makeEl(),
    };
    global.monaco = {
      Uri: {
        file: (p) => ({ path: p, toString: () => `file://${p}` }),
        from: ({ scheme, path: p }) => ({ path: p, toString: () => `${scheme}://${p}` }),
      },
      editor: {
        getModel: (uri) => modelsByUri.get(uri?.toString?.()) || null,
        createModel: (_content, _lang, uri) => {
          const created = uri?.toString?.() === 'file:///repo/a.js' ? modelA : blankModel;
          if (uri?.toString?.()) modelsByUri.set(uri.toString(), created);
          return created;
        },
        setModelLanguage() {},
      },
    };

    try {
      const { createEditorTabManager } = await import('../public/js/editor-tabs.js');

      let resolveRead;
      const readPromise = new Promise((r) => {
        resolveRead = r;
      });
      apiMock.mockReset();
      apiMock.mockImplementation(() => readPromise);

      const editorState = {
        openTabs: ['/repo/a.js', '/repo/b.js'],
        activeFilePath: '/repo/b.js',
        readOnlyFiles: {},
        originalVersions: {},
      };
      const dom = {
        editorTabs: makeEl(),
        currentFileName: makeEl(),
        saveFileBtn: makeEl(),
      };
      const editorManager = {
        instance: {
          getModel: () => currentModel,
          setModel: (m) => {
            currentModel = m;
          },
          updateOptions() {},
        },
        isDirty: () => false,
        saveFile: jest.fn(),
        getOrCreateModel: () => modelA,
        markClean() {},
        disposeUnusedModels() {},
        detectLanguageFromPath: () => 'javascript',
      };

      const mgr = createEditorTabManager(editorState, editorManager, dom);

      await mgr.closeTab('/repo/b.js');
      // Resolve async fallback load AFTER closeTabInternal detached modelB
      resolveRead({ content: 'const a = 1;', readOnly: false });
      await new Promise((r) => setTimeout(r, 20));

      expect(editorState.activeFilePath).toBe('/repo/a.js');
      expect(currentModel).toBe(modelA);
    } finally {
      global.document = prevDoc;
      global.monaco = prevMonaco;
    }
  });

  test('agent-core run_command does not enter awaiting_approval state for auto-approved SSE runs', async () => {
    const prevDoc = global.document;
    const prevStorage = global.localStorage;
    global.document = {
      createElement: () => ({}),
      querySelectorAll: () => [],
      getElementById: () => null,
    };
    global.localStorage = {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    };
    try {
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const statuses = [];
      const makeBtn = () => {
        const classes = new Set();
        return {
          disabled: false,
          textContent: '',
          className: '',
          classList: {
            add: (...names) => names.forEach((n) => classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            toggle: () => false,
            contains: (n) => classes.has(n),
          },
        };
      };
      const dom = {
        explorerPath: { value: '/workspace' },
        codeModel: { value: 'qwen3-coder-plus' },
        startAgentBtn: makeBtn(),
        sendAgentFeedbackBtn: makeBtn(),
        stopAgentBtn: makeBtn(),
        resetAgentBtn: makeBtn(),
        agentInstruction: { value: '' },
        agentStatus: makeBtn(),
      };
      const state = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      };

      const ssePayload = 'event: done\ndata: {"executed":true,"exitCode":0,"stdout":"ok","stderr":""}\n\n';
      const encoder = new TextEncoder();
      let readDone = false;
      let chatTurns = 0;

      const runtime = createAgentRuntime({
        dom,
        state,
        api: (url) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-auto-1' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 2, maxParseFailures: 1 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url.includes('/commands?stream=true')) {
            return Promise.resolve({
              ok: true,
              headers: new Map([['content-type', 'text/event-stream']]),
              body: {
                getReader: () => ({
                  read: async () => {
                    if (readDone) return { done: true, value: undefined };
                    readDone = true;
                    return { done: false, value: encoder.encode(ssePayload) };
                  },
                }),
              },
            });
          }
          if (url === '/api/agent/chat') {
            chatTurns++;
            if (chatTurns === 1) {
              return Promise.resolve({ text: '<run_command>git status</run_command>' });
            }
            return Promise.resolve({ text: '<finish>done</finish>' });
          }
          return Promise.resolve({});
        },
        t: (k) => k,
        parseXMLTags: (txt) => {
          if (txt.includes('<run_command>')) {
            return { toolCall: { name: 'run_command', params: { command: 'git status' } } };
          }
          if (txt.includes('<finish>')) return { finish: 'done' };
          return {};
        },
        setAgentStatus: (_text, cls) => {
          statuses.push(cls);
          dom.agentStatus.className = cls || '';
          dom.agentStatus.classList.remove('completed', 'error', 'executing', 'awaiting_approval', 'idle');
          if (cls) dom.agentStatus.classList.add(cls);
        },
        addAgentTimelineStep: () => 'step-1',
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('check git');
      expect(statuses).toContain('executing');
      expect(statuses).not.toContain('awaiting_approval');
      expect(statuses.at(-1)).toBe('completed');
    } finally {
      global.document = prevDoc;
      global.localStorage = prevStorage;
    }
  });
});

describe('Phase 5: Scripts and Android native regressions', () => {
  test('android-prepare stageNodeProject excludes public/.vs-old-* directories', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'android-prep-vsold-'));
    try {
      for (const dir of ['config', 'middlewares', 'providers', 'routes', 'services', 'utils', 'public']) {
        await fs.mkdir(path.join(tmpRoot, dir), { recursive: true });
      }
      await fs.writeFile(path.join(tmpRoot, 'server.js'), 'console.log(1);\n');
      await fs.writeFile(path.join(tmpRoot, 'package.json'), '{"name":"test","version":"1.0.0"}\n');
      await fs.writeFile(path.join(tmpRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
      await fs.writeFile(path.join(tmpRoot, 'public', 'index.html'), '<html></html>\n');
      await fs.mkdir(path.join(tmpRoot, 'public', '.vs-old-9999'), { recursive: true });
      await fs.writeFile(path.join(tmpRoot, 'public', '.vs-old-9999', 'secret.txt'), 'nope');

      const { stageNodeProject } = await import('../scripts/android-prepare.js');
      const staged = await stageNodeProject(tmpRoot, { installProdDeps: false });

      await expect(fs.access(path.join(staged, 'public', 'index.html'))).resolves.toBeUndefined();
      await expect(fs.access(path.join(staged, 'public', '.vs-old-9999'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test('copy-monaco preserves restored backup and Android MainActivity/native-lib hardenings are present', async () => {
    const copyMonacoSrc = await fs.readFile(new URL('../scripts/copy-monaco.js', import.meta.url), 'utf8');
    expect(copyMonacoSrc).toContain('let restoredBackup = false;');
    expect(copyMonacoSrc).toContain('if (movedExistingToBackup && !restoredBackup)');

    const mainActivitySrc = await fs.readFile(
      new URL('../android/app/src/main/java/com/topitech/oneminai/MainActivity.java', import.meta.url),
      'utf8',
    );
    const nativeLibSrc = await fs.readFile(
      new URL('../android/app/src/main/cpp/native-lib.cpp', import.meta.url),
      'utf8',
    );
    expect(mainActivitySrc).toContain('private static native int startNodeWithArguments');
    expect(mainActivitySrc).toContain('private static void startNodeRuntimeThread');
    expect(mainActivitySrc).toContain('new AtomicReference<>(null)');
    expect(mainActivitySrc).toContain('try (InputStream in = conn.getInputStream())');
    expect(mainActivitySrc).toContain('if (!hasPayload && streamUris.isEmpty())');
    expect(mainActivitySrc).toContain('healthWaitInFlight.compareAndSet(false, true)');
    expect(nativeLibSrc).toContain('jclass /* clazz */');
  });
});
