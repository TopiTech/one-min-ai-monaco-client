/**
 * Server configuration with environment variable defaults.
 * All configurable values are centralized here.
 */

import 'dotenv/config';

const FALLBACK = {
  port: 3000,
  maxFileSize: 25 * 1024 * 1024,
  maxFileReadSize: 2 * 1024 * 1024,
  maxJsonBodySize: '2mb',
  assetProxyTimeoutMs: 30_000,
  assetProxyMaxSize: 50 * 1024 * 1024,
  apiTimeout: 60_000,
  apiStreamTimeoutMs: 300_000,
  agentChatTimeoutMs: 600_000,
  apiRetryAttempts: 3,
  apiRetryDelay: 2_000,
  rateLimitWindowMs: 60 * 1000,
  rateLimitMax: 180,
  rateLimitAutocompleteMax: 600,
  rateLimitChatMax: 300,
  // Paid upstream work (image/video generation, model refresh) and arbitrary
  // code execution get a much tighter ceiling than the general API budget:
  // every request spends provider credits or spawns a process.
  rateLimitGenerationMax: 30,
  commandTimeoutMs: 30_000,
  agentMaxLoops: 20,
  agentMaxParseFailures: 3,
  agentMaxContextTokens: 40000,
  agentMaxContextTokensCreditSaving: 12000,
  // Centralize agent session tunables so the limits are discoverable
  // through serverConfig and configurable via env vars.
  agentMaxSessions: 50,
  agentMaxPendingCommands: 100,
  agentMaxHistoryEntries: 50,
  agentMaxHistoryResultSize: 2000,
  agentZombieGraceMs: 60_000,
  agentMaxReadSize: 10 * 1024 * 1024,
  agentTmpFileMaxAgeMs: 30 * 60 * 1000,
  sessionTtlMs: 30 * 60 * 1000,
  maxCommandOutputSize: 10 * 1024 * 1024,
  // Filesystem listing/deletion safety caps.
  fsMaxListEntries: 5000,
  fsMaxDeleteEntries: 1000,
};

const MIN_PORT = 1;
const MAX_PORT = 65535;
const MIN_RATE_LIMIT = 1;
const MAX_RATE_LIMIT = 100_000;
const MIN_RETRY = 0;
const MAX_RETRY = 10;
const MIN_LOOPS = 1;
const MAX_LOOPS = 100;
const MIN_COMMAND_TIMEOUT = 1_000;
const MAX_COMMAND_TIMEOUT = 10 * 60 * 1000; // 10 min
const MIN_SESSION_TTL = 60_000;
const MAX_SESSION_TTL = 24 * 60 * 60 * 1000; // 24h
const MIN_API_TIMEOUT = 1_000;
const MAX_API_TIMEOUT = 10 * 60 * 1000;
const MIN_ASSET_PROXY_TIMEOUT = 1_000;
const MAX_ASSET_PROXY_TIMEOUT = 5 * 60 * 1000;
const MIN_FILE_SIZE = 1;
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

const VALID_LOG_LEVELS = new Set(['error', 'warn', 'info', 'debug']);

/**
 * B-11: Strict integer parser. Returns the fallback when the value is
 * missing, non-numeric, out of [min, max], or not a finite integer.
 */
function intInRange(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return fallback;
  }
  return n;
}

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const normalized = String(raw).toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  console.warn(
    `Warning: Unrecognized boolean value "${String(raw)}" (expected "true" or "false"). Falling back to ${fallback}.`,
  );
  return fallback;
}

function parseString(raw, fallback, validator = null) {
  if (raw === undefined || raw === null) return fallback;
  const v = String(raw);
  if (validator && !validator(v)) return fallback;
  return v;
}

function parseModelString(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.length > 100) return fallback;
  return trimmed;
}

function parseSize(raw, fallback) {
  // Accept plain bytes or the `2mb` / `512kb` form used by Express body-parser.
  if (!raw) return fallback;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= MIN_FILE_SIZE && n <= MAX_FILE_SIZE) return n;
    return fallback;
  }
  const m = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)$/i);
  if (!m) return fallback;
  const mult = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 }[m[2].toLowerCase()];
  const n = Number(m[1]) * mult;
  if (!Number.isFinite(n) || n < MIN_FILE_SIZE || n > MAX_FILE_SIZE) return fallback;
  return n;
}

function parseBodySize(raw, fallback) {
  // Body-parser accepts a string like "2mb" or a byte number. Validate the
  // equivalent byte count as well; forwarding an arbitrarily large value to
  // Express would otherwise allow an operator typo to remove the request
  // body guardrail entirely.
  if (!raw) return fallback;
  const v = String(raw).trim();
  const bytes = parseSize(v, Number.NaN);
  return Number.isFinite(bytes) ? v : fallback;
}

function parseApiUrl(raw, fallback) {
  if (!raw) return fallback;
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallback;
    return u.toString().replace(/\/$/, '');
  } catch {
    return fallback;
  }
}

function parseLogLevel(raw) {
  if (!raw) return 'info';
  const v = String(raw).toLowerCase();
  return VALID_LOG_LEVELS.has(v) ? v : 'info';
}

export function isAndroidPlatform() {
  return String(process.env.APP_PLATFORM || '').toLowerCase() === 'android';
}

export function isTrustTlsProxy() {
  return (
    String(process.env.TRUST_TLS_PROXY || '')
      .trim()
      .toLowerCase() === 'true'
  );
}

/**
 * Returns true only when HTTPS-only transport defenses (Secure cookie, HSTS,
 * upgrade-insecure-requests) should be emitted. Local plain-HTTP loopback
 * instances (including desktop `NODE_ENV=production` and Android WebView) must
 * not emit them unless explicitly running behind TLS or `TRUST_TLS_PROXY=true`.
 * @param {import('express').Request | undefined} req
 */
export function shouldUseHttpsOnlyHeaders(req) {
  return (
    process.env.NODE_ENV === 'production' &&
    !isAndroidPlatform() &&
    (isTrustTlsProxy() || Boolean(req?.secure))
  );
}

export const serverConfig = {
  // Platform target ('android' disables Monaco Editor and command execution)
  appPlatform: isAndroidPlatform() ? 'android' : 'default',

  // Server settings
  port: intInRange(process.env.PORT, MIN_PORT, MAX_PORT, FALLBACK.port),

  // File upload limits
  maxFileSize: parseSize(process.env.MAX_FILE_SIZE, FALLBACK.maxFileSize),
  maxFileReadSize: parseSize(process.env.MAX_FILE_READ_SIZE, FALLBACK.maxFileReadSize),
  maxJsonBodySize: parseBodySize(process.env.MAX_JSON_BODY_SIZE, FALLBACK.maxJsonBodySize),

  // Asset proxy guardrails
  assetProxyTimeoutMs: intInRange(
    process.env.ASSET_PROXY_TIMEOUT_MS,
    MIN_ASSET_PROXY_TIMEOUT,
    MAX_ASSET_PROXY_TIMEOUT,
    FALLBACK.assetProxyTimeoutMs,
  ),
  assetProxyMaxSize: parseSize(process.env.ASSET_PROXY_MAX_SIZE, FALLBACK.assetProxyMaxSize),

  // API settings
  apiTimeout: intInRange(process.env.API_TIMEOUT, MIN_API_TIMEOUT, MAX_API_TIMEOUT, FALLBACK.apiTimeout),
  apiRetryAttempts: intInRange(
    process.env.API_RETRY_ATTEMPTS,
    MIN_RETRY,
    MAX_RETRY,
    FALLBACK.apiRetryAttempts,
  ),
  apiRetryDelay: intInRange(process.env.API_RETRY_DELAY, 0, MAX_API_TIMEOUT, FALLBACK.apiRetryDelay),

  // Default models (1min.ai)
  defaultChatModel: parseModelString(process.env.DEFAULT_CHAT_MODEL, 'gpt-4o-mini'),
  defaultCodeModel: parseModelString(process.env.DEFAULT_CODE_MODEL, 'qwen3-coder-plus'),
  defaultImageModel: parseModelString(process.env.DEFAULT_IMAGE_MODEL, 'gpt-image-2'),
  defaultImageEditorModel: parseModelString(process.env.DEFAULT_IMAGE_EDITOR_MODEL, 'gpt-image-2'),
  defaultVideoModel: parseModelString(process.env.DEFAULT_VIDEO_MODEL, 'kling'),

  // Multi-provider settings
  defaultProvider: parseString(
    String(process.env.DEFAULT_PROVIDER || '')
      .trim()
      .toLowerCase(),
    '1min',
    (s) => ['1min', '1forall'].includes(s),
  ),
  oneMinOpenAiCompat: parseString(
    String(process.env.ONE_MIN_AI_OPENAI_COMPAT || '')
      .trim()
      .toLowerCase(),
    'auto',
    (s) => ['auto', 'force', 'off'].includes(s),
  ),

  // 1forall.ai settings
  oneForAllApiBaseUrl: parseApiUrl(process.env.ONE_FOR_ALL_API_BASE_URL, 'https://api.1forall.ai'),
  oneForAllS3Buckets: (
    String(process.env.ONE_FOR_ALL_S3_BUCKETS ?? '').trim() || 'voicegen-storage,tts-clariteia'
  )
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.length <= 100 && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(s)),
  oneForAllMaxTokensAutocomplete: intInRange(process.env.ONE_FOR_ALL_MAX_TOKENS_AUTOCOMPLETE, 32, 32768, 256),
  oneForAllMaxTokensInline: intInRange(process.env.ONE_FOR_ALL_MAX_TOKENS_INLINE, 64, 32768, 1024),
  oneForAllMaxTokensChat: intInRange(process.env.ONE_FOR_ALL_MAX_TOKENS_CHAT, 128, 32768, 4096),
  // 1forall's LLM catalog exposes namespaced ids (`openai/gpt-4o`); the legacy
  // unprefixed names (`gpt-4o`, `gpt-4o-mini`) are rejected with HTTP 404
  // "The model ... is no longer available."
  defaultChatModel1ForAll: parseModelString(process.env.DEFAULT_CHAT_MODEL_1FORALL, 'openai/gpt-4o-mini'),
  defaultCodeModel1ForAll: parseModelString(process.env.DEFAULT_CODE_MODEL_1FORALL, 'openai/gpt-4o'),
  defaultImageModel1ForAll: parseModelString(
    process.env.DEFAULT_IMAGE_MODEL_1FORALL,
    'black-forest-labs/flux-schnell',
  ),
  defaultImageEditorModel1ForAll: parseModelString(
    process.env.DEFAULT_IMAGE_EDITOR_MODEL_1FORALL,
    'stable-diffusion-image',
  ),
  defaultVideoModel1ForAll: parseModelString(process.env.DEFAULT_VIDEO_MODEL_1FORALL, 'google/veo-3'),

  // API base URL override (1min.ai production by default; useful for
  // local mock servers or staging environments).
  apiBaseUrl: parseApiUrl(process.env.ONE_MIN_AI_API_BASE_URL, 'https://api.1min.ai'),

  // Asset base URL override (1min.ai production by default; useful for
  // local mock servers or staging environments).
  assetBaseUrl: parseApiUrl(process.env.ONE_MIN_AI_ASSET_BASE_URL, 'https://asset.1min.ai'),

  // S3 Bucket name for asset proxy host validation
  s3Bucket: parseString(
    process.env.ONE_MIN_AI_S3_BUCKET,
    'asset.1min.ai',
    (s) => s.length <= 100 && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(s),
  ),

  // Rate limiting
  rateLimitWindowMs: intInRange(
    process.env.RATE_LIMIT_WINDOW_MS,
    1_000,
    24 * 60 * 60 * 1000,
    FALLBACK.rateLimitWindowMs,
  ),
  rateLimitMax: intInRange(process.env.RATE_LIMIT_MAX, MIN_RATE_LIMIT, MAX_RATE_LIMIT, FALLBACK.rateLimitMax),
  rateLimitAutocompleteMax: intInRange(
    process.env.RATE_LIMIT_AUTOCOMPLETE_MAX,
    MIN_RATE_LIMIT,
    MAX_RATE_LIMIT,
    FALLBACK.rateLimitAutocompleteMax,
  ),
  rateLimitChatMax: intInRange(
    process.env.RATE_LIMIT_CHAT_MAX,
    MIN_RATE_LIMIT,
    MAX_RATE_LIMIT,
    FALLBACK.rateLimitChatMax,
  ),
  rateLimitGenerationMax: intInRange(
    process.env.RATE_LIMIT_GENERATION_MAX,
    MIN_RATE_LIMIT,
    MAX_RATE_LIMIT,
    FALLBACK.rateLimitGenerationMax,
  ),

  // Agent settings
  enableCommandExecution: isAndroidPlatform()
    ? false
    : parseBoolean(process.env.ENABLE_COMMAND_EXECUTION, false),
  enableCodeRun: isAndroidPlatform() ? false : parseBoolean(process.env.ENABLE_CODE_RUN, false),
  commandTimeoutMs: intInRange(
    process.env.COMMAND_TIMEOUT_MS,
    MIN_COMMAND_TIMEOUT,
    MAX_COMMAND_TIMEOUT,
    FALLBACK.commandTimeoutMs,
  ),
  maxCommandOutputSize: parseSize(process.env.MAX_COMMAND_OUTPUT_SIZE, FALLBACK.maxCommandOutputSize),
  agentAutoApprove: parseBoolean(process.env.AGENT_AUTO_APPROVE, false),
  enableDrivesShellLookup: parseBoolean(process.env.ENABLE_DRIVES_SHELL_LOOKUP, true),

  // Agent max loops
  agentMaxLoops: intInRange(process.env.AGENT_MAX_LOOPS, MIN_LOOPS, MAX_LOOPS, FALLBACK.agentMaxLoops),

  // Agent parse failure threshold and context token limits
  agentMaxParseFailures: intInRange(
    process.env.AGENT_MAX_PARSE_FAILURES,
    1,
    20,
    FALLBACK.agentMaxParseFailures,
  ),
  agentMaxContextTokens: intInRange(
    process.env.AGENT_MAX_CONTEXT_TOKENS,
    1000,
    200_000,
    FALLBACK.agentMaxContextTokens,
  ),
  agentMaxContextTokensCreditSaving: intInRange(
    process.env.AGENT_MAX_CONTEXT_TOKENS_CREDIT_SAVING,
    1000,
    100_000,
    FALLBACK.agentMaxContextTokensCreditSaving,
  ),

  // Agent session / queue tunables. Previously hard-coded in routes/agent.js;
  // moving them here keeps the configuration discoverable and lets operators
  // tune limits without code changes.
  agentMaxSessions: intInRange(process.env.AGENT_MAX_SESSIONS, 1, 1000, FALLBACK.agentMaxSessions),
  agentMaxPendingCommands: intInRange(
    process.env.AGENT_MAX_PENDING_COMMANDS,
    1,
    10000,
    FALLBACK.agentMaxPendingCommands,
  ),
  agentMaxHistoryEntries: intInRange(
    process.env.AGENT_MAX_HISTORY_ENTRIES,
    1,
    500,
    FALLBACK.agentMaxHistoryEntries,
  ),
  agentMaxHistoryResultSize: intInRange(
    process.env.AGENT_MAX_HISTORY_RESULT_SIZE,
    100,
    1_000_000,
    FALLBACK.agentMaxHistoryResultSize,
  ),
  agentZombieGraceMs: intInRange(
    process.env.AGENT_ZOMBIE_GRACE_MS,
    0,
    24 * 60 * 60 * 1000,
    FALLBACK.agentZombieGraceMs,
  ),
  agentMaxReadSize: parseSize(process.env.AGENT_MAX_READ_SIZE, FALLBACK.agentMaxReadSize),
  agentTmpFileMaxAgeMs: intInRange(
    process.env.AGENT_TMP_FILE_MAX_AGE_MS,
    60_000,
    24 * 60 * 60 * 1000,
    FALLBACK.agentTmpFileMaxAgeMs,
  ),

  // Session
  sessionTtlMs: intInRange(
    process.env.SESSION_TTL_MS,
    MIN_SESSION_TTL,
    MAX_SESSION_TTL,
    FALLBACK.sessionTtlMs,
  ),
  persistAgentSessions: parseBoolean(process.env.PERSIST_AGENT_SESSIONS, true),

  // Filesystem listing/deletion safety caps. Previously hard-coded in
  // routes/fs.js; moving them to serverConfig keeps the configuration
  // discoverable and lets operators tune without code changes.
  fsMaxListEntries: intInRange(process.env.FS_MAX_LIST_ENTRIES, 100, 100_000, FALLBACK.fsMaxListEntries),
  fsMaxDeleteEntries: intInRange(process.env.FS_MAX_DELETE_ENTRIES, 10, 100_000, FALLBACK.fsMaxDeleteEntries),

  // Logging
  logLevel: parseLogLevel(process.env.LOG_LEVEL),
  logToFile: parseBoolean(process.env.LOG_TO_FILE, false),
  logFilePath: parseString(process.env.LOG_FILE, undefined, (s) => s.length <= 512),
  exposeErrorDetails: parseBoolean(process.env.EXPOSE_ERROR_DETAILS, process.env.NODE_ENV === 'development'),

  // Custom Timeouts
  apiStreamTimeoutMs: intInRange(
    process.env.API_STREAM_TIMEOUT_MS,
    MIN_API_TIMEOUT,
    MAX_API_TIMEOUT,
    FALLBACK.apiStreamTimeoutMs,
  ),
  agentChatTimeoutMs: intInRange(
    process.env.AGENT_CHAT_TIMEOUT_MS,
    MIN_API_TIMEOUT,
    MAX_API_TIMEOUT,
    FALLBACK.agentChatTimeoutMs,
  ),

  // Allowed extra commands (comma-separated list, e.g. "npx,pip")
  allowedExtraCommands: new Set(
    (process.env.ALLOWED_EXTRA_COMMANDS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  ),
};
