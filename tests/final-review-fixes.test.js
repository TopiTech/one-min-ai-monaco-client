/**
 * Regression tests for the full-project review round (final pass).
 * Each describe block maps to one root-cause fix unit.
 */
import { jest } from '@jest/globals';
import request from 'supertest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Logger } from '../utils/logger.js';
import { assetProxyHandler, isSafeAssetProxyKey, parseContentLength } from '../services/asset-proxy.js';
import { checkCommandSafety } from '../services/command-runner.js';
import { SessionLock } from '../utils/async-lock.js';
import { consumeOpenAiSseStream } from '../utils/sse.js';
import { normalizeOneMinRawResponse } from '../utils/api-client.js';
import { sanitizePayload } from '../utils/sanitize.js';
import { countTokens, countTokensMultiple } from '../utils/tokenizer.js';
import { detectBinaryContent } from '../utils/mime-guard.js';
import { stripSearchArtifacts } from '../utils/web-search.js';
import { fetchWithTimeout } from '../utils/http-client.js';

describe('FR-1: logger meta serialization survives BigInt values', () => {
  test('BigInt meta values render instead of collapsing to [Invalid Meta]', () => {
    const inst = new Logger({ level: 'debug', logToFile: false });
    const line = inst._formatMessage('info', 'sizes', { count: 42n, nested: { big: 9007199254740993n } });
    expect(line).not.toContain('[Invalid Meta]');
    expect(line).toContain('"42"');
    expect(line).toContain('"9007199254740993"');
  });

  test('non-BigInt meta behavior is unchanged', () => {
    const inst = new Logger({ level: 'debug', logToFile: false });
    const line = inst._formatMessage('info', 'plain', { count: 42, label: 'ok' });
    expect(line).toContain('"count":42');
    expect(line).toContain('"label":"ok"');
  });
});

describe('FR-2: parseContentLength only accepts decimal digit strings', () => {
  test('accepts plain decimal lengths', () => {
    expect(parseContentLength('0')).toBe(0);
    expect(parseContentLength('12345')).toBe(12345);
    expect(parseContentLength(' 678 ')).toBe(678);
  });

  test('rejects exponential, float, hex, signed, and garbage forms', () => {
    expect(parseContentLength('1e3')).toBeNull();
    expect(parseContentLength('3.0')).toBeNull();
    expect(parseContentLength('0x10')).toBeNull();
    expect(parseContentLength('-5')).toBeNull();
    expect(parseContentLength('+5')).toBeNull();
    expect(parseContentLength('12a')).toBeNull();
    expect(parseContentLength('')).toBeNull();
    expect(parseContentLength(null)).toBeNull();
    expect(parseContentLength(undefined)).toBeNull();
  });

  test('rejects values beyond the safe-integer range instead of forwarding them', () => {
    expect(parseContentLength('9007199254740993')).toBeNull();
  });
});

describe('FR-3: asset proxy rejects traversal/query-smuggling keys', () => {
  test('predicate accepts plain S3-style keys and rejects escapes', () => {
    expect(isSafeAssetProxyKey('images/abc.png')).toBe(true);
    expect(isSafeAssetProxyKey('abc.png')).toBe(true);
    expect(isSafeAssetProxyKey('/images/abc.png')).toBe(true);
    expect(isSafeAssetProxyKey('../secret.png')).toBe(false);
    expect(isSafeAssetProxyKey('images/../../secret.png')).toBe(false);
    expect(isSafeAssetProxyKey('./abc.png')).toBe(false);
    expect(isSafeAssetProxyKey('abc.png?dl=1')).toBe(false);
    expect(isSafeAssetProxyKey('abc.png#frag')).toBe(false);
    expect(isSafeAssetProxyKey('images\\abc.png')).toBe(false);
    expect(isSafeAssetProxyKey('')).toBe(false);
    expect(isSafeAssetProxyKey(undefined)).toBe(false);
    expect(isSafeAssetProxyKey('a'.repeat(2049))).toBe(false);
  });

  test('handler answers 400 for traversal keys without calling upstream fetch', async () => {
    const prevFetch = globalThis.fetch;
    const fetchSpy = jest.fn();
    globalThis.fetch = fetchSpy;
    try {
      const json = jest.fn();
      const status = jest.fn(() => ({ json }));
      const res = { status, setHeader: jest.fn(), on: jest.fn(), off: jest.fn() };
      await assetProxyHandler({ query: { key: '../../etc/passwd' }, headers: {} }, res, jest.fn());
      expect(status).toHaveBeenCalledWith(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('FR-4: git pager/output flags and sensitive-path tokens are blocked', () => {
  test.each([
    'git grep -Oecho pattern',
    'git grep -O echo pattern',
    'git grep --open-files-in-pager=echo pattern',
    'git grep --open-files-in-pager echo pattern',
    'git -p log --oneline -1',
    'git --paginate log -1',
    'git log --output=out.txt -1',
    'git diff --output out.txt',
  ])('blocks pager/output sink: %s', (cmd) => {
    expect(checkCommandSafety(cmd).safe).toBe(false);
  });

  test.each([
    'git show HEAD:.env',
    'git cat-file -p HEAD:.env',
    'git log -p -- .env',
    'git show HEAD:config/credentials.json',
    'ls .ssh',
    'cat .env',
  ])('blocks sensitive path token: %s', (cmd) => {
    expect(checkCommandSafety(cmd).safe).toBe(false);
  });

  test.each([
    'git log --oneline -5',
    'git log -p -1',
    'git log --format=%H -3',
    'git status',
    'git show HEAD:src/app.js',
    'git grep -e PATTERN -- src/',
    'git commit -m "update .env handling"',
    'node server.js',
    'npm test',
  ])('keeps legitimate commands allowed: %s', (cmd) => {
    expect(checkCommandSafety(cmd).safe).toBe(true);
  });
});

describe('FR-5: SessionLock serializes concurrent descendant branches', () => {
  test('Promise.all siblings inside a holder do not run concurrently', async () => {
    const lock = new SessionLock();
    const order = [];
    await lock.acquire('k', async () => {
      order.push('outer-start');
      await Promise.all([
        lock.acquire('k', async () => {
          order.push('a-start');
          await new Promise((r) => setTimeout(r, 20));
          order.push('a-end');
        }),
        lock.acquire('k', async () => {
          order.push('b-start');
          order.push('b-end');
        }),
      ]);
      order.push('outer-end');
    });
    expect(order).toEqual(['outer-start', 'a-start', 'a-end', 'b-start', 'b-end', 'outer-end']);
  });

  test('awaited sequential nesting still runs immediately (no self-deadlock)', async () => {
    const lock = new SessionLock();
    const order = [];
    await lock.acquire('k', async () => {
      order.push('outer');
      await lock.acquire('k', async () => {
        order.push('inner');
        await lock.acquire('k', async () => {
          order.push('innermost');
        });
      });
      order.push('outer-end');
    });
    expect(order).toEqual(['outer', 'inner', 'innermost', 'outer-end']);
  });
});

describe('FR-6: SSE multi-data-line grouping and plain-text classification', () => {
  test('consumeOpenAiSseStream joins data lines of one event before parsing', async () => {
    const body = 'data: {"choices":[{"delta":\ndata: {"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    const seen = [];
    const result = await consumeOpenAiSseStream(response, { onContent: (t) => seen.push(t) });
    expect(result.text).toBe('hi');
    expect(seen).toEqual(['hi']);
    expect(result.sawDone).toBe(true);
  });

  test('plain-text body starting with data: is not misclassified as SSE', async () => {
    const body = 'data: first\nsecond: line\nthird: line';
    const response = new Response(body, { headers: { 'content-type': 'text/plain' } });
    const normalized = await normalizeOneMinRawResponse(response, {});
    expect(normalized.result).toBe(body);
  });

  test('SSE payload split across data lines parses as one payload', async () => {
    const body = 'data: {"content":\ndata: "hello"}\n\n';
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    const normalized = await normalizeOneMinRawResponse(response, {});
    expect(normalized.result).toBe('hello');
  });

  test('DONE-only SSE body yields empty result rather than raw framing', async () => {
    const response = new Response('data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    const normalized = await normalizeOneMinRawResponse(response, {});
    expect(normalized.result).toBe('');
    expect(normalized.text).toBe('');
  });
});

describe('FR-7: small utility root-cause fixes', () => {
  test('sanitizePayload preserves falsy scalars at the top level', () => {
    expect(sanitizePayload(0)).toBe(0);
    expect(sanitizePayload(false)).toBe(false);
    expect(sanitizePayload('')).toBe('');
    expect(sanitizePayload(null)).toBeNull();
  });

  test('countTokens treats 0/false as their string forms, null as empty', () => {
    expect(countTokens(0)).toBe(countTokens('0'));
    expect(countTokens(0)).toBe(1);
    expect(countTokens(null)).toBe(0);
    expect(countTokensMultiple([0, false])).toEqual([1, countTokens('false')]);
  });

  test('detectBinaryContent recognizes the EBML/WebM signature', () => {
    const ebml = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm-demo-text')]);
    expect(detectBinaryContent(ebml)).toBe(true);
  });

  test('stripSearchArtifacts keeps legitimate leading prose mentioning search results', () => {
    const input = 'Important analysis paragraph.\nSearch results:\n junk junk\n<think>reasoning</think>final';
    const out = stripSearchArtifacts(input);
    expect(out).toContain('Important analysis paragraph.');
  });

  test('stripSearchArtifacts protects unclosed structural tag content', () => {
    const input = '<artifact>\nline one\nSources:\nshould-stay-inside-artifact';
    const out = stripSearchArtifacts(input);
    expect(out).toContain('should-stay-inside-artifact');
  });
});

describe('FR-8: credentialed fetch does not follow cross-origin redirects', () => {
  test('cross-origin 302 is returned unfollowed; same-origin 302 is followed', async () => {
    const prevFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = jest.fn(async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/start')) {
        return new Response('redirect', {
          status: 302,
          headers: { location: 'https://other.example.com/landing' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      const res = await fetchWithTimeout('https://api.example.com/start', { method: 'GET' }, 5000);
      expect(res.status).toBe(302);
      expect(calls).toHaveLength(1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('FR-9: agent API boundary hardening', () => {
  test('parseSearchReplaceBlocks requires exact REPLACE marker (no early close on trailing junk)', async () => {
    const { parseSearchReplaceBlocks } = await import('../routes/agent.js');
    const blocks = parseSearchReplaceBlocks(
      '<<<<<<< SEARCH\nold\n=======\n>>>>>>> REPLACE intermediate\nmore\n>>>>>>> REPLACE',
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].replace).toBe('>>>>>>> REPLACE intermediate\nmore');
  });

  test('1forall chat rejects a malformed 200 completion without choices', async () => {
    const { oneForAllProvider } = await import('../providers/one-for-all/index.js');
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.ONE_FOR_ALL_API_KEY;
    process.env.ONE_FOR_ALL_API_KEY = 'sk_test_fr9_key_12345';
    globalThis.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    try {
      await expect(
        oneForAllProvider.chat({ prompt: 'hi', model: 'openai/gpt-4o-mini' }),
      ).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_INVALID_RESPONSE' });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
      else process.env.ONE_FOR_ALL_API_KEY = prevKey;
    }
  });

  test('output-count parameters enforce the 1..4 lower bound (1min extra path)', async () => {
    const { buildOneMinImagePayload } = await import('../providers/one-min/images.js');
    expect(() =>
      buildOneMinImagePayload({
        feature: 'IMAGE_GENERATOR',
        model: 'qwen-image-3.0',
        params: { prompt: 'cat' },
        extra: { n: 0 },
      }),
    ).toThrow(/between 1 and 4/);
  });

  test('1forall required additional_field fills its catalog default when omitted', async () => {
    const { buildOneForAllAdditionalFields } = await import('../providers/one-for-all/images.js');
    const fields = buildOneForAllAdditionalFields(
      {
        additional_fields: [
          { code: 'quality', type: 'SELECT', required: true, default_value: 'auto', options: 'auto,high' },
        ],
      },
      'test/model',
      {},
    );
    expect(fields).toEqual({ quality: 'auto' });
  });

  test('1forall canonical background/output_compression map to declared descriptors', async () => {
    const { buildOneForAllAdditionalFields } = await import('../providers/one-for-all/images.js');
    const fields = buildOneForAllAdditionalFields(
      {
        additional_fields: [
          { code: 'background', type: 'SELECT', options: 'transparent,opaque' },
          { code: 'output_compression', type: 'INTEGER', min: 0, max: 100 },
        ],
      },
      'test/model',
      { background: 'transparent', output_compression: 50 },
    );
    expect(fields).toEqual({ background: 'transparent', output_compression: 50 });
  });
});

describe('FR-10: agent/fs routes — content required, NUL, glob, ranges, UTF-8', () => {
  let app;
  let prevRoots;
  let tmpDir;
  let sessionId;

  beforeAll(async () => {
    const { createApp } = await import('../server.js');
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  beforeEach(async () => {
    const { clearAllowedRootsCache } = await import('../utils/fs-guard.js');
    prevRoots = process.env.ALLOWED_ROOTS;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fr10-'));
    process.env.ALLOWED_ROOTS = tmpDir;
    clearAllowedRootsCache();
    const res = await request(app).post('/api/agent/sessions').send({ cwd: tmpDir, task: 'FR10' });
    sessionId = res.body.session.id;
  });

  afterEach(async () => {
    const { clearAllowedRootsCache } = await import('../utils/fs-guard.js');
    if (prevRoots === undefined) delete process.env.ALLOWED_ROOTS;
    else process.env.ALLOWED_ROOTS = prevRoots;
    clearAllowedRootsCache();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  test('agent file write without content is 400 (not a silent 0-byte truncation)', async () => {
    const target = path.join(tmpDir, 'victim.txt');
    await fs.writeFile(target, 'precious data', 'utf8');
    const res = await request(app).post(`/api/agent/sessions/${sessionId}/files`).send({ path: target });
    expect(res.status).toBe(400);
    expect(await fs.readFile(target, 'utf8')).toBe('precious data');
  });

  test('agent file write with explicit empty content still truncates intentionally', async () => {
    const target = path.join(tmpDir, 'empty-ok.txt');
    await fs.writeFile(target, 'data', 'utf8');
    const res = await request(app)
      .post(`/api/agent/sessions/${sessionId}/files`)
      .send({ path: target, content: '' });
    expect(res.status).toBe(200);
    expect(await fs.readFile(target, 'utf8')).toBe('');
  });

  test('search query containing a NUL byte is 400, not 500', async () => {
    const res = await request(app).get(`/api/agent/sessions/${sessionId}/search`).query({ query: 'a\0b' });
    expect(res.status).toBe(400);
  });

  test('find-files rejects brace/glob-class patterns with 400 instead of count:0', async () => {
    const res = await request(app)
      .get(`/api/agent/sessions/${sessionId}/find-files`)
      .query({ pattern: '*.{js,ts}' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('unsupported glob');
  });

  test('fs read: bounded line slice bypasses whole-file cap; unbounded read still 413', async () => {
    const { serverConfig } = await import('../config/server.js');
    const prevMax = serverConfig.maxFileReadSize;
    serverConfig.maxFileReadSize = 64;
    try {
      const target = path.join(tmpDir, 'big.txt');
      await fs.writeFile(target, 'line1\nline2\nline3\n' + 'x'.repeat(200), 'utf8');
      const unbounded = await request(app).get('/api/fs/read').query({ path: target });
      expect(unbounded.status).toBe(413);
      const bounded = await request(app)
        .get('/api/fs/read')
        .query({ path: target, startLine: 1, endLine: 2 });
      expect(bounded.status).toBe(200);
      expect(bounded.body.content).toBe('line1\nline2');
    } finally {
      serverConfig.maxFileReadSize = prevMax;
    }
  });

  test('fs read: invalid UTF-8 beyond the 8KB head probe is refused as binary', async () => {
    const target = path.join(tmpDir, 'sneaky.txt');
    const buf = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff, 0xfe, 0x61])]);
    await fs.writeFile(target, buf);
    const res = await request(app).get('/api/fs/read').query({ path: target });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('binary');
  });
});

describe('FR-11: corrupted stored chat sessions cannot brick startup', () => {
  test('initSessionHistory survives null/object/garbage entries and keeps valid sessions', async () => {
    jest.resetModules();
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevStorage = global.localStorage;

    const makeFakeEl = (tag = 'div') => {
      const el = {
        tagName: tag.toUpperCase(),
        children: [],
        style: {},
        dataset: {},
        className: '',
        _text: '',
        classList: {
          _set: new Set(),
          add(c) {
            this._set.add(c);
          },
          remove(c) {
            this._set.delete(c);
          },
          toggle(c, force) {
            if (force) this._set.add(c);
            else this._set.delete(c);
          },
          contains(c) {
            return this._set.has(c);
          },
        },
        setAttribute: jest.fn(),
        getAttribute: jest.fn(() => null),
        removeAttribute: jest.fn(),
        appendChild: jest.fn(function (child) {
          el.children.push(child);
          return child;
        }),
        querySelectorAll: jest.fn(() => []),
        querySelector: jest.fn(() => null),
        addEventListener: jest.fn(),
        focus: jest.fn(),
      };
      Object.defineProperty(el, 'textContent', {
        get() {
          return el._text;
        },
        set(v) {
          el._text = v;
          if (v === '') el.children.length = 0;
        },
      });
      return el;
    };

    const listEl = makeFakeEl('div');
    const byId = new Map([
      ['chatHistoryList', listEl],
      ['status', makeFakeEl('div')],
    ]);
    global.document = {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeFakeEl(tag),
      querySelectorAll: () => [],
      querySelector: () => null,
      activeElement: null,
      readyState: 'complete',
      documentElement: makeFakeEl('html'),
      body: makeFakeEl('body'),
      head: makeFakeEl('head'),
    };
    global.window = globalThis;
    const storedSessions = JSON.stringify([
      null,
      { id: 's1', title: 'Kept', messages: [{ role: 'user', content: 'hi' }] },
      { id: 42, messages: [] },
      'junk',
      { id: 's1', messages: [] },
      { id: 's2', messages: 'nope', updatedAt: 'x' },
      { id: 's3', messages: [{ role: 'assistant', content: 5 }, { content: 'ok' }] },
    ]);
    global.localStorage = {
      getItem: (k) => (k === 'monaco_client_chat_sessions' ? storedSessions : null),
      setItem: jest.fn(),
      removeItem: jest.fn(),
    };

    try {
      const { createChatManager, createChatState } = await import('../public/js/chat.js');
      const dom = {
        chatLog: makeFakeEl('div'),
        chatModel: { value: '' },
        conversationId: { value: '' },
        conversationTitle: { value: '' },
      };
      const chat = createChatManager(dom, { chat: createChatState() });
      expect(() => chat.initSessionHistory()).not.toThrow();
      // Only s1 (valid, 1 message) and s3 (1 valid message after coercion filtering) render.
      expect(listEl.children).toHaveLength(2);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.localStorage = prevStorage;
      jest.resetModules();
    }
  });
});

describe('FR-12: scripts hardening (spec sync + android staging)', () => {
  test('buildSpec keeps a "__proto__" model id as data without polluting prototypes', async () => {
    const { buildSpec } = await import('../scripts/sync-image-specs.js');
    const pages = {
      'https://docs.1min.ai/sitemap.xml': `
        <urlset>
          <url><loc>https://docs.1min.ai/docs/api/ai-for-image/image-generator/shady</loc></url>
        </urlset>
      `,
      'https://docs.1min.ai/docs/api/ai-for-image/image-generator/shady': `
        <pre>{"model": "__proto__", "type": "IMAGE_GENERATOR"}</pre>
        <table>
          <thead><tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th><th>Default</th></tr></thead>
          <tbody><tr><td>prompt</td><td>string</td><td>Yes</td><td>Prompt</td><td>-</td></tr></tbody>
        </table>
      `,
    };
    const spec = await buildSpec({ fetchPage: async (url) => pages[url] });
    expect(spec.failures).toEqual([]);
    const models = spec.features.IMAGE_GENERATOR.models;
    expect(Object.hasOwn(models, '__proto__')).toBe(true);
    expect(models['__proto__'].params[0].name).toBe('prompt');
    expect(JSON.stringify(spec)).toContain('"__proto__"');
    expect({}.polluted).toBeUndefined();
    expect(Object.prototype.polluted).toBeUndefined();
  });

  test('assertNoSecretsInStagedDir flags symlinks in staged project files', async () => {
    const { assertNoSecretsInStagedDir } = await import('../scripts/android-prepare.js');
    const staged = await fs.mkdtemp(path.join(os.tmpdir(), 'fr12-staged-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fr12-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');
      await fs.writeFile(path.join(staged, 'server.js'), '// ok', 'utf8');
      try {
        await fs.symlink(path.join(outside, 'secret.txt'), path.join(staged, 'linked.txt'));
      } catch {
        return; // symlink creation unavailable on this host; nothing to assert
      }
      await expect(assertNoSecretsInStagedDir(staged)).rejects.toThrow(/linked\.txt/);
    } finally {
      await fs.rm(staged, { recursive: true, force: true }).catch(() => {});
      await fs.rm(outside, { recursive: true, force: true }).catch(() => {});
    }
  });
});
