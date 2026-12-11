/**
 * Unit tests for fs-guard utility
 */

import {
  validatePath,
  PROJECT_ROOT,
  getAllowedRoots,
  getDefaultRoot,
  isProtectedPath,
  isWriteProtectedPath,
  isProtectedPathForListing,
  assertNotProtectedPath,
  assertNotWriteProtectedPath,
  clearAllowedRootsCache,
  getSafeRealPath,
} from '../utils/fs-guard.js';
import { atomicWriteTextFile } from '../utils/fs-utils.js';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

describe('fs-guard', () => {
  describe('PROJECT_ROOT', () => {
    test('should be an absolute path', () => {
      expect(path.isAbsolute(PROJECT_ROOT)).toBe(true);
    });
  });

  describe('getAllowedRoots', () => {
    const originalEnv = process.env.ALLOWED_ROOTS;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should return only PROJECT_ROOT when ALLOWED_ROOTS is not set', () => {
      delete process.env.ALLOWED_ROOTS;
      const roots = getAllowedRoots();
      expect(roots).toEqual([PROJECT_ROOT]);
    });

    test('should return only PROJECT_ROOT when ALLOWED_ROOTS is empty', () => {
      process.env.ALLOWED_ROOTS = '';
      const roots = getAllowedRoots();
      expect(roots).toEqual([PROJECT_ROOT]);
    });

    test('should parse comma-separated ALLOWED_ROOTS and include PROJECT_ROOT', () => {
      process.env.ALLOWED_ROOTS = '/tmp,/home';
      const roots = getAllowedRoots();
      expect(roots).toContain(PROJECT_ROOT);
      expect(roots).toContain(path.resolve('/tmp'));
      expect(roots).toContain(path.resolve('/home'));
    });

    test('should always include PROJECT_ROOT as first entry', () => {
      process.env.ALLOWED_ROOTS = '/tmp';
      const roots = getAllowedRoots();
      expect(roots[0]).toBe(PROJECT_ROOT);
    });

    test('deduplicates duplicate roots including Windows case-insensitive PROJECT_ROOT variants', () => {
      const altProjectRoot =
        process.platform === 'win32'
          ? `${PROJECT_ROOT[0] === PROJECT_ROOT[0].toLowerCase() ? PROJECT_ROOT[0].toUpperCase() : PROJECT_ROOT[0].toLowerCase()}${PROJECT_ROOT.slice(1)}`
          : PROJECT_ROOT;
      const customA = path.resolve('/custom/root-a');
      const customADup =
        process.platform === 'win32' ? `${customA[0].toLowerCase()}${customA.slice(1)}` : customA;
      process.env.ALLOWED_ROOTS = `${altProjectRoot},${customA},${customADup}`;
      const roots = getAllowedRoots();
      expect(roots).toEqual([PROJECT_ROOT, customA]);
    });
  });

  describe('getDefaultRoot', () => {
    const originalEnv = process.env.ALLOWED_ROOTS;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should return PROJECT_ROOT when no custom roots', () => {
      delete process.env.ALLOWED_ROOTS;
      expect(getDefaultRoot()).toBe(PROJECT_ROOT);
    });

    test('should return first custom root when set', () => {
      process.env.ALLOWED_ROOTS = '/custom/root';
      expect(getDefaultRoot()).toBe(path.resolve('/custom/root'));
    });

    test('skips Windows case-variant of PROJECT_ROOT when picking default root', () => {
      const altProjectRoot =
        process.platform === 'win32'
          ? `${PROJECT_ROOT[0] === PROJECT_ROOT[0].toLowerCase() ? PROJECT_ROOT[0].toUpperCase() : PROJECT_ROOT[0].toLowerCase()}${PROJECT_ROOT.slice(1)}`
          : PROJECT_ROOT;
      process.env.ALLOWED_ROOTS = `${altProjectRoot},/custom/next`;
      expect(getDefaultRoot()).toBe(path.resolve('/custom/next'));

      process.env.ALLOWED_ROOTS = altProjectRoot;
      expect(getDefaultRoot()).toBe(PROJECT_ROOT);
    });
  });

  describe('isProtectedPath', () => {
    test('should identify protected project files and directories', () => {
      expect(isProtectedPath(path.join(PROJECT_ROOT, '.env'))).toBe(true);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'node_modules', 'left-pad'))).toBe(true);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'package.json'))).toBe(true);
      expect(isProtectedPath(path.join(PROJECT_ROOT, '.gitignore'))).toBe(true);
    });

    test('should allow reading normal project source paths', () => {
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'server.js'))).toBe(false);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'utils', 'fs-guard.js'))).toBe(false);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'public', 'app.js'))).toBe(false);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'src', 'app.js'))).toBe(false);
      expect(isProtectedPath(path.join(PROJECT_ROOT, 'workspace', 'notes.txt'))).toBe(false);
    });

    test('should identify protected files within custom allowed roots', () => {
      const originalEnv = process.env.ALLOWED_ROOTS;
      process.env.ALLOWED_ROOTS = '/tmp-custom-root';
      clearAllowedRootsCache();
      const customRoot = path.resolve('/tmp-custom-root');

      expect(isProtectedPath(path.join(customRoot, '.env'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'node_modules', 'foo'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'package.json'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'src', 'app.js'))).toBe(false);

      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    // B-3: glob-based protection should catch the new patterns and
    // also avoid false positives on lookalikes.
    test('matches new glob-based protections (secrets.json, .npmrc, *.pem)', () => {
      const originalEnv = process.env.ALLOWED_ROOTS;
      process.env.ALLOWED_ROOTS = '/tmp-custom-root';
      clearAllowedRootsCache();
      const customRoot = path.resolve('/tmp-custom-root');

      expect(isProtectedPath(path.join(customRoot, 'secrets.json'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, '.npmrc'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'private.pem'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'certs', 'private.pem'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'env', '.env.production'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'config', 'credentials.json'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'npm', '.npmrc'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, 'id_rsa'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, '.mimocode', 'data', 'agent_sessions.json'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, '.onemin-ai', 'data', 'agent_sessions.json'))).toBe(true);
      expect(isProtectedPath(path.join(customRoot, '.commandcode', 'state.json'))).toBe(true);
      // Should not be protected
      expect(isProtectedPath(path.join(customRoot, 'src', 'app.js'))).toBe(false);
      expect(isProtectedPath(path.join(customRoot, 'src', 'secrets-archive.txt'))).toBe(false);

      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('write protection also covers new glob patterns', () => {
      const originalEnv = process.env.ALLOWED_ROOTS;
      process.env.ALLOWED_ROOTS = '/tmp-custom-root';
      clearAllowedRootsCache();
      const customRoot = path.resolve('/tmp-custom-root');

      expect(isWriteProtectedPath(path.join(customRoot, 'private.pem'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'certs', 'private.key'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'env', '.env.local'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'config', 'credentials.json'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'id_rsa'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, '.mimocode', 'data', 'pending_commands.json'))).toBe(
        true,
      );
      expect(isWriteProtectedPath(path.join(customRoot, '.onemin-ai', 'data', 'pending_commands.json'))).toBe(
        true,
      );
      expect(isWriteProtectedPath(path.join(customRoot, '.commandcode', 'state.json'))).toBe(true);
      // deep paths under utils/ stay protected via `**`
      expect(isWriteProtectedPath(path.join(customRoot, 'utils', 'deep', 'nested', 'file.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'src', 'app.js'))).toBe(false);

      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should throw 403 for protected paths', () => {
      try {
        assertNotProtectedPath(path.join(PROJECT_ROOT, 'package.json'));
      } catch (err) {
        expect(err.status).toBe(403);
      }
    });
  });

  describe('isProtectedPathForListing', () => {
    const originalEnv = process.env.ALLOWED_ROOTS;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should allow listing the default allowed root itself', () => {
      delete process.env.ALLOWED_ROOTS;
      expect(isProtectedPathForListing(PROJECT_ROOT)).toBe(false);
    });

    test('should allow listing a custom allowed root itself', () => {
      process.env.ALLOWED_ROOTS = '/custom/root';
      const customRoot = path.resolve('/custom/root');
      expect(isProtectedPathForListing(customRoot)).toBe(false);
    });

    test('should block listing protected prefixes inside allowed roots', () => {
      delete process.env.ALLOWED_ROOTS;
      expect(isProtectedPathForListing(path.join(PROJECT_ROOT, '.git'))).toBe(true);
      expect(isProtectedPathForListing(path.join(PROJECT_ROOT, 'node_modules', 'pkg'))).toBe(true);
    });

    test('should block protected prefixes inside custom allowed roots', () => {
      process.env.ALLOWED_ROOTS = '/custom/root';
      const customRoot = path.resolve('/custom/root');
      expect(isProtectedPathForListing(path.join(customRoot, '.env'))).toBe(true);
      expect(isProtectedPathForListing(path.join(customRoot, 'src', 'app.js'))).toBe(false);
    });
  });

  describe('isWriteProtectedPath', () => {
    test('should protect source and project infrastructure from destructive operations', () => {
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'server.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'utils', 'fs-guard.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'routes', 'fs.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'public', 'app.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'tests', 'fs-guard.test.js'))).toBe(true);
      // Hardened write protection for server modules, configs, and root files
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'middlewares', 'auth.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'middlewares', 'security.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'services', 'command-runner.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'services', 'asset-proxy.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'eslint.config.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'tsconfig.json'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, '.prettierrc'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, '.prettierignore'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'README.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'README.ja.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'README.en.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'SECURITY.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'ARCHITECTURE.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'CHANGELOG.md'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'LICENSE'))).toBe(true);
    });

    test('should allow normal writable project paths including sub-folder readmes', () => {
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'src', 'app.js'))).toBe(false);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'workspace', 'notes.txt'))).toBe(false);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'workspace', 'README.md'))).toBe(false);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'src', 'docs', 'README.md'))).toBe(false);
    });

    test('should identify write-protected files within custom allowed roots', () => {
      const originalEnv = process.env.ALLOWED_ROOTS;
      process.env.ALLOWED_ROOTS = '/tmp-custom-root';
      clearAllowedRootsCache();
      const customRoot = path.resolve('/tmp-custom-root');

      expect(isWriteProtectedPath(path.join(customRoot, '.env'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'server.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'utils', 'fs-guard.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'node_modules', 'foo'))).toBe(true);
      expect(isWriteProtectedPath(path.join(customRoot, 'src', 'app.js'))).toBe(false);

      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should throw 403 for write-protected paths', () => {
      try {
        assertNotWriteProtectedPath(path.join(PROJECT_ROOT, 'server.js'));
      } catch (err) {
        expect(err.status).toBe(403);
      }
    });
  });

  describe('validatePath', () => {
    const originalEnv = process.env.ALLOWED_ROOTS;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
    });

    test('should accept valid path within project root', () => {
      delete process.env.ALLOWED_ROOTS;
      const testPath = path.join(PROJECT_ROOT, 'test-file.txt');
      expect(validatePath(testPath)).toBe(testPath);
    });

    test('should accept project root itself', () => {
      delete process.env.ALLOWED_ROOTS;
      expect(validatePath(PROJECT_ROOT)).toBe(PROJECT_ROOT);
    });

    test('should reject path within parent directory (narrow default)', () => {
      delete process.env.ALLOWED_ROOTS;
      const testPath = path.join(path.dirname(PROJECT_ROOT), 'test-file.txt');
      expect(() => validatePath(testPath)).toThrow('Access denied');
    });

    test('should accept relative path within project', () => {
      delete process.env.ALLOWED_ROOTS;
      const relativePath = 'src/app.js';
      const expectedPath = path.resolve(relativePath);
      expect(validatePath(relativePath).toLowerCase()).toBe(expectedPath.toLowerCase());
    });

    test('should reject path outside default allowed roots', () => {
      delete process.env.ALLOWED_ROOTS;
      const outsidePath = path.resolve('/outside-one-min-ai-monaco-client');
      expect(() => validatePath(outsidePath)).toThrow('Access denied');
    });

    test('should reject path traversal attempt', () => {
      delete process.env.ALLOWED_ROOTS;
      const traversalPath = path.join(PROJECT_ROOT, '..', '..', 'etc', 'passwd');
      expect(() => validatePath(traversalPath)).toThrow('Access denied');
    });

    test('should reject empty path', () => {
      expect(() => validatePath('')).toThrow('Path is required');
    });

    test('should reject null path with BadRequestError (400)', () => {
      try {
        validatePath(null);
        throw new Error('Expected validatePath(null) to throw');
      } catch (err) {
        expect(err.message).toBe('Path is required');
        expect(err.status).toBe(400);
      }
    });

    test('should reject undefined path', () => {
      expect(() => validatePath(undefined)).toThrow('Path is required');
    });

    test('treats allowed roots with trailing slash as write-protected', async () => {
      const { isWriteProtectedPath } = await import('../utils/fs-guard.js');
      expect(isWriteProtectedPath(`${PROJECT_ROOT}${path.sep}`)).toBe(true);
    });

    test('should set 403 status on access denied error', () => {
      delete process.env.ALLOWED_ROOTS;
      try {
        validatePath('/outside/path');
      } catch (err) {
        expect(err.status).toBe(403);
      }
    });

    test('should accept path within custom allowed root', () => {
      process.env.ALLOWED_ROOTS = '/tmp';
      const testPath = path.resolve('/tmp/test-file.txt');
      expect(validatePath(testPath)).toBe(testPath);
    });

    test('should reject path outside all allowed roots', () => {
      process.env.ALLOWED_ROOTS = '/tmp';
      expect(() => validatePath('/etc/passwd')).toThrow('Access denied');
    });

    // SEC-VAL-REGRESSION-1: Non-existent paths must still be validated against
    // allowed roots. This prevents symlink-swap attacks where an attacker creates
    // a symlink at a non-existent path that resolves outside allowed roots.
    test('should reject non-existent path outside allowed roots', () => {
      delete process.env.ALLOWED_ROOTS;
      const nonExistentOutside = path.join(path.dirname(PROJECT_ROOT), 'nonexistent', 'file.txt');
      expect(() => validatePath(nonExistentOutside)).toThrow('Access denied');
    });

    // SEC-VAL-REGRESSION-2: Non-existent path within allowed roots should be accepted.
    test('should accept non-existent path within allowed roots', () => {
      delete process.env.ALLOWED_ROOTS;
      const nonExistentInside = path.join(PROJECT_ROOT, 'nonexistent', 'subdir', 'file.txt');
      expect(validatePath(nonExistentInside)).toBe(nonExistentInside);
    });

    // SEC-VAL-REGRESSION-3: Path traversal via non-existent intermediate directories
    // must be rejected.
    test('should reject path traversal via non-existent intermediate', () => {
      delete process.env.ALLOWED_ROOTS;
      const traversalViaNonExistent = path.join(PROJECT_ROOT, 'nonexistent', '..', '..', 'etc', 'passwd');
      expect(() => validatePath(traversalViaNonExistent)).toThrow('Access denied');
    });

    // SEC-VAL-REGRESSION: Null byte injection must be rejected
    test('should reject path with null byte injection', () => {
      delete process.env.ALLOWED_ROOTS;
      expect(() => validatePath('valid\0malicious')).toThrow('null byte');
    });
  });

  describe('additional write protections and getSafeRealPath symlink safety', () => {
    const originalEnv = process.env.ALLOWED_ROOTS;
    let tmpDir;
    let outsideDir;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-guard-safe-'));
      outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-guard-out-'));
    });

    afterEach(async () => {
      if (originalEnv === undefined) {
        delete process.env.ALLOWED_ROOTS;
      } else {
        process.env.ALLOWED_ROOTS = originalEnv;
      }
      clearAllowedRootsCache();
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    });

    test('protects providers/, android/, mobile/, and capacitor.config.json from writes', () => {
      delete process.env.ALLOWED_ROOTS;
      clearAllowedRootsCache();
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'providers', 'index.js'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'android', 'build.gradle'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'mobile', 'loader', 'index.html'))).toBe(true);
      expect(isWriteProtectedPath(path.join(PROJECT_ROOT, 'capacitor.config.json'))).toBe(true);
    });

    test('getSafeRealPath rejects ENOENT destination inside symlink escaping allowed roots', async () => {
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();

      const symlinkDir = path.join(tmpDir, 'escape-link');
      try {
        await fs.symlink(outsideDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }

      const unresolvedNew = validatePath(path.join(symlinkDir, 'nonexistent.txt'), {
        resolveSymlinks: false,
      });
      await expect(getSafeRealPath(unresolvedNew)).rejects.toThrow('Access denied');
    });

    test('assertNotProtectedPath and assertNotWriteProtectedPath do not leak server paths for custom ALLOWED_ROOTS', () => {
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();

      expect(() => assertNotProtectedPath(path.join(tmpDir, '.env'))).toThrow(
        'Access denied: Path is protected: .env',
      );
      expect(() => assertNotWriteProtectedPath(path.join(tmpDir, 'server.js'))).toThrow(
        'Access denied: Path is protected from write operations: server.js',
      );
      expect(() => assertNotWriteProtectedPath(tmpDir)).toThrow(
        'Access denied: Path is protected from write operations: .',
      );
    });

    test('getSafeRealPath and atomicWriteTextFile block writing through symlinks and onto directories', async () => {
      process.env.ALLOWED_ROOTS = tmpDir;
      clearAllowedRootsCache();

      const existingDir = path.join(tmpDir, 'subdir');
      await fs.mkdir(existingDir, { recursive: true });
      await expect(atomicWriteTextFile(existingDir, 'cannot overwrite dir')).rejects.toMatchObject({
        status: 400,
      });

      const targetDir = path.join(tmpDir, 'real-dir');
      await fs.mkdir(targetDir, { recursive: true });
      const junctionLink = path.join(tmpDir, 'dir-link');
      try {
        await fs.symlink(targetDir, junctionLink, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return;
      }

      const unresolved = validatePath(junctionLink, { resolveSymlinks: false });
      await expect(getSafeRealPath(unresolved)).rejects.toMatchObject({ status: 403 });
      await expect(atomicWriteTextFile(junctionLink, 'blocked')).rejects.toMatchObject({ status: 403 });

      const targetFile = path.join(tmpDir, 'target.txt');
      await fs.writeFile(targetFile, 'original', 'utf8');
      const fileLink = path.join(tmpDir, 'file-link.txt');
      try {
        await fs.symlink(targetFile, fileLink);
      } catch {
        return;
      }
      await expect(getSafeRealPath(fileLink)).rejects.toMatchObject({ status: 403 });
      await expect(atomicWriteTextFile(fileLink, 'overwritten')).rejects.toMatchObject({ status: 403 });
      expect(await fs.readFile(targetFile, 'utf8')).toBe('original');
    });

    test('rejects UNC paths before touching filesystem and blocks Windows 8.3 short aliases', () => {
      delete process.env.ALLOWED_ROOTS;
      clearAllowedRootsCache();
      expect(() => validatePath('\\\\attacker.example\\share\\secret.txt')).toThrow(/Access denied/i);
      expect(() => validatePath('//attacker.example/share/secret.txt')).toThrow(/Access denied/i);

      if (process.platform === 'win32') {
        expect(() => validatePath('ENV~1')).toThrow(/Access denied/i);
        expect(() => validatePath('PACKAG~2.JSO')).toThrow(/Access denied/i);
        expect(() => validatePath('ENV~1', { resolveSymlinks: false })).toThrow(/Access denied/i);
      }
    });
  });
});
