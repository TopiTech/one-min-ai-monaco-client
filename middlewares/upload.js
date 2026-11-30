import multer from 'multer';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import fs from 'fs';
import { serverConfig } from '../config/server.js';
import { TMP_DIR } from '../config/paths.js';
import { UnsupportedMediaTypeError, PayloadTooLargeError, BadRequestError } from '../utils/errors.js';

const ALLOWED_MIME_PREFIXES = [
  'image/',
  'video/',
  'audio/',
  'text/',
  'application/vnd.openxmlformats-officedocument.',
];

const ALLOWED_EXACT_MIME_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/xml',
  'application/msword',
]);

// S-1: Switched from multer.memoryStorage() to diskStorage to avoid OOM
// when several large uploads arrive concurrently. Each file lands in an
// app-private temp directory (mode 0700) with a random suffix and is unlinked
// after the upstream request finishes (success or failure).
function resolveUploadTmpDir() {
  const preferred = path.join(TMP_DIR, 'uploads');
  try {
    fs.mkdirSync(preferred, { recursive: true, mode: 0o700 });
    return preferred;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EROFS') {
      const fallback = path.join(os.tmpdir(), 'one-min-ai-uploads');
      fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
      return fallback;
    }
    throw err;
  }
}

export const UPLOAD_TMP_DIR = resolveUploadTmpDir();

export const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TMP_DIR),
    filename: (_req, file, cb) => {
      const suffix = crypto.randomBytes(8).toString('hex');
      cb(null, `${Date.now()}-${suffix}-${file.fieldname}`);
    },
  }),
  defParamCharset: 'utf8',
  limits: { fileSize: serverConfig.maxFileSize },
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
 */
export function mapMulterError(err) {
  if (!err) return err;
  const code = err.code;
  if (code === 'LIMIT_FILE_SIZE') {
    const e = new PayloadTooLargeError(err.message || 'File too large', code);
    e.field = err.field;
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
    return new BadRequestError(err.message || 'Invalid multipart payload', code);
  }
  return err;
}
