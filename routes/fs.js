import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { z } from 'zod';
import {
  validatePath,
  revalidateRealPath,
  getSafeRealPath,
  PROJECT_ROOT,
  getAllowedRoots,
  getDefaultRoot,
  assertNotProtectedPath,
  assertNotWriteProtectedPath,
  canWritePath,
  isProtectedPathForListing,
} from '../utils/fs-guard.js';
import { detectBinaryContent, isValidUtf8 } from '../utils/mime-guard.js';
import {
  atomicWriteTextFile,
  readSpecificLines,
  readHeadBytes,
  classifyDirectoryEntry,
} from '../utils/fs-utils.js';
import { serverConfig } from '../config/server.js';
import { bindRequestAbortSignal, handleAbortedOrNext } from './ai/utils.js';
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from '../utils/errors.js';

// File size read limits and list/delete caps are evaluated dynamically via serverConfig
// L-9: Use the server-configured JSON body limit as the upper bound on
// editable file size so ops can tune it without code changes.
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.bmp',
  '.tiff',
  '.tif',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.doc',
  '.docx',
  '.xlsx',
  '.pptx',
  '.wasm',
  '.exe',
  '.dll',
  '.bin',
  '.db',
]);

import { optionalNumberInput } from './ai/utils.js';

const router = express.Router();

const workspaceSelectSchema = z.object({
  dir: z.string().min(1, 'dir is required').max(4096, 'dir is too long'),
});
const listSchema = z.object({
  dir: z.string().max(4096, 'dir is too long').optional(),
});
const readSchema = z
  .object({
    path: z.string().min(1, 'path is required').max(4096, 'path is too long'),
    startLine: optionalNumberInput(z.number().int().min(1).optional()),
    endLine: optionalNumberInput(z.number().int().min(1).optional()),
  })
  .refine(
    (data) => {
      if (data.startLine !== undefined && data.endLine !== undefined) {
        return data.startLine <= data.endLine;
      }
      return true;
    },
    {
      message: 'startLine must be less than or equal to endLine',
      path: ['startLine'],
    },
  );
const writeSchema = z.object({
  path: z.string().min(1, 'path is required').max(4096, 'path is too long'),
  content: z.string({ message: 'content is required' }),
});
const createSchema = z.object({
  path: z.string().min(1, 'path is required').max(4096, 'path is too long'),
  type: z.enum(['file', 'directory']).default('file'),
  content: z.string().default(''),
});
const deleteSchema = z.object({ path: z.string().min(1, 'path is required').max(4096, 'path is too long') });
const renameSchema = z.object({
  oldPath: z.string().min(1, 'oldPath is required').max(4096, 'oldPath is too long'),
  newPath: z.string().min(1, 'newPath is required').max(4096, 'newPath is too long'),
});

/**
 * Get allowed roots from environment and resolve them.
 */
router.get('/config', (_req, res) => {
  const allowedRoots = getAllowedRoots();
  const defaultRoot = getDefaultRoot();
  res.json({
    root: PROJECT_ROOT,
    defaultRoot,
    allowedRoots,
    enableCommandExecution: serverConfig.enableCommandExecution,
    enableCodeRun: serverConfig.enableCodeRun,
  });
});

/**
 * Get list of allowed root directories.
 */
router.get('/roots', (_req, res) => {
  const allowedRoots = getAllowedRoots();
  res.json({ roots: allowedRoots });
});

/**
 * Get available drives on Windows.
 */
let cachedDrives = null;
let lastDrivesLookupTime = 0;
const DRIVES_CACHE_TTL_MS = 60 * 1000; // 1 minute
let drivesLookupPromise = null;

router.get('/drives', async (req, res, next) => {
  const now = Date.now();
  const forceScan = req.query.force === 'true' || req.query.refresh === 'true';
  if (!forceScan && cachedDrives && now - lastDrivesLookupTime < DRIVES_CACHE_TTL_MS) {
    return res.json({ drives: cachedDrives });
  }

  if (!drivesLookupPromise) {
    drivesLookupPromise = (async () => {
      const drives = [];

      if (process.platform === 'win32') {
        const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        const checks = [];
        for (let i = 2; i < letters.length; i++) {
          const driveLetter = letters[i];
          const drivePath = driveLetter + ':\\';
          checks.push(
            fs
              .access(drivePath, fs.constants.F_OK)
              .then(() => driveLetter + ':')
              .catch(() => null),
          );
        }
        const availableDrives = await Promise.all(checks);
        for (const drive of availableDrives) {
          if (drive) {
            drives.push({
              name: drive,
              path: drive + '\\',
              type: 'local',
            });
          }
        }
      } else {
        // Unix-like: return root and home
        drives.push({ name: '/', path: '/', type: 'root' });
        const homeDir = process.env.HOME || process.env.USERPROFILE;
        if (homeDir) {
          drives.push({ name: 'Home', path: homeDir, type: 'home' });
        }
      }

      cachedDrives = drives;
      lastDrivesLookupTime = Date.now();
      return drives;
    })().finally(() => {
      drivesLookupPromise = null;
    });
  }

  try {
    const drives = await drivesLookupPromise;
    res.json({ drives });
  } catch (err) {
    next(err);
  }
});

/**
 * Revalidates a validated directory path against symlink escapes, protection
 * policies, existence (404), and directory type (400).
 * @param {string} resolvedDir
 * @param {boolean} [includeRelativeInForbidden=false]
 * @returns {Promise<string>}
 */
async function resolveValidatedFsDirectory(resolvedDir, includeRelativeInForbidden = false) {
  const formatProtectedError = (p) => {
    if (!includeRelativeInForbidden) return 'Access denied: Path is protected';
    const relativePath = path.relative(PROJECT_ROOT, p).replace(/\\/g, '/');
    return `Access denied: Cannot select protected path: ${relativePath}`;
  };

  if (isProtectedPathForListing(resolvedDir)) {
    throw new ForbiddenError(formatProtectedError(resolvedDir));
  }

  const realDir = revalidateRealPath(resolvedDir);
  if (isProtectedPathForListing(realDir)) {
    throw new ForbiddenError(formatProtectedError(realDir));
  }

  const stat = await fs.stat(realDir);
  if (!stat.isDirectory()) {
    throw new BadRequestError('Specified path is not a directory');
  }
  return realDir;
}

/**
 * Wraps `fs.lstat` so missing targets yield HTTP 404 instead of 500.
 * @param {string} targetPath
 */
async function safeLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new NotFoundError(`Path not found: ${targetPath}`);
    }
    throw err;
  }
}

/**
 * Select a workspace directory.
 * Validates that the directory exists and is within allowed roots.
 */
router.post('/workspace/select', async (req, res, next) => {
  try {
    const result = workspaceSelectSchema.safeParse(req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { dir } = result.data;

    const resolvedDir = validatePath(dir);
    const realDir = await resolveValidatedFsDirectory(resolvedDir, true);

    res.json({
      ok: true,
      dir: realDir,
      isDirectory: true,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * List directory contents.
 */
router.get('/list', async (req, res, next) => {
  try {
    const result = listSchema.safeParse(req.query);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const dirPath = result.data.dir ? validatePath(String(result.data.dir)) : getDefaultRoot();
    const realDirPath = await resolveValidatedFsDirectory(dirPath);
    const dir = await fs.opendir(realDirPath);

    const items = [];
    let entry;
    let truncated = false;

    const maxListEntries = serverConfig.fsMaxListEntries;
    try {
      while ((entry = await dir.read()) !== null) {
        const fullPath = path.join(realDirPath, entry.name);
        if (isProtectedPathForListing(fullPath)) {
          continue;
        }
        const entryType = await classifyDirectoryEntry(fullPath, entry);
        if (entryType === 'skip') {
          continue;
        }
        items.push({
          name: entry.name,
          path: fullPath,
          isDirectory: entryType === 'directory',
        });
        if (items.length >= maxListEntries) {
          // Peek ahead for any non-protected entry to determine if truncation occurred.
          let peeked;
          while ((peeked = await dir.read()) !== null) {
            const peekPath = path.join(realDirPath, peeked.name);
            if (!isProtectedPathForListing(peekPath)) {
              truncated = true;
              break;
            }
          }
          break;
        }
      }
    } finally {
      await dir.close();
    }

    items.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name);
    });

    res.json({ dir: realDirPath, items, truncated });
  } catch (err) {
    next(err);
  }
});

/**
 * Read file contents.
 */
router.get('/read', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const result = readSchema.safeParse(req.query);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: filePath, startLine, endLine } = result.data;
    const resolvedPath = validatePath(String(filePath));
    assertNotProtectedPath(resolvedPath);

    // Hardened path validation: follow symlinks and re-verify boundaries to prevent TOCTOU
    const realPath = revalidateRealPath(resolvedPath);
    assertNotProtectedPath(realPath);

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
      return next(new HttpError(400, 'Specified path is not a regular file', 'INVALID_REQUEST'));
    }
    // A bounded line slice streams and stops at endLine, so the whole-file
    // size cap must not reject it (that is exactly the large-file use case
    // the range parameters exist for). Unbounded reads keep the cap.
    if (endLine === undefined && stat.size > serverConfig.maxFileReadSize) {
      return next(
        new HttpError(
          413,
          `File size (${stat.size} bytes) exceeds maximum read size (${serverConfig.maxFileReadSize} bytes)`,
          'PAYLOAD_TOO_LARGE',
        ),
      );
    }

    const ext = path.extname(realPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      return next(new HttpError(400, 'Cannot read binary files as text in the editor.', 'INVALID_REQUEST'));
    }

    // M-9: Even when the extension is text-like, perform a content-based
    // binary check. Files renamed (e.g. exe.txt) should still be refused
    // from the text editor to avoid corrupting the Monaco buffer.
    // Optimization: Only load the first 8KB to check binary status to avoid OOM
    // on large binaries before reject. Empty files are safely skipped.
    let isBinary = false;
    if (stat.size > 0) {
      const head = await readHeadBytes(realPath, 8192);
      if (detectBinaryContent(head)) {
        isBinary = true;
      }
    }

    if (isBinary) {
      return next(new HttpError(400, 'Cannot read binary files as text in the editor.', 'INVALID_REQUEST'));
    }

    let content;
    if (startLine !== undefined || endLine !== undefined) {
      try {
        content = await readSpecificLines(realPath, startLine, endLine, {
          maxBytes: serverConfig.maxFileReadSize,
          signal: controller.signal,
          fatalUtf8: true,
        });
      } catch (readErr) {
        if (readErr?.code === 'INVALID_UTF8') {
          return next(
            new HttpError(400, 'Cannot read binary files as text in the editor.', 'INVALID_REQUEST'),
          );
        }
        throw readErr;
      }
    } else {
      const buffer = await fs.readFile(realPath);
      // The 8KB head probe cannot see a binary/Latin-1 tail; fatal-decode
      // the (size-bounded) buffer so such files are refused instead of
      // being served mangled and later saved back corrupted.
      if (!isValidUtf8(buffer)) {
        return next(new HttpError(400, 'Cannot read binary files as text in the editor.', 'INVALID_REQUEST'));
      }
      content = buffer.toString('utf-8');
    }
    res.json({ path: realPath, content, writable: canWritePath(realPath) });
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

/**
 * Write file contents.
 */
router.post('/write', async (req, res, next) => {
  try {
    const result = writeSchema.safeParse(req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: filePath, content } = result.data;

    const resolvedPath = validatePath(String(filePath), { resolveSymlinks: false });
    assertNotWriteProtectedPath(resolvedPath);

    // TOCTOU mitigation
    const realPath = await getSafeRealPath(resolvedPath);

    const dir = path.dirname(realPath);
    await fs.mkdir(dir, { recursive: true });

    await atomicWriteTextFile(realPath, content);
    res.json({ ok: true, path: realPath });
  } catch (err) {
    next(err);
  }
});

/**
 * Create a new file or directory.
 */
router.post('/create', async (req, res, next) => {
  try {
    const result = createSchema.safeParse(req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: targetPath, type, content } = result.data;

    const resolvedPath = validatePath(String(targetPath), { resolveSymlinks: false });
    assertNotWriteProtectedPath(resolvedPath);

    // TOCTOU mitigation
    const realPath = await getSafeRealPath(resolvedPath);

    try {
      if (type === 'directory') {
        await fs.mkdir(path.dirname(realPath), { recursive: true });
        await fs.mkdir(realPath);
      } else {
        const dir = path.dirname(realPath);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(realPath, content, { encoding: 'utf-8', flag: 'wx' });
      }
    } catch (fsErr) {
      if (['EEXIST', 'EISDIR', 'ENOTDIR'].includes(fsErr?.code)) {
        throw new BadRequestError(`Cannot create ${type}: ${fsErr.message}`);
      }
      throw fsErr;
    }

    res.json({ ok: true, path: realPath, type });
  } catch (err) {
    next(err);
  }
});

/**
 * Recursively check that no protected paths exist within a directory.
 * This prevents accidentally deleting protected files when a parent
 * directory is removed with recursive: true.
 */
async function assertNoProtectedChildren(
  dirPath,
  maxDepth = 20,
  signal = null,
  deadlineMs = Date.now() + 15_000,
) {
  if (signal?.aborted) throw new BadRequestError('Directory inspection aborted');
  if (Date.now() > deadlineMs) throw new BadRequestError('Directory inspection timed out');
  if (maxDepth <= 0) throw new BadRequestError('Directory is too deep to validate');
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (signal?.aborted) throw new BadRequestError('Directory inspection aborted');
    if (Date.now() > deadlineMs) throw new BadRequestError('Directory inspection timed out');
    const fullPath = path.join(dirPath, entry.name);
    assertNotWriteProtectedPath(fullPath);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await assertNoProtectedChildren(fullPath, maxDepth - 1, signal, deadlineMs);
    }
  }
}

async function inspectDirectoryForDelete(
  dirPath,
  maxDepth = 20,
  limit = serverConfig.fsMaxDeleteEntries,
  state = { count: 0, limitExceeded: false },
  signal = null,
  deadlineMs = Date.now() + 15_000,
) {
  if (signal?.aborted) throw new BadRequestError('Directory inspection aborted');
  if (Date.now() > deadlineMs) throw new BadRequestError('Directory inspection timed out');
  if (maxDepth <= 0) throw new BadRequestError('Directory is too deep to validate');
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const hardScanCap = Math.max(limit, 500);
  for (const entry of entries) {
    if (signal?.aborted) throw new BadRequestError('Directory inspection aborted');
    if (Date.now() > deadlineMs) throw new BadRequestError('Directory inspection timed out');
    const fullPath = path.join(dirPath, entry.name);
    assertNotWriteProtectedPath(fullPath);
    state.count++;
    if (state.count > limit) {
      state.limitExceeded = true;
    }
    if (state.count > hardScanCap) {
      return state;
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await inspectDirectoryForDelete(fullPath, maxDepth - 1, limit, state, signal, deadlineMs);
      if (state.count > hardScanCap) return state;
    }
  }
  return state;
}

/**
 * Delete a file or directory.
 */
router.post('/delete', async (req, res, next) => {
  try {
    const result = deleteSchema.safeParse(req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: targetPath } = result.data;

    const resolvedPath = validatePath(String(targetPath), { resolveSymlinks: false });
    assertNotWriteProtectedPath(resolvedPath);

    // Target must exist to be deleted.
    // If the target is a symlink, verify its parent directory real path is
    // within allowed roots and unlink the link itself without resolving target.
    const lstat = await safeLstat(resolvedPath);
    if (lstat.isSymbolicLink()) {
      const realParent = revalidateRealPath(path.dirname(resolvedPath));
      const safeSymlinkPath = path.join(realParent, path.basename(resolvedPath));
      assertNotWriteProtectedPath(safeSymlinkPath);
      await deleteWithErrorMapping(safeSymlinkPath, { recursive: false });
      return res.json({ ok: true, path: safeSymlinkPath });
    }

    const realPath = revalidateRealPath(resolvedPath);
    assertNotWriteProtectedPath(realPath);

    const stat = await fs.stat(realPath);
    if (stat.isDirectory()) {
      // Recursively verify no protected paths exist within while enforcing entry limit
      const maxDeleteEntries = serverConfig.fsMaxDeleteEntries;
      const inspection = await inspectDirectoryForDelete(realPath, 20, maxDeleteEntries);
      if (inspection.limitExceeded || inspection.count > maxDeleteEntries) {
        return next(
          new HttpError(
            413,
            `Directory contains more than ${maxDeleteEntries} entries, exceeding the safety limit of ${maxDeleteEntries}. Delete subdirectories individually.`,
            'PAYLOAD_TOO_LARGE',
          ),
        );
      }
      await deleteWithErrorMapping(realPath, { recursive: true });
    } else {
      await deleteWithErrorMapping(realPath, { recursive: false });
    }

    res.json({ ok: true, path: realPath });
  } catch (err) {
    next(err);
  }
});

/**
 * Deletes a path with the same error taxonomy the rename route already applies.
 * Previously every filesystem failure surfaced as an opaque 500: a race where
 * another client deleted the entry first became INTERNAL_ERROR instead of 404,
 * and a locked file on Windows left a half-deleted tree behind a 500.
 *
 * @param {string} targetPath
 * @param {{ recursive: boolean }} options
 */
async function deleteWithErrorMapping(targetPath, { recursive }) {
  try {
    if (recursive) {
      await fs.rm(targetPath, { recursive: true, maxRetries: 3, retryDelay: 50 });
    } else {
      await fs.unlink(targetPath);
    }
  } catch (fsErr) {
    const code = fsErr?.code;
    if (code === 'ENOENT') {
      throw new NotFoundError('Delete target does not exist');
    }
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      throw new HttpError(
        409,
        `Cannot delete target (file is locked or access is denied): ${fsErr.message}`,
        'DELETE_BLOCKED',
      );
    }
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'EINVAL') {
      throw new BadRequestError(`Cannot delete target: ${fsErr.message}`);
    }
    throw fsErr;
  }
}

/**
 * Rename/move a file or directory.
 */
async function renameWithErrorMapping(src, dest) {
  try {
    await fs.rename(src, dest);
  } catch (fsErr) {
    if (
      ['EINVAL', 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'EPERM', 'ENOENT', 'EXDEV'].includes(fsErr?.code)
    ) {
      throw new BadRequestError(`Cannot rename target: ${fsErr.message}`);
    }
    throw fsErr;
  }
}

async function assertDestinationDoesNotExist(srcPath, destPath, srcLstat) {
  let destLstat;
  try {
    destLstat = await fs.lstat(destPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  const isSameFileCaseOnlyRename =
    isCaseInsensitiveFs &&
    srcPath.toLowerCase() === destPath.toLowerCase() &&
    srcPath !== destPath &&
    srcLstat &&
    destLstat &&
    srcLstat.dev === destLstat.dev &&
    srcLstat.ino === destLstat.ino;
  if (!isSameFileCaseOnlyRename) {
    throw new BadRequestError('Cannot rename target: destination already exists');
  }
}

async function resolveRenameDestinationPath(resolvedNew, safeOldPath, oldLstat) {
  const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  if (isCaseInsensitiveFs && safeOldPath && oldLstat) {
    let destLstat = null;
    try {
      destLstat = await fs.lstat(resolvedNew);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (destLstat && destLstat.dev === oldLstat.dev && destLstat.ino === oldLstat.ino) {
      const realNewParent = revalidateRealPath(path.dirname(resolvedNew));
      const candidateNew = path.join(realNewParent, path.basename(resolvedNew));
      if (safeOldPath.toLowerCase() === candidateNew.toLowerCase() && safeOldPath !== candidateNew) {
        assertNotWriteProtectedPath(candidateNew);
        return candidateNew;
      }
    }
  }
  return getSafeRealPath(resolvedNew);
}

router.post('/rename', async (req, res, next) => {
  try {
    const result = renameSchema.safeParse(req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { oldPath, newPath } = result.data;

    const resolvedOld = validatePath(String(oldPath), { resolveSymlinks: false });
    const resolvedNew = validatePath(String(newPath), { resolveSymlinks: false });
    assertNotWriteProtectedPath(resolvedOld);
    assertNotWriteProtectedPath(resolvedNew);

    // If resolvedOld is a symlink, verify its parent directory real path is
    // within allowed roots and rename the symlink itself without resolving target.
    const lstatOld = await safeLstat(resolvedOld);
    if (lstatOld.isSymbolicLink()) {
      const realOldParent = revalidateRealPath(path.dirname(resolvedOld));
      const safeOldPath = path.join(realOldParent, path.basename(resolvedOld));
      assertNotWriteProtectedPath(safeOldPath);
      const realNew = await resolveRenameDestinationPath(resolvedNew, safeOldPath, lstatOld);
      await assertDestinationDoesNotExist(safeOldPath, realNew, lstatOld);
      await renameWithErrorMapping(safeOldPath, realNew);
      return res.json({ ok: true, oldPath: safeOldPath, newPath: realNew });
    }

    // Old path must exist, resolve symlinks
    const realOld = revalidateRealPath(resolvedOld);
    assertNotWriteProtectedPath(realOld);

    const oldStat = await fs.stat(realOld);
    if (oldStat.isDirectory()) {
      // Renaming a parent can otherwise move a protected descendant to a new
      // location in one operation, bypassing the per-path write check.
      await assertNoProtectedChildren(realOld);
    }

    // New path may or may not exist (TOCTOU mitigation)
    const realNew = await resolveRenameDestinationPath(resolvedNew, realOld, oldStat);

    if (oldStat.isDirectory()) {
      const relativeTarget = path.relative(realOld, realNew);
      if (
        relativeTarget &&
        relativeTarget !== '..' &&
        !relativeTarget.startsWith('..' + path.sep) &&
        !path.isAbsolute(relativeTarget)
      ) {
        throw new BadRequestError('Cannot move or rename a directory into itself');
      }
    }

    await assertDestinationDoesNotExist(realOld, realNew, oldStat);
    await renameWithErrorMapping(realOld, realNew);
    res.json({ ok: true, oldPath: realOld, newPath: realNew });
  } catch (err) {
    next(err);
  }
});

export default router;
