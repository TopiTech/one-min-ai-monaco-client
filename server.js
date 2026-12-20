import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { serverConfig, isAndroidPlatform, shouldUseHttpsOnlyHeaders } from './config/server.js';
import { DATA_DIR, migrateLegacyDataSync, resolveCodeRunTmpDir } from './config/paths.js';
import logger, { initLogger, sanitizeUrlForLogging } from './utils/logger.js';
import { validateBufferMimeType, getExtensionFromMimeType } from './utils/mime-guard.js';
import { readHeadBytes } from './utils/fs-utils.js';
import { setStaticCacheHeaders } from './utils/static-cache.js';
import fs from 'fs';
import fsp from 'fs/promises';
import { redactSecrets, sanitizePayload } from './utils/sanitize.js';
import { createLocalAuthToken, localBffAuth } from './middlewares/auth.js';
import {
  hostHeaderValidation,
  generateNonce,
  configureCSP,
  corsHeaders,
  securityHeaders,
} from './middlewares/security.js';
import { assetProxyHandler } from './services/asset-proxy.js';
import { upload, mapMulterError, UPLOAD_TMP_DIR } from './middlewares/upload.js';
import { startupCleanup, startPeriodicCleanup } from './services/tmp-cleanup.js';
import { killAllActiveProcesses } from './services/command-runner.js';
import {
  HttpError,
  ForbiddenError,
  BadRequestError,
  buildErrorBody,
  defaultErrorCodeForStatus,
  isLocalRequest,
  shouldExposeErrorText,
} from './utils/errors.js';
import aiRoutes from './routes/ai/index.js';
import { bindRequestAbortSignal, handleAbortedOrNext } from './routes/ai/utils.js';
import fsRoutes from './routes/fs.js';
import agentRoutes, { flushPendingWriters, initAgentState, killAllSearchProcesses } from './routes/agent.js';
import agentChatRoutes from './routes/agent-chat.js';
import settingsRoutes from './routes/settings.js';
import { getProvider, resolveProviderId, resolveRequestProviderRaw } from './providers/index.js';
import { getProvidersKeyStatus, hasApiKey, registerRuntimeSecret } from './services/key-store.js';
import { initModels, getModelSyncStatus, stopModelSync } from './config/models.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

export function shouldExposeDetails(req) {
  const isDev = process.env.NODE_ENV === 'development';
  const dynamicExposeErrorDetails =
    process.env.EXPOSE_ERROR_DETAILS !== undefined
      ? String(process.env.EXPOSE_ERROR_DETAILS).toLowerCase() === 'true'
      : isDev;
  const isLocalHost = isDev || isLocalRequest(req);
  return dynamicExposeErrorDetails && isLocalHost;
}

export { shouldExposeErrorText };

const MAX_IN_MEMORY_ASSET_FALLBACK_SIZE = 8 * 1024 * 1024;

// Replace the env-var-based default singleton with the validated serverConfig.
// This ensures LOG_LEVEL, LOG_TO_FILE, and LOG_FILE are all parsed and clamped
// consistently (e.g. LOG_LEVEL "info" → parseLogLevel, LOG_TO_FILE "true" →
// parseBoolean).
initLogger(serverConfig);

// Authentication and proxy helpers have been modularized to middlewares/auth.js, middlewares/security.js, and services/asset-proxy.js.

// QUAL-1: Renamed parameter from "config" to "overrides" to avoid confusion
// with the module-level `serverConfig` object. This parameter carries per-route
// overrides (e.g. a tighter `max`) that are spread on top of the defaults.
function buildRateLimit(overrides = {}) {
  return rateLimit({
    windowMs: serverConfig.rateLimitWindowMs,
    max: serverConfig.rateLimitMax,
    message: { error: 'Too many requests, please try again later.', code: 'TOO_MANY_REQUESTS' },
    standardHeaders: true,
    legacyHeaders: false,
    ...overrides,
  });
}

function normalizePayloadError(err) {
  if (!err || !err.payload) return null;
  if (typeof err.payload === 'string') return err.payload;
  if (typeof err.payload === 'object' && err.payload !== null && !Array.isArray(err.payload)) {
    // Extract a safe, short error description from known upstream error shapes.
    // This avoids leaking raw payload data while still giving the client a
    // human-readable failure reason.
    const nestedError =
      typeof err.payload.error === 'string'
        ? err.payload.error
        : typeof err.payload.error?.message === 'string'
          ? err.payload.error.message
          : null;
    const msg =
      nestedError ||
      err.payload.message ||
      err.payload.aiRecord?.aiRecordDetail?.errorMessage ||
      err.payload.aiRecord?.errorMessage ||
      err.payload.errorMessage;
    if (msg && typeof msg === 'string') return msg;
    return 'Upstream request failed (see details for sanitized payload)';
  }
  return null;
}

/**
 * Trims an incomplete trailing multi-byte UTF-8 sequence when reading a fixed-size
 * prefix chunk of a larger file so TextDecoder fatal validation does not falsely
 * reject valid multi-byte UTF-8 files cut mid-character.
 *
 * @param {Buffer} buffer Prefix slice from disk.
 * @returns {Buffer}
 */
function trimIncompleteTrailingUtf8(buffer) {
  const len = buffer.length;
  if (len === 0) return buffer;

  // Walk back past up to 3 trailing UTF-8 continuation bytes (10xxxxxx).
  let idx = len - 1;
  const minScan = Math.max(0, len - 4);
  while (idx > minScan && (buffer[idx] & 0xc0) === 0x80) {
    idx--;
  }

  const lead = buffer[idx];
  const remaining = len - idx;
  if (lead >= 0xc2 && lead <= 0xdf && remaining < 2) {
    return buffer.subarray(0, idx);
  }
  if (lead >= 0xe0 && lead <= 0xef && remaining < 3) {
    return buffer.subarray(0, idx);
  }
  if (lead >= 0xf0 && lead <= 0xf4 && remaining < 4) {
    return buffer.subarray(0, idx);
  }
  return buffer;
}

async function handleAssetUpload(req, res, next) {
  const tmpFilePath = req.file?.path;
  let tmpCleaned = false;
  const cleanupTmpFile = async () => {
    if (!tmpFilePath || tmpCleaned) return;
    tmpCleaned = true;
    await fsp.unlink(tmpFilePath).catch(() => {
      // Best-effort: ignore unlink errors (e.g. already removed).
    });
  };
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    if (!req.file) return next(new HttpError(400, 'asset file is required', 'INVALID_REQUEST'));

    // S-1: with disk storage, validate the on-disk buffer to avoid
    // loading the whole file into memory again. The first 8KB are enough
    // to cover every magic-byte check. Always invoke validateBufferMimeType,
    // including for 0-byte files, so empty/blank declared MIME types fail 415.
    const headBytes = await readHeadBytes(tmpFilePath, 8192);
    const head = req.file.size > headBytes.length ? trimIncompleteTrailingUtf8(headBytes) : headBytes;
    if (!validateBufferMimeType(head, req.file.mimetype)) {
      logger.warn('Asset upload rejected: MIME type signature mismatch', {
        filename: req.file.originalname,
        mimetype: req.file.mimetype,
      });
      await cleanupTmpFile();
      return next(
        new HttpError(
          415,
          `Unsupported file type or signature mismatch: ${req.file.mimetype}`,
          'UNSUPPORTED_MEDIA_TYPE',
        ),
      );
    }

    logger.info('Processing asset upload', {
      filename: req.file.originalname,
      size: req.file.size,
      mimetype: req.file.mimetype,
    });

    const originalName = req.file.originalname || '';

    let safeName = path
      .basename(originalName)
      .replace(/[^\p{L}\p{N}._-]/gu, '_')
      .replace(/^\.+/, '');

    let ext = path.extname(safeName);
    if (!ext || ext === '.') {
      safeName = safeName.replace(/\.+$/, '');
      ext = getExtensionFromMimeType(req.file.mimetype);
      const maxBaseLen = Math.max(1, 255 - ext.length);
      const base = (safeName || 'upload').slice(0, maxBaseLen);
      safeName = base + ext;
    } else if (safeName.length > 255) {
      const safeExt = ext.slice(0, 50);
      const maxBaseLen = Math.max(1, 255 - safeExt.length);
      const stem = safeName.slice(0, safeName.length - ext.length).slice(0, maxBaseLen) || 'upload';
      safeName = stem + safeExt;
    }

    // A-1: Stream the file directly from disk into FormData using openAsBlob
    // if available (Node 19.8+). This prevents OOM spikes when uploading
    // large files compared to reading the entire buffer into memory.
    // If openAsBlob is unavailable, keep the in-memory fallback intentionally
    // small instead of reading a 25-50MB upload into RAM per concurrent request.
    let assetBlob;
    if (typeof fs.openAsBlob === 'function') {
      try {
        assetBlob = await fs.openAsBlob(tmpFilePath, {
          type: req.file.mimetype || 'application/octet-stream',
        });
      } catch {
        // openAsBlob may fail on certain OS/filesystem combinations;
        // fall through to the in-memory fallback below.
        assetBlob = null;
      }
    }
    if (!assetBlob) {
      const headFd = await fsp.open(tmpFilePath, 'r');
      try {
        const stat = await headFd.stat();
        if (stat.size > MAX_IN_MEMORY_ASSET_FALLBACK_SIZE) {
          throw new HttpError(
            500,
            'Large asset uploads require a Node.js runtime with fs.openAsBlob support. ' +
              'Please use Node.js 20+ or reduce the file size.',
            'ASSET_STREAMING_UNAVAILABLE',
          );
        }
        // A single FileHandle.read() may return fewer bytes than requested,
        // which would upload a silently truncated asset. Fill the buffer.
        const buf = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          const { bytesRead } = await headFd.read(buf, offset, stat.size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const fileBuffer = offset === stat.size ? buf : buf.subarray(0, offset);
        assetBlob = new Blob([fileBuffer], { type: req.file.mimetype || 'application/octet-stream' });
      } finally {
        await headFd.close();
      }
    }

    const providerId = resolveProviderId(resolveRequestProviderRaw(req));

    // Both providers expose the same uploadAsset contract; keeping the request
    // shape in the adapters avoids a second, silently diverging 1min.ai upload
    // implementation here.
    const provider = getProvider(providerId);
    const normalized = await provider.uploadAsset({
      blob: assetBlob,
      filename: safeName,
      signal: controller.signal,
    });
    if (!normalized.key && !normalized.url) {
      // The upload endpoint's success contract is `{ key, url }`; a 200 with
      // neither would make every caller fail later with a misleading client
      // error, so report the malformed upstream response here instead.
      throw new HttpError(
        502,
        'Asset upload did not return a usable asset key or URL',
        'UPSTREAM_INVALID_RESPONSE',
      );
    }
    if (!normalized.key) {
      logger.warn('Asset upload completed without a usable asset key', {
        provider: providerId,
        filename: req.file.originalname,
      });
    }

    logger.info('Asset upload successful', { filename: req.file.originalname });
    await cleanupTmpFile();
    res.json(normalized);
  } catch (err) {
    if (!controller.signal.aborted && err?.name !== 'AbortError') {
      logger.error('Asset upload failed', { error: err?.message || String(err) });
    }
    await cleanupTmpFile();
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
    // Always clean up the temporary file regardless of outcome to avoid
    // filling the temp directory over time.
    await cleanupTmpFile();
  }
}

// sanitizePayload has been extracted to utils/sanitize.js

/**
 * Reads and validates a persisted BFF session token.
 *
 * @param {string} tokenFile
 * @returns {string | null} The token, or null when the file exists but is
 *   empty/truncated (which is a corruption case, not a read failure).
 */
function readPersistedAuthToken(tokenFile) {
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  return token.length >= 32 ? token : null;
}

/**
 * Returns the persisted local BFF auth token, regenerating it only when the
 * file is genuinely absent or empty.
 *
 * A read error other than ENOENT (Windows `EPERM`/`EBUSY` while an indexer or
 * antivirus holds the file) must NOT be treated as "no token": overwriting the
 * file in that case replaces the shared secret that another running instance
 * (or the browser's cookie) still holds. Use an in-memory token for this run
 * instead, exactly like the unreadable-key-store path.
 *
 * The write is temp-file + fsync + rename so a crash mid-write cannot leave a
 * zero-length token file behind.
 *
 * @param {{ tokenFile?: string }} [options] tokenFile override (tests).
 * @returns {string}
 */
export function getOrCreatePersistentAuthToken({
  tokenFile = path.join(DATA_DIR, 'bff_session.token'),
} = {}) {
  if (process.env.NODE_ENV !== 'test') migrateLegacyDataSync();

  try {
    const token = readPersistedAuthToken(tokenFile);
    if (token) return token;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      logger.warn('Failed to read persisted BFF session token; using an in-memory token for this run', {
        tokenFile,
        error: err.message,
      });
      return createLocalAuthToken();
    }
  }

  const token = createLocalAuthToken();
  const tmpFile = `${tokenFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmpFile, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, token);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpFile, tokenFile);
  } catch (err) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // Temp file may not have been created; ignore.
    }
    // Persistence is best-effort: the in-memory token still works for
    // this process, but log a warning so operators notice the
    // (potentially read-only) data directory and the resulting
    // lack of session continuity across restarts.
    logger.warn('Failed to persist BFF session token; using in-memory token for this run', {
      tokenFile,
      error: err.message,
    });
  }
  return token;
}

export function createApp(options = {}) {
  const {
    requireLocalAuth = process.env.NODE_ENV !== 'test',
    authToken,
    localAuthToken: localAuthTokenOption,
    enableRateLimit = process.env.NODE_ENV !== 'test',
  } = options;
  const isAndroid = isAndroidPlatform();
  if (isAndroid) {
    serverConfig.enableCommandExecution = false;
    serverConfig.enableCodeRun = false;
  }
  // Only touch the persisted session-token file when authentication is
  // actually enforced. Test runs (and any caller that disables auth) must not
  // create or migrate `.onemin-ai/data` as a side effect of building the app.
  const localAuthToken =
    localAuthTokenOption ??
    authToken ??
    process.env.LOCAL_BFF_AUTH_TOKEN ??
    (requireLocalAuth ? getOrCreatePersistentAuthToken() : createLocalAuthToken());
  registerRuntimeSecret(localAuthToken);

  const app = express();

  // Host header validation to prevent DNS Rebinding
  app.use(hostHeaderValidation);

  // Per-request nonce for CSP
  app.use(generateNonce);

  app.use(configureCSP());

  // CORS middleware: Restrict access exclusively to allowed origins
  app.use(corsHeaders);

  // Security headers for all responses
  app.use(securityHeaders);

  // A-6: Register health endpoint before rate-limit middleware so it's always accessible.
  app.get('/api/health', (req, res) => {
    const androidNonce = isAndroidPlatform() ? process.env.ANDROID_BFF_NONCE : '';
    const challenge = req?.query?.challenge;
    if (androidNonce && typeof challenge === 'string' && /^[0-9a-f]{16,128}$/i.test(challenge)) {
      const proof = crypto.createHmac('sha256', androidNonce).update(challenge).digest('hex');
      res.setHeader('X-Android-Bootstrap-Proof', proof);
    }
    const status = getModelSyncStatus('1min');
    const oneForAllStatus = getModelSyncStatus('1forall');
    const keyStatus = getProvidersKeyStatus();
    res.json({
      ok: true,
      service: 'one-min-ai-monaco-client',
      version: process.env.npm_package_version || packageJson.version || '1.0.0',
      uptime: process.uptime(),
      defaultProvider: serverConfig.defaultProvider,
      providers: {
        '1min': {
          configured: keyStatus['1min'].configured,
          source: keyStatus['1min'].source,
          models: {
            ok: status.ok,
            lastSync: status.lastSync,
            error: status.error,
            source: status.source || 'fallback',
          },
        },
        '1forall': {
          configured: keyStatus['1forall'].configured,
          source: keyStatus['1forall'].source,
          models: {
            ok: oneForAllStatus.ok,
            lastSync: oneForAllStatus.lastSync,
            error: oneForAllStatus.error,
            source: oneForAllStatus.source || 'fallback',
          },
        },
      },
      models: {
        // QUAL-2: `ok` is the single source of truth for model sync status.
        ok: status.ok,
        lastSync: status.lastSync,
        error: status.error,
        source: status.source || 'fallback',
      },
    });
  });

  if (enableRateLimit) {
    const autocompleteRateLimit = buildRateLimit({ max: serverConfig.rateLimitAutocompleteMax });
    const aiChatRateLimit = buildRateLimit({ max: serverConfig.rateLimitChatMax });
    // Endpoints that spend provider credits (or spawn a process) per request get
    // their own, much tighter budget. Sharing the 180/min general bucket let a
    // retry loop or a second tab issue 180 paid generations per minute.
    const generationRateLimit = buildRateLimit({ max: serverConfig.rateLimitGenerationMax });
    const limitedSubPaths = [
      '/chat',
      '/code/autocomplete',
      '/agent/chat',
      '/images/generate',
      '/images/text-editor',
      '/images/feature',
      '/videos/generate',
      '/models/refresh',
      '/code/run',
    ];
    // Apply specific (higher/lower) rate limits for these endpoints first
    // so they take precedence over the global default limit.
    app.use('/api/chat', aiChatRateLimit);
    app.use('/api/code/autocomplete', autocompleteRateLimit);
    app.use('/api/agent/chat', aiChatRateLimit);
    app.use(['/api/images/generate', '/api/images/text-editor', '/api/images/feature'], generationRateLimit);
    app.use(['/api/videos/generate', '/api/models/refresh', '/api/code/run'], generationRateLimit);
    // Global default limit for /api only — static assets and the app shell
    // are excluded so loading Monaco (100+ chunk files) does not exhaust the
    // rate limit before the user makes any API calls. Endpoints that already
    // went through a dedicated limiter above are skipped here; otherwise every
    // one of their requests would be double-counted and the global limit would
    // silently override the dedicated limit.
    app.use(
      '/api',
      buildRateLimit({
        skip: (req) => {
          const p = (req.path || '').toLowerCase();
          return limitedSubPaths.some((sub) => p === sub || p.startsWith(`${sub}/`));
        },
      }),
    );
  }

  app.use(logger.requestLogger());

  let cachedHtml = null;
  let cachedHtmlMtime = 0;

  const loadCachedHtml = () => {
    const htmlPath = path.join(__dirname, 'public', 'index.html');

    if (cachedHtml && process.env.NODE_ENV === 'production') {
      return cachedHtml;
    }

    try {
      const stat = fs.statSync(htmlPath);
      if (cachedHtml && stat.mtimeMs === cachedHtmlMtime) {
        return cachedHtml;
      }

      let rawHtml = fs.readFileSync(htmlPath, 'utf8');

      if (isAndroid) {
        rawHtml = rawHtml.replace(/<script[^>]*src="\/vs\/loader\.js"[^>]*><\/script>\s*/i, '');
        rawHtml = rawHtml.replace(/<html\b/i, '<html data-platform="android"');
      }

      // Pre-parse the HTML to inject %%NONCE%% placeholders
      rawHtml = rawHtml.replace(/<script\b/g, `<script nonce="%%NONCE%%"`);
      rawHtml = rawHtml.replace(
        /<head(\s*[^>]*)>/i,
        (match, attrs) => `<head${attrs}>\n    <meta name="csp-nonce" content="%%NONCE%%">`,
      );

      cachedHtml = rawHtml;
      cachedHtmlMtime = stat.mtimeMs;
      return cachedHtml;
    } catch {
      return cachedHtml || '';
    }
  };

  // Serve index.html (before express.json() since this is a GET)
  app.get(['/', '/index.html'], (req, res) => {
    try {
      // NOTE: index.html is served with 'no-store' cache-control because it contains
      // dynamically generated per-request CSP nonces. Caching the HTML would result
      // in stale nonces on subsequent loads, failing CSP verification.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      let html = loadCachedHtml();
      if (!html) {
        return res.status(500).send('Error loading index.html');
      }

      const nonce = res.locals.nonce;

      // Inject nonce using the pre-parsed placeholders
      html = html.replaceAll('%%NONCE%%', nonce);

      // Set the token as HttpOnly cookie (CSRF mitigation).
      // We no longer inject data-bff-token into the DOM to prevent exposure.
      // Restrict scope to /api using path parameter.
      if (requireLocalAuth) {
        const ONE_DAY_MS = 24 * 60 * 60 * 1000;
        const csrfToken = crypto.randomBytes(24).toString('hex');
        const useSecureCookie = shouldUseHttpsOnlyHeaders(req);
        res.cookie('__bff_session', localAuthToken, {
          httpOnly: true,
          secure: useSecureCookie,
          sameSite: 'strict',
          maxAge: ONE_DAY_MS,
          path: '/api',
        });
        res.cookie('__bff_csrf', csrfToken, {
          httpOnly: false,
          secure: useSecureCookie,
          sameSite: 'strict',
          maxAge: ONE_DAY_MS,
          path: '/',
        });
      }

      res.send(html);
    } catch {
      res.status(500).send('Error loading index.html');
    }
  });

  // #1: Block source map files before they reach express.static
  app.use((req, _res, next) => {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      return next(new BadRequestError('Malformed request path'));
    }
    if (
      decodedPath
        .replace(/[.\s]+$/, '')
        .toLowerCase()
        .endsWith('.map')
    ) {
      return next(new ForbiddenError('Source map access denied'));
    }
    next();
  });

  app.use(
    express.static(path.join(__dirname, 'public'), {
      index: false,
      setHeaders: setStaticCacheHeaders,
      fallthrough: true,
    }),
  );

  const protectedApiAuth = localBffAuth({
    requireToken: requireLocalAuth,
    authToken: localAuthToken,
  });

  // B-5: Single auth layer at /api level. Sub-routes are mounted inside one protected router
  // to avoid double invocation of protectedApiAuth.
  const protectedRouter = express.Router();

  // Multer-based asset upload lives inside the protected router so it goes
  // through the single auth layer below (avoids double-invocation of
  // protectedApiAuth and the duplicated timing-attack surface that came
  // with it).
  protectedRouter.post('/assets/upload', (req, res, next) => {
    upload.single('asset')(req, res, (err) => {
      if (err) return next(mapMulterError(err));
      Promise.resolve(handleAssetUpload(req, res, next)).catch(next);
    });
  });

  // Apply express.json() after the asset upload route (which uses multer)
  // and inside the authenticated router so unauthenticated requests cannot
  // trigger JSON body buffering/parsing (Q-9).
  protectedRouter.use(express.json({ limit: serverConfig.maxJsonBodySize }));

  protectedRouter.get('/assets/proxy', assetProxyHandler);

  protectedRouter.use('/', aiRoutes);
  protectedRouter.use('/settings', settingsRoutes);
  protectedRouter.use('/fs', fsRoutes);
  protectedRouter.use('/agent', agentRoutes);
  // Mount the agent-chat route at /agent so the /chat sub-route is at /api/agent/chat
  protectedRouter.use('/agent', agentChatRoutes);
  app.use('/api', protectedApiAuth, protectedRouter);

  // Unknown API routes must use the same JSON error shape as every other API
  // failure instead of falling through to Express' default HTML 404 page,
  // which callers cannot parse.
  app.use('/api', (_req, res) => {
    res.status(404).json(buildErrorBody('Not Found', 'NOT_FOUND'));
  });

  app.use((err, req, res, next) => {
    const rawStatus = Number(err?.status ?? err?.statusCode);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;

    // In production (NODE_ENV=production) or when NODE_ENV is unset, never
    // expose stack traces or payloads to remote clients unless explicitly enabled
    // and requested from localhost.  Read NODE_ENV dynamically so test-time
    // overrides (process.env.NODE_ENV = 'production') take effect immediately
    // instead of relying on the module-load-time serverConfig snapshot.
    const exposeDetails = shouldExposeDetails(req);
    const exposeErrorText = shouldExposeErrorText(status, req);

    const logLevel = status >= 500 ? 'error' : 'warn';
    const rawMsg =
      typeof err === 'string' ? err : err && typeof err === 'object' && 'message' in err ? err.message : '';
    const safeErrMessage = redactSecrets(String(rawMsg || ''));
    const safeStack = typeof err?.stack === 'string' ? redactSecrets(err.stack) : undefined;
    logger[logLevel](`API Error: ${status}`, {
      error: safeErrMessage,
      status,
      method: req.method,
      url: sanitizeUrlForLogging(req.originalUrl),
      payload: exposeDetails ? err?.payload : undefined,
      stack: exposeDetails ? safeStack : undefined,
    });

    if (res.headersSent) {
      return next(err);
    }

    const rawErrorText = exposeErrorText
      ? redactSecrets(normalizePayloadError(err) || safeErrMessage || 'Internal Server Error')
      : 'Internal Server Error';

    // Only codes chosen by our own error classes belong to the API contract.
    // Raw OS/network identifiers (EPERM, ECONNREFUSED, ...) used to replace the
    // canonical code; they are diagnostic detail, not a stable machine-readable
    // failure kind, so they move under `details` (when details are exposed).
    const explicitCode =
      err instanceof HttpError && typeof err.code === 'string' && err.code ? err.code : null;
    let details = exposeDetails ? (sanitizePayload(err?.payload) ?? null) : null;
    if (exposeDetails && !explicitCode && typeof err?.code === 'string' && err.code) {
      if (details === null) {
        details = { reason: err.code };
      } else if (typeof details === 'object' && !Array.isArray(details)) {
        details = { ...details, reason: err.code };
      }
    }
    res.status(status).json({
      error: rawErrorText,
      // Errors without an explicit code (body-parser's SyntaxError/413, plain
      // Error, fs failures forwarded without a mapping) still get the canonical
      // code for their status instead of UNKNOWN_ERROR, so callers can branch
      // on `code` for every failure the API returns.
      code: explicitCode || defaultErrorCodeForStatus(status),
      details,
      stack: exposeDetails ? safeStack : undefined,
    });
  });

  return app;
}

function validateEnvironment() {
  if (isAndroidPlatform()) {
    serverConfig.enableCommandExecution = false;
    serverConfig.enableCodeRun = false;
    logger.info('Running in Android platform mode: command execution and code run disabled');
  }

  if (!hasApiKey('1min') && !hasApiKey('1forall')) {
    logger.warn(
      'No AI provider API keys are configured yet. You can enter your 1min.ai or 1forall.ai API key ' +
        'in the browser Settings tab, or set ONE_MIN_AI_API_KEY / ONE_FOR_ALL_API_KEY in .env.',
    );
  }

  if (process.env.NODE_ENV === 'production' && serverConfig.exposeErrorDetails) {
    logger.warn(
      'EXPOSE_ERROR_DETAILS is set to true in production mode. This may leak sensitive stack traces to localhost clients.',
    );
  }

  if (serverConfig.enableCodeRun && process.env.NODE_ENV === 'production') {
    const sandboxConfirmed =
      String(process.env.ALLOW_UNSAFE_AGENT_AUTO_APPROVE || '').toLowerCase() === 'true';
    if (!sandboxConfirmed) {
      logger.error(
        'Refusing to start: ENABLE_CODE_RUN=true in production requires a sandbox confirmation. ' +
          'Set ALLOW_UNSAFE_AGENT_AUTO_APPROVE=true only inside an isolated sandbox or Docker environment.',
      );
      process.exit(1);
    }
  }

  if (serverConfig.enableCommandExecution && serverConfig.agentAutoApprove) {
    const sandboxConfirmed =
      String(process.env.ALLOW_UNSAFE_AGENT_AUTO_APPROVE || '').toLowerCase() === 'true';
    if (!sandboxConfirmed) {
      logger.error(
        'Refusing to start: ENABLE_COMMAND_EXECUTION=true and AGENT_AUTO_APPROVE=true require a sandbox confirmation. ' +
          'Set ALLOW_UNSAFE_AGENT_AUTO_APPROVE=true only inside an isolated sandbox or Docker environment.',
      );
      process.exit(1);
    }
    logger.warn(
      'Unsafe agent auto-approve override enabled. Ensure this server is running only inside an isolated sandbox.',
    );
  }

  // Warning for important but optional configs
  if (!process.env.ALLOWED_ROOTS) {
    logger.warn('ALLOWED_ROOTS is not set. Defaulting to project root only.');
  }
  if (!process.env.LOCAL_BFF_AUTH_TOKEN) {
    logger.info(
      'LOCAL_BFF_AUTH_TOKEN not set. A random token was generated and persisted to ' +
        '.onemin-ai/data/bff_session.token; browser sessions survive restarts. ' +
        'Set LOCAL_BFF_AUTH_TOKEN in .env to control the token explicitly.',
    );
  }
}

if (process.env.NODE_ENV !== 'test') {
  validateEnvironment();
  const CODE_RUN_TMP_DIR = resolveCodeRunTmpDir();

  // E-1: Startup cleanup to remove orphaned temporary files from previous runs
  startupCleanup(UPLOAD_TMP_DIR).catch((err) =>
    logger.error(`Failed to cleanup UPLOAD_TMP_DIR: ${err.message}`),
  );
  startupCleanup(CODE_RUN_TMP_DIR).catch((err) =>
    logger.error(`Failed to cleanup CODE_RUN_TMP_DIR: ${err.message}`),
  );
  // B-6: Periodic cleanup for orphaned temporary files during runtime
  const cleanupInterval = startPeriodicCleanup(UPLOAD_TMP_DIR);
  const codeRunCleanupInterval = startPeriodicCleanup(CODE_RUN_TMP_DIR);
  cleanupInterval.unref();
  codeRunCleanupInterval.unref();
  // L-2: Periodic log pruning to prevent unbounded log directory growth.
  // Runs once a day and unrefs the timer so it never blocks process exit.
  const logPruneInterval = setInterval(
    () => {
      logger.pruneOldLogs(30).then((deleted) => {
        if (deleted > 0) logger.info(`Pruned ${deleted} old log file(s)`);
      });
    },
    24 * 60 * 60 * 1000,
  );
  logPruneInterval.unref();
  initAgentState()
    .then(() => {
      initModels().catch((err) => {
        logger.warn('Background initial model sync failed; using built-in catalogs', {
          error: err?.message || String(err),
        });
      });
      const server = createApp().listen(serverConfig.port, '127.0.0.1', () => {
        logger.info(`Node.js runtime: ${process.version} (ICU ${process.versions.icu || 'unavailable'})`);
        logger.info(`1min.ai Monaco client running: http://127.0.0.1:${serverConfig.port}`);
        logger.info('Server configuration', {
          port: serverConfig.port,
          maxFileSize: serverConfig.maxFileSize,
          apiTimeout: serverConfig.apiTimeout,
          apiRetryAttempts: serverConfig.apiRetryAttempts,
        });
      });

      server.on('error', (err) => {
        logger.error('HTTP server failed to start', {
          code: /** @type {NodeJS.ErrnoException} */ (err)?.code,
          port: serverConfig.port,
          error: err?.message || String(err),
        });
        process.exit(1);
      });

      // Allow up to 10 minutes for slow coding/agent operations
      server.timeout = 600000;
      server.requestTimeout = 600000;

      // Graceful shutdown handling
      let isShuttingDown = false;
      const shutdown = () => {
        if (isShuttingDown) {
          return;
        }
        isShuttingDown = true;
        logger.info('Shutdown signal received. Closing HTTP server...');
        let pendingKillPromise = Promise.resolve();
        try {
          pendingKillPromise = Promise.resolve(killAllActiveProcesses());
        } catch (err) {
          logger.error('Failed to kill active processes during shutdown', {
            error: err.message,
          });
        }
        try {
          killAllSearchProcesses();
        } catch (err) {
          logger.error('Failed to kill search processes during shutdown', {
            error: err.message,
          });
        }
        try {
          stopModelSync();
        } catch (err) {
          logger.error('Failed to stop model sync during shutdown', {
            error: err.message,
          });
        }
        server.closeIdleConnections?.();
        server.close((err) => {
          if (err) {
            logger.error('Error closing HTTP server during shutdown', {
              error: err.message,
            });
          } else {
            logger.info('HTTP server closed. Flushing pending writers...');
          }
          Promise.allSettled([pendingKillPromise, flushPendingWriters()])
            .then(([, flushResult]) => {
              if (flushResult.status === 'rejected') {
                logger.error('Failed to flush pending writers during shutdown', {
                  error: flushResult.reason?.message || String(flushResult.reason),
                });
              }
            })
            .finally(() => {
              process.exit(0);
            });
        });
        // 強制終了タイムアウトを設定 (10秒)
        setTimeout(() => {
          logger.warn('Forcing shutdown after timeout.');
          // The stop was requested (SIGTERM/SIGINT). A long-lived SSE request can
          // outlast the grace period every time, and exiting non-zero makes
          // launchd/systemd record a clean stop as a crash (and restart it).
          process.exit(0);
        }, 10000).unref();
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((err) => {
      logger.error('Failed to initialize models or start server', { error: err.message });
      process.exit(1);
    });
}
