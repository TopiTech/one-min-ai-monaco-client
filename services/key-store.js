import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { SessionLock } from '../utils/async-lock.js';
import { quarantineCorruptFileSync } from '../utils/fs-utils.js';
import { HttpError } from '../utils/errors.js';
import logger from '../utils/logger.js';
import { registerSecretProvider } from '../utils/sanitize.js';
import { DATA_DIR, migrateLegacyDataSync } from '../config/paths.js';

const DEFAULT_KEYS_FILE = path.join(DATA_DIR, 'api_keys.json');
const keyStoreLock = new SessionLock();

export const SUPPORTED_PROVIDERS = Object.freeze(/** @type {const} */ (['1min', '1forall']));

const PLACEHOLDER_PATTERNS = [
  'your_1min_ai_api_key_here',
  'your_1forall_api_key_here',
  'your_one_for_all_api_key_here',
  'your_api_key_here',
  '<your_api_key>',
  '<your api key>',
];

/** @type {string | null} */
let customKeysFilePath = null;
/** @type {Record<string, string> | null} */
let memoryKeysCache = null;
// True after a transient read failure (EBUSY/EACCES/EMFILE...): the store is
// indistinguishable from "empty" at the call site, so getApiKey must NOT fall
// back to the environment key (which may be stale or a different account).
let storedKeysUnavailable = false;
/** @type {Set<string>} */
const runtimeSecrets = new Set();

/**
 * Registers an active runtime secret (such as the BFF session token) so it is
 * included in env/log scrubbing via `getActiveSecretValues()`.
 * @param {unknown} secret
 */
export function registerRuntimeSecret(secret) {
  if (typeof secret !== 'string') return;
  const trimmed = secret.trim();
  if (trimmed.length > 5 && !isPlaceholderKey(trimmed)) {
    runtimeSecrets.add(trimmed);
  }
}

/**
 * Clears runtime-registered secrets (intended for test isolation).
 */
export function clearRuntimeSecrets() {
  runtimeSecrets.clear();
}

/**
 * Override the backing file path (used by tests to isolate from workspace data).
 * Pass `null` to restore default behavior.
 * @param {string | null} filePath
 */
export function setKeyStoreFilePath(filePath) {
  customKeysFilePath = filePath;
  memoryKeysCache = null;
  storedKeysUnavailable = false;
}

/**
 * Reset in-memory key store cache (useful in tests).
 */
export function resetKeyStoreCache() {
  memoryKeysCache = null;
  storedKeysUnavailable = false;
}

function getEffectiveFilePath() {
  if (customKeysFilePath !== null) return customKeysFilePath;
  if (process.env.API_KEYS_STORE_PATH) return path.resolve(process.env.API_KEYS_STORE_PATH);
  // In test environment without an explicit custom path, keep UI keys in-memory only
  // so unit tests that manipulate process.env are never affected by local disk state.
  if (process.env.NODE_ENV === 'test') return '';
  migrateLegacyDataSync();
  return DEFAULT_KEYS_FILE;
}

function isPlaceholderKey(value) {
  if (!value || typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Strips common auth header prefixes if the user pasted "Bearer xxx" or "Api-Key xxx".
 * @param {string} rawKey
 * @returns {string}
 */
export function normalizeRawApiKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  let trimmed = rawKey.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    trimmed = trimmed.replace(/^bearer\s+/i, '').trim();
  } else if (/^api-key\s+/i.test(trimmed)) {
    trimmed = trimmed.replace(/^api-key\s+/i, '').trim();
  }
  return trimmed;
}

/**
 * Validates an API key string before storing.
 * @param {unknown} rawKey
 * @returns {string} Normalized key
 */
export function validateApiKeyInput(rawKey) {
  if (typeof rawKey !== 'string') {
    throw new HttpError(400, 'API key must be a string', 'INVALID_API_KEY_FORMAT');
  }
  const normalized = normalizeRawApiKey(rawKey);
  if (!normalized) {
    throw new HttpError(400, 'API key is required', 'INVALID_API_KEY_FORMAT');
  }
  if (normalized.length < 8 || normalized.length > 512) {
    throw new HttpError(400, 'API key length must be between 8 and 512 characters', 'INVALID_API_KEY_FORMAT');
  }
  // Reject control characters or whitespace inside the normalized key
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\s]/.test(normalized)) {
    throw new HttpError(
      400,
      'API key must not contain whitespace or control characters',
      'INVALID_API_KEY_FORMAT',
    );
  }
  if (isPlaceholderKey(normalized)) {
    throw new HttpError(400, 'Please provide a real API key, not a placeholder', 'INVALID_API_KEY_FORMAT');
  }
  return normalized;
}

/**
 * Masks an API key for safe display in the UI.
 * Never exposes more than 4 leading and 4 trailing characters.
 * @param {string} key
 * @returns {string | null}
 */
export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) {
    return '****';
  }
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  if (trimmed.length <= 12) {
    return `${trimmed.slice(0, 3)}...${trimmed.slice(-3)}`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

let isLoadingStoredKeys = false;

const MAX_KEY_FILE_BYTES = 1024 * 1024; // 1MB hard cap for api_keys.json

function loadStoredKeysSync({ throwOnReadError = false } = {}) {
  if (memoryKeysCache !== null) {
    return memoryKeysCache;
  }
  if (isLoadingStoredKeys) {
    return {};
  }
  const filePath = getEffectiveFilePath();
  if (!filePath) {
    memoryKeysCache = {};
    return memoryKeysCache;
  }
  isLoadingStoredKeys = true;
  try {
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        memoryKeysCache = Object.create(null);
        storedKeysUnavailable = false;
        return memoryKeysCache;
      }
      throw statErr;
    }
    if (stat.isSymbolicLink()) {
      throw new Error('Target API key file is a symbolic link, reading blocked');
    }
    if (stat.size > MAX_KEY_FILE_BYTES) {
      throw new Error(`Target API key file exceeds ${MAX_KEY_FILE_BYTES} bytes limit`);
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // Valid JSON with the wrong root shape (e.g. `[]`, `"oops"`): treat like
      // corruption — preserve the bytes before any later save can overwrite
      // them. If preservation fails, fall into the transient-error path
      // (storedKeysUnavailable) instead of caching an authoritative empty.
      const preservedAs = quarantineCorruptFileSync(filePath);
      if (!preservedAs) {
        throw new Error('Stored API keys file has an unexpected shape and could not be preserved');
      }
      memoryKeysCache = Object.create(null);
      storedKeysUnavailable = false;
      logger.warn('Stored API keys file had an unexpected shape; preserved a copy and started empty', {
        preservedAs,
      });
      return memoryKeysCache;
    }
    /** @type {Record<string, string>} */
    const clean = Object.create(null);
    for (const provider of SUPPORTED_PROVIDERS) {
      const val = parsed[provider];
      if (typeof val === 'string' && !isPlaceholderKey(val)) {
        clean[provider] = normalizeRawApiKey(val);
      }
    }
    memoryKeysCache = clean;
    storedKeysUnavailable = false;
    return memoryKeysCache;
  } catch (err) {
    if (err instanceof SyntaxError) {
      // A truncated or hand-edited store parses as nothing, and because the cache
      // is now empty the next save would replace the file outright. Move the
      // unreadable bytes aside first so they can still be inspected/repaired.
      // If the copy cannot be moved (AV/indexer lock, permissions), refuse to
      // treat the store as authoritative: caching an empty object here would let
      // the very next save overwrite the only recoverable copy.
      const preservedAs = quarantineCorruptFileSync(filePath);
      if (!preservedAs) {
        storedKeysUnavailable = true;
        logger.warn(
          'Failed to read stored API keys file and could not preserve it; keeping store cache uninitialized',
          {
            error: err.message,
          },
        );
        if (throwOnReadError) {
          throw err;
        }
        return {};
      }
      memoryKeysCache = {};
      storedKeysUnavailable = false;
      logger.warn('Failed to read stored API keys file; starting with empty UI key store', {
        error: err.message,
        preservedAs,
      });
      return memoryKeysCache;
    }
    // Transient or permission I/O error (EBUSY, EACCES, EMFILE): keep memoryKeysCache
    // null so subsequent reads can recover, and refuse destructive writes when asked.
    storedKeysUnavailable = true;
    logger.warn('Failed to read stored API keys file; keeping store cache uninitialized', {
      error: err.message,
      code: err.code,
    });
    if (throwOnReadError) {
      throw err;
    }
    return {};
  } finally {
    isLoadingStoredKeys = false;
  }
}

async function persistStoredKeys(keysObj) {
  const filePath = getEffectiveFilePath();
  if (!filePath) {
    memoryKeysCache = { ...keysObj };
    return;
  }

  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(dir, `api_keys.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const payload = JSON.stringify(keysObj, null, 2);
  try {
    // fsync before rename: rename is atomic, but without a sync the target can
    // survive a crash while the renamed *data* does not, leaving a zero-length
    // key store after a 200 response.
    const handle = await fsp.open(tmpFile, 'wx', 0o600);
    try {
      await handle.writeFile(payload, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      const stat = await fsp.lstat(filePath);
      if (stat.isSymbolicLink()) {
        throw new Error('Target API key file is a symbolic link, writing blocked');
      }
    } catch (statErr) {
      if (statErr.code !== 'ENOENT') throw statErr;
    }
    await fsp.rename(tmpFile, filePath);
    memoryKeysCache = Object.assign(Object.create(null), keysObj);
  } catch (err) {
    await fsp.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

function getEnvApiKey(providerId) {
  if (providerId === '1min') {
    const raw = process.env.ONE_MIN_AI_API_KEY || process.env.ONEMIN_API_KEY || '';
    return isPlaceholderKey(raw) ? '' : normalizeRawApiKey(raw);
  }
  if (providerId === '1forall') {
    const raw = process.env.ONE_FOR_ALL_API_KEY || process.env.ONEFORALL_API_KEY || '';
    return isPlaceholderKey(raw) ? '' : normalizeRawApiKey(raw);
  }
  return '';
}

/**
 * Returns the active API key for the given provider, preferring UI-saved keys
 * over environment variables.
 * @param {'1min'|'1forall'} [providerId='1min']
 * @returns {string}
 */
export function getApiKey(providerId = '1min') {
  const stored = loadStoredKeysSync();
  if (storedKeysUnavailable) {
    // The stored-key file could not be read: reporting "not configured" (or
    // worse, silently using the env key, which may belong to another
    // account) would mislead callers. Subsequent calls retry the load.
    return '';
  }
  if (stored && Object.hasOwn(stored, providerId) && stored[providerId]) {
    return stored[providerId];
  }
  return getEnvApiKey(providerId);
}

/**
 * Returns where the key comes from ('ui', 'env', or 'none').
 * @param {'1min'|'1forall'} [providerId='1min']
 * @returns {'ui'|'env'|'none'}
 */
export function getApiKeySource(providerId = '1min') {
  const stored = loadStoredKeysSync();
  if (storedKeysUnavailable) return 'none';
  if (stored && Object.hasOwn(stored, providerId) && stored[providerId]) return 'ui';
  if (getEnvApiKey(providerId)) return 'env';
  return 'none';
}

/**
 * Returns true if the provider has a usable API key configured.
 * @param {'1min'|'1forall'} [providerId='1min']
 * @returns {boolean}
 */
export function hasApiKey(providerId = '1min') {
  return Boolean(getApiKey(providerId));
}

/**
 * Saves an API key for a provider (persisted to .onemin-ai/data/api_keys.json).
 * @param {'1min'|'1forall'} providerId
 * @param {string} rawKey
 */
export async function setApiKey(providerId, rawKey) {
  if (!SUPPORTED_PROVIDERS.includes(providerId)) {
    throw new HttpError(400, `Unsupported provider: ${providerId}`, 'INVALID_PROVIDER');
  }
  const validated = validateApiKeyInput(rawKey);
  await keyStoreLock.acquire('api_keys', async () => {
    const current = { ...loadStoredKeysSync({ throwOnReadError: true }), [providerId]: validated };
    await persistStoredKeys(current);
  });
  return {
    provider: providerId,
    configured: true,
    source: 'ui',
    masked: maskApiKey(validated),
  };
}

/**
 * Deletes a UI-stored API key for a provider. If an environment variable key
 * exists, the provider falls back to 'env'.
 * @param {'1min'|'1forall'} providerId
 */
export async function deleteApiKey(providerId) {
  if (!SUPPORTED_PROVIDERS.includes(providerId)) {
    throw new HttpError(400, `Unsupported provider: ${providerId}`, 'INVALID_PROVIDER');
  }
  await keyStoreLock.acquire('api_keys', async () => {
    const current = { ...loadStoredKeysSync({ throwOnReadError: true }) };
    delete current[providerId];
    await persistStoredKeys(current);
  });

  const fallbackKey = getEnvApiKey(providerId);
  return {
    provider: providerId,
    configured: Boolean(fallbackKey),
    source: fallbackKey ? 'env' : 'none',
    masked: fallbackKey ? maskApiKey(fallbackKey) : null,
  };
}

/**
 * Returns safe status metadata for all supported providers (never plaintext keys).
 */
export function getProvidersKeyStatus() {
  const stored = loadStoredKeysSync();
  /** @type {Record<string, {provider: string, configured: boolean, source: string, masked: string|null}>} */
  const status = {};
  for (const providerId of SUPPORTED_PROVIDERS) {
    if (storedKeysUnavailable) {
      status[providerId] = {
        provider: providerId,
        configured: false,
        source: 'none',
        masked: null,
      };
      continue;
    }
    const uiKey = stored && Object.hasOwn(stored, providerId) ? stored[providerId] : '';
    const envKey = uiKey ? '' : getEnvApiKey(providerId);
    const key = uiKey || envKey;
    const source = uiKey ? 'ui' : envKey ? 'env' : 'none';
    status[providerId] = {
      provider: providerId,
      configured: Boolean(key),
      source,
      masked: key ? maskApiKey(key) : null,
    };
  }
  return status;
}

/**
 * Returns all currently active secret values (API keys and auth tokens) for
 * environment scrubbing and output sanitization.
 * @returns {string[]}
 */
export function getActiveSecretValues() {
  const stored = memoryKeysCache !== null ? memoryKeysCache : isLoadingStoredKeys ? {} : loadStoredKeysSync();
  const candidates = [
    process.env.ONE_MIN_AI_API_KEY,
    process.env.ONEMIN_API_KEY,
    process.env.ONE_FOR_ALL_API_KEY,
    process.env.ONEFORALL_API_KEY,
    process.env.LOCAL_BFF_AUTH_TOKEN,
    stored['1min'],
    stored['1forall'],
    ...runtimeSecrets,
  ];
  const unique = new Set();
  for (const val of candidates) {
    if (!val || typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed.length > 5 && !isPlaceholderKey(trimmed)) {
      unique.add(trimmed);
    }
    const normalized = normalizeRawApiKey(trimmed);
    if (normalized.length > 5 && !isPlaceholderKey(normalized)) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

registerSecretProvider(getActiveSecretValues);
