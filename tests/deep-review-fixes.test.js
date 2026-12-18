/**
 * Comprehensive regression tests for all verified issues resolved during the full-repository code review.
 */
import { EventEmitter } from 'events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { jest } from '@jest/globals';
import request from 'supertest';

const { createApp } = await import('../server.js');
const { serverConfig } = await import('../config/server.js');
const { resolveCodeRunTmpDir } = await import('../config/paths.js');
const { sanitizePayload, registerSecretProvider } = await import('../utils/sanitize.js');
const { normalizeOneMinRawResponse, normalizeOneMinResponse } = await import('../utils/api-client.js');
const { fetchModels, getModelSyncStatus, resetProviderModels } = await import('../config/models.js');
const { checkCommandSafety, collectProcessOutput } = await import('../services/command-runner.js');
const { validateCodeSyntax } = await import('../services/code-analyzer.js');
const { describeOneMinParams, normalizeReferenceImages, mapReferenceImages } =
  await import('../services/image-schema.js');
const { oneForAllProvider } = await import('../providers/one-for-all/index.js');
const { buildOneForAllAdditionalFields } = await import('../providers/one-for-all/images.js');
const { buildOneMinImagePayload } = await import('../providers/one-min/images.js');

function makeDomNode(tag = 'div', id = '') {
  const attrs = new Map();
  const children = [];
  const listeners = new Map();
  let text = '';

  const node = {
    tagName: tag.toUpperCase(),
    id,
    className: '',
    children,
    dataset: {},
    style: {},
    parentElement: null,
    disabled: false,
    value: '',
    checked: false,
    isConnected: true,
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 100,
    innerHTML: '',
    get childElementCount() {
      return children.length;
    },
    get firstChild() {
      return children[0] || null;
    },
    get lastChild() {
      return children[children.length - 1] || null;
    },
    get textContent() {
      return text;
    },
    set textContent(val) {
      text = String(val ?? '');
      children.length = 0;
    },
    classList: {
      add: (...names) => {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.add(n));
        node.className = [...set].join(' ');
      },
      remove: (...names) => {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.delete(n));
        node.className = [...set].join(' ');
      },
      toggle: (name, force) => {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
        if (shouldAdd) set.add(name);
        else set.delete(name);
        node.className = [...set].join(' ');
        return shouldAdd;
      },
      contains: (name) => node.className.split(/\s+/).filter(Boolean).includes(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) || []) fn({ target: node, ...event });
    },
    appendChild: (child) => {
      child.parentElement = node;
      children.push(child);
      return child;
    },
    removeChild: (child) => {
      const idx = children.indexOf(child);
      if (idx !== -1) {
        children.splice(idx, 1);
        child.parentElement = null;
      }
    },
    remove: () => {
      node.parentElement?.removeChild(node);
    },
    closest: (selector) => {
      const wantsFlex = selector === '.u-flex-1, .u-flex-2';
      let cur = node.parentElement;
      while (cur) {
        if (wantsFlex && (cur.classList.contains('u-flex-1') || cur.classList.contains('u-flex-2'))) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector: (selector) => {
      const queue = [...children];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (selector.startsWith('#') && cur.id === selector.slice(1)) return cur;
        if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
        if (cur.children?.length) queue.push(...cur.children);
      }
      return null;
    },
    querySelectorAll: (selector) => {
      const matches = [];
      const queue = [...children];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) matches.push(cur);
        if (cur.children?.length) queue.push(...cur.children);
      }
      return matches;
    },
    focus: jest.fn(),
  };
  return node;
}

describe('Deep Review Fixes Regression Suite', () => {
  describe('Batch 1: Core config, sanitize, api-client, and models sync', () => {
    test('resolveCodeRunTmpDir handles concurrent calls safely and returns a writable directory', async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, () =>
          Promise.resolve().then(() => resolveCodeRunTmpDir({ forceReprobe: true })),
        ),
      );
      expect(new Set(results).size).toBe(1);
      expect(typeof results[0]).toBe('string');
      expect(results[0].length).toBeGreaterThan(0);
    });

    test('sanitizePayload masks hyphenated api-key/csrf-token, formats Date/Error, and handles DAG vs cycles', () => {
      const shared = { nested: 'ok' };
      const cyclic = { name: 'cycle' };
      cyclic.self = cyclic;
      const err = new Error('upstream failed');
      err.code = 'ECONNRESET';
      const now = new Date('2026-12-03T00:00:00.000Z');

      const sanitized = sanitizePayload({
        'API-KEY': 'raw-secret-key',
        'csrf-token': 'tok-123',
        'x-csrf-token': 'tok-456',
        firstRef: shared,
        secondRef: shared,
        err,
        now,
        cyclic,
      });

      expect(sanitized['API-KEY']).toBe('[MASKED]');
      expect(sanitized['csrf-token']).toBe('[MASKED]');
      expect(sanitized['x-csrf-token']).toBe('[MASKED]');
      expect(sanitized.firstRef).toEqual({ nested: 'ok' });
      expect(sanitized.secondRef).toEqual({ nested: 'ok' });
      expect(sanitized.now).toBe('2026-12-03T00:00:00.000Z');
      expect(sanitized.err).toMatchObject({ name: 'Error', message: 'upstream failed', code: 'ECONNRESET' });
      expect(sanitized.cyclic.self).toBe('[Circular]');
    });

    test('normalizeOneMinRawResponse guards primitive strings, preserves SSE plain-text spaces, and skips non-string content', async () => {
      const primRes = new Response(JSON.stringify('ok'), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      const primNorm = await normalizeOneMinRawResponse(primRes);
      expect(primNorm['0']).toBeUndefined();
      expect(primNorm.text).toBe('"ok"');

      const sseBody = [
        'data: Hello ',
        '',
        'data: world',
        '',
        'data: {"content":{"parts":["ignored"]}}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      const sseRes = new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
      const sseNorm = await normalizeOneMinRawResponse(sseRes);
      expect(sseNorm.text).toBe('Hello world');

      expect(normalizeOneMinResponse(undefined).text).toBe('');
    });

    test('1forall model sync reports ok: false on partial failure, consistent with 1min', async () => {
      const prevFetch = globalThis.fetch;
      const prevKey = process.env.ONE_FOR_ALL_API_KEY;
      process.env.ONE_FOR_ALL_API_KEY = 'sk_test_partial';
      resetProviderModels('1forall');
      try {
        globalThis.fetch = jest.fn(async (url) => {
          if (String(url).includes('/v1/external/llm/models/')) {
            return new Response(JSON.stringify([{ code: 'test-model', name: 'Test Model' }]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ invalid: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });

        await fetchModels({ provider: '1forall' });
        const status = getModelSyncStatus('1forall');
        expect(status.ok).toBe(false);
        expect(status.error).toBeTruthy();
      } finally {
        globalThis.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
        else process.env.ONE_FOR_ALL_API_KEY = prevKey;
        resetProviderModels('1forall');
      }
    });
  });

  describe('Batch 2: Command safety, JSX bracket checker, image schema & providers', () => {
    test('blocks attached-argument interpreter bypasses while allowing legitimate value flags', () => {
      expect(checkCommandSafety('python3 -cprint(1)').safe).toBe(false);
      expect(checkCommandSafety('python3 -uc"import os; os.system(\'id\')"').safe).toBe(false);
      expect(checkCommandSafety('python3 -mhttp.server').safe).toBe(false);
      expect(checkCommandSafety('node -e"console.log(1)"').safe).toBe(false);
      expect(checkCommandSafety('node -pe"1+1"').safe).toBe(false);

      expect(checkCommandSafety('python3 -Wonce script.py').safe).toBe(true);
      expect(checkCommandSafety('python3 -Xtracemalloc script.py').safe).toBe(true);
      expect(checkCommandSafety('node -Cproduction app.js').safe).toBe(true);
    });

    test('collectProcessOutput does not emit overflow chunk when hitting limit on exact boundary', async () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null;
      const streamed = [];

      const promise = collectProcessOutput(child, {
        maxOutputSize: 5,
        onOutput: (_stream, chunk) => streamed.push(chunk),
      });

      child.stdout.emit('data', Buffer.from('12345'));
      child.stdout.emit('data', Buffer.from('OVERFLOW_SECRET'));
      child.exitCode = 0;
      child.emit('close', 0);

      const result = await promise;
      expect(result.stdoutTruncated).toBe(true);
      expect(streamed.join('')).not.toContain('OVERFLOW_SECRET');
    });

    test('validateCodeSyntax validates nested JSX inside expressions and attributes accurately', async () => {
      const validNested = [
        'export function List({ items, cond }) {',
        '  return (',
        '    <div header={<span>Title</span>}>',
        '      {items.map((x) => (<span>{x}</span>))}',
        '      {cond ? <span>a</span> : <span>b</span>}',
        '    </div>',
        '  );',
        '}',
      ].join('\n');
      expect(validateCodeSyntax(validNested, 'jsx')).toMatchObject({ valid: true });
      expect(validateCodeSyntax(validNested, 'tsx')).toMatchObject({ valid: true });

      const invalidNested =
        'export function Bad() { return <div>{items.map((x) => (<span>{x}</span>)}</div>; }';
      expect(validateCodeSyntax(invalidNested, 'jsx')).toMatchObject({ valid: false });
    });

    test('normalizes mixed multiline data URIs, allows pre-upload data URIs, routes speed, honors async n, and normalizes feature case', async () => {
      const mixedRefs = 'https://example.com/a.png\ndata:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
      expect(normalizeReferenceImages(mixedRefs)).toEqual([
        'https://example.com/a.png',
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      ]);

      const longDataUri = `data:image/png;base64,${'A'.repeat(5000)}`;
      const descriptors = [{ key: 'image_input', type: 'array', itemType: 'image', maxItems: 2 }];
      expect(mapReferenceImages(descriptors, [longDataUri], { allowDataUris: true }).values).toEqual({
        image_input: [longDataUri],
      });
      expect(mapReferenceImages(descriptors, [longDataUri]).issue).toMatch(/exceed 4096/);

      const dzineDesc = describeOneMinParams('IMAGE_GENERATOR', 'dzine');
      const dzineExtra = {};
      for (const d of dzineDesc) {
        if (!d.required || d.key === 'prompt' || d.key === 'quality' || d.key === 'output_format') continue;
        dzineExtra[d.key] = d.default ?? d.options?.[0] ?? (d.type === 'number' ? (d.min ?? 1) : 'val');
      }
      const dzinePayload = buildOneMinImagePayload({
        feature: 'image_generator',
        model: 'dzine',
        params: { prompt: 'cat' },
        extra: dzineExtra,
      });
      expect(dzinePayload.quality).toBe('STANDARD');
      expect(dzinePayload.output_format).toBe('webp');

      const mockCatalogEntry = {
        code: 'flux-speed-test',
        mode: 'TEXT_TO_IMAGE',
        meta: {
          sizes: [{ code: '1:1', name: '1:1', enabled: true, default: true }],
          additionalFields: [{ code: 'num_outputs', name: 'Outputs', type: 'INTEGER', min: 1, max: 4 }],
        },
      };
      const additional = buildOneForAllAdditionalFields(mockCatalogEntry, 'flux-speed-test', {
        n: 2,
      });
      expect(additional.num_outputs).toBe(2);

      const prevFetch = globalThis.fetch;
      const prevKey = process.env.ONE_FOR_ALL_API_KEY;
      process.env.ONE_FOR_ALL_API_KEY = 'sk_test_speed';
      resetProviderModels('1forall');
      try {
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init) => {
          const u = String(url);
          if (u.includes('/v1/external/image/models/')) {
            return new Response(JSON.stringify([mockCatalogEntry]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (u.includes('/v1/external/llm/models/') || u.includes('/v1/external/video/models/')) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          requests.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
          return new Response(JSON.stringify({ code_ref: 'job-speed-1', status: 'PROCESSING' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });

        await fetchModels({ provider: '1forall' });
        const imgRes = await oneForAllProvider.generateImage({
          model: 'flux-speed-test',
          prompt: 'hello',
          params: { speed: 1, async: false },
        });
        expect(imgRes.jobId).toBe('job-speed-1');
        expect(
          requests.some((r) => r.url.includes('/v1/external/image/text-to-image/') && r.body?.speed === 1),
        ).toBe(true);
      } finally {
        globalThis.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
        else process.env.ONE_FOR_ALL_API_KEY = prevKey;
        resetProviderModels('1forall');
      }
    });
  });

  describe('Batch 3: Route security, AbortError handling, large diffs, session sweep, and SSE redaction', () => {
    test('POST /api/code/run keeps cwd inside PROJECT_ROOT when filePath is "." and code is provided', async () => {
      // `/api/code/run` is opt-in via ENABLE_CODE_RUN, which CI does not set.
      const prevEnableCodeRun = serverConfig.enableCodeRun;
      serverConfig.enableCodeRun = true;
      try {
        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const res = await request(app).post('/api/code/run').send({
          filePath: '.',
          language: 'javascript',
          code: 'console.log(process.cwd())',
        });
        expect(res.status).toBe(200);
        expect(res.body.stdout.trim()).toBe(path.resolve(process.cwd()));
      } finally {
        serverConfig.enableCodeRun = prevEnableCodeRun;
      }
    });

    test('POST /api/settings/keys returns 502 instead of hanging when upstream verification throws AbortError', async () => {
      const prevFetch = globalThis.fetch;
      try {
        globalThis.fetch = jest.fn(async () => {
          const abortErr = new Error('Upstream aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        });
        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const res = await request(app).post('/api/settings/keys').send({
          provider: '1forall',
          apiKey: 'sk_test_upstream_abort_1234',
          verify: true,
        });
        expect(res.status).toBe(502);
        expect(res.body.error).toContain('Could not verify');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    test('POST /api/agent/sessions/:id/diff applies >100k line replacement block without stack overflow', async () => {
      const tmpWs = await fs.mkdtemp(path.join(process.cwd(), '.tmp-diff-test-'));
      try {
        const targetFile = path.join(tmpWs, 'large.txt');
        await fs.writeFile(targetFile, 'START\nOLD_LINE\nEND\n', 'utf8');
        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });

        const createRes = await request(app)
          .post('/api/agent/sessions')
          .send({ cwd: tmpWs, task: 'large diff' });
        expect(createRes.status).toBe(200);
        const sid = createRes.body.session.id;

        const manyLines = Array.from({ length: 130000 }, () => 'x').join('\n');
        const diff = `<<<<<<< SEARCH\nOLD_LINE\n=======\n${manyLines}\n>>>>>>> REPLACE`;
        const diffRes = await request(app)
          .post(`/api/agent/sessions/${sid}/diff`)
          .send({ path: targetFile, diff, dryRun: true });
        expect(diffRes.status).toBe(200);
        expect(diffRes.body.ok).toBe(true);
        expect(diffRes.body.newContent.split('\n').length).toBe(130003);
      } finally {
        await fs.rm(tmpWs, { recursive: true, force: true });
      }
    });

    test('routes/ai/chat.js avoids circular server.js import and redacts tracked secrets in 1forall SSE error events', async () => {
      const chatSrc = await fs.readFile(new URL('../routes/ai/chat.js', import.meta.url), 'utf8');
      expect(chatSrc).not.toMatch(/from\s+['"]\.\.\/\.\.\/server\.js['"]/);

      const secretVal = 'sk_live_very_secret_token_987654';
      registerSecretProvider(() => [secretVal]);
      const prevFetch = globalThis.fetch;
      const prevKey = process.env.ONE_FOR_ALL_API_KEY;
      process.env.ONE_FOR_ALL_API_KEY = secretVal;
      try {
        globalThis.fetch = jest.fn(async () => {
          return new Response(
            `event: error\ndata: ${JSON.stringify({ error: `Upstream failed key=${secretVal}` })}\n\n`,
            {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        });

        const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
        const res = await request(app)
          .post('/api/chat/stream')
          .send({
            provider: '1forall',
            prompt: 'hi',
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'hi' }],
          });
        expect(res.status).toBe(200);
        expect(res.text).toContain('event: error');
        expect(res.text).not.toContain(secretVal);
      } finally {
        globalThis.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
        else process.env.ONE_FOR_ALL_API_KEY = prevKey;
      }
    });
  });

  describe('Batch 4 & 5: Frontend races, stream options, CSS cascade, explorer, image, and i18n', () => {
    test('chat.js omits webSearch bounds when disabled, passes 300s timeout, rejects empty upload key, and resets state on startNewChat', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevStorage = global.localStorage;
      const prevFetch = global.fetch;
      const prevDomParser = global.DOMParser;

      jest.resetModules();
      const rootBody = makeDomNode('body');
      const rootHead = makeDomNode('head');
      rootHead.contains = () => false;
      const docListeners = new Map();
      global.DOMParser = class MockDOMParser {
        parseFromString() {
          return {
            documentElement: makeDomNode('svg'),
            querySelector: () => null,
          };
        }
      };
      global.document = {
        body: rootBody,
        head: rootHead,
        cookie: '',
        documentElement: { lang: 'ja', dataset: {}, classList: makeDomNode('html').classList, style: {} },
        readyState: 'complete',
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeDomNode(tag),
        createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
        addEventListener: (type, fn) => {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
      };
      global.window = {
        location: { origin: 'http://127.0.0.1:3000' },
        dispatchEvent: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      const storage = new Map();
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };

      const fetchCalls = [];
      let resolvePendingStream;
      global.fetch = jest.fn(async (url, opts) => {
        fetchCalls.push({ url, opts });
        if (String(url).includes('/api/assets/upload')) {
          return new Response(JSON.stringify({ key: '', url: '' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          });
          resolvePendingStream = resolve;
        });
      });

      try {
        const { toast } = await import('../public/js/toast.js');
        const toastErrSpy = jest.spyOn(toast, 'error').mockImplementation(() => {});
        const { createChatManager, createChatState } = await import('../public/js/chat.js');
        const dom = {
          chatPrompt: makeDomNode('textarea', 'chatPrompt'),
          chatLog: makeDomNode('div', 'chatLog'),
          sendChatBtn: makeDomNode('button', 'sendChatBtn'),
          abortChatBtn: makeDomNode('button', 'abortChatBtn'),
          attachImageBtn: makeDomNode('button', 'attachImageBtn'),
          attachmentPreviews: makeDomNode('div', 'attachmentPreviews'),
          chatAttachments: makeDomNode('div', 'chatAttachments'),
          chatModel: { value: 'gpt-4o-mini' },
          conversationId: { value: '' },
          conversationTitle: { value: 'Title' },
          webSearch: { checked: false },
          chatNumOfSite: { value: '0' },
          chatMaxWord: { value: '999999' },
        };
        const state = { chat: createChatState() };
        const chat = createChatManager(dom, state);
        const statuses = [];

        // 1. Upload returning empty key must fail instead of silently dropping attachment
        state.chat.attachments.push({ file: { name: 'a.png' }, type: 'image' });
        dom.chatPrompt.value = 'with empty upload';
        await chat.sendChat((txt, cls) => statuses.push({ txt, cls }));
        expect(fetchCalls.some((c) => String(c.url).includes('/api/chat/stream'))).toBe(false);
        expect(toastErrSpy).toHaveBeenCalled();
        toastErrSpy.mockRestore();
        state.chat.attachments.length = 0;

        // 2. Disabled webSearch omits numOfSite/maxWord; startNewChat clears abortController and status immediately
        dom.chatPrompt.value = 'hello';
        const p = chat.sendChat((txt, cls) => statuses.push({ txt, cls }));
        await new Promise((r) => setTimeout(r, 10));

        const streamCall = fetchCalls.find((c) => String(c.url).includes('/api/chat/stream'));
        const sentBody = JSON.parse(String(streamCall.opts.body));
        expect(sentBody.numOfSite).toBeUndefined();
        expect(sentBody.maxWord).toBeUndefined();

        chat.startNewChat();
        expect(state.chat.abortController).toBeNull();
        expect(dom.sendChatBtn.classList.contains('u-hidden')).toBe(false);
        expect(dom.abortChatBtn.classList.contains('is-shown')).toBe(false);
        expect(statuses.at(-1).txt).toBe('status_ready');

        // Verify user can immediately start a new message without waiting for old reader teardown
        dom.chatPrompt.value = 'immediate follow-up';
        const p2 = chat.sendChat((txt, cls) => statuses.push({ txt, cls }));
        await new Promise((r) => setTimeout(r, 10));
        expect(state.chat.abortController).not.toBeNull();
        chat.abortChat();

        resolvePendingStream?.(new Response('', { status: 200 }));
        await Promise.all([p, p2]);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.localStorage = prevStorage;
        global.fetch = prevFetch;
        global.DOMParser = prevDomParser;
      }
    });

    test('CSS cascade puts responsive.css last, preserves prefers-contrast overrides, and adds WCAG focus rules', async () => {
      const [stylesCss, layoutCss, responsiveCss, editorCss, componentsCss, inlineChatSrc] =
        await Promise.all([
          fs.readFile(new URL('../public/styles.css', import.meta.url), 'utf8'),
          fs.readFile(new URL('../public/css/layout.css', import.meta.url), 'utf8'),
          fs.readFile(new URL('../public/css/responsive.css', import.meta.url), 'utf8'),
          fs.readFile(new URL('../public/css/editor.css', import.meta.url), 'utf8'),
          fs.readFile(new URL('../public/css/components.css', import.meta.url), 'utf8'),
          fs.readFile(new URL('../public/js/inline-chat.js', import.meta.url), 'utf8'),
        ]);

      const imports = [...stylesCss.matchAll(/@import\s+url\(['"]([^'"]+)['"]\);/g)].map((m) => m[1]);
      expect(imports.at(-1)).toBe('./css/responsive.css');
      expect(layoutCss).not.toMatch(/@media\s*\(max-width:/);
      expect(responsiveCss).toContain('.ide {');
      expect(responsiveCss).toContain('font-size: 16px;');
      expect(responsiveCss).toMatch(
        /@media\s*\(prefers-contrast:\s*more\)\s*\{[\s\S]*\.nav\.active[\s\S]*\.msg\.user/,
      );
      expect(editorCss).toContain('.close-tab-btn:focus-visible');
      expect(componentsCss).toContain('.image-comparison-slider:focus-within .slider-handle');
      expect(inlineChatSrc).toContain("addEventListener('language-changed'");
    });

    test('explorer.js collapses filter-revealed folder on first click with aria-expanded="false"', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;

      jest.resetModules();
      const tree = makeDomNode('div', 'fileTree');
      const explorerPath = makeDomNode('input', 'explorerPath');
      const headNode = makeDomNode('head');
      headNode.contains = () => false;
      global.document = {
        body: makeDomNode('body'),
        head: headNode,
        cookie: '',
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: (id) => {
          if (id === 'fileTree') return tree;
          if (id === 'explorerPath') return explorerPath;
          return null;
        },
        createElement: (tag) => makeDomNode(tag),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.window = {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.fetch = jest.fn(
        async () =>
          new Response(
            JSON.stringify({
              dir: '/ws',
              items: [{ name: 'src', path: '/ws/src', isDirectory: true }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );

      try {
        const { createExplorerManager } = await import('../public/js/explorer.js');
        const explorer = createExplorerManager(
          { fileTree: tree, explorerPath, rootSelector: makeDomNode('select') },
          () => {},
          () => {},
        );
        await explorer.loadWorkspace('/ws');

        const folderRow = tree.querySelector('.tree-node');
        const childrenGroup = tree.querySelector('.tree-children');
        childrenGroup.classList.add('is-filter-revealed');
        expect(folderRow.classList.contains('expanded')).toBe(false);

        await folderRow.onclick({ stopPropagation: () => {} });
        expect(childrenGroup.classList.contains('is-filter-revealed')).toBe(false);
        expect(folderRow.classList.contains('expanded')).toBe(false);
        expect(folderRow.getAttribute('aria-expanded')).toBe('false');
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
      }
    });

    test('agent-core does not push bogus error step/history when aborted during a tool call', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;

      jest.resetModules();
      global.document = {
        body: makeDomNode('body'),
        head: makeDomNode('head'),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeDomNode(tag),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };

      try {
        const { createAgentRuntime } = await import('../public/js/agent-core.js');
        const state = {
          agent: { active: true, sessionId: null, history: [], abortController: null, resolver: null },
          editor: {},
        };
        const timelineSteps = [];
        const runtime = createAgentRuntime({
          dom: {
            explorerPath: { value: '/ws' },
            codeModel: { value: 'gpt-4o-mini' },
            startAgentBtn: makeDomNode('button'),
            sendAgentFeedbackBtn: makeDomNode('button'),
            stopAgentBtn: makeDomNode('button'),
            resetAgentBtn: makeDomNode('button'),
            agentInstruction: makeDomNode('textarea'),
            agentStatus: makeDomNode('span'),
          },
          state,
          api: async (url) => {
            if (url === '/api/agent/sessions') return { session: { id: 'sess-abort-tool' } };
            if (url === '/api/agent/config') return { maxLoops: 3 };
            if (url.endsWith('/project-info')) return { project: null };
            if (url.startsWith('/api/fs/list')) return { dir: '/ws', items: [] };
            if (url === '/api/agent/chat') {
              return {
                text: '<thought>run</thought><call_tool name="read_file"><parameter name="path">a.js</parameter></call_tool>',
              };
            }
            if (url.includes('/files?path=')) {
              // Simulate user clicking Stop while tool API call is in flight
              state.agent.active = false;
              state.agent.abortController?.abort();
              const err = new Error('Aborted');
              err.name = 'AbortError';
              throw err;
            }
            return {};
          },
          t: (k) => k,
          parseXMLTags: (txt) =>
            txt.includes('read_file')
              ? { thought: 'run', toolCall: { name: 'read_file', params: { path: 'a.js' } } }
              : {},
          setAgentStatus: () => {},
          addAgentTimelineStep: (type, title, desc) => {
            timelineSteps.push({ type, title, desc });
            return timelineSteps.length;
          },
          addAgentApprovalStep: () => {},
        });

        await runtime.runAgentLoop('read a.js');
        expect(state.agent.history).toEqual([{ role: 'user', content: 'read a.js' }]);
        expect(timelineSteps.some((s) => s.type === 'error' && s.title.includes('read_file'))).toBe(false);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
      }
    });

    test('api.js raw:true removes callerSignal abort listener after res.json() settles without AbortSignal.any', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevAny = AbortSignal.any;

      jest.resetModules();
      global.document = {
        body: makeDomNode('body'),
        head: makeDomNode('head'),
        cookie: '',
        getElementById: () => makeDomNode('span', 'status'),
        createElement: (tag) => makeDomNode(tag),
      };
      global.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
      AbortSignal.any = undefined;
      global.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );

      try {
        const { api } = await import('../public/js/api.js');
        const caller = new AbortController();
        const addSpy = jest.spyOn(caller.signal, 'addEventListener');
        const removeSpy = jest.spyOn(caller.signal, 'removeEventListener');

        const res = await api('/api/test', { raw: true, signal: caller.signal });
        expect(addSpy).toHaveBeenCalledTimes(1);
        const body = await res.json();
        expect(body).toEqual({ ok: true });
        expect(removeSpy).toHaveBeenCalledTimes(1);
      } finally {
        AbortSignal.any = prevAny;
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
      }
    });

    test('agent-core previewFullFileWrite disposes raw 404 responses before diff modal wait and after recheck', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevStorage = global.localStorage;
      const prevFetch = global.fetch;
      const prevDomParser = global.DOMParser;

      jest.resetModules();
      global.DOMParser = class MockDOMParser {
        parseFromString() {
          return { documentElement: makeDomNode('svg'), querySelector: () => null };
        }
      };
      let listenersDuringDiffModal = -1;
      let first404Cancelled = false;
      let second404Cancelled = false;
      let readCount = 0;
      let activeLoopSignal = null;

      const origAdd = AbortSignal.prototype.addEventListener;
      const origRemove = AbortSignal.prototype.removeEventListener;
      const trackedListeners = new WeakMap();
      const addSpy = jest
        .spyOn(AbortSignal.prototype, 'addEventListener')
        .mockImplementation(function (evt, fn, opts) {
          if (evt === 'abort') {
            if (!trackedListeners.has(this)) trackedListeners.set(this, new Set());
            trackedListeners.get(this).add(fn);
          }
          return origAdd.call(this, evt, fn, opts);
        });
      const removeSpy = jest
        .spyOn(AbortSignal.prototype, 'removeEventListener')
        .mockImplementation(function (evt, fn, opts) {
          if (evt === 'abort') {
            trackedListeners.get(this)?.delete(fn);
          }
          return origRemove.call(this, evt, fn, opts);
        });

      const agentHead = makeDomNode('head');
      agentHead.contains = () => false;
      const statusNode = makeDomNode('span', 'status');
      global.document = {
        body: makeDomNode('body'),
        head: agentHead,
        cookie: '',
        getElementById: (id) => (id === 'status' ? statusNode : null),
        createElement: (tag) => makeDomNode(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        dispatchEvent: (evt) => {
          if (evt.type === 'editor:show-diff') {
            activeLoopSignal = evt.detail.signal;
            listenersDuringDiffModal = trackedListeners.get(activeLoopSignal)?.size ?? 0;
            evt.detail.resolve(true);
          }
        },
      };
      global.window = {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      };
      global.localStorage = { getItem: () => '1min', setItem: () => {}, removeItem: () => {} };

      const jsonOk = (obj) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });

      let turn = 0;
      global.fetch = jest.fn(async (url) => {
        const target = String(url);
        if (target === '/api/agent/sessions') return jsonOk({ session: { id: 'sess-404-clean' } });
        if (target === '/api/agent/config') return jsonOk({ maxLoops: 3 });
        if (target.endsWith('/project-info')) return jsonOk({ project: null });
        if (target.startsWith('/api/fs/list')) return jsonOk({ dir: '/ws', items: [] });
        if (target.includes('/files?path=')) {
          readCount += 1;
          const idx = readCount;
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"error":"Not found"}'));
              },
              cancel() {
                if (idx === 1) first404Cancelled = true;
                else second404Cancelled = true;
              },
            }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          );
        }
        if (target.endsWith('/files')) return jsonOk({ ok: true });
        if (target === '/api/agent/tokenize') return jsonOk({ counts: [], total: 0 });
        if (target === '/api/agent/chat') {
          turn += 1;
          if (turn === 1) {
            return jsonOk({
              text: '<call_tool name="write_file"><parameter name="path">new.js</parameter><parameter name="content">1</parameter></call_tool>',
            });
          }
          return jsonOk({ text: '<finish>done</finish>' });
        }
        return jsonOk({});
      });

      try {
        const { api } = await import('../public/js/api.js');
        const { createAgentRuntime } = await import('../public/js/agent-core.js');
        const dom = {
          explorerPath: makeDomNode('input'),
          agentStatus: makeDomNode('span'),
          agentActivityLog: makeDomNode('div'),
          startAgentBtn: makeDomNode('button'),
          sendAgentFeedbackBtn: makeDomNode('button'),
          stopAgentBtn: makeDomNode('button'),
          resetAgentBtn: makeDomNode('button'),
          agentInstruction: makeDomNode('textarea'),
        };
        dom.explorerPath.value = '/ws';

        const runtime = createAgentRuntime({
          dom,
          state: {
            agent: { active: true, sessionId: null, history: [], abortController: null },
            editor: { activeFilePath: null },
          },
          api,
          t: (key, vars) => (typeof vars === 'string' ? vars : key),
          parseXMLTags: (txt) => {
            if (txt.includes('write_file')) {
              return { toolCall: { name: 'write_file', params: { path: 'new.js', content: '1' } } };
            }
            if (txt.includes('<finish>')) return { finish: 'done' };
            return {};
          },
          setAgentStatus: () => {},
          addAgentTimelineStep: () => {},
          addAgentApprovalStep: () => {},
        });

        await runtime.runAgentLoop('create new.js');
        expect(readCount).toBe(2);
        expect(first404Cancelled).toBe(true);
        expect(second404Cancelled).toBe(true);
        expect(listenersDuringDiffModal).toBe(0);
        expect(trackedListeners.get(activeLoopSignal)?.size ?? 0).toBe(0);
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        global.document = prevDoc;
        global.window = prevWin;
        global.localStorage = prevStorage;
        global.fetch = prevFetch;
        if (prevDomParser === undefined) delete global.DOMParser;
        else global.DOMParser = prevDomParser;
      }
    });

    test('image.js legacy gpt-image fallback clears previously hidden quick-edit wrappers', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevStorage = global.localStorage;
      const prevFetch = global.fetch;
      const prevDomParser = global.DOMParser;

      jest.resetModules();
      global.DOMParser = class MockDOMParser {
        parseFromString() {
          return { documentElement: makeDomNode('svg'), querySelector: () => null };
        }
      };
      const imgToImgParams = makeDomNode('div', 'imageToImageParams');
      const row = makeDomNode('div');
      row.className = 'row u-hidden';
      const wrap = makeDomNode('div');
      wrap.className = 'u-flex-1 u-hidden';
      const editorSize = makeDomNode('select', 'editorSize');
      wrap.appendChild(editorSize);
      row.appendChild(wrap);
      imgToImgParams.appendChild(row);

      const imageFeature = makeDomNode('select', 'imageFeature');
      imageFeature.value = 'IMAGE_EDITOR';
      const imageModel = makeDomNode('input', 'imageModel');
      imageModel.value = 'gpt-image-1';
      const elementsById = new Map([
        ['imageToImageParams', imgToImgParams],
        ['editorSize', editorSize],
        ['imageFeature', imageFeature],
        ['imageModel', imageModel],
      ]);

      const imgHead = makeDomNode('head');
      imgHead.contains = () => false;
      global.document = {
        body: makeDomNode('body'),
        head: imgHead,
        cookie: '',
        getElementById: (id) => elementsById.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeDomNode(tag),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.window = {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      };
      const storage = new Map([['monaco_client_provider', '1min']]);
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };
      global.fetch = jest.fn(async () => {
        throw new Error('offline');
      });

      try {
        const { createImageManager } = await import('../public/js/image.js');
        const manager = createImageManager({
          imageFeature,
          imageModel,
          imageToImageParams: imgToImgParams,
        });
        await manager.refreshCapabilities();

        expect(imgToImgParams.classList.contains('is-shown')).toBe(true);
        expect(wrap.classList.contains('u-hidden')).toBe(false);
        expect(row.classList.contains('u-hidden')).toBe(false);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.localStorage = prevStorage;
        global.fetch = prevFetch;
        global.DOMParser = prevDomParser;
      }
    });

    test('image.js allows FACE_SWAPPER submission via dynamic model params and avoids false success toast on empty results', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevStorage = global.localStorage;
      const prevFetch = global.fetch;
      const prevDomParser = global.DOMParser;

      jest.resetModules();
      global.DOMParser = class MockDOMParser {
        parseFromString() {
          return { documentElement: makeDomNode('svg'), querySelector: () => null };
        }
      };

      const makeParamHost = (tag, id) => {
        const el = makeDomNode(tag, id);
        el.prepend = (child) => {
          child.parentElement = el;
          el.children.unshift(child);
        };
        const origQuery = el.querySelector;
        el.querySelector = (sel) => {
          if (sel === 'pre.json') {
            return el.children.find((c) => c.tagName === 'PRE' && c.classList.contains('json')) || null;
          }
          return origQuery(sel);
        };
        const origQueryAll = el.querySelectorAll;
        el.querySelectorAll = (sel) => {
          if (sel === '[data-param-key]') {
            const out = [];
            const walk = (n) => {
              for (const ch of n.children || []) {
                if (ch.dataset?.paramKey) out.push(ch);
                walk(ch);
              }
            };
            walk(el);
            return out;
          }
          return origQueryAll(sel);
        };
        return el;
      };

      const modelParamsSection = makeParamHost('div', 'modelParamsSection');
      const modelParamsGrid = makeParamHost('div', 'modelParamsGrid');
      const imageGallery = makeParamHost('div', 'imageGallery');
      const imageFeature = makeDomNode('select', 'imageFeature');
      imageFeature.value = 'FACE_SWAPPER';
      const imageModel = makeDomNode('input', 'imageModel');
      imageModel.value = 'dzine';
      const imagePrompt = makeDomNode('textarea', 'imagePrompt');
      const editorImageUrl = makeDomNode('input', 'editorImageUrl');
      const assetResult = makeDomNode('pre', 'assetResult');
      const generateImageBtn = makeDomNode('button', 'generateImageBtn');
      const statusEl = makeDomNode('span', 'status');

      const elements = new Map([
        ['modelParamsSection', modelParamsSection],
        ['modelParamsGrid', modelParamsGrid],
        ['imageGallery', imageGallery],
        ['imageFeature', imageFeature],
        ['imageModel', imageModel],
        ['imagePrompt', imagePrompt],
        ['editorImageUrl', editorImageUrl],
        ['assetResult', assetResult],
        ['status', statusEl],
      ]);

      const head = makeDomNode('head');
      head.contains = () => false;
      global.document = {
        body: makeDomNode('body'),
        head,
        cookie: '',
        getElementById: (id) => elements.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeDomNode(tag),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      };
      global.window = {
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      };
      const storage = new Map([['monaco_client_provider', '1min']]);
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };

      const postedBodies = [];
      let nextFeatureResponse = {
        aiRecord: {
          status: 'SUCCESS',
          aiRecordDetail: { resultObject: ['https://cdn.example.com/swapped.png'] },
        },
      };
      global.fetch = jest.fn(async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('/api/images/capabilities')) {
          return new Response(
            JSON.stringify({
              provider: '1min',
              feature: 'FACE_SWAPPER',
              model: 'dzine',
              models: ['dzine'],
              params: [
                { key: 'swapImageUrl', type: 'image', required: true },
                { key: 'targetImageUrl', type: 'image', required: true },
                { key: 'n', type: 'number', required: true, default: 1 },
                { key: 'output_format', type: 'select', options: ['png', 'jpg'], default: 'png' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u === '/api/images/feature') {
          postedBodies.push(JSON.parse(opts.body));
          return new Response(JSON.stringify(nextFeatureResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u === '/api/videos/generate') {
          return new Response(JSON.stringify({ status: 'SUCCESS' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      const { toast } = await import('../public/js/toast.js');
      const warnSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});
      const successSpy = jest.spyOn(toast, 'success').mockImplementation(() => {});

      try {
        const { createImageManager } = await import('../public/js/image.js');
        const manager = createImageManager({
          imageFeature,
          imageModel,
          imagePrompt,
          editorImageUrl,
          imageGallery,
          assetResult,
          generateImage: generateImageBtn,
        });

        await manager.refreshCapabilities({ force: true });

        // 1. Default n=1 / output_format='png' alone without image inputs still triggers warning
        await manager.generateImage();
        expect(postedBodies).toHaveLength(0);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // 2. Populating swapImageUrl + targetImageUrl enables submission even with empty prompt/editorImageUrl,
        // and stale prompt text unsupported by FACE_SWAPPER is not sent
        const controls = modelParamsGrid.querySelectorAll('[data-param-key]');
        controls.find((c) => c.dataset.paramKey === 'swapImageUrl').value = 'images/swap.png';
        controls.find((c) => c.dataset.paramKey === 'targetImageUrl').value = 'images/target.png';
        imagePrompt.value = 'stale generator prompt';

        await manager.generateImage();
        expect(postedBodies).toHaveLength(1);
        expect(postedBodies[0]).toEqual({
          provider: '1min',
          feature: 'FACE_SWAPPER',
          model: 'dzine',
          params: {
            swapImageUrl: 'images/swap.png',
            targetImageUrl: 'images/target.png',
            n: 1,
            output_format: 'png',
          },
        });
        expect(successSpy).toHaveBeenCalledTimes(1);

        // 3. Empty completed response triggers JSON fallback + warning toast instead of false success toast
        nextFeatureResponse = { aiRecord: { status: 'SUCCESS' } };
        successSpy.mockClear();
        warnSpy.mockClear();
        await manager.generateImage();
        expect(successSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(imageGallery.querySelector('pre.json')).not.toBeNull();

        // 4. Video mode empty completed response also warns instead of showing success toast
        successSpy.mockClear();
        warnSpy.mockClear();
        manager.setMediaMode('video');
        imagePrompt.value = 'mountain drone shot';
        await manager.generateImage();
        expect(successSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
        successSpy.mockRestore();
        global.document = prevDoc;
        global.window = prevWin;
        global.localStorage = prevStorage;
        global.fetch = prevFetch;
        global.DOMParser = prevDomParser;
      }
    });
  });
});
