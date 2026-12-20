import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createReadStream, lstatSync, renameSync } from 'fs';
import { validatePath, assertNotWriteProtectedPath } from './fs-guard.js';
import { BadRequestError, ForbiddenError, HttpError } from './errors.js';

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
    try {
      await fs.rename(filePath, target);
      return target;
    } catch {
      // A rename can fail while an indexer/antivirus holds the file open on
      // Windows. Copying still preserves the recoverable bytes for repair, even
      // though the original remains in place for the next write to replace.
      await fs.copyFile(filePath, target, fs.constants.COPYFILE_EXCL);
      return target;
    }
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
    try {
      renameSync(filePath, target);
      return target;
    } catch {
      // See quarantineCorruptFile: copy when the file is held open.
      fsSync.copyFileSync(filePath, target, fsSync.constants.COPYFILE_EXCL);
      return target;
    }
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
 *   | { data: null, reason: 'malformed', preservedAs: string | null }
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
    if (!preservedAs) {
      // The unparseable bytes could not be moved aside. Treating this as
      // "corrupt" would let the next debounced save destroy the only copy, so
      // report it as an error and let callers refuse destructive writes.
      return { data: null, reason: 'error', error: new Error('Corrupt JSON store could not be preserved') };
    }
    return { data: null, reason: 'corrupt', preservedAs };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Valid JSON with an unusable root shape (`[]`, `"oops"`). Preserve a copy
    // before the next save replaces it; only when the copy cannot be made is
    // this treated as an unreadable store (so callers refuse destructive writes).
    const preservedAs = await quarantineCorruptFile(filePath, { now });
    if (!preservedAs) {
      return { data: null, reason: 'error', error: new Error('Malformed JSON store could not be preserved') };
    }
    return { data: null, reason: 'malformed', preservedAs };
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
 * Default byte budget for a line-range read. Callers normally pass their own
 * (server-configured) cap; this default keeps the helper safe on its own.
 */
const DEFAULT_MAX_LINE_READ_BYTES = 10 * 1024 * 1024;

/**
 * Reads only specific lines of a file without buffering the whole file.
 *
 * The range is bounded by `maxBytes` (bytes of content returned) and by an
 * abort signal. A size cap on the *file* is not enough: `startLine=1` on a
 * 600 MB log is a valid-looking request that would otherwise materialise the
 * entire file as an array of strings.
 *
 * Lines are split on `\n` at the byte level (UTF-8 continuation bytes can never
 * equal 0x0A), so a single huge line is rejected as soon as it exceeds the
 * budget instead of being buffered by `readline`.
 *
 * @param {string} filePath Absolute path of the file to read.
 * @param {number} startLine 1-based index of the first line to read.
 * @param {number | string} [endLine] 1-based index of the last line to read.
 * @param {{ maxBytes?: number, signal?: AbortSignal, fatalUtf8?: boolean }} [options]
 * @returns {Promise<string>} The requested lines joined by newlines.
 */
export async function readSpecificLines(filePath, startLine = 1, endLine, options = {}) {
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

  const { signal, fatalUtf8 = false } = options;
  const utf8FatalDecoder = fatalUtf8 ? new TextDecoder('utf-8', { fatal: true }) : null;
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_LINE_READ_BYTES;
  const limitError = () =>
    new HttpError(
      413,
      `Requested line range exceeds maximum read size (${maxBytes} bytes)`,
      'PAYLOAD_TOO_LARGE',
    );

  if (signal?.aborted) {
    const abortErr = new Error('Request aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  return new Promise((resolve, reject) => {
    const fileStream = createReadStream(filePath);
    let carry = Buffer.alloc(0);
    let currentLine = 0;
    /** @type {string[]} */
    const resultLines = [];
    let totalBytes = 0;
    let settled = false;
    let isClosed = false;

    const cleanup = () => {
      if (isClosed) return;
      isClosed = true;
      fileStream.destroy();
      signal?.removeEventListener?.('abort', onAbort);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    function onAbort() {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      finish(abortErr);
    }

    /**
     * @param {Buffer} rawLine
     * @returns {boolean} true when the read is complete (or failed) and the
     *   stream must stop.
     */
    const consumeLine = (rawLine) => {
      currentLine++;
      if (currentLine < normalizedStart) return false;
      const line =
        rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d ? rawLine.subarray(0, -1) : rawLine;
      // +1 for the '\n' that joins this line to the previous one.
      totalBytes += line.length + (resultLines.length > 0 ? 1 : 0);
      if (totalBytes > maxBytes) {
        finish(limitError());
        return true;
      }
      // Validate UTF-8 strictly when requested (e.g. editor reads) so binary/Latin-1
      // bytes in ranged reads are refused instead of decoded lossily.
      if (utf8FatalDecoder) {
        try {
          resultLines.push(utf8FatalDecoder.decode(line));
        } catch {
          const invalidErr = new Error('File contains invalid UTF-8 bytes');
          /** @type {any} */ (invalidErr).code = 'INVALID_UTF8';
          finish(invalidErr);
          return true;
        }
      } else {
        resultLines.push(line.toString('utf8'));
      }
      if (normalizedEnd !== undefined && currentLine >= normalizedEnd) {
        finish(null, resultLines.join('\n'));
        return true;
      }
      return false;
    };

    /**
     * Consumes one `\n`-delimited raw line, additionally honouring lone CR
     * terminators (legacy Mac line endings). The previous `readline`-based
     * implementation split on `\r` too, so a CR-only file must not collapse into
     * a single "line".
     *
     * @param {Buffer} rawLine
     * @returns {boolean} true when the read is complete (or failed).
     */
    const consumeRawLine = (rawLine) => {
      if (rawLine.length === 0) return consumeLine(rawLine);
      let segmentStart = 0;
      for (let i = 0; i < rawLine.length; i++) {
        if (rawLine[i] !== 0x0d) continue;
        if (consumeLine(rawLine.subarray(segmentStart, i))) return true;
        segmentStart = i + 1;
        if (rawLine[segmentStart] === 0x0a) segmentStart++; // CRLF that survived
      }
      if (segmentStart < rawLine.length) return consumeLine(rawLine.subarray(segmentStart));
      return false;
    };

    fileStream.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      carry = carry.length > 0 ? Buffer.concat([carry, buffer]) : buffer;
      let newlineIndex;
      while ((newlineIndex = carry.indexOf(0x0a)) !== -1) {
        const line = carry.subarray(0, newlineIndex);
        carry = carry.subarray(newlineIndex + 1);
        if (consumeRawLine(line)) return;
      }
      // Also drain lone CR-delimited lines before checking carry size so legacy
      // Mac CR-only files larger than maxBytes do not fail prematurely. Keep the
      // last segment intact (and wait if a CR sits right at the chunk boundary
      // in case the next chunk begins with LF for CRLF).
      let crIndex;
      while ((crIndex = carry.indexOf(0x0d)) !== -1 && crIndex < carry.length - 1) {
        const line = carry.subarray(0, crIndex);
        carry = carry.subarray(crIndex + 1);
        if (consumeLine(line)) return;
      }
      if (carry.length > maxBytes) {
        finish(limitError());
      }
    });

    fileStream.on('end', () => {
      if (settled) return;
      if (carry.length > 0) {
        if (consumeRawLine(carry)) return;
      }
      finish(null, resultLines.join('\n'));
    });

    fileStream.on('error', (err) => finish(err));

    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
