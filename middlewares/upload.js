import multer from 'multer';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import fs from 'fs';
import { serverConfig } from '../config/server.js';
import { TMP_DIR } from '../config/paths.js';
import {
  UnsupportedMediaTypeError,
  PayloadTooLargeError,
  BadRequestError,
  HttpError,
} from '../utils/errors.js';

const ALLOWED_MIME_PREFIXES = ['text/', 'application/vnd.openxmlformats-officedocument.'];

const ALLOWED_EXACT_MIME_TYPES = new Set([
  // Images
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/tiff',
  'image/svg+xml',
  // Videos
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo',
  'video/x-matroska',
  'video/ogg',
  // Audio
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/flac',
  'audio/aac',
  'audio/mp4',
  'audio/x-m4a',
  'audio/webm',
  // Documents & structured text
  'application/pdf',
  'application/json',
  'application/xml',
  'application/msword',
]);

// S-1: Switched from multer.memoryStorage() to diskStorage to avoid OOM
// when several large uploads arrive concurrently. Each file lands in an
// app-private temp directory (mode 0700) with a random suffix and is unlinked
// after the upstream request finishes (success or failure).
function isDirWritable(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    // On Windows, fs.accessSync ignores NTFS ACLs; probe file creation directly.
    const probePath = path.join(
      dirPath,
      `.write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    const fd = fs.openSync(probePath, 'wx', 0o600);
    try {
      fs.closeSync(fd);
    } finally {
      fs.unlinkSync(probePath);
    }
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EROFS') {
      return false;
    }
    throw err;
  }
}

function resolveUploadTmpDir() {
  const preferred = path.join(TMP_DIR, 'uploads');
  try {
    fs.mkdirSync(preferred, { recursive: true, mode: 0o700 });
    if (isDirWritable(preferred)) {
      return preferred;
    }
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES' && err?.code !== 'EROFS') {
      throw err;
    }
  }
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-min-ai-uploads-'));
  process.once('exit', () => {
    try {
      fs.rmSync(fallbackDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of process-private fallback temp directory
    }
  });
  return fallbackDir;
}

export const UPLOAD_TMP_DIR = resolveUploadTmpDir();

export const upload = multer({
  storage: multer.diskStorage({
    // Recreate the directory if it was deleted after startup (external
    // cleanup, tmp rotation): Multer will not recreate a missing destination.
    destination: (_req, _file, cb) => {
      try {
        fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true, mode: 0o700 });
      } catch {
        // Fall through: Multer surfaces the real filesystem error if the
        // directory still cannot be used.
      }
      cb(null, UPLOAD_TMP_DIR);
    },
    filename: (_req, _file, cb) => {
      // No client-controlled component (fieldname) in the stored name:
      // timestamp + random bytes is sufficient uniqueness in the private dir.
      const suffix = crypto.randomBytes(8).toString('hex');
      cb(null, `${Date.now()}-${suffix}`);
    },
  }),
  defParamCharset: 'utf8',
  limits: {
    fileSize: serverConfig.maxFileSize,
    files: 1,
    fields: 10,
    fieldSize: 64 * 1024,
    parts: 12,
  },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const allowed =
      ALLOWED_EXACT_MIME_TYPES.has(mime) || ALLOWED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
    if (!allowed) {
      const allowedList = [...ALLOWED_EXACT_MIME_TYPES, ...ALLOWED_MIME_PREFIXES].join(', ');
      const err = new UnsupportedMediaTypeError(
        `Unsupported file type: ${file.mimetype}. Allowed types: ${allowedList}`,
      );
      return cb(err, false);
    }
    cb(null, true);
  },
});

/**
 * Map multer/multer-like errors to proper HTTP status codes.
 *
 * `code` always stays inside the API's canonical error-code vocabulary; the
 * multer/busboy identifier is surfaced under `details.reason` instead, so a
 * client branching on `code` (PAYLOAD_TOO_LARGE / INVALID_MULTIPART) does not
 * have to know multer's internal `LIMIT_*` names.
 *
 * @param {any} err
 */
export function mapMulterError(err) {
  if (!err) return err;
  if (err instanceof HttpError) return err;
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'LIMIT_FILE_SIZE') {
    const e = new PayloadTooLargeError(err.message || 'File too large');
    e.field = err.field;
    e.payload = { message: e.message, reason: code, field: err.field ?? null, limit: err.limit ?? null };
    return e;
  }
  const badRequestCodes = [
    'LIMIT_UNEXPECTED_FILE',
    'LIMIT_FIELD_COUNT',
    'LIMIT_FIELD_KEY',
    'LIMIT_FIELD_VALUE',
    'LIMIT_PART_COUNT',
    'LIMIT_FILE_COUNT',
  ];

  if (badRequestCodes.includes(code)) {
    const e = new BadRequestError(err.message || 'Invalid multipart payload', 'INVALID_MULTIPART');
    e.payload = { message: e.message, reason: code, field: err.field ?? null };
    return e;
  }

  // Busboy/multer framing failures caused by malformed client input carry no
  // `code`, so they used to fall through to the global handler and surface as
  // 500 INTERNAL_ERROR (and were logged at error level). They are client
  // errors. Only the known framing messages are reclassified; any other
  // uncoded failure (disk, permissions) still reaches the global handler.
  const message = typeof err.message === 'string' ? err.message : '';
  if (
    !code &&
    /boundary not found|unexpected end of form|malformed (?:part|multipart)|unexpected field/i.test(message)
  ) {
    return new BadRequestError(`Malformed multipart request: ${message}`, 'INVALID_MULTIPART');
  }
  return err;
}
