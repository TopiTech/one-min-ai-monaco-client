/**
 * Regression tests for the round-4 full-project review (backend / shared layer).
 *
 * Each test pins a root cause that was fixed:
 * - log scrubbing missed `key=` / `sig=` / `X-Amz-Signature=` (presigned URLs)
 * - a corrupt `models.json` list value crashed the process at import
 * - the legacy-data migration flag latched before any I/O
 * - the persisted BFF token was regenerated (and overwritten) on any read error
 * - malformed multipart requests surfaced as 500 instead of 400
 * - 1min chat accepted `maxTokens` and silently ignored it
 * - a "completed" job with no asset URL was reported as success
 * - a CR-only SSE stream (spec-legal) was dropped entirely
 * - ranged file reads had no byte budget or abort support
 */
import { jest } from '@jest/globals';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { sanitizeLogText } from '../utils/sanitize.js';
import { Logger } from '../utils/logger.js';
import { readSseBlocks, consumeOpenAiSseStream } from '../utils/sse.js';
import { readSpecificLines } from '../utils/fs-utils.js';
import { validateParamValues } from '../services/image-schema.js';
import { mapMulterError } from '../middlewares/upload.js';
import { copyLegacyDataFiles, migrateLegacyDataSync } from '../config/paths.js';
import { isProtectedPath, isWriteProtectedPath, clearAllowedRootsCache } from '../utils/fs-guard.js';
import { resolveOneForAllMaxTokens } from '../providers/one-for-all/models.js';
import { buildOneMinVideoPayload } from '../providers/one-min/video.js';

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

// Imported after the mock: both pull in utils/api-client.js transitively.
const { getOrCreatePersistentAuthToken, createApp } = await import('../server.js');
const { loadFallbackModelCatalog } = await import('../config/models.js');
const { normalizeOneMinJobStatus } = await import('../providers/one-min/index.js');

describe('round-4 backend regressions', () => {
  let tmpDir;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'round4-'));
  });

  afterEach(async () => {
    delete process.env.NODE_ENV;
    delete process.env.ALLOWED_ROOTS;
    clearAllowedRootsCache();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  describe('secret scrubbing', () => {
    test('redacts asset capability keys, signatures and presigned-URL credentials without eating other params', () => {
      const assetUrlLine = sanitizeLogText('GET /api/assets/proxy?key=abc123SECRET&x=1');
      expect(assetUrlLine).not.toContain('abc123SECRET');
      expect(assetUrlLine).toContain('x=1');

      const signed = sanitizeLogText(
        'https://b.s3.amazonaws.com/a.png?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIAXX&other=keep',
      );
      expect(signed).not.toContain('deadbeef');
      expect(signed).not.toContain('AKIAXX');
      expect(signed).toContain('other=keep');

      expect(sanitizeLogText('private_key=SUPERSECRET')).not.toContain('SUPERSECRET');
      expect(sanitizeLogText('sig=abcdef123456&m=1')).toBe('sig=[REDACTED]&m=1');
    });

    test('does not redact the tail of an unrelated word and strips control characters', () => {
      expect(sanitizeLogText('monkey=business')).toBe('monkey=business');
      expect(sanitizeLogText('a\u001b[2Jb')).not.toContain('\u001b');
    });

    test('logger never throws when stdout is closed and strips control bytes', () => {
      const writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      });
      try {
        const logger = new Logger({ level: 'info', logToFile: false });
        expect(() => logger.info('hello \u0007red')).not.toThrow();
        expect(writeSpy).toHaveBeenCalledTimes(1);
        // ANSI colours added by the logger are intentional; control bytes that
        // came from the message itself must be gone.
        expect(String(writeSpy.mock.calls[0][0])).not.toContain('\u0007');
      } finally {
        writeSpy.mockRestore();
      }
    });
    test('the logger guards stdout against asynchronous pipe errors', () => {
      // Node reports EPIPE on a closed pipe as an asynchronous 'error' event;
      // without a listener that becomes an unhandled error and kills the process.
      expect(() =>
        process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })),
      ).not.toThrow();
    });
  });

  describe('fallback model catalog', () => {
    test('a structurally valid models.json with wrong value types degrades instead of crashing', async () => {
      const file = path.join(tmpDir, 'models.json');
      await fs.writeFile(file, JSON.stringify({ chatModels: {}, codeModels: 0, oneForAll: [] }), 'utf8');
      const catalog = loadFallbackModelCatalog(file);
      expect(catalog.chatModels).toEqual([]);
      expect(catalog.codeModels).toEqual([]);
      expect(catalog.oneForAll.chatModels).toEqual([]);
    });

    test('missing and malformed files degrade to empty catalogs', async () => {
      expect(loadFallbackModelCatalog(path.join(tmpDir, 'nope.json')).chatModels).toEqual([]);
      const broken = path.join(tmpDir, 'broken.json');
      await fs.writeFile(broken, '{not json', 'utf8');
      expect(loadFallbackModelCatalog(broken).imageModels).toEqual([]);
    });
  });

  describe('legacy data migration', () => {
    test('copies app files, is idempotent, and retries after a failed pass', async () => {
      const legacy = path.join(tmpDir, 'legacy');
      const data = path.join(tmpDir, 'data');
      await fs.mkdir(legacy, { recursive: true });
      await fs.writeFile(path.join(legacy, 'api_keys.json'), '{"1min":"k"}', 'utf8');
      await fs.writeFile(path.join(legacy, 'bff_session.token'), 'x'.repeat(48), 'utf8');
      // A regular file where the data directory should be makes every copy fail.
      await fs.writeFile(data, 'not-a-directory', 'utf8');

      const first = copyLegacyDataFiles({ legacyDir: legacy, dataDir: data });
      expect(first.complete).toBe(false);
      expect(first.copied).toBe(0);

      // The failed pair was not memoized, so the next call retries and succeeds.
      await fs.rm(data, { force: true });
      await fs.mkdir(data, { recursive: true });
      migrateLegacyDataSync({ legacyDir: legacy, dataDir: data });
      expect(await fs.readFile(path.join(data, 'bff_session.token'), 'utf8')).toBe('x'.repeat(48));
      expect(await fs.readFile(path.join(data, 'api_keys.json'), 'utf8')).toBe('{"1min":"k"}');

      // A completed pass is memoized: new legacy files are not picked up.
      await fs.writeFile(path.join(legacy, 'agent_sessions.json'), '{}', 'utf8');
      migrateLegacyDataSync({ legacyDir: legacy, dataDir: data });
      await expect(fs.access(path.join(data, 'agent_sessions.json'))).rejects.toThrow();
    });
  });

  describe('persisted BFF token', () => {
    test('creates the token atomically, reuses it, and regenerates an empty file', async () => {
      const tokenFile = path.join(tmpDir, 'bff_session.token');
      const token = getOrCreatePersistentAuthToken({ tokenFile });
      expect(token).toHaveLength(48);
      expect(fsSync.readFileSync(tokenFile, 'utf8')).toBe(token);
      expect(getOrCreatePersistentAuthToken({ tokenFile })).toBe(token);

      fsSync.writeFileSync(tokenFile, '', 'utf8');
      const regenerated = getOrCreatePersistentAuthToken({ tokenFile });
      expect(regenerated).toHaveLength(48);
      expect(regenerated).not.toBe(token);
      expect(fsSync.readFileSync(tokenFile, 'utf8')).toBe(regenerated);
    });

    test('a read error keeps an in-memory token and does not overwrite the persisted file', async () => {
      const tokenFile = path.join(tmpDir, 'bff_session.token');
      const persisted = getOrCreatePersistentAuthToken({ tokenFile });
      expect(fsSync.readFileSync(tokenFile, 'utf8')).toBe(persisted);

      // A Windows AV/indexer lock surfaces as EPERM from readFileSync, not as
      // "file missing". Regenerating in that case would replace the shared
      // secret other instances/the browser cookie still use.
      const realReadFileSync = fsSync.readFileSync;
      const spy = jest.spyOn(fsSync, 'readFileSync').mockImplementation((file, ...args) => {
        if (String(file) === tokenFile) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return realReadFileSync(file, ...args);
      });
      let inMemory;
      try {
        inMemory = getOrCreatePersistentAuthToken({ tokenFile });
      } finally {
        spy.mockRestore();
      }
      expect(inMemory).toHaveLength(48);
      expect(inMemory).not.toBe(persisted);
      expect(realReadFileSync(tokenFile, 'utf8')).toBe(persisted);
      expect(getOrCreatePersistentAuthToken({ tokenFile })).toBe(persisted);
    });

    test('a write failure falls back to an in-memory token without touching the path', async () => {
      const tokenDir = path.join(tmpDir, 'token-as-directory');
      await fs.mkdir(tokenDir, { recursive: true });
      const token = getOrCreatePersistentAuthToken({ tokenFile: tokenDir });
      expect(token).toHaveLength(48);
      expect(fsSync.statSync(tokenDir).isDirectory()).toBe(true);
    });
  });

  describe('multipart error mapping', () => {
    test('framing errors are client errors and canonical codes replace multer identifiers', () => {
      const boundary = mapMulterError(new Error('Multipart: Boundary not found'));
      expect(boundary.status).toBe(400);
      expect(boundary.code).toBe('INVALID_MULTIPART');

      const tooLarge = mapMulterError(
        Object.assign(new Error('File too large'), { code: 'LIMIT_FILE_SIZE', field: 'asset', limit: 10 }),
      );
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.code).toBe('PAYLOAD_TOO_LARGE');
      expect(tooLarge.payload.reason).toBe('LIMIT_FILE_SIZE');

      const unexpected = mapMulterError(
        Object.assign(new Error('Unexpected field'), { code: 'LIMIT_UNEXPECTED_FILE', field: 'x' }),
      );
      expect(unexpected.status).toBe(400);
      expect(unexpected.code).toBe('INVALID_MULTIPART');

      // Unknown uncoded failures keep their original (internal) identity.
      const disk = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      expect(mapMulterError(disk)).toBe(disk);
    });

    test('a multipart request without a boundary returns 400, not 500', async () => {
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
      const res = await request(app)
        .post('/api/assets/upload')
        .set('Content-Type', 'multipart/form-data')
        .send('not-a-form');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_MULTIPART');
    });
  });

  describe('API contract', () => {
    test('1min chat rejects maxTokens instead of silently ignoring it', async () => {
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
      const res = await request(app).post('/api/chat').send({ prompt: 'hello', maxTokens: 128 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('UNSUPPORTED_FOR_PROVIDER');
    });

    test('a non-HttpError code (EPERM) does not replace the canonical error code', async () => {
      const { callOneMin } = await import('../utils/api-client.js');
      const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
      const failure = Object.assign(new Error('rename failed'), { code: 'EPERM' });
      callOneMin.mockRejectedValueOnce(failure);
      const res = await request(app).post('/api/chat').send({ prompt: 'hello' });
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('job status normalisation', () => {
    test('a completed image job without any asset URL is an upstream error', () => {
      expect(() => normalizeOneMinJobStatus({ text: '<html>maintenance</html>' }, 'j1', 'image')).toThrow(
        /without an asset URL/,
      );
      expect(() => normalizeOneMinJobStatus({}, 'j2', 'video')).toThrow(/without an asset URL/);
      // LLM jobs return text, not assets.
      expect(normalizeOneMinJobStatus({ text: 'answer' }, 'j3', 'llm').status).toBe('completed');
      expect(
        normalizeOneMinJobStatus(
          { aiRecord: { status: 'SUCCESS', temporaryUrl: 'https://x/y.png' } },
          'j4',
          'image',
        ).urls,
      ).toEqual(['https://x/y.png']);
    });
  });

  describe('SSE framing', () => {
    const streamResponse = (chunks) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );

    test('a CR-only stream produces the same blocks and text as LF', async () => {
      const crBlocks = [];
      for await (const block of readSseBlocks(streamResponse(['event: content\rdata: {"a":1}\r\r']))) {
        crBlocks.push(block);
      }
      expect(crBlocks).toEqual(['event: content\ndata: {"a":1}']);

      // A CRLF split across two chunks must not create a false blank line.
      const splitBlocks = [];
      for await (const block of readSseBlocks(
        streamResponse(['data: {"a":1}\r', '\ndata: {"b":2}\r\n\r\n']),
      )) {
        splitBlocks.push(block);
      }
      expect(splitBlocks).toEqual(['data: {"a":1}\ndata: {"b":2}']);

      const result = await consumeOpenAiSseStream(
        streamResponse([
          'event: content\rdata: {"choices":[{"delta":{"content":"hi"}}]}\r\rdata: [DONE]\r\r',
        ]),
        { onContent: () => {} },
      );
      expect(result.text).toBe('hi');
      expect(result.sawDone).toBe(true);
      expect(result.sawError).toBe(false);
    });
  });

  describe('bounded ranged reads', () => {
    test('enforces the byte budget and rejects oversized single lines', async () => {
      const file = path.join(tmpDir, 'big.log');
      await fs.writeFile(file, Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n'), 'utf8');

      await expect(readSpecificLines(file, 1, undefined, { maxBytes: 10 })).rejects.toMatchObject({
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });

      const wide = path.join(tmpDir, 'wide.txt');
      await fs.writeFile(wide, 'x'.repeat(5000), 'utf8');
      await expect(readSpecificLines(wide, 1, 1, { maxBytes: 100 })).rejects.toMatchObject({
        status: 413,
      });
    });

    test('keeps CRLF out of the content, splits legacy CR-only files, and honours an abort signal', async () => {
      const file = path.join(tmpDir, 'crlf.txt');
      await fs.writeFile(file, 'a\r\nb\r\nc\r\n', 'utf8');
      expect(await readSpecificLines(file, 1, 2)).toBe('a\nb');

      const crOnly = path.join(tmpDir, 'cr-only.txt');
      await fs.writeFile(crOnly, 'one\rtwo\rthree', 'utf8');
      expect(await readSpecificLines(crOnly, 1, 2)).toBe('one\ntwo');
      expect(await readSpecificLines(crOnly, 3, 3)).toBe('three');

      const emptyLines = path.join(tmpDir, 'empty-lines.txt');
      await fs.writeFile(emptyLines, 'a\n\nb\n', 'utf8');
      expect(await readSpecificLines(emptyLines, 1, 3)).toBe('a\n\nb');

      const controller = new AbortController();
      controller.abort();
      await expect(readSpecificLines(file, 1, 2, { signal: controller.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
    });
  });

  describe('protected directory trees', () => {
    test('nested .git is protected for read and write; nested node_modules/.github are write-only protected', () => {
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();
      const nestedGit = path.join(tmpDir, 'packages', 'app', '.git', 'hooks', 'pre-commit');
      expect(isProtectedPath(nestedGit)).toBe(true);
      expect(isWriteProtectedPath(nestedGit)).toBe(true);
      expect(isProtectedPath(path.join(tmpDir, 'packages', 'app', '.git', 'config'))).toBe(true);

      const workflow = path.join(tmpDir, 'packages', 'app', '.github', 'workflows', 'ci.yml');
      expect(isWriteProtectedPath(workflow)).toBe(true);
      expect(isProtectedPath(workflow)).toBe(false);

      const dep = path.join(tmpDir, 'packages', 'app', 'node_modules', 'x', 'index.js');
      expect(isWriteProtectedPath(dep)).toBe(true);
      expect(isProtectedPath(dep)).toBe(false);

      expect(isProtectedPath(path.join(tmpDir, 'packages', 'app', 'src', 'index.js'))).toBe(false);
    });
  });

  describe('image parameter coercion', () => {
    test('plain decimal strings are accepted, hex/exponent forms are rejected', () => {
      const descriptors = [{ key: 'steps', type: 'number', integer: true, min: 1, max: 100 }];
      expect(validateParamValues(descriptors, { steps: '12' })).toMatchObject({ values: { steps: 12 } });
      expect(validateParamValues(descriptors, { steps: '0x10' }).issues).toBeDefined();
      expect(validateParamValues(descriptors, { steps: '1e1' }).issues).toBeDefined();
    });
  });

  describe('oneforall token and video payloads', () => {
    test('a boolean requestedMaxTokens falls back to the task default instead of 1', () => {
      expect(resolveOneForAllMaxTokens({ task: 'autocomplete', requestedMaxTokens: true })).toBe(256);
      expect(resolveOneForAllMaxTokens({ task: 'chat', requestedMaxTokens: 500 })).toBe(500);
      expect(resolveOneForAllMaxTokens({ task: 'inline', requestedMaxTokens: 0.5 })).toBe(1);
    });

    test('kling TEXT_TO_VIDEO always carries a prompt and sora rejects unsupported ratios', () => {
      const kling = buildOneMinVideoPayload({ model: 'kling', prompt: '   ' });
      expect(kling.type).toBe('TEXT_TO_VIDEO');
      expect(kling.promptObject.prompt).toBe('Animate this scene smoothly');

      const imageOnly = buildOneMinVideoPayload({
        model: 'kling',
        prompt: '',
        imageUrl: 'images/in.png',
      });
      expect(imageOnly.type).toBe('IMAGE_TO_VIDEO');
      expect(imageOnly.promptObject).not.toHaveProperty('prompt');

      expect(
        buildOneMinVideoPayload({ model: 'sora-2', prompt: 'x', aspect_ratio: '9:16' }).promptObject.size,
      ).toBe('720x1280');
      expect(() => buildOneMinVideoPayload({ model: 'sora-2', prompt: 'x', aspect_ratio: '1:1' })).toThrow(
        /not supported by sora/,
      );
    });
  });
});
