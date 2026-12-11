import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import { createReadStream, lstatSync, renameSync } from 'fs';
import { validatePath, assertNotWriteProtectedPath } from './fs-guard.js';
import { BadRequestError, ForbiddenError } from './errors.js';

/**
 * Reads up to `maxBytes` from the start of a file.
 *
 * `FileHandle.read` is allowed to return fewer bytes than requested even
 * before EOF, so a single read can silently truncate the returned buffer.
 * This helper loops until the requested length is filled or EOF is reached.
 *
 * @param {string} filePath Absolute path of the file to read.
 * @param {number} maxBytes Upper bound on the number of bytes to read.
 * @returns {Promise<Buffer>} The bytes read (possibly fewer than `maxBytes` at EOF).
 */
export async function readHeadBytes(filePath, maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (limit === 0) return Buffer.alloc(0);

  const fd = await fs.open(filePath, 'r');
  try {
    const stat = await fd.stat();
    const length = Math.min(limit, stat.size);
    if (length <= 0) return Buffer.alloc(0);

    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fd.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    await fd.close();
  }
}

/**
 * Classifies a directory entry for listings.
 *
 * `Dirent.isDirectory()` is false for every symbolic link and Windows junction,
 * so a linked directory would be listed as a file: the explorer then tried to
 * open it as text and the request failed with "not a regular file". Resolve the
 * link target instead, and skip entries whose target no longer exists.
 *
 * @param {string} fullPath Absolute path of the entry.
 * @param {import('fs').Dirent} entry
 * @returns {Promise<'directory'|'file'|'skip'>}
 */
export async function classifyDirectoryEntry(fullPath, entry) {
  if (!entry || typeof entry.name !== 'string') return 'skip';
  if (typeof entry.isSymbolicLink !== 'function' || !entry.isSymbolicLink()) {
    return typeof entry.isDirectory === 'function' && entry.isDirectory() ? 'directory' : 'file';
  }
  try {
    const stat = await fs.stat(fullPath);
    return stat.isDirectory() ? 'directory' : 'file';
  } catch {
    // Broken or unreadable link: keep it out of the listing instead of
    // advertising an entry that can never be opened.
    return 'skip';
  }
}

/**
 * Moves a persisted JSON store that can no longer be parsed out of the way.
 *
 * A truncated or hand-edited store otherwise looks like "no data": the caller
 * starts empty and the next debounced write replaces the file, destroying the
 * only copy the user could have repaired. Renaming keeps that copy next to the
 * original (the path is returned for logging) while the app keeps running.
 *
 * @param {string} filePath Store that failed to parse.
 * @param {{ now?: number }} [options]
 * @returns {Promise<string | null>} Where the copy was moved, or null if it could not be preserved.
 */
export async function quarantineCorruptFile(filePath, { now = Date.now() } = {}) {
  const target = buildQuarantinePath(filePath, now);
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) return null;
    await fs.rename(filePath, target);
    return target;
  } catch {
    return null;
  }
}

/**
 * Synchronous counterpart of `quarantineCorruptFile`, for stores that are read
 * through synchronous file APIs (the API key store is loaded on every request
 * path that resolves a key).
 *
 * @param {string} filePath Store that failed to parse.
 * @param {{ now?: number }} [options]
 * @returns {string | null} Where the copy was moved, or null if it could not be preserved.
 */
export function quarantineCorruptFileSync(filePath, { now = Date.now() } = {}) {
  const target = buildQuarantinePath(filePath, now);
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) return null;
    renameSync(filePath, target);
    return target;
  } catch {
    return null;
  }
}

function buildQuarantinePath(filePath, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  return `${filePath}.corrupt-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Reads a persisted JSON store whose root value must be an object (a map of
 * ids to records). Centralizes the three outcomes every store loader has to
 * handle: the file is gone, the file is unusable (quarantined), or the parsed
 * value has the wrong shape.
 *
 * @param {string} filePath
 * @param {{ now?: number }} [options]
 * @returns {Promise<
 *   | { data: Record<string, unknown>, reason: 'ok' }
 *   | { data: null, reason: 'missing' }
 *   | { data: null, reason: 'corrupt', preservedAs: string | null }
 *   | { data: null, reason: 'malformed' }
 *   | { data: null, reason: 'error', error: Error }
 * >}
 */
export async function readJsonStoreFile(filePath, { now = Date.now() } = {}) {
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { data: null, reason: 'missing' };
    return { data: null, reason: 'error', error: err };
  }
  if (stat.isSymbolicLink()) {
    return { data: null, reason: 'error', error: new Error('Refusing to read symbolic link JSON store') };
  }

  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { data: null, reason: 'missing' };
    return { data: null, reason: 'error', error: err };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const preservedAs = await quarantineCorruptFile(filePath, { now });
    return { data: null, reason: 'corrupt', preservedAs };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { data: null, reason: 'malformed' };
  }
  // `parsed` is the object the guard above accepted, so it is a JSON object map.
  return { data: parsed, reason: 'ok' };
}

/**
 * Atomically writes a text file by writing to a temporary file first and renaming it.
 * Uses 'wx' flag to prevent symlink hijacking and checks if the target path is a symlink.
 * Preserves existing file permissions on POSIX when overwriting unless `options.mode` is specified.
 *
 * @param {string} filePath Target file path.
 * @param {string} content Text content to write.
 * @param {{ mode?: number }} [options] Optional write options.
 */
export async function atomicWriteTextFile(filePath, content, options = {}) {
  const lexicalTarget = validatePath(filePath, { resolveSymlinks: false });
  assertNotWriteProtectedPath(lexicalTarget);

  const dir = path.dirname(lexicalTarget);
  const resolvedDir = validatePath(dir);
  assertNotWriteProtectedPath(path.join(resolvedDir, path.basename(lexicalTarget)));

  const safeTmpPrefix = path.basename(lexicalTarget).slice(0, 64);
  const tmpPath = path.join(resolvedDir, `.${safeTmpPrefix}.${crypto.randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });

    let existingStat = null;
    try {
      existingStat = await fs.lstat(lexicalTarget);
      if (existingStat.isSymbolicLink()) {
        throw new ForbiddenError('Access denied: Target path is a symbolic link, writing blocked');
      }
      if (existingStat.isDirectory()) {
        throw new BadRequestError('Target path is a directory, cannot overwrite with file');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const resolvedTarget = validatePath(lexicalTarget);
    assertNotWriteProtectedPath(resolvedTarget);

    if (typeof options.mode === 'number') {
      await fs.chmod(tmpPath, options.mode);
    } else if (existingStat && process.platform !== 'win32') {
      const existingMode = existingStat.mode & 0o777;
      if (existingMode !== 0o600) {
        await fs.chmod(tmpPath, existingMode);
      }
    }

    await fs.rename(tmpPath, resolvedTarget);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Reads only specific lines of a file using a stream to conserve memory.
 *
 * @param {string} filePath Absolute path of the file to read.
 * @param {number} startLine 1-based index of the first line to read.
 * @param {number | string} [endLine] 1-based index of the last line to read.
 * @returns {Promise<string>} The requested lines joined by newlines.
 */
export async function readSpecificLines(filePath, startLine = 1, endLine) {
  const normalizedStart =
    Number.isFinite(Number(startLine)) && Number(startLine) >= 1 ? Math.floor(Number(startLine)) : 1;
  const hasEndLine =
    endLine !== undefined &&
    endLine !== null &&
    !(typeof endLine === 'string' && endLine.trim() === '') &&
    Number.isFinite(Number(endLine));
  const normalizedEnd = hasEndLine ? Math.floor(Number(endLine)) : undefined;
  if (normalizedEnd !== undefined && normalizedEnd < normalizedStart) {
    return '';
  }

  return new Promise((resolve, reject) => {
    const fileStream = createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    let currentLine = 0;
    const resultLines = [];
    let isClosed = false;
    let settled = false;

    const cleanup = () => {
      if (!isClosed) {
        isClosed = true;
        rl.close();
        fileStream.destroy();
      }
    };

    rl.on('line', (line) => {
      if (isClosed) return;
      currentLine++;
      if (currentLine >= normalizedStart) {
        if (normalizedEnd === undefined || currentLine <= normalizedEnd) {
          resultLines.push(line);
        }
        if (normalizedEnd !== undefined && currentLine >= normalizedEnd) {
          cleanup();
        }
      }
    });

    rl.on('close', () => {
      cleanup();
      if (!settled) {
        settled = true;
        resolve(resultLines.join('\n'));
      }
    });

    rl.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
      cleanup();
    });

    fileStream.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
      cleanup();
    });
  });
}
