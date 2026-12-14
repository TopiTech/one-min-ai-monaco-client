import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Root of the application checkout. App data lives in its own hidden
 * directory instead of a third-party tool folder (such as `.mimocode/` or
 * `.commandcode/`), which is owned by the coding agent that creates it.
 */
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const APP_DATA_DIR_NAME = '.onemin-ai';
export const APP_DATA_DIR = path.join(PROJECT_ROOT, APP_DATA_DIR_NAME);
export const DATA_DIR = path.join(APP_DATA_DIR, 'data');
export const TMP_DIR = path.join(APP_DATA_DIR, 'tmp');

/** Location used before the app had its own data directory. */
export const LEGACY_DATA_DIR = path.join(PROJECT_ROOT, '.mimocode', 'data');

// Only files created by this app are migrated. Anything else in the legacy
// directory belongs to the coding agent that owns `.mimocode/`.
const LEGACY_DATA_FILES = [
  'api_keys.json',
  'bff_session.token',
  'agent_sessions.json',
  'pending_commands.json',
];

/** @type {Set<string>} Directory pairs whose migration pass completed. */
const migratedPairs = new Set();

/**
 * Copies this app's persisted files from the legacy `.mimocode/data`
 * directory into the app data directory. Existing destination files are
 * never overwritten, and failures are non-fatal so a missing or unreadable
 * legacy directory cannot block startup.
 *
 * The per-directory memo is only recorded after a fully successful pass: a
 * transient Windows lock (`EPERM`/`EBUSY`) on one file must not disable
 * migration for the rest of the process (the previous one-shot flag was set
 * before any I/O, which permanently skipped migration in that case).
 *
 * @param {object} [options]
 * @param {string} [options.legacyDir] Source directory (defaults to `.mimocode/data`).
 * @param {string} [options.dataDir] Destination directory (defaults to `.onemin-ai/data`).
 * @param {boolean} [options.force] Re-run even when this pair already migrated.
 * @returns {void}
 */
export function migrateLegacyDataSync({
  legacyDir = LEGACY_DATA_DIR,
  dataDir = DATA_DIR,
  force = false,
} = {}) {
  const memoKey = `${legacyDir}\u0000${dataDir}`;
  if (!force && migratedPairs.has(memoKey)) return;

  const { complete } = copyLegacyDataFiles({ legacyDir, dataDir });
  if (complete) migratedPairs.add(memoKey);
}

/**
 * One migration pass. Never throws; reports whether every applicable file was
 * either already present or copied.
 *
 * @param {{ legacyDir: string, dataDir: string }} options
 * @returns {{ copied: number, complete: boolean }}
 */
export function copyLegacyDataFiles({ legacyDir, dataDir }) {
  let copied = 0;
  try {
    if (!fs.existsSync(legacyDir)) return { copied, complete: true };
    let complete = true;
    for (const fileName of LEGACY_DATA_FILES) {
      const source = path.join(legacyDir, fileName);
      const destination = path.join(dataDir, fileName);
      try {
        if (!fs.existsSync(source) || fs.existsSync(destination)) continue;
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(destination, 0o600);
        copied++;
      } catch {
        // Best-effort: keep migrating the remaining files, but remember that
        // this pass was incomplete so the next call retries it.
        complete = false;
      }
    }
    return { copied, complete };
  } catch {
    // Best-effort: the app can start with a fresh data directory.
    return { copied, complete: false };
  }
}

let cachedCodeRunTmpDir = null;
let cachedFallbackCodeRunTmpDir = null;

function isDirWritable(dir) {
  const probe = path.join(
    dir,
    `.write-probe-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    const fd = fs.openSync(probe, 'wx', 0o600);
    try {
      fs.closeSync(fd);
    } finally {
      fs.unlinkSync(probe);
    }
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EROFS') {
      return false;
    }
    throw err;
  }
}

/**
 * Returns a writable directory for temporary `POST /api/code/run` snippets,
 * falling back to the OS temp directory when `TMP_DIR` is read-only.
 *
 * @param {object} [options]
 * @param {boolean} [options.forceReprobe=false]
 * @returns {string}
 */
export function resolveCodeRunTmpDir({ forceReprobe = false } = {}) {
  if (!forceReprobe && cachedCodeRunTmpDir && fs.existsSync(cachedCodeRunTmpDir)) {
    return cachedCodeRunTmpDir;
  }
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });
    if (isDirWritable(TMP_DIR)) {
      cachedCodeRunTmpDir = TMP_DIR;
      return TMP_DIR;
    }
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES' && err?.code !== 'EROFS') {
      throw err;
    }
  }
  if (!cachedFallbackCodeRunTmpDir || !fs.existsSync(cachedFallbackCodeRunTmpDir)) {
    cachedFallbackCodeRunTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-min-ai-code-run-'));
  }
  cachedCodeRunTmpDir = cachedFallbackCodeRunTmpDir;
  return cachedFallbackCodeRunTmpDir;
}
