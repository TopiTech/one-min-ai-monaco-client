/**
 * Integration tests for /api/fs/* routes.
 *
 * Covers: list, read, write, create, delete, rename, config, roots,
 * workspace/select, drives — with protection checks.
 */
import { jest } from '@jest/globals';
import request from 'supertest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { clearAllowedRootsCache } from '../utils/fs-guard.js';

jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(),
  extractText: jest.fn((d) => d?.result || JSON.stringify(d)),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((d) => ({
    key: d?.asset?.key || '',
    url: '',
    raw: d,
  })),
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

describe('FS Routes', () => {
  let app;
  let tmpDir;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-route-test-'));
    // Include tmpDir in ALLOWED_ROOTS so fs routes can access it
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

  // ----------------------------------------------------------------
  // GET /api/fs/config
  // ----------------------------------------------------------------
  describe('GET /api/fs/config', () => {
    test('returns root and allowedRoots', async () => {
      const res = await request(app).get('/api/fs/config');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('root');
      expect(res.body).toHaveProperty('allowedRoots');
      expect(Array.isArray(res.body.allowedRoots)).toBe(true);
    });
  });

  // ----------------------------------------------------------------
  // GET /api/fs/roots
  // ----------------------------------------------------------------
  describe('GET /api/fs/roots', () => {
    test('returns roots array', async () => {
      const res = await request(app).get('/api/fs/roots');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.roots)).toBe(true);
      expect(res.body.roots.length).toBeGreaterThan(0);
    });
  });

  // ----------------------------------------------------------------
  // GET /api/fs/list
  // ----------------------------------------------------------------
  describe('GET /api/fs/list', () => {
    test('lists directory contents', async () => {
      const res = await request(app).get('/api/fs/list').query({ dir: tmpDir });
      expect(res.status).toBe(200);
      // The route returns the canonical (real) path, which differs from the
      // requested path when os.tmpdir() uses a Windows 8.3 short name.
      expect(res.body).toHaveProperty('dir', await fs.realpath(tmpDir));
      expect(Array.isArray(res.body.items)).toBe(true);
    });

    test('defaults to root when no dir specified', async () => {
      const res = await request(app).get('/api/fs/list');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('items');
    });
  });

  // ----------------------------------------------------------------
  // POST /api/fs/write + GET /api/fs/read round-trip
  // ----------------------------------------------------------------
  describe('POST /api/fs/write + GET /api/fs/read', () => {
    test('writes and reads back a file', async () => {
      const filePath = path.join(tmpDir, 'roundtrip.txt');
      const content = 'hello fs routes\n';

      const writeRes = await request(app).post('/api/fs/write').send({ path: filePath, content });
      expect(writeRes.status).toBe(200);
      expect(writeRes.body.ok).toBe(true);

      const readRes = await request(app).get('/api/fs/read').query({ path: filePath });
      expect(readRes.status).toBe(200);
      expect(readRes.body.content).toBe(content);
      expect(readRes.body.writable).toBe(true);
    });

    test('reads a specific slice of lines when startLine and/or endLine are provided', async () => {
      const filePath = path.join(tmpDir, 'slicetrip.txt');
      const content = 'line1\nline2\nline3\nline4\nline5';

      await request(app).post('/api/fs/write').send({ path: filePath, content });

      // startLine and endLine both set
      let readRes = await request(app)
        .get('/api/fs/read')
        .query({ path: filePath, startLine: 2, endLine: 4 });
      expect(readRes.status).toBe(200);
      expect(readRes.body.content).toBe('line2\nline3\nline4');

      // only startLine set
      readRes = await request(app).get('/api/fs/read').query({ path: filePath, startLine: 3 });
      expect(readRes.status).toBe(200);
      expect(readRes.body.content).toBe('line3\nline4\nline5');

      // only endLine set
      readRes = await request(app).get('/api/fs/read').query({ path: filePath, endLine: 2 });
      expect(readRes.status).toBe(200);
      expect(readRes.body.content).toBe('line1\nline2');
    });

    test('rejects invalid startLine and endLine values', async () => {
      const filePath = path.join(tmpDir, 'slicetrip.txt');
      await request(app).post('/api/fs/write').send({ path: filePath, content: 'a\nb' });

      // startLine > endLine
      let res = await request(app).get('/api/fs/read').query({ path: filePath, startLine: 3, endLine: 2 });
      expect(res.status).toBe(400);

      // startLine 0
      res = await request(app).get('/api/fs/read').query({ path: filePath, startLine: 0 });
      expect(res.status).toBe(400);

      // endLine negative
      res = await request(app).get('/api/fs/read').query({ path: filePath, endLine: -1 });
      expect(res.status).toBe(400);

      // float
      res = await request(app).get('/api/fs/read').query({ path: filePath, startLine: 1.5 });
      expect(res.status).toBe(400);
    });

    test('read rejects missing path', async () => {
      const res = await request(app).get('/api/fs/read');
      expect(res.status).toBe(400);
    });

    test('read rejects file exceeding maxFileReadSize with 413', async () => {
      const filePath = path.join(tmpDir, 'large-read.txt');
      const content = 'a'.repeat(20); // 20 bytes
      await fs.writeFile(filePath, content);

      const { serverConfig } = await import('../config/server.js');
      const originalMaxFileReadSize = serverConfig.maxFileReadSize;
      serverConfig.maxFileReadSize = 10; // Set limit to 10 bytes

      try {
        const res = await request(app).get('/api/fs/read').query({ path: filePath });
        expect(res.status).toBe(413);
        expect(res.body.error).toContain('exceeds maximum read size');
      } finally {
        serverConfig.maxFileReadSize = originalMaxFileReadSize;
      }
    });

    test('write rejects missing path', async () => {
      const res = await request(app).post('/api/fs/write').send({ content: 'x' });
      expect(res.status).toBe(400);
    });

    test('write rejects missing content', async () => {
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: path.join(tmpDir, 'x.txt') });
      expect(res.status).toBe(400);
    });
  });

  // ----------------------------------------------------------------
  // POST /api/fs/create
  // ----------------------------------------------------------------
  describe('POST /api/fs/create', () => {
    test('creates a file with content', async () => {
      const filePath = path.join(tmpDir, 'created.txt');
      const res = await request(app)
        .post('/api/fs/create')
        .send({ path: filePath, type: 'file', content: 'created' });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      const content = await fs.readFile(filePath, 'utf-8');
      expect(content).toBe('created');
    });

    test('creates a directory', async () => {
      const dirPath = path.join(tmpDir, 'new-dir');
      const res = await request(app).post('/api/fs/create').send({ path: dirPath, type: 'directory' });
      expect(res.status).toBe(200);
      expect(res.body.type).toBe('directory');

      const stat = await fs.stat(dirPath);
      expect(stat.isDirectory()).toBe(true);
    });
  });

  // ----------------------------------------------------------------
  // POST /api/fs/delete
  // ----------------------------------------------------------------
  describe('POST /api/fs/delete', () => {
    test('deletes a file', async () => {
      const filePath = path.join(tmpDir, 'to-delete.txt');
      await fs.writeFile(filePath, 'delete me');

      const res = await request(app).post('/api/fs/delete').send({ path: filePath });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      await expect(fs.access(filePath)).rejects.toThrow();
    });

    test('deletes a symlink without deleting the target directory or its contents', async () => {
      const targetDir = path.join(tmpDir, 'symlink-target-dir');
      await fs.mkdir(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, 'keep-me.txt');
      await fs.writeFile(targetFile, 'do not delete');

      const linkDir = path.join(tmpDir, 'symlink-to-dir');
      try {
        await fs.symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        // Skip if symlinks cannot be created in environment
        return;
      }

      const res = await request(app).post('/api/fs/delete').send({ path: linkDir });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      // Link must be deleted
      await expect(fs.lstat(linkDir)).rejects.toThrow();

      // Target directory and its contents must still exist!
      const targetStat = await fs.stat(targetDir);
      expect(targetStat.isDirectory()).toBe(true);
      const targetContent = await fs.readFile(targetFile, 'utf-8');
      expect(targetContent).toBe('do not delete');
    });

    test('rejects missing path', async () => {
      const res = await request(app).post('/api/fs/delete').send({});
      expect(res.status).toBe(400);
    });
  });

  // ----------------------------------------------------------------
  // POST /api/fs/rename
  // ----------------------------------------------------------------
  describe('POST /api/fs/rename', () => {
    test('renames a file', async () => {
      const oldPath = path.join(tmpDir, 'old.txt');
      const newPath = path.join(tmpDir, 'new.txt');
      await fs.writeFile(oldPath, 'rename me');

      const res = await request(app).post('/api/fs/rename').send({ oldPath, newPath });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      const content = await fs.readFile(newPath, 'utf-8');
      expect(content).toBe('rename me');
      await expect(fs.access(oldPath)).rejects.toThrow();
    });

    test('renames a symlink without moving or modifying the target directory', async () => {
      const targetDir = path.join(tmpDir, 'rename-symlink-target');
      await fs.mkdir(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, 'inside.txt');
      await fs.writeFile(targetFile, 'preserve this');

      const oldLink = path.join(tmpDir, 'symlink-old');
      const newLink = path.join(tmpDir, 'symlink-new');
      try {
        await fs.symlink(targetDir, oldLink, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }

      const res = await request(app).post('/api/fs/rename').send({ oldPath: oldLink, newPath: newLink });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      // Old link must be gone, new link must exist
      await expect(fs.lstat(oldLink)).rejects.toThrow();
      const newLinkLstat = await fs.lstat(newLink);
      expect(newLinkLstat.isSymbolicLink()).toBe(true);

      // Target directory must still exist untouched
      const targetContent = await fs.readFile(targetFile, 'utf-8');
      expect(targetContent).toBe('preserve this');
    });

    test('rejects missing parameters', async () => {
      const res = await request(app).post('/api/fs/rename').send({ oldPath: '/a' });
      expect(res.status).toBe(400);
    });
  });

  // ----------------------------------------------------------------
  // Protection checks
  // ----------------------------------------------------------------
  describe('Protection checks', () => {
    test('read blocks protected .env path', async () => {
      const res = await request(app).get('/api/fs/read').query({ path: '.env' });
      expect(res.status).toBe(403);
    });

    test('read blocks protected agent persistence paths', async () => {
      const appDataFile = path.join(tmpDir, '.onemin-ai', 'data', 'agent_sessions.json');
      await fs.mkdir(path.dirname(appDataFile), { recursive: true });
      await fs.writeFile(appDataFile, '{}', 'utf-8');

      const res = await request(app).get('/api/fs/read').query({ path: appDataFile });
      expect(res.status).toBe(403);
    });

    test('write blocks protected server.js path', async () => {
      const res = await request(app).post('/api/fs/write').send({ path: 'server.js', content: 'bad' });
      expect(res.status).toBe(403);
    });

    test('write blocks protected middlewares/ path', async () => {
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: 'middlewares/auth.js', content: 'bad' });
      expect(res.status).toBe(403);
    });

    test('write blocks protected services/ path', async () => {
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: 'services/command-runner.js', content: 'bad' });
      expect(res.status).toBe(403);
    });

    test('write blocks protected .github/ path', async () => {
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: '.github/workflows/ci.yml', content: 'bad' });
      expect(res.status).toBe(403);
    });

    test('write blocks protected root configs and docs', async () => {
      const res1 = await request(app)
        .post('/api/fs/write')
        .send({ path: 'eslint.config.js', content: 'bad' });
      expect(res1.status).toBe(403);
      const res2 = await request(app).post('/api/fs/write').send({ path: 'SECURITY.md', content: 'bad' });
      expect(res2.status).toBe(403);
      const res3 = await request(app).post('/api/fs/write').send({ path: 'README.ja.md', content: 'bad' });
      expect(res3.status).toBe(403);
    });

    test('read marks protected write paths as read-only', async () => {
      const res = await request(app).get('/api/fs/read').query({ path: 'server.js' });
      expect(res.status).toBe(200);
      expect(res.body.writable).toBe(false);
    });

    test('delete blocks protected package.json path', async () => {
      const res = await request(app).post('/api/fs/delete').send({ path: 'package.json' });
      expect(res.status).toBe(403);
    });

    test('rename blocks protected utils/ path', async () => {
      const res = await request(app)
        .post('/api/fs/rename')
        .send({ oldPath: 'utils/api-client.js', newPath: path.join(tmpDir, 'moved.js') });
      expect(res.status).toBe(403);
    });

    test('read blocks binary files', async () => {
      const binPath = path.join(tmpDir, 'image.png');
      // Write a file with a PNG magic header
      await fs.writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
      const res = await request(app).get('/api/fs/read').query({ path: binPath });
      expect(res.status).toBe(400);
    });

    // SEC-TOCTOU-REGRESSION-1: Write to non-existent path outside allowed roots must be blocked.
    // This tests that getSafeRealPath validates the resolved path even when the target
    // file does not exist yet.
    test('write rejects non-existent path outside allowed roots', async () => {
      const outsidePath = path.join(path.dirname(tmpDir), 'outside-write.txt');
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: outsidePath, content: 'should fail' });
      expect(res.status).toBe(403);
    });

    // SEC-TOCTOU-REGRESSION-2: Create file at non-existent path within allowed roots succeeds.
    test('create accepts non-existent path within allowed roots', async () => {
      const newFilePath = path.join(tmpDir, 'newdir', 'newfile.txt');
      const res = await request(app)
        .post('/api/fs/create')
        .send({ path: newFilePath, type: 'file', content: 'created' });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    // SEC-TOCTOU-REGRESSION-3: Path traversal via non-existent directory must be blocked.
    test('write rejects path traversal via non-existent directory', async () => {
      const traversalPath = path.join(tmpDir, 'nonexistent', '..', '..', 'etc', 'passwd');
      const res = await request(app)
        .post('/api/fs/write')
        .send({ path: traversalPath, content: 'should fail' });
      expect(res.status).toBe(403);
    });

    test('returns 404/400 on missing or file-as-directory paths and blocks symlink escapes in list and workspace/select', async () => {
      const filePath = path.join(tmpDir, 'regular.txt');
      await fs.writeFile(filePath, 'hello', 'utf-8');

      // Missing paths -> 404
      expect(
        (
          await request(app)
            .get('/api/fs/list')
            .query({ dir: path.join(tmpDir, 'missing') })
        ).status,
      ).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/fs/workspace/select')
            .send({ dir: path.join(tmpDir, 'missing') })
        ).status,
      ).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/fs/delete')
            .send({ path: path.join(tmpDir, 'missing.txt') })
        ).status,
      ).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/fs/rename')
            .send({ oldPath: path.join(tmpDir, 'missing.txt'), newPath: path.join(tmpDir, 'new.txt') })
        ).status,
      ).toBe(404);

      // Regular file passed as directory -> 400
      expect((await request(app).get('/api/fs/list').query({ dir: filePath })).status).toBe(400);
      expect((await request(app).post('/api/fs/workspace/select').send({ dir: filePath })).status).toBe(400);

      // Symlink escaping ALLOWED_ROOTS -> 403
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-route-outside-'));
      try {
        const escapeLink = path.join(tmpDir, 'escape-link');
        let created = false;
        try {
          await fs.symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
          created = true;
        } catch {
          created = false;
        }
        if (created) {
          expect((await request(app).get('/api/fs/list').query({ dir: escapeLink })).status).toBe(403);
          expect((await request(app).post('/api/fs/workspace/select').send({ dir: escapeLink })).status).toBe(
            403,
          );
          expect(
            (await request(app).post('/api/fs/write').send({ path: escapeLink, content: 'x' })).status,
          ).toBe(403);
          expect(
            (await request(app).post('/api/fs/create').send({ path: escapeLink, type: 'file', content: 'x' }))
              .status,
          ).toBe(403);
        }
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
      }

      // Writing file content onto an existing directory yields 400
      const existingDir = path.join(tmpDir, 'existing-dir');
      await fs.mkdir(existingDir, { recursive: true });
      expect(
        (await request(app).post('/api/fs/write').send({ path: existingDir, content: 'oops' })).status,
      ).toBe(400);

      // Renaming a symlink onto a non-empty directory maps fs error consistently to 400
      const targetForLink = path.join(tmpDir, 'rename-link-src-target');
      const nonEmptyDest = path.join(tmpDir, 'rename-link-nonempty-dest');
      const srcLink = path.join(tmpDir, 'rename-err-link');
      await fs.mkdir(targetForLink, { recursive: true });
      await fs.mkdir(nonEmptyDest, { recursive: true });
      await fs.writeFile(path.join(nonEmptyDest, 'keep.txt'), 'keep');
      let linkCreated;
      try {
        await fs.symlink(targetForLink, srcLink, process.platform === 'win32' ? 'junction' : 'dir');
        linkCreated = true;
      } catch {
        linkCreated = false;
      }
      if (linkCreated) {
        const renameErrRes = await request(app)
          .post('/api/fs/rename')
          .send({ oldPath: srcLink, newPath: nonEmptyDest });
        expect(renameErrRes.status).toBe(400);
      }
    });

    test('POST /api/fs/create rejects existing files without overwriting and POST /api/fs/rename returns 400 on missing dest parent', async () => {
      const existingFile = path.join(tmpDir, 'keep-me.txt');
      await fs.writeFile(existingFile, 'precious data', 'utf-8');

      const createRes = await request(app)
        .post('/api/fs/create')
        .send({ path: existingFile, type: 'file', content: '' });
      expect(createRes.status).toBe(400);
      expect(await fs.readFile(existingFile, 'utf-8')).toBe('precious data');

      const renameMissingParentRes = await request(app)
        .post('/api/fs/rename')
        .send({ oldPath: existingFile, newPath: path.join(tmpDir, 'nonexistent-dir', 'dest.txt') });
      expect(renameMissingParentRes.status).toBe(400);
    });

    test('POST /api/fs/create rejects existing directory and POST /api/fs/rename blocks overwriting existing files', async () => {
      const existingDir = path.join(tmpDir, 'already-exists-dir');
      await fs.mkdir(existingDir, { recursive: true });
      const dirRes = await request(app).post('/api/fs/create').send({ path: existingDir, type: 'directory' });
      expect(dirRes.status).toBe(400);

      const src = path.join(tmpDir, 'src.txt');
      const dest = path.join(tmpDir, 'dest.txt');
      await fs.writeFile(src, 'source-data', 'utf-8');
      await fs.writeFile(dest, 'precious-dest-data', 'utf-8');

      const renameRes = await request(app).post('/api/fs/rename').send({ oldPath: src, newPath: dest });
      expect(renameRes.status).toBe(400);
      expect(await fs.readFile(dest, 'utf-8')).toBe('precious-dest-data');
      expect(await fs.readFile(src, 'utf-8')).toBe('source-data');
    });

    test('GET /api/fs/list does not set truncated: true when only protected entries remain', async () => {
      const { serverConfig } = await import('../config/server.js');
      const prevMax = serverConfig.fsMaxListEntries;
      serverConfig.fsMaxListEntries = 2;
      const listDir = path.join(tmpDir, 'list-trunc-test');
      await fs.mkdir(listDir, { recursive: true });
      await fs.writeFile(path.join(listDir, 'a.txt'), 'a');
      await fs.writeFile(path.join(listDir, 'b.txt'), 'b');
      await fs.writeFile(path.join(listDir, '.env'), 'SECRET=1');

      try {
        const res = await request(app).get('/api/fs/list').query({ dir: listDir });
        expect(res.status).toBe(200);
        expect(res.body.items).toHaveLength(2);
        expect(res.body.truncated).toBe(false);
      } finally {
        serverConfig.fsMaxListEntries = prevMax;
      }
    });

    test('rejects oversized dir/path parameters over 4096 chars on list, select, and read', async () => {
      const longPath = 'a/'.repeat(2100);
      const listRes = await request(app).get('/api/fs/list').query({ dir: longPath });
      expect(listRes.status).toBe(400);

      const selectRes = await request(app).post('/api/fs/workspace/select').send({ dir: longPath });
      expect(selectRes.status).toBe(400);

      const readRes = await request(app).get('/api/fs/read').query({ path: longPath });
      expect(readRes.status).toBe(400);
    });
  });

  describe('POST /api/fs/rename case-only and collision regressions', () => {
    test('preserves target casing for case-only renames and blocks colliding existing destinations', async () => {
      const upperPath = path.join(tmpDir, 'CaseFile.txt');
      const lowerPath = path.join(tmpDir, 'casefile.txt');
      await fs.writeFile(upperPath, 'case rename content');

      const res = await request(app).post('/api/fs/rename').send({
        oldPath: upperPath,
        newPath: lowerPath,
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(path.basename(res.body.newPath)).toBe('casefile.txt');

      const entries = await fs.readdir(tmpDir);
      expect(entries).toContain('casefile.txt');
      expect(await fs.readFile(lowerPath, 'utf-8')).toBe('case rename content');

      const existingOther = path.join(tmpDir, 'existing-other.txt');
      await fs.writeFile(existingOther, 'keep me intact');
      const collisionRes = await request(app).post('/api/fs/rename').send({
        oldPath: lowerPath,
        newPath: existingOther,
      });
      expect(collisionRes.status).toBe(400);
      expect(await fs.readFile(lowerPath, 'utf-8')).toBe('case rename content');
      expect(await fs.readFile(existingOther, 'utf-8')).toBe('keep me intact');

      const hardLinkPath = path.join(tmpDir, 'hardlink-other.txt');
      let linked = false;
      try {
        await fs.link(lowerPath, hardLinkPath);
        linked = true;
      } catch {
        // Hard links may not be permitted in all environments
      }
      if (linked) {
        const hardLinkRes = await request(app).post('/api/fs/rename').send({
          oldPath: lowerPath,
          newPath: hardLinkPath,
        });
        expect(hardLinkRes.status).toBe(400);
        expect(await fs.readFile(hardLinkPath, 'utf-8')).toBe('case rename content');
      }
    });
  });
});
