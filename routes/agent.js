import express from 'express';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { executeCommand, checkCommandSafety, killProcessTree } from '../services/command-runner.js';
import { getSafeEnv } from '../utils/env-guard.js';
import { getActiveSecretValues } from '../services/key-store.js';
import { detectBinaryContent, isValidUtf8 } from '../utils/mime-guard.js';
import {
  validatePath,
  revalidateRealPath,
  getSafeRealPath,
  isProtectedPath,
  isProtectedPathForListing,
  assertNotProtectedPath,
  assertNotWriteProtectedPath,
  getAllowedRoots,
  getDefaultRoot,
} from '../utils/fs-guard.js';
import { serverConfig } from '../config/server.js';
import { DATA_DIR, migrateLegacyDataSync } from '../config/paths.js';
import fs from 'fs/promises';
import path from 'path';
import { z } from 'zod';
import logger from '../utils/logger.js';
import { SessionLock } from '../utils/async-lock.js';
import {
  atomicWriteTextFile,
  readSpecificLines,
  readHeadBytes,
  readJsonStoreFile,
  classifyDirectoryEntry,
} from '../utils/fs-utils.js';
import { countTokensMultiple } from '../utils/tokenizer.js';
import { validateCodeSyntaxAsync, extractSymbols, getProjectMetadata } from '../services/code-analyzer.js';
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  defaultErrorCodeForStatus,
  sendJsonError,
  shouldExposeErrorText,
} from '../utils/errors.js';
import { redactSecrets, sanitizeLogText } from '../utils/sanitize.js';
import { bindRequestAbortSignal, handleAbortedOrNext, optionalNumberInput } from './ai/utils.js';

const sessionCreateSchema = z.object({
  id: z
    .string()
    .max(128, 'session id is too long')
    .regex(/^[A-Za-z0-9_-]+$/, 'session id contains reserved or invalid characters')
    .refine((val) => val !== 'all', {
      message: 'session id contains reserved or invalid characters',
    })
    .optional(),
  cwd: z.string().max(4096, 'cwd is too long').optional(),
  task: z.string().max(50000, 'task exceeds 50000 characters').optional(),
});

const commandExecuteSchema = z.object({
  command: z
    .string({ message: 'command is required' })
    .min(1, 'command is required')
    .max(4096, 'command exceeds 4096 characters'),
  cwd: z.string().max(4096, 'cwd is too long').optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const approveSchema = z.object({
  approvalToken: z
    .string({ message: 'approvalToken is required' })
    .min(1, 'approvalToken is required')
    .max(128, 'approvalToken is too long'),
  timeoutMs: z.number().int().positive().optional(),
});

const fileReadSchema = z
  .object({
    path: z.string({ message: 'path is required' }).min(1, 'path is required').max(4096, 'path is too long'),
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

const fileWriteSchema = z.object({
  path: z.string({ message: 'path is required' }).min(1, 'path is required').max(4096, 'path is too long'),
  // Required (empty string stays valid for intentional truncation): an
  // omitted content field used to fall through to `content || ''` and
  // silently truncate the target file to 0 bytes with a 200 response.
  content: z.string({ message: 'content is required' }).max(2 * 1024 * 1024, 'content exceeds 2MB'),
});

const searchSchema = z.object({
  query: z
    .string({ message: 'query is required' })
    .min(1, 'query is required')
    .max(4096, 'query is too long')
    // A NUL byte makes spawn() throw synchronously (ERR_INVALID_ARG_VALUE);
    // reject at the boundary with 400 instead of surfacing a 500.
    .refine((val) => !val.includes('\0'), 'query must not contain null bytes'),
  dir: z.string().max(4096, 'dir is too long').optional(),
  maxResults: optionalNumberInput(z.number().int().positive().max(100).optional().default(20)),
});

const fileDiffSchema = z.object({
  path: z.string({ message: 'path is required' }).min(1, 'path is required').max(4096, 'path is too long'),
  diff: z.string({ message: 'diff is required' }).max(500000, 'diff exceeds 500000 characters'),
  dryRun: z.boolean().optional().default(false),
  startLine: optionalNumberInput(z.number().int().min(1).optional()),
});

const findFilesSchema = z.object({
  pattern: z
    .string()
    .max(1024, 'pattern is too long')
    // The NFA glob compiler supports *, **, and ? only. Brace alternation
    // and character classes would otherwise match literally and return a
    // misleading count:0 — reject them so the caller can reformulate.
    .refine(
      (val) => !/[{}[\]]/.test(val),
      'pattern contains unsupported glob constructs ({}, []); use *, **, and ? only',
    )
    .optional()
    .default('*'),
  dir: z.string().max(4096, 'dir is too long').optional(),
  maxResults: optionalNumberInput(z.number().int().positive().max(200).optional().default(50)),
});

const outlineSchema = z.object({
  path: z.string({ message: 'path is required' }).min(1, 'path is required').max(4096, 'path is too long'),
  language: z.string().max(50).optional(),
});

const validateSchema = z.object({
  code: z.string({ message: 'code is required' }).max(2 * 1024 * 1024, 'code exceeds 2MB'),
  language: z.string().max(50).optional().default('javascript'),
});

const directoryQuerySchema = z.object({
  path: z.string().max(4096, 'path is too long').optional(),
});

const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '__pycache__',
]);

function resolveAgentPath(targetPath, sessionCwd = process.cwd()) {
  return path.isAbsolute(targetPath) ? targetPath : path.join(sessionCwd, targetPath);
}

function getSession(req) {
  const session = sessions.get(req.params.id);
  if (!session) {
    throw new NotFoundError('Session not found');
  }
  session.lastAccessedAt = Date.now();
  return session;
}

// --- Session Per-Key Lock ---
const sessionLock = new SessionLock();
const getSessionLockKey = (sessionId) => `session:${sessionId}`;

/**
 * Atomically transition a session to running. The status check must be
 * serialized with the transition; a plain check followed by assignment lets
 * two concurrent HTTP requests execute commands in the same session.
 */
async function beginSessionCommand(session, isAborted = null) {
  return sessionLock.acquire(getSessionLockKey(session.id), async () => {
    if (sessions.get(session.id) !== session) return { state: 'missing' };
    if (isAborted?.()) return { state: 'aborted' };
    if (session.status === 'running') return { state: 'conflict' };
    const runningToken = crypto.randomUUID();
    session.status = 'running';
    session.runningSince = Date.now();
    session.runningToken = runningToken;
    return { state: 'ok', runningToken };
  });
}

const router = express.Router();

// Persistent session storage. Uses the app-owned `.onemin-ai/` data directory
// (anchored to the project root, not process.cwd()) so launching from another
// directory cannot fork persistence into an unprotected location.
const SESSIONS_FILE = path.join(DATA_DIR, 'agent_sessions.json');
// Pending commands also persist to disk so approval tokens survive a
// server restart (within their 5-minute expiry window).
const PENDING_COMMANDS_FILE = path.join(DATA_DIR, 'pending_commands.json');
const isTestMode = process.env.NODE_ENV === 'test';
const shouldPersistSessions = () => !isTestMode && serverConfig.persistAgentSessions;

// Stores whose on-disk file could not be read (or whose unparseable bytes could
// not be preserved). Writing in that state would replace the only recoverable
// copy with an empty document, so that store's writer refuses until a restart.
// Keyed by writer label: damage to one store must not disable the other.
/** @type {Set<string>} */
const blockedPersistenceLabels = new Set();

let sessions = new Map();
const pendingCommands = new Map();

// rg processes spawned by /sessions/:id/search. Tracked separately from
// command-runner's activeProcesses so shutdown can terminate stragglers.
const activeSearchProcesses = new Set();

// --- Debounced File Writer ---

/**
 * Creates a debounced, atomic file writer that coalesces rapid calls
 * into a single write after a short delay. Uses .tmp + rename for
 * atomic writes and restricts file permissions to owner-only.
 *
 * @param {string} filePath - Target file path.
 * @param {() => string|Promise<string>} serialize - Returns the content to write.
 * @param {object} [opts]
 * @param {number} [opts.delayMs=50] - Debounce delay in milliseconds.
 * @param {string} [opts.label="data"] - Label for error logging.
 * @returns {{ save: () => void, flush: () => Promise<'written'|'skipped'|'failed'> }}
 */
function createDebouncedFileWriter(filePath, serialize, { delayMs = 50, label = 'data' } = {}) {
  let timer = null;
  let isWriting = false;
  let writingPromise = null;

  /**
   * @returns {Promise<'written'|'skipped'|'failed'>}
   */
  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    while (isWriting) {
      await writingPromise?.catch(() => {});
    }
    isWriting = true;
    /** @type {'written'|'skipped'|'failed'} */
    let outcome = 'failed';
    writingPromise = (async () => {
      try {
        if (!shouldPersistSessions()) {
          outcome = 'skipped';
          return;
        }
        await ensureDataDir();
        try {
          await fs.access(DATA_DIR);
        } catch (accessErr) {
          // Previously silent. A caller that awaits flush() must be able to tell
          // "persistence disabled" from "the data directory is unusable".
          logger.error(`Cannot write ${label}: data directory is not accessible`, {
            error: accessErr.message,
          });
          return;
        }
        if (blockedPersistenceLabels.has(label)) {
          logger.error(`Refusing to overwrite ${label}: the existing store could not be read safely`);
          return;
        }
        const data = await serialize();
        const suffix = crypto.randomBytes(4).toString('hex');
        const tmpFile = `${filePath}.${suffix}.tmp`;
        try {
          // fsync before rename so a crash cannot leave a renamed-but-empty file.
          const handle = await fs.open(tmpFile, 'wx', 0o600);
          try {
            await handle.writeFile(data, { encoding: 'utf-8' });
            await handle.sync();
          } finally {
            await handle.close();
          }
          try {
            const existingStat = await fs.lstat(filePath);
            if (existingStat.isSymbolicLink()) {
              throw new Error(`Target ${label} store path is a symbolic link, writing blocked`);
            }
          } catch (statErr) {
            if (statErr?.code !== 'ENOENT') throw statErr;
          }
          await fs.rename(tmpFile, filePath);
          outcome = 'written';
        } catch (writeErr) {
          await fs.unlink(tmpFile).catch(() => {});
          throw writeErr;
        }
      } catch (err) {
        logger.error(`Failed to save ${label} to file`, { error: err.message });
      } finally {
        isWriting = false;
      }
    })();
    await writingPromise;
    return outcome;
  }

  function save() {
    if (!shouldPersistSessions()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
    timer.unref();
  }

  return { save, flush };
}

// --- Pending Commands Persistence ---

const PENDING_COMMAND_TTL_MS = 5 * 60 * 1000;

/**
 * Validates a session read back from disk. Persisted state is parsed JSON:
 * it can be hand-edited, truncated, or written by an older app version, so
 * every field the routes rely on must be re-established here. Structurally
 * invalid entries are dropped instead of producing sessions that throw on
 * first use; a valid entry is never dropped for a reason that a route could
 * report on its own.
 *
 * Exported so the persistence contract can be unit-tested without
 * enabling on-disk state.
 *
 * @param {unknown} raw
 * @param {string} id
 * @returns {null | { id: string, cwd: string, task: string, history: Record<string, unknown>[], status: string, createdAt: string, lastAccessedAt: number }}
 */
export function normalizePersistedSession(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = /** @type {Record<string, unknown>} */ (raw);
  if (!id) return null;
  if (typeof record.cwd !== 'string' || !record.cwd) return null;

  // Canonicalize the workspace when it still resolves. A session whose
  // directory no longer validates (moved checkout, changed ALLOWED_ROOTS) is
  // kept with its stored path: dropping it here would erase the record from
  // the file on the next save, while every route that touches the directory
  // re-validates it and answers 403.
  let cwd = record.cwd;
  try {
    cwd = validatePath(record.cwd);
  } catch {
    // Keep the stored path; command execution re-validates it.
  }

  const rawHistory = Array.isArray(record.history) ? record.history : [];
  /** @type {Record<string, unknown>[]} */
  const history = [];
  for (const entry of rawHistory) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const historyEntry = /** @type {Record<string, unknown>} */ (entry);
    if (typeof historyEntry.type !== 'string') continue;
    history.push(historyEntry);
  }
  if (history.length > serverConfig.agentMaxHistoryEntries) {
    history.splice(0, history.length - serverConfig.agentMaxHistoryEntries);
  }

  const lastAccessedAt = Number(record.lastAccessedAt);

  return {
    id,
    cwd,
    task: typeof record.task === 'string' ? record.task : '',
    history,
    status: 'idle',
    createdAt:
      typeof record.createdAt === 'string' && record.createdAt ? record.createdAt : new Date().toISOString(),
    lastAccessedAt: Number.isFinite(lastAccessedAt) ? lastAccessedAt : Date.now(),
  };
}

/**
 * Validates a pending command read back from disk.
 * @param {unknown} pending
 * @param {number} now
 * @returns {null | { command: string, cwd: string, sessionId: string, createdAt: number }}
 */
export function normalizePersistedPendingCommand(pending, now) {
  if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return null;
  const record = /** @type {Record<string, unknown>} */ (pending);
  const { command, cwd, sessionId } = record;
  if (typeof command !== 'string' || !command.trim()) return null;
  if (typeof cwd !== 'string' || !cwd) return null;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const createdAt = Number(record.createdAt);
  if (!Number.isFinite(createdAt) || now - createdAt > PENDING_COMMAND_TTL_MS || createdAt > now + 60_000) {
    return null;
  }
  return { command, cwd, sessionId, createdAt };
}

// Cache the pending-commands-load promise so it runs exactly once.
let _pendingLoadReady = null;

async function loadPendingCommands() {
  if (!shouldPersistSessions()) return;
  if (_pendingLoadReady) return _pendingLoadReady;
  _pendingLoadReady = (async () => {
    await ensureDataDir();
    const result = await readJsonStoreFile(PENDING_COMMANDS_FILE);
    if (result.reason === 'missing') return;
    if (result.reason === 'error') {
      blockedPersistenceLabels.add('pending commands');
      logger.error('Failed to load pending commands from file', { error: result.error.message });
      return;
    }
    if (result.reason === 'corrupt') {
      logger.warn('Pending command store was unreadable; preserved a copy and started empty', {
        preservedAs: result.preservedAs,
      });
      return;
    }
    if (result.reason === 'malformed') {
      logger.warn('Ignoring pending command persistence: expected a JSON object', {
        preservedAs: result.preservedAs ?? null,
      });
      return;
    }
    const now = Date.now();
    let skipped = 0;
    let loaded = 0;
    for (const [token, pending] of Object.entries(result.data)) {
      if (typeof token !== 'string' || !token) continue;
      if (loaded >= serverConfig.agentMaxPendingCommands) break;
      const normalized = normalizePersistedPendingCommand(pending, now);
      if (!normalized) {
        skipped++;
        continue;
      }
      pendingCommands.set(token, normalized);
      loaded++;
    }
    logger.info(`Loaded ${pendingCommands.size} pending commands from persistence`, { skipped });
  })();
  return _pendingLoadReady;
}

function serializeRedactedRecord(rawRecord) {
  const secrets = getActiveSecretValues().filter((s) => s.length >= 6);
  return JSON.stringify(
    rawRecord,
    (_key, value) => {
      if (typeof value === 'string') {
        let maskedValue = value;
        for (const secret of secrets) {
          if (maskedValue.includes(secret)) {
            maskedValue = maskedValue.split(secret).join('***MASKED***');
          }
        }
        return maskedValue;
      }
      return value;
    },
    2,
  );
}

// Pending commands persist UNREDACTED: the file is 0600 inside the protected
// data directory, and the stored command string is the exact payload /approve
// executes after a restart. Redacting secrets here (as the sessions writer
// does for display history) would silently alter the approved command.
const pendingWriter = createDebouncedFileWriter(
  PENDING_COMMANDS_FILE,
  () => JSON.stringify(Object.fromEntries(pendingCommands), null, 2),
  { label: 'pending commands' },
);

function savePendingCommands() {
  if (!shouldPersistSessions()) return;
  pendingWriter.save();
}

// Cache the mkdir promise so it only runs once across concurrent calls.
let _dirReady = null;
async function ensureDataDir() {
  if (!shouldPersistSessions()) return;
  if (_dirReady) return _dirReady;
  migrateLegacyDataSync();
  _dirReady = fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 }).catch((err) => {
    // Reset so a future call can retry (e.g. after a transient fs error).
    _dirReady = null;
    logger.error('Failed to create data directory', { error: err.message });
  });
  return _dirReady;
}

// Awaiting explicit initialization via initAgentState()

async function loadSessions() {
  if (!shouldPersistSessions()) return;
  await ensureDataDir();
  const result = await readJsonStoreFile(SESSIONS_FILE);
  if (result.reason === 'missing') return;
  if (result.reason === 'error') {
    blockedPersistenceLabels.add('sessions');
    logger.error('Failed to load sessions from file', { error: result.error.message });
    return;
  }
  if (result.reason === 'corrupt') {
    logger.warn('Agent session store was unreadable; preserved a copy and started empty', {
      preservedAs: result.preservedAs,
    });
    return;
  }
  if (result.reason === 'malformed') {
    logger.warn('Ignoring agent session persistence: expected a JSON object', {
      preservedAs: result.preservedAs ?? null,
    });
    return;
  }
  let skipped = 0;
  const normalized = [];
  for (const [id, raw] of Object.entries(result.data)) {
    if (sessions.has(id)) continue;
    const session = normalizePersistedSession(raw, id);
    if (!session) {
      skipped++;
      continue;
    }
    normalized.push([id, session]);
  }
  const maxSessions = serverConfig.agentMaxSessions;
  let truncated = 0;
  let toLoad = normalized;
  if (sessions.size + normalized.length > maxSessions) {
    normalized.sort((a, b) => b[1].lastAccessedAt - a[1].lastAccessedAt);
    const availableSlots = Math.max(0, maxSessions - sessions.size);
    truncated = normalized.length - availableSlots;
    toLoad = normalized.slice(0, availableSlots);
  }
  for (const [id, session] of toLoad) {
    sessions.set(id, session);
  }
  logger.info(`Loaded ${sessions.size} agent sessions from persistence`, { skipped, truncated });
}

const sessionWriter = createDebouncedFileWriter(
  SESSIONS_FILE,
  () => serializeRedactedRecord(Object.fromEntries(sessions)),
  { label: 'sessions' },
);

/**
 * Atomic session persistence. Awaits the writer flush to ensure state changes
 * are committed to disk before returning, preventing data loss on crash.
 */
async function saveSessions() {
  if (!shouldPersistSessions()) return;
  await sessionWriter.flush();
}

// Awaiting explicit initialization via initAgentState()

function buildBoundedHistoryEntry(entry) {
  const maxResultSize = serverConfig.agentMaxHistoryResultSize;
  if (entry.result) {
    const stdoutRaw = entry.result.stdout || '';
    const stderrRaw = entry.result.stderr || '';
    const stdoutTruncated = stdoutRaw.length > maxResultSize;
    const stderrTruncated = stderrRaw.length > maxResultSize;
    entry.result = {
      ...entry.result,
      stdout: stdoutRaw ? stdoutRaw.slice(0, maxResultSize) : '',
      stderr: stderrRaw ? stderrRaw.slice(0, maxResultSize) : '',
      truncated: stdoutTruncated || stderrTruncated,
      stdoutTruncated,
      stderrTruncated,
    };
  }
  return entry;
}

function pushBoundedHistory(session, entry) {
  const maxHistoryEntries = serverConfig.agentMaxHistoryEntries;
  session.history.push(entry);
  while (session.history.length > maxHistoryEntries) {
    session.history.shift();
  }
}

async function recordCommandHistoryAndRelease(session, entry, expectedRunningToken = null) {
  const boundedEntry = buildBoundedHistoryEntry(entry);
  const persisted = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
    const exists = sessions.get(session.id) === session;
    if (exists) {
      pushBoundedHistory(session, boundedEntry);
    }
    if (!expectedRunningToken || session.runningToken === expectedRunningToken) {
      session.status = 'idle';
      delete session.runningSince;
      delete session.runningToken;
    }
    return exists;
  });
  if (persisted) {
    await saveSessions();
  }
}

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

function purgePendingCommandsForSession(sessionId) {
  let removed = false;
  for (const [token, pending] of pendingCommands) {
    if (pending?.sessionId === sessionId) {
      pendingCommands.delete(token);
      removed = true;
    }
  }
  return removed;
}

function cleanupExpiredSessions() {
  const now = Date.now();
  let changed = false;
  const expiredSessionIds = new Set();
  for (const [id, session] of sessions) {
    if (session.status === 'running') {
      // M-5: Never reap a session that is actively executing a command.
      // However, detect zombie sessions stuck in "running" beyond the
      // command timeout + grace period and force-reset them to idle under lock
      // with token matching so a newer execution cannot be clobbered.
      const runningSince = session.runningSince || session.lastAccessedAt;
      const maxRunningMs = (serverConfig.commandTimeoutMs || 30_000) + serverConfig.agentZombieGraceMs;
      if (now - runningSince > maxRunningMs) {
        logger.warn('Zombie running session detected, scheduling idle reset', { sessionId: id });
        const zombieToken = session.runningToken || null;
        void sessionLock
          .acquire(getSessionLockKey(id), async () => {
            const current = sessions.get(id);
            if (!current || current !== session || current.status !== 'running') return;
            if (zombieToken && current.runningToken !== zombieToken) return;
            const elapsed = Date.now() - (current.runningSince || current.lastAccessedAt);
            if (elapsed <= maxRunningMs) return;
            current.status = 'idle';
            delete current.runningSince;
            delete current.runningToken;
            if (Date.now() - current.lastAccessedAt > serverConfig.sessionTtlMs) {
              sessions.delete(id);
              if (purgePendingCommandsForSession(id)) {
                savePendingCommands();
              }
            }
            await saveSessions();
          })
          .catch((err) => {
            logger.error('Zombie session cleanup failed', {
              sessionId: id,
              error: err?.message || String(err),
            });
          });
      }
      continue;
    }
    if (now - session.lastAccessedAt > serverConfig.sessionTtlMs) {
      const lockKey = getSessionLockKey(id);
      if (sessionLock.isLocked(lockKey)) {
        void sessionLock
          .acquire(lockKey, async () => {
            const current = sessions.get(id);
            if (!current || current !== session || current.status === 'running') return;
            if (Date.now() - current.lastAccessedAt <= serverConfig.sessionTtlMs) return;
            sessions.delete(id);
            if (purgePendingCommandsForSession(id)) {
              savePendingCommands();
            }
            await saveSessions();
          })
          .catch((err) => {
            logger.error('Deferred expired session cleanup failed', {
              sessionId: id,
              error: err?.message || String(err),
            });
          });
      } else {
        sessions.delete(id);
        expiredSessionIds.add(id);
        changed = true;
      }
    }
  }
  let pendingChanged = false;
  for (const [token, pending] of pendingCommands) {
    const createdAt = Number(pending?.createdAt);
    if (
      expiredSessionIds.has(pending?.sessionId) ||
      !Number.isFinite(createdAt) ||
      now - createdAt > PENDING_COMMAND_TTL_MS
    ) {
      pendingCommands.delete(token);
      pendingChanged = true;
    }
  }
  if (changed) {
    saveSessions();
  }
  if (pendingChanged) {
    savePendingCommands();
  }

  // Clean up isolated temporary files (.tmp) in DATA_DIR that are older than 30 minutes
  cleanupTmpFiles(now).catch((err) => {
    logger.warn('Tmp file cleanup failed', { error: err.message });
  });
}

async function cleanupTmpFiles(now) {
  const maxAgeMs = serverConfig.agentTmpFileMaxAgeMs;
  try {
    const files = await fs.readdir(DATA_DIR);
    for (const file of files) {
      if (file.endsWith('.tmp')) {
        const filePath = path.join(DATA_DIR, file);
        try {
          const stat = await fs.lstat(filePath);
          if (stat.isSymbolicLink()) continue;
          if (now - stat.mtimeMs > maxAgeMs) {
            await fs.unlink(filePath).catch(() => {});
          }
        } catch {
          // Skip files deleted or renamed concurrently
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.debug('Tmp file cleanup skipped', { error: err.message });
    }
  }
}

const cleanupTimer = setInterval(cleanupExpiredSessions, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

/**
 * Create a new agent session.
 */
router.post('/sessions', async (req, res, next) => {
  try {
    const result = sessionCreateSchema.safeParse(req.body === undefined ? {} : req.body);
    if (!result.success)
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { id, cwd, task } = result.data;
    const sessionId = id || crypto.randomUUID();

    let validatedCwd;
    if (cwd) {
      try {
        validatedCwd = await resolveValidatedAgentDirectory(validatePath(cwd));
      } catch (err) {
        return sendJsonError(
          res,
          err.status || 400,
          `Invalid working directory: ${err.message}`,
          'INVALID_WORKING_DIR',
        );
      }
    } else {
      validatedCwd = getDefaultRoot();
    }

    const session = {
      id: sessionId,
      cwd: validatedCwd,
      task: task || '',
      history: [],
      status: 'idle',
      createdAt: new Date().toISOString(),
      lastAccessedAt: Date.now(),
    };

    const creationOutcome = await sessionLock.acquire('system:sessions-create', async () => {
      if (sessions.has(sessionId)) {
        return { errorStatus: 409, errorCode: 'SESSION_EXISTS', error: 'Session ID already exists' };
      }

      const maxSessions = serverConfig.agentMaxSessions;
      let evictedPending = false;
      if (sessions.size >= maxSessions) {
        // M-5: Never evict a session that is actively running a command —
        // killing it would orphan the spawned child process. Prefer evicting
        // the oldest idle/non-running session instead, locking each candidate
        // before deleting so eviction cannot race with command start.
        const evictableCandidates = Array.from(sessions.entries())
          .filter(([, s]) => s.status !== 'running')
          .sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt);
        for (const [candidateId, candidateSession] of evictableCandidates) {
          if (sessions.size < maxSessions) break;
          const didEvict = await sessionLock.acquire(getSessionLockKey(candidateId), async () => {
            if (sessions.get(candidateId) !== candidateSession || candidateSession.status === 'running') {
              return false;
            }
            sessions.delete(candidateId);
            if (purgePendingCommandsForSession(candidateId)) {
              evictedPending = true;
            }
            return true;
          });
          if (didEvict && sessions.size < maxSessions) {
            break;
          }
        }
        if (sessions.size >= maxSessions) {
          return {
            errorStatus: 503,
            errorCode: 'MAX_SESSIONS_REACHED',
            error:
              'Maximum concurrent sessions reached and all sessions are currently running. Try again later.',
          };
        }
      }

      sessions.set(sessionId, session);
      return { errorStatus: null, evictedPending };
    });

    if (creationOutcome.errorStatus) {
      return sendJsonError(
        res,
        creationOutcome.errorStatus,
        creationOutcome.error,
        creationOutcome.errorCode,
      );
    }
    if (creationOutcome.evictedPending) {
      savePendingCommands();
    }
    await saveSessions();
    res.json({ session });
  } catch (err) {
    next(err);
  }
});

/**
 * Get session info.
 */
router.get('/sessions/:id', (req, res) => {
  const session = getSession(req);
  if (!session) return;
  res.json({ session });
});

/**
 * Tokenize text using js-tiktoken for accurate context management.
 */
const MAX_TOKENIZE_TEXTS = 500;
const MAX_TOKENIZE_TEXT_LENGTH = 100000;
const MAX_TOKENIZE_TOTAL_CHARS = 500000;

const tokenizeSchema = z.object({
  texts: z
    .array(
      z.string().max(MAX_TOKENIZE_TEXT_LENGTH, `each text exceeds ${MAX_TOKENIZE_TEXT_LENGTH} characters`),
    )
    .max(MAX_TOKENIZE_TEXTS, `texts exceeds ${MAX_TOKENIZE_TEXTS} items`)
    .optional(),
  text: z
    .string()
    .max(MAX_TOKENIZE_TEXT_LENGTH, `text exceeds ${MAX_TOKENIZE_TEXT_LENGTH} characters`)
    .optional(),
});

router.post('/tokenize', (req, res, next) => {
  try {
    // Bound both per-item length and aggregate length so large `texts` batches
    // cannot trigger synchronous BPE CPU DoS or coerce arbitrary objects.
    const rawBody = req.body === undefined ? {} : req.body;
    const parsed = tokenizeSchema.safeParse(rawBody);
    if (!parsed.success) {
      return next(
        new HttpError(400, parsed.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const texts = parsed.data.texts !== undefined ? parsed.data.texts : [parsed.data.text ?? ''];
    const totalChars = texts.reduce((sum, item) => sum + item.length, 0);
    if (totalChars > MAX_TOKENIZE_TOTAL_CHARS) {
      return sendJsonError(
        res,
        400,
        `Total tokenize input exceeds ${MAX_TOKENIZE_TOTAL_CHARS} characters`,
        'INVALID_REQUEST',
      );
    }
    const counts = countTokensMultiple(texts);
    res.json({ counts, total: counts.reduce((a, b) => a + b, 0) });
  } catch (err) {
    next(err);
  }
});

/**
 * List all sessions.
 */
router.get('/sessions', (_req, res) => {
  const list = Array.from(sessions.values()).map((s) => ({
    id: s.id,
    task: s.task,
    status: s.status,
    createdAt: s.createdAt,
  }));
  res.json({ sessions: list });
});

function initAgentSseStream(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const heartbeatInterval = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(':\n\n');
      } catch {
        clearInterval(heartbeatInterval);
      }
    }
  }, 15_000);
  heartbeatInterval.unref?.();
  return {
    onOutput: (type, text) => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`event: ${type}\n`);
          res.write(`data: ${JSON.stringify({ text })}\n\n`);
        } catch {
          // Ignore write failure on tearing-down stream
        }
      }
    },
    stopHeartbeat: () => clearInterval(heartbeatInterval),
  };
}

/**
 * Execute a command within a session.
 */
router.post('/sessions/:id/commands', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    // Check if command execution is enabled
    if (!serverConfig.enableCommandExecution) {
      return next(
        new HttpError(
          403,
          'Command execution is disabled. Set ENABLE_COMMAND_EXECUTION=true to enable.',
          'FORBIDDEN',
        ),
      );
    }

    if (session.status === 'running') {
      return next(new HttpError(409, 'A command is already running in this session.', 'CONFLICT'));
    }

    const resultBody = commandExecuteSchema.safeParse(req.body);
    if (!resultBody.success)
      return next(
        new HttpError(400, resultBody.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { command, cwd, timeoutMs } = resultBody.data;

    const isStream = req.query.stream === 'true';

    // Validate working directory (existence, directory type, and containment)
    let workingDir = path.resolve(resolveAgentPath(cwd || session.cwd, session.cwd));
    try {
      // Keep using the canonical path returned by resolveValidatedAgentDirectory. This avoids
      // executing from a symlink or non-existent/non-directory cwd.
      workingDir = await resolveValidatedAgentDirectory(validatePath(workingDir));
    } catch (err) {
      return next(
        new HttpError(
          err.status || 403,
          `Invalid working directory: ${err.message}`,
          err.code || 'FORBIDDEN',
        ),
      );
    }

    // Safety check
    const safety = checkCommandSafety(command);
    if (!safety.safe) {
      const blockMsg = `Command blocked: ${safety.reason}`;
      return next(new HttpError(400, blockMsg, 'COMMAND_BLOCKED', { message: blockMsg, safety }));
    }

    // Security: Do not trust the client's requireApproval flag.
    // Use the server configuration as the source of truth.
    const effectiveRequireApproval = !serverConfig.agentAutoApprove;

    // If approval required, acquire the session lock before mutating pendingCommands
    // so concurrent DELETE /sessions/:id or running-state changes cannot race.
    if (effectiveRequireApproval) {
      const approvalOutcome = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
        if (sessions.get(session.id) !== session) {
          return { errorStatus: 404, errorCode: 'SESSION_NOT_FOUND', error: 'Session not found' };
        }
        if (session.status === 'running') {
          return {
            errorStatus: 409,
            errorCode: 'COMMAND_ALREADY_RUNNING',
            error: 'A command is already running in this session.',
          };
        }
        if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) {
          return { aborted: true };
        }
        // Enforce size cap to prevent unbounded memory growth from
        // a runaway LLM loop generating thousands of pending commands.
        if (pendingCommands.size >= serverConfig.agentMaxPendingCommands) {
          const oldestToken = pendingCommands.keys().next().value;
          pendingCommands.delete(oldestToken);
        }

        const approvalToken = crypto.randomUUID();
        pendingCommands.set(approvalToken, {
          command,
          cwd: workingDir,
          sessionId: req.params.id,
          createdAt: Date.now(),
        });
        return { errorStatus: null, approvalToken };
      });

      if (approvalOutcome.aborted) {
        return;
      }
      if (approvalOutcome.errorStatus) {
        return sendJsonError(
          res,
          approvalOutcome.errorStatus,
          approvalOutcome.error,
          approvalOutcome.errorCode,
        );
      }
      savePendingCommands();

      logger.info(`Command execution paused, awaiting user approval`, {
        sessionId: req.params.id,
        command: command.split(/\s+/)[0],
        cwd: workingDir,
      });

      return res.json({
        requiresApproval: true,
        approvalToken: approvalOutcome.approvalToken,
        command,
        cwd: workingDir,
        message: 'このコマンドを実行しますか？',
      });
    }

    const isClientGone = () => requestAbort.signal.aborted || res.writableEnded || res.destroyed;
    if (isClientGone()) return;

    const beginOutcome = await beginSessionCommand(session, isClientGone);
    if (beginOutcome.state === 'aborted') {
      return;
    }
    if (beginOutcome.state === 'missing') {
      return next(new HttpError(404, 'Session not found', 'NOT_FOUND'));
    }
    if (beginOutcome.state !== 'ok') {
      return next(new HttpError(409, 'A command is already running in this session.', 'CONFLICT'));
    }
    const { runningToken } = beginOutcome;
    logger.info(`Executing command (auto-approved or bypass-auth)`, {
      sessionId: req.params.id,
      command: command.split(/\s+/)[0],
    });

    let result;
    let stopHeartbeat = () => {};
    try {
      let onOutput = null;
      if (isStream) {
        const sseStream = initAgentSseStream(res);
        onOutput = sseStream.onOutput;
        stopHeartbeat = sseStream.stopHeartbeat;
      }

      result = await executeCommand(command, {
        cwd: workingDir,
        timeoutMs: timeoutMs || serverConfig.commandTimeoutMs,
        onOutput,
        signal: requestAbort.signal,
      });
    } catch (err) {
      if (isStream && res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          const safeError = shouldExposeErrorText(err?.status || 500, req)
            ? redactSecrets(String(err?.message || 'Command execution error'))
            : 'Command execution failed';
          try {
            res.write(`event: error\n`);
            res.write(`data: ${JSON.stringify({ error: safeError })}\n\n`);
            res.end();
          } catch {
            // Ignore write failure on tearing-down stream
          }
        }
        return;
      }
      throw err;
    } finally {
      stopHeartbeat();
      if (!result && session.status === 'running' && session.runningToken === runningToken) {
        await sessionLock.acquire(getSessionLockKey(session.id), async () => {
          if (session.status === 'running' && session.runningToken === runningToken) {
            session.status = 'idle';
            delete session.runningSince;
            delete session.runningToken;
          }
        });
      }
    }
    logger.info(`Command execution finished`, {
      sessionId: req.params.id,
      command: command.split(/\s+/)[0],
      exitCode: result.exitCode,
      timedOut: result.timedOut,
    });
    await recordCommandHistoryAndRelease(
      session,
      {
        type: 'command',
        command,
        cwd: workingDir,
        result,
        timestamp: new Date().toISOString(),
      },
      runningToken,
    );

    if (isStream) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`event: done\n`);
          res.write(`data: ${JSON.stringify({ executed: true, command, cwd: workingDir, ...result })}\n\n`);
          res.end();
        } catch {
          // Ignore write failure on tearing-down stream
        }
      }
    } else {
      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
      res.json({
        executed: true,
        command,
        cwd: workingDir,
        ...result,
      });
    }
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore close failure on tearing-down stream
        }
      }
      return;
    }
    next(err);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Approve and execute a pending command.
 */
router.post('/sessions/:id/approve', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    // A pending approval may have survived a restart. Re-check the current
    // feature flag here so persisted tokens cannot bypass a disabled runner.
    if (!serverConfig.enableCommandExecution) {
      return next(
        new HttpError(
          403,
          'Command execution is disabled. Set ENABLE_COMMAND_EXECUTION=true to enable.',
          'FORBIDDEN',
        ),
      );
    }

    const resultBody = approveSchema.safeParse(req.body);
    if (!resultBody.success)
      return next(
        new HttpError(400, resultBody.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { approvalToken, timeoutMs } = resultBody.data;

    const isStream = req.query.stream === 'true';
    const outcome = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
      if (sessions.get(session.id) !== session) {
        return { errorStatus: 404, error: 'Session not found' };
      }
      const pending = pendingCommands.get(approvalToken);
      if (!pending) {
        return { errorStatus: 400, error: 'Invalid or expired approval token' };
      }

      const createdAt = Number(pending.createdAt);
      if (!Number.isFinite(createdAt) || Date.now() - createdAt > PENDING_COMMAND_TTL_MS) {
        pendingCommands.delete(approvalToken);
        savePendingCommands();
        return { errorStatus: 400, error: 'Invalid or expired approval token' };
      }

      // Verify session ID matches
      if (pending.sessionId !== req.params.id) {
        return { errorStatus: 403, error: 'Session ID mismatch' };
      }

      // Do not consume a valid approval token while another command is active;
      // the caller can retry after that command finishes.
      if (session.status === 'running') {
        return { errorStatus: 409, error: 'A command is already running in this session.' };
      }

      // Re-verify safety before execution
      const safety = checkCommandSafety(pending.command);
      if (!safety.safe) {
        pendingCommands.delete(approvalToken);
        savePendingCommands();
        return {
          errorStatus: 400,
          body: { error: `Command blocked: ${safety.reason}`, safety },
        };
      }

      // The queued directory can stop being valid between queueing and
      // approval (ALLOWED_ROOTS narrowed, directory replaced by a symlink, or
      // a token restored from disk after a restart). Report that the same way
      // /commands does — 403 with the reason — instead of letting the throw
      // escape as an opaque 500, and keep the token so the user can fix the
      // directory and retry within its TTL.
      let validatedWorkingDir;
      try {
        validatedWorkingDir = await resolveValidatedAgentDirectory(
          validatePath(path.resolve(resolveAgentPath(pending.cwd, session.cwd))),
        );
      } catch (err) {
        return { errorStatus: err.status || 403, error: `Invalid working directory: ${err.message}` };
      }

      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) {
        return { aborted: true };
      }

      pendingCommands.delete(approvalToken);
      const runningToken = crypto.randomUUID();
      session.status = 'running';
      session.runningSince = Date.now();
      session.runningToken = runningToken;
      return { errorStatus: null, pending, validatedWorkingDir, runningToken };
    });

    if (outcome.aborted) {
      return;
    }
    if (outcome.errorStatus) {
      const body = outcome.body || { error: outcome.error };
      return next(
        new HttpError(
          outcome.errorStatus,
          body.error,
          body.safety
            ? 'COMMAND_BLOCKED'
            : outcome.errorStatus === 403
              ? 'FORBIDDEN'
              : defaultErrorCodeForStatus(outcome.errorStatus),
          body.safety ? { message: body.error, safety: body.safety } : null,
        ),
      );
    }
    const { pending, validatedWorkingDir, runningToken } = outcome;

    // Consume the approval token durably *before* the side effect runs.
    // `savePendingCommands()` is debounced (~50 ms); a crash inside that window
    // would leave the token on disk, so after a restart the same destructive
    // command could be approved and executed a second time. When the write
    // cannot be completed, restore the token and refuse to execute.
    const persistOutcome = await pendingWriter.flush();
    if (persistOutcome === 'failed') {
      await sessionLock.acquire(getSessionLockKey(session.id), async () => {
        if (session.status === 'running' && session.runningToken === runningToken) {
          session.status = 'idle';
          delete session.runningSince;
          delete session.runningToken;
        }
        pendingCommands.set(approvalToken, pending);
      });
      savePendingCommands();
      return next(
        new HttpError(
          503,
          'Could not persist the approval state; the command was not executed. Please retry.',
          'APPROVAL_NOT_PERSISTED',
        ),
      );
    }
    logger.info(`Executing approved command`, {
      sessionId: req.params.id,
      command: pending.command.split(/\s+/)[0],
    });

    let result;
    let stopHeartbeat = () => {};
    try {
      let onOutput = null;
      if (isStream) {
        const sseStream = initAgentSseStream(res);
        onOutput = sseStream.onOutput;
        stopHeartbeat = sseStream.stopHeartbeat;
      }

      result = await executeCommand(pending.command, {
        cwd: validatedWorkingDir,
        timeoutMs: timeoutMs || serverConfig.commandTimeoutMs,
        onOutput,
        signal: requestAbort.signal,
      });
    } catch (err) {
      if (isStream && res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          const safeError = shouldExposeErrorText(err?.status || 500, req)
            ? redactSecrets(String(err?.message || 'Command execution error'))
            : 'Command execution failed';
          try {
            res.write(`event: error\n`);
            res.write(`data: ${JSON.stringify({ error: safeError })}\n\n`);
            res.end();
          } catch {
            // Ignore write failure on tearing-down stream
          }
        }
        return;
      }
      throw err;
    } finally {
      stopHeartbeat();
      if (!result && session.status === 'running' && session.runningToken === runningToken) {
        await sessionLock.acquire(getSessionLockKey(session.id), async () => {
          if (session.status === 'running' && session.runningToken === runningToken) {
            session.status = 'idle';
            delete session.runningSince;
            delete session.runningToken;
          }
        });
      }
    }
    logger.info(`Approved command finished`, {
      sessionId: req.params.id,
      command: pending.command.split(/\s+/)[0],
      exitCode: result.exitCode,
      timedOut: result.timedOut,
    });
    await recordCommandHistoryAndRelease(
      session,
      {
        type: 'command',
        command: pending.command,
        cwd: validatedWorkingDir,
        result,
        approved: true,
        timestamp: new Date().toISOString(),
      },
      runningToken,
    );

    if (isStream) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`event: done\n`);
          res.write(
            `data: ${JSON.stringify({ executed: true, command: pending.command, cwd: validatedWorkingDir, ...result })}\n\n`,
          );
          res.end();
        } catch {
          // Ignore write failure on tearing-down stream
        }
      }
    } else {
      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
      res.json({
        executed: true,
        command: pending.command,
        cwd: validatedWorkingDir,
        ...result,
      });
    }
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore close failure on tearing-down stream
        }
      }
      return;
    }
    next(err);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Read file within session context.
 */
router.get('/sessions/:id/files', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultQuery = fileReadSchema.safeParse(req.query);
    if (!resultQuery.success)
      return next(
        new HttpError(400, resultQuery.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: filePath, startLine, endLine } = resultQuery.data;

    const resolvedPath = validatePath(resolveAgentPath(filePath, session.cwd));
    assertNotProtectedPath(resolvedPath);
    const realPath = revalidateRealPath(resolvedPath);
    assertNotProtectedPath(realPath);

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
      return next(new HttpError(400, 'Specified path is not a regular file', 'INVALID_REQUEST'));
    }
    // Bounded slices stream and stop at endLine; only unbounded reads keep
    // the whole-file cap (the agent prompt tells the LLM to range-read
    // large files, which the cap previously defeated).
    if (endLine === undefined && stat.size > serverConfig.agentMaxReadSize) {
      return next(
        new HttpError(
          413,
          `File size (${stat.size} bytes) exceeds maximum read size (${serverConfig.agentMaxReadSize} bytes)`,
          'PAYLOAD_TOO_LARGE',
        ),
      );
    }

    let isBinary = false;
    if (stat.size > 0) {
      const head = await readHeadBytes(realPath, 8192);
      if (detectBinaryContent(head)) {
        isBinary = true;
      }
    }

    if (isBinary) {
      return next(new HttpError(400, 'Cannot read binary files as text in the agent.', 'INVALID_REQUEST'));
    }

    let finalContent;
    if (startLine !== undefined || endLine !== undefined) {
      finalContent = await readSpecificLines(realPath, startLine, endLine, {
        maxBytes: serverConfig.agentMaxReadSize,
        signal: requestAbort.signal,
      });
    } else {
      const buffer = await fs.readFile(realPath);
      if (!isValidUtf8(buffer)) {
        return next(new HttpError(400, 'Cannot read binary files as text in the agent.', 'INVALID_REQUEST'));
      }
      finalContent = buffer.toString('utf-8');
    }

    if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
    res.json({
      path: realPath,
      content: finalContent,
    });
  } catch (err) {
    handleAbortedOrNext(err, requestAbort.controller, res, next);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Write file within session context.
 */
router.post('/sessions/:id/files', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultBody = fileWriteSchema.safeParse(req.body);
    if (!resultBody.success)
      return next(
        new HttpError(400, resultBody.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { path: filePath, content } = resultBody.data;

    const realPath = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
      if (sessions.get(session.id) !== session) {
        throw new NotFoundError('Session not found');
      }
      const resolvedPath = validatePath(resolveAgentPath(filePath, session.cwd), { resolveSymlinks: false });
      assertNotWriteProtectedPath(resolvedPath);

      // TOCTOU mitigation: safely resolve real path and verify write protection
      const targetRealPath = await getSafeRealPath(resolvedPath);

      // The request may have been queued behind the session lock after the
      // client disconnected (user pressed stop); do not mutate the file for
      // a caller that is no longer listening.
      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) {
        return null;
      }

      const dir = path.dirname(targetRealPath);
      await fs.mkdir(dir, { recursive: true });
      await atomicWriteTextFile(targetRealPath, content);

      pushBoundedHistory(
        session,
        buildBoundedHistoryEntry({
          type: 'write',
          path: targetRealPath,
          timestamp: new Date().toISOString(),
        }),
      );
      return targetRealPath;
    });

    if (realPath === null) return;
    await saveSessions();
    res.json({
      ok: true,
      path: realPath,
    });
  } catch (err) {
    next(err);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Search files within session context.
 */
let _isRgAvailable = null;
let _rgAvailabilityProbe = null;

async function checkRgAvailable() {
  if (_isRgAvailable !== null) return _isRgAvailable;
  if (_rgAvailabilityProbe) return _rgAvailabilityProbe;
  _rgAvailabilityProbe = new Promise((resolve) => {
    let settled = false;
    const child = spawn('rg', ['--version'], {
      stdio: 'ignore',
      env: getSafeEnv(),
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Best-effort cleanup for hung probe
      }
      if (!settled) {
        settled = true;
        _isRgAvailable = false;
        resolve(false);
      }
    }, 3000);
    timer.unref?.();
    const finishProbe = (available) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        _isRgAvailable = available;
        resolve(available);
      }
    };
    child.once('close', (code) => finishProbe(code === 0));
    child.once('error', () => finishProbe(false));
  }).finally(() => {
    _rgAvailabilityProbe = null;
  });
  return _rgAvailabilityProbe;
}

async function searchWithRg(dir, query, maxResults, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const args = [
      '--line-number',
      '--no-heading',
      '--color',
      'never',
      '--fixed-strings',
      '--ignore-case',
      '--max-filesize',
      '256K',
      '--glob',
      '!.git',
      '--glob',
      '!node_modules',
      '--glob',
      '!.venv',
      '--glob',
      '!.onemin-ai',
      '--glob',
      '!.mimocode',
      '--glob',
      '!.commandcode',
      '--glob',
      '!.env',
      '--glob',
      '!.env.*',
      '--glob',
      '!.ssh',
      '--glob',
      '!.aws',
      '--glob',
      '!.kube',
      '--',
      query,
      dir,
    ];

    // spawn() can throw synchronously for invalid argument values (e.g. a
    // NUL byte that slipped past schema validation); resolve(null) keeps the
    // route's intended 503 mapping instead of leaking a 500 through next().
    let child;
    try {
      child = spawn('rg', args, {
        env: getSafeEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch {
      resolve(null);
      return;
    }
    // Bound the search so a huge tree or slow filesystem cannot hold the
    // request open forever; matches command-runner's timeout policy and
    // keeps the process killable during shutdown.
    activeSearchProcesses.add(child);
    let settled = false;
    let forceKillTimeoutId = null;
    let timedOut = false;
    let stopped = false;
    let aborted = false;
    let sawError = false;
    const scheduleTermination = () => {
      killProcessTree(child, false);
      if (!forceKillTimeoutId) {
        forceKillTimeoutId = setTimeout(() => {
          if (child.exitCode === null) {
            killProcessTree(child, true);
          }
        }, 5000);
        forceKillTimeoutId.unref?.();
      }
    };
    const cleanupProcessTracking = () => {
      clearTimeout(forceKillTimeoutId);
      activeSearchProcesses.delete(child);
    };
    const onAbort = () => {
      aborted = true;
      stopped = true;
      scheduleTermination();
      child.stdout?.destroy?.();
      finish(null);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(searchTimeoutId);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(value);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const searchTimeoutId = setTimeout(() => {
      timedOut = true;
      scheduleTermination();
    }, serverConfig.commandTimeoutMs || 30_000);
    searchTimeoutId.unref?.();
    // M-5: Parse lines as they arrive so we can stop early without
    // buffering the full output. Each `data` chunk can contain multiple
    // lines — we keep a small carry-over buffer for the trailing partial
    // line. As soon as we collect `maxResults` accepted matches we kill
    // the child process to free CPU and IO on large codebases.
    const results = [];
    let carry = '';
    const decoder = new StringDecoder('utf-8');

    function processLine(rawLine) {
      if (results.length >= maxResults) return false;
      if (!rawLine.trim()) return true;
      // Non-greedy file capture preserves Windows drive letters (C:\...) and
      // POSIX filenames containing colons while stopping at the first :<line>: delimiter.
      const match = rawLine.match(/^(.+?):(\d+):(.*)$/);
      if (!match) return true;
      const [, file, lineNumStr, content] = match;
      const lineNum = Number.parseInt(lineNumStr, 10);
      try {
        const targetPath = path.isAbsolute(file) ? file : path.resolve(dir, file);
        const resolvedFile = validatePath(targetPath);
        assertNotProtectedPath(resolvedFile);
        results.push({ file: resolvedFile, line: lineNum, content: content.trim() });
      } catch {
        // Ignore matches in files outside allowed roots or protected paths
      }
      return results.length < maxResults;
    }

    child.stdout.on('data', (data) => {
      if (stopped) return;
      const text = carry + decoder.write(data);
      const lines = text.split(/\r?\n/);
      carry = lines.pop() || '';
      for (const line of lines) {
        const keepGoing = processLine(line);
        if (!keepGoing) {
          stopped = true;
          scheduleTermination();
          child.stdout?.destroy?.();
          return;
        }
      }
    });

    child.stdout.on('end', () => {
      const tail = decoder.end();
      if (tail) carry += tail;
      if (carry) processLine(carry);
    });

    child.on('close', (code) => {
      cleanupProcessTracking();
      // code 1 means "no matches" in ripgrep, which is a successful result unless timed out.
      // code 2 means partial errors (e.g. an unreadable file); preserve valid matches if any.
      const hasPartialErrors = code === 2 && results.length > 0 && !timedOut && !aborted;
      if (hasPartialErrors) {
        logger.warn('ripgrep finished with partial read errors (exit code 2); returning collected matches');
      }
      if ((!stopped && timedOut) || aborted || (code !== 0 && code !== 1 && !hasPartialErrors && !stopped)) {
        sawError = true;
      }
      if (sawError) {
        finish(null);
        return;
      }
      finish(results);
    });

    child.on('error', () => {
      cleanupProcessTracking();
      finish(null);
    });
  });
}

/**
 * Revalidates a candidate directory path against symlink escapes, protection
 * policies, existence (404), and directory type (400).
 * @param {string} resolvedDir
 * @returns {Promise<string>}
 */
async function resolveValidatedAgentDirectory(resolvedDir) {
  assertNotProtectedPath(resolvedDir);
  const realDir = revalidateRealPath(resolvedDir);
  assertNotProtectedPath(realDir);
  const stat = await fs.stat(realDir);
  if (!stat.isDirectory()) {
    throw new BadRequestError('Specified path is not a directory');
  }
  return realDir;
}

/**
 * Search files within session context.
 */
router.get('/sessions/:id/search', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultQuery = searchSchema.safeParse(req.query);
    if (!resultQuery.success)
      return next(
        new HttpError(400, resultQuery.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    const { query, dir, maxResults } = resultQuery.data;

    const searchDir = dir || session.cwd;
    const resolvedSearchDir = validatePath(resolveAgentPath(searchDir, session.cwd));
    const realSearchDir = await resolveValidatedAgentDirectory(resolvedSearchDir);

    const limit = maxResults;

    let results = null;
    const rgAvailable = await checkRgAvailable();
    if (rgAvailable) {
      results = await searchWithRg(realSearchDir, query, limit, requestAbort.signal);
      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
      if (results === null) {
        // Ripgrep was available, so a process error/timeout is not equivalent
        // to "no matches". Falling back to a recursive JS scan here can turn
        // a bounded request into an unexpectedly expensive second scan.
        return next(new HttpError(503, 'Search process failed or timed out.', 'SERVICE_UNAVAILABLE'));
      }
    } else {
      results = [];
      const timeoutSignal = AbortSignal.timeout(15_000);
      const fallbackSignal = AbortSignal.any([requestAbort.signal, timeoutSignal]);
      await searchInDirectory(realSearchDir, query, results, limit, 0, fallbackSignal);
      if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
      if (timeoutSignal.aborted || fallbackSignal.aborted) {
        return next(new HttpError(503, 'Search process failed or timed out.', 'SERVICE_UNAVAILABLE'));
      }
    }

    res.json({
      query,
      results,
    });
  } catch (err) {
    handleAbortedOrNext(err, requestAbort.controller, res, next);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Simple file content search with controlled sequential processing.
 * Sequential processing prevents race conditions on the shared `results` array
 * while still being fast enough for local filesystem searches.
 */
const MAX_SEARCH_VISITED = 50_000;

async function searchInDirectory(
  dir,
  query,
  results,
  maxResults,
  depth = 0,
  signal = undefined,
  visited = new Set(),
  state = { count: 0 },
) {
  if (signal?.aborted || results.length >= maxResults || depth > 8 || state.count >= MAX_SEARCH_VISITED) {
    return;
  }

  const rootVisitKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
  if (depth === 0 && !visited.has(rootVisitKey)) {
    visited.add(rootVisitKey);
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const lowerQuery = query.toLowerCase();

    for (const entry of entries) {
      if (signal?.aborted || results.length >= maxResults || state.count >= MAX_SEARCH_VISITED) break;

      if (entry.isSymbolicLink() || SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      state.count++;

      const fullPath = path.join(dir, entry.name);

      try {
        const validatedPath = validatePath(fullPath);
        assertNotProtectedPath(validatedPath);
      } catch {
        continue;
      }

      if (entry.isDirectory()) {
        try {
          const revalidatedDir = revalidateRealPath(fullPath);
          assertNotProtectedPath(revalidatedDir);
          const visitKey = process.platform === 'win32' ? revalidatedDir.toLowerCase() : revalidatedDir;
          if (visited.has(visitKey)) continue;
          visited.add(visitKey);
          await searchInDirectory(
            revalidatedDir,
            query,
            results,
            maxResults,
            depth + 1,
            signal,
            visited,
            state,
          );
        } catch {
          // Skip directories that fail re-validation or are protected
        }
      } else if (entry.isFile()) {
        try {
          const revalidated = revalidateRealPath(fullPath);
          assertNotProtectedPath(revalidated);
          const stat = await fs.stat(revalidated);
          if (stat.size > 256 * 1024) continue;
          if (stat.size > 0) {
            const head = await readHeadBytes(revalidated, Math.min(8192, stat.size));
            if (detectBinaryContent(head)) continue;
          }
          if (signal?.aborted) break;

          const content = await fs.readFile(revalidated, 'utf-8');
          const lines = content.split(/\r?\n/);

          for (let i = 0; i < lines.length; i++) {
            if (results.length >= maxResults) break;
            if (lines[i].toLowerCase().includes(lowerQuery)) {
              results.push({
                file: revalidated,
                line: i + 1,
                content: lines[i].trim(),
              });
            }
          }
        } catch {
          // Skip binary or unreadable files, or paths that fail re-validation
        }
      }
    }
  } catch {
    // Skip inaccessible directories
  }
}

/**
 * List directory contents within session context.
 */
router.get('/sessions/:id/dir', async (req, res, next) => {
  try {
    const session = getSession(req);
    if (!session) return;

    const resultQuery = directoryQuerySchema.safeParse(req.query);
    if (!resultQuery.success) {
      return next(
        new HttpError(400, resultQuery.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const dirPath = resultQuery.data.path || session.cwd;
    const resolvedPath = validatePath(resolveAgentPath(dirPath, session.cwd));
    const realPath = await resolveValidatedAgentDirectory(resolvedPath);

    const entries = await fs.readdir(realPath, { withFileTypes: true });
    const listable = [];
    // Use the same cap as /api/fs/list so both directory listings behave
    // identically and operators can tune it in one place.
    const maxEntries = serverConfig.fsMaxListEntries;
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.venv') continue;
      const itemPath = path.join(realPath, entry.name);
      if (isProtectedPathForListing(itemPath)) continue;
      const entryType = await classifyDirectoryEntry(itemPath, entry);
      if (entryType === 'skip') continue;
      listable.push({
        name: entry.name,
        isDirectory: entryType === 'directory',
        path: itemPath,
      });
      // Read one entry past the cap so truncation is reported accurately.
      if (listable.length > maxEntries) break;
    }

    res.json({
      path: realPath,
      items: listable.slice(0, maxEntries),
      truncated: listable.length > maxEntries,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Compile a glob pattern (*, **, ?) into a linear-time NFA matcher (immune to ReDoS).
 * Supports standard glob semantics where globstar directory wildcards match zero or more directory levels.
 * @param {string} glob
 * @returns {{ test: (target: string) => boolean }}
 */
function compileGlobMatcher(glob) {
  if (!glob || glob === '*' || glob === '**/*') {
    return { test: () => true };
  }

  const normalized = String(glob).replace(/\\/g, '/').toLowerCase();
  /** @type {Array<{ kind: string, ch?: string }>} */
  const tokens = [];
  let i = 0;
  while (i < normalized.length) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        while (normalized[i + 1] === '*') i++;
        if (normalized[i + 1] === '/') {
          if (tokens[tokens.length - 1]?.kind !== 'globstarSlash') {
            tokens.push({ kind: 'globstarSlash' });
          }
          i += 2;
        } else {
          if (tokens[tokens.length - 1]?.kind !== 'anyStar') {
            tokens.push({ kind: 'anyStar' });
          }
          i += 1;
        }
      } else {
        if (tokens[tokens.length - 1]?.kind !== 'star') {
          tokens.push({ kind: 'star' });
        }
        i += 1;
      }
    } else if (c === '?') {
      tokens.push({ kind: 'qmark' });
      i += 1;
    } else {
      tokens.push({ kind: 'lit', ch: c });
      i += 1;
    }
  }

  const mainState = new Array(tokens.length + 1);
  let stateCount = 0;
  for (let t = 0; t < tokens.length; t++) {
    mainState[t] = stateCount;
    stateCount += tokens[t].kind === 'globstarSlash' ? 2 : 1;
  }
  const acceptState = stateCount;
  mainState[tokens.length] = acceptState;

  /**
   * Close reachable states forward over epsilon transitions without recursion.
   * @param {Uint8Array} states
   */
  const addEpsilonClosure = (states) => {
    for (let t = 0; t < tokens.length; t++) {
      const s = mainState[t];
      if (!states[s]) continue;
      const tok = tokens[t];
      if (tok.kind === 'star' || tok.kind === 'anyStar') {
        states[mainState[t + 1]] = 1;
      } else if (tok.kind === 'globstarSlash') {
        states[mainState[t + 1]] = 1;
        states[s + 1] = 1;
      }
    }
  };

  return {
    test(target) {
      if (typeof target !== 'string') return false;
      const input = target.replace(/\\/g, '/').toLowerCase();
      let current = new Uint8Array(acceptState + 1);
      current[0] = 1;
      addEpsilonClosure(current);

      for (let idx = 0; idx < input.length; idx++) {
        const ch = input[idx];
        const next = new Uint8Array(acceptState + 1);
        for (let t = 0; t < tokens.length; t++) {
          const s = mainState[t];
          const tok = tokens[t];
          if (current[s]) {
            if (tok.kind === 'lit' && tok.ch === ch) {
              next[mainState[t + 1]] = 1;
            } else if (tok.kind === 'qmark' && ch !== '/') {
              next[mainState[t + 1]] = 1;
            } else if (tok.kind === 'star' && ch !== '/') {
              next[s] = 1;
            } else if (tok.kind === 'anyStar') {
              next[s] = 1;
            }
          }
          if (tok.kind === 'globstarSlash' && current[s + 1]) {
            next[s + 1] = 1;
            if (ch === '/') {
              next[mainState[t + 1]] = 1;
            }
          }
        }
        addEpsilonClosure(next);
        current = next;
      }

      return current[acceptState] === 1;
    },
  };
}

/**
 * Recursively find files matching a glob pattern up to maxResults.
 */
const MAX_FIND_FILES_VISITED = 50_000;

async function findFilesRecursively(
  dir,
  pattern,
  maxResults,
  rootDir = dir,
  depth = 0,
  compiledMatcher = null,
  visited = new Set(),
  signal = undefined,
  state = { count: 0 },
) {
  if (signal?.aborted || depth > 10 || maxResults <= 0 || state.count >= MAX_FIND_FILES_VISITED) {
    return [];
  }
  const rootVisitKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
  if (depth === 0 && !visited.has(rootVisitKey)) {
    visited.add(rootVisitKey);
  }
  const results = [];
  const patternHasSlash = Boolean(pattern && pattern.includes('/'));
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const matcher = compiledMatcher || compileGlobMatcher(pattern);

    for (const entry of entries) {
      if (signal?.aborted || results.length >= maxResults || state.count >= MAX_FIND_FILES_VISITED) {
        break;
      }
      if (entry.isSymbolicLink() || SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      state.count++;

      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        try {
          const revalidated = revalidateRealPath(fullPath);
          assertNotProtectedPath(revalidated);
          const visitKey = process.platform === 'win32' ? revalidated.toLowerCase() : revalidated;
          if (visited.has(visitKey)) continue;
          visited.add(visitKey);
          const sub = await findFilesRecursively(
            revalidated,
            pattern,
            maxResults - results.length,
            rootDir,
            depth + 1,
            matcher,
            visited,
            signal,
            state,
          );
          results.push(...sub);
        } catch {
          // Skip directories that fail validation or access
        }
      } else if (entry.isFile()) {
        if (isProtectedPath(fullPath)) continue;
        if (
          !pattern ||
          pattern === '*' ||
          pattern === '**/*' ||
          matcher.test(relPath) ||
          (!patternHasSlash && matcher.test(entry.name))
        ) {
          results.push({
            name: entry.name,
            path: fullPath,
            relativePath: relPath,
          });
        }
      }
    }
  } catch {
    // Skip inaccessible directories
  }
  return results;
}

/**
 * Find files matching a glob pattern within session context.
 */
router.get('/sessions/:id/find-files', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultQuery = findFilesSchema.safeParse(req.query);
    if (!resultQuery.success) {
      return next(
        new HttpError(400, resultQuery.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const { pattern, dir, maxResults } = resultQuery.data;
    const searchDir = dir || session.cwd;
    const resolvedDir = validatePath(resolveAgentPath(searchDir, session.cwd));
    const realDir = await resolveValidatedAgentDirectory(resolvedDir);

    const timeoutSignal = AbortSignal.timeout(15_000);
    const findSignal = AbortSignal.any([requestAbort.signal, timeoutSignal]);
    const matcher = compileGlobMatcher(pattern);
    const files = await findFilesRecursively(
      realDir,
      pattern,
      maxResults,
      realDir,
      0,
      matcher,
      new Set(),
      findSignal,
    );
    if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
    if (timeoutSignal.aborted) {
      return next(new HttpError(503, 'File search timed out.', 'SERVICE_UNAVAILABLE'));
    }
    res.json({
      dir: realDir,
      pattern,
      count: files.length,
      files,
    });
  } catch (err) {
    handleAbortedOrNext(err, requestAbort.controller, res, next);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Extract outline symbols (functions, classes, exports) from a file.
 */
router.get('/sessions/:id/outline', async (req, res, next) => {
  try {
    const session = getSession(req);
    if (!session) return;

    const resultQuery = outlineSchema.safeParse(req.query);
    if (!resultQuery.success) {
      return next(
        new HttpError(400, resultQuery.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const { path: filePath, language } = resultQuery.data;
    const resolvedPath = validatePath(resolveAgentPath(filePath, session.cwd));
    assertNotProtectedPath(resolvedPath);
    const realPath = revalidateRealPath(resolvedPath);
    assertNotProtectedPath(realPath);

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
      return next(new HttpError(400, 'Specified path is not a file', 'INVALID_REQUEST'));
    }
    if (stat.size > serverConfig.agentMaxReadSize) {
      return next(new HttpError(413, 'File size exceeds maximum read size', 'PAYLOAD_TOO_LARGE'));
    }
    if (stat.size > 0) {
      const head = await readHeadBytes(realPath, 8192);
      if (detectBinaryContent(head)) {
        return next(new HttpError(400, 'Cannot extract outline from binary files.', 'INVALID_REQUEST'));
      }
    }

    const outlineBuffer = await fs.readFile(realPath);
    if (!isValidUtf8(outlineBuffer)) {
      return next(new HttpError(400, 'Cannot extract outline from binary files.', 'INVALID_REQUEST'));
    }
    const content = outlineBuffer.toString('utf-8');
    const ext = path.extname(realPath).replace('.', '');
    const lang = language || ext || 'javascript';
    const symbols = extractSymbols(content, lang);

    res.json({
      path: realPath,
      language: lang,
      count: symbols.length,
      symbols,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Validate syntax of code in-memory without executing it.
 */
router.post('/sessions/:id/validate', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultBody = validateSchema.safeParse(req.body);
    if (!resultBody.success) {
      return next(
        new HttpError(400, resultBody.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const { code, language } = resultBody.data;
    const result = await validateCodeSyntaxAsync(code, language);
    if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) return;
    res.json(result);
  } catch (err) {
    handleAbortedOrNext(err, requestAbort.controller, res, next);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Get project metadata (package.json, tech stack, test command) for the workspace.
 */
router.get('/sessions/:id/project-info', async (req, res, next) => {
  try {
    const session = getSession(req);
    if (!session) return;

    const realCwd = await resolveValidatedAgentDirectory(validatePath(session.cwd));
    const metadata = await getProjectMetadata(realCwd);
    res.json({
      sessionId: session.id,
      cwd: realCwd,
      project: metadata,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Robust line-by-line parser for SEARCH/REPLACE diff blocks.
 * Handles deletions (empty REPLACE block), CRLF/LF line endings,
 * whitespace around markers, and consecutive blocks without ReDoS.
 *
 * @param {string} diff
 * @returns {Array<{ search: string, replace: string, searchLines: string[], replaceLines: string[] }>}
 */
export function parseSearchReplaceBlocks(diff) {
  if (typeof diff !== 'string') return [];
  const lines = diff.split(/\r?\n/);
  const blocks = [];
  let state = 'IDLE'; // 'IDLE' | 'SEARCH' | 'REPLACE'
  let currentSearch = [];
  let currentReplace = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Markers must match exactly (after trimming): prefix matches let a
    // content line such as `>>>>>>> REPLACE intermediate` (editing a
    // diff-format fixture) close a block early and silently truncate the
    // replacement. A content line that is exactly a marker remains
    // inherently ambiguous and cannot be represented in this format.
    if (state === 'IDLE') {
      if (trimmed === '<<<<<<< SEARCH') {
        state = 'SEARCH';
        currentSearch = [];
        currentReplace = [];
      }
    } else if (state === 'SEARCH') {
      if (trimmed === '=======') {
        state = 'REPLACE';
      } else {
        currentSearch.push(line);
      }
    } else if (state === 'REPLACE') {
      if (trimmed === '>>>>>>> REPLACE') {
        if (currentSearch.length === 0) {
          return [];
        }
        blocks.push({
          search: currentSearch.join('\n'),
          replace: currentReplace.join('\n'),
          searchLines: [...currentSearch],
          replaceLines: [...currentReplace],
        });
        state = 'IDLE';
      } else {
        currentReplace.push(line);
      }
    }
  }

  // Reject truncated / unclosed SEARCH or REPLACE blocks rather than
  // silently applying a partial set of earlier blocks.
  if (state !== 'IDLE') {
    return [];
  }

  return blocks;
}

/**
 * Apply a SEARCH/REPLACE diff to a file within session context.
 */
router.post('/sessions/:id/diff', async (req, res, next) => {
  const requestAbort = bindRequestAbortSignal(res);
  try {
    const session = getSession(req);
    if (!session) return;

    const resultBody = fileDiffSchema.safeParse(req.body);
    if (!resultBody.success) {
      return next(
        new HttpError(400, resultBody.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }
    const { path: filePath, diff, dryRun } = resultBody.data;

    const responsePayload = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
      if (sessions.get(session.id) !== session) {
        return { status: 404, body: { error: 'Session not found' } };
      }
      const agentPath = resolveAgentPath(filePath, session.cwd);
      const resolvedPath = validatePath(agentPath, { resolveSymlinks: false });
      assertNotWriteProtectedPath(resolvedPath);
      let lstat;
      try {
        lstat = await fs.lstat(resolvedPath);
      } catch (err) {
        if (err.code === 'ENOENT') {
          const e = new NotFoundError(`Path not found: ${resolvedPath}`);
          e.cause = err;
          throw e;
        }
        throw err;
      }
      if (lstat.isSymbolicLink()) {
        throw new ForbiddenError('Access denied: Target path is a symbolic link, writing blocked');
      }
      const realPath = revalidateRealPath(resolvedPath);
      assertNotWriteProtectedPath(realPath);

      const stat = await fs.stat(realPath);
      if (!stat.isFile()) {
        return { status: 400, body: { error: 'Specified path is not a file' } };
      }
      if (stat.size > serverConfig.agentMaxReadSize) {
        return {
          status: 413,
          body: {
            error: `File size (${stat.size} bytes) exceeds maximum read size (${serverConfig.agentMaxReadSize} bytes)`,
          },
        };
      }
      if (stat.size > 0) {
        const head = await readHeadBytes(realPath, 8192);
        if (detectBinaryContent(head)) {
          return { status: 400, body: { error: 'Cannot apply text diff to binary files.' } };
        }
      }

      const rawBuffer = await fs.readFile(realPath);
      if (!isValidUtf8(rawBuffer)) {
        return { status: 400, body: { error: 'Cannot apply text diff to binary files.' } };
      }
      const content = rawBuffer.toString('utf-8');

      // H-1: Use robust line-by-line block parser that supports deletions
      // (empty REPLACE block) and consecutive blocks without regex backtracking.
      const blocks = parseSearchReplaceBlocks(diff);

      if (blocks.length === 0) {
        return {
          status: 400,
          body: {
            error:
              '有効な SEARCH/REPLACE ブロックが見つかりませんでした。フォーマット（<<<<<<< SEARCH、=======、>>>>>>> REPLACE）を確認してください。',
          },
        };
      }

      // Split into lines while remembering each line's original terminator.
      // Untouched lines keep their exact ending; only inserted replacement
      // lines use the dominant EOL. (Joining everything with one EOL chosen
      // by `includes('\r\n')` used to rewrite mixed-EOL files wholesale.)
      const fileLines = [];
      const lineEndings = [];
      {
        let start = 0;
        const eolRe = /\r\n|\n/g;
        let m;
        while ((m = eolRe.exec(content)) !== null) {
          fileLines.push(content.slice(start, m.index));
          lineEndings.push(m[0]);
          start = m.index + m[0].length;
        }
        fileLines.push(content.slice(start));
        lineEndings.push('');
      }
      const dominantEol =
        lineEndings.filter((e) => e === '\r\n').length > lineEndings.filter((e) => e === '\n').length
          ? '\r\n'
          : '\n';

      // Normalized/trimmed views are computed once for the whole diff: every
      // block is matched against the same original lines, so recomputing
      // them per block was pure O(blocks × file) waste.
      const normFileLines = fileLines.map((l) => l.replace(/[ \t]+$/g, ''));
      const cleanFileLines = fileLines.map((l) => l.trim());
      // Global matching budget (line comparisons across all blocks/tiers).
      // Without it, a huge file plus many failing blocks blocks the event
      // loop synchronously for seconds while holding the session lock.
      const MAX_MATCH_OPERATIONS = 5_000_000;
      let matchOperations = 0;
      const chargeScan = (searchLength) => {
        matchOperations += Math.max(0, fileLines.length - searchLength + 1) * searchLength;
        return matchOperations <= MAX_MATCH_OPERATIONS;
      };
      const budgetExceeded = {
        status: 413,
        body: {
          error:
            'ファイルが大きく、指定された SEARCH ブロックの照合量が上限を超えました。ブロックを分割するか、対象範囲を絞って再試行してください。',
        },
      };

      const processedBlocks = [];

      for (const block of blocks) {
        // Split search and replace blocks by line
        const searchLines = block.searchLines;
        const replaceLines = block.replaceLines;

        let matchedIndex = -1;
        let matchCount;
        const candidateMatches = [];

        if (!chargeScan(searchLines.length)) return budgetExceeded;

        // 1. Try Exact Match (preserving exact indentation and trailing spaces)
        for (let i = 0; i <= fileLines.length - searchLines.length; i++) {
          let match = true;
          for (let j = 0; j < searchLines.length; j++) {
            if (fileLines[i + j] !== searchLines[j]) {
              match = false;
              break;
            }
          }
          if (match) {
            candidateMatches.push(i);
          }
        }

        // 2. Try Normalized Match (ignore trailing spaces) if exact match fails
        if (candidateMatches.length === 0) {
          if (!chargeScan(searchLines.length)) return budgetExceeded;
          const normSearchLines = searchLines.map((l) => l.replace(/[ \t]+$/g, ''));

          for (let i = 0; i <= normFileLines.length - normSearchLines.length; i++) {
            let match = true;
            for (let j = 0; j < normSearchLines.length; j++) {
              if (normFileLines[i + j] !== normSearchLines[j]) {
                match = false;
                break;
              }
            }
            if (match) {
              candidateMatches.push(i);
            }
          }
        }

        // 3. Try Indentation-Insensitive Match (ignore leading and trailing spaces) if normalized match fails
        if (candidateMatches.length === 0) {
          if (!chargeScan(searchLines.length)) return budgetExceeded;
          const cleanSearchLines = searchLines.map((l) => l.trim());

          for (let i = 0; i <= cleanFileLines.length - cleanSearchLines.length; i++) {
            let match = true;
            for (let j = 0; j < cleanSearchLines.length; j++) {
              if (cleanFileLines[i + j] !== cleanSearchLines[j]) {
                match = false;
                break;
              }
            }
            if (match) {
              candidateMatches.push(i);
            }
          }
        }

        // NOTE: there is deliberately no fuzzy/approximate tier. A ≥75%
        // trimmed-line match was previously applied as-is, silently
        // discarding up to 25% of the actual file region (and risking a
        // wrong-location edit on boilerplate). Near-misses are now reported
        // through the hint path below (bestScore snippet + startLine) so the
        // caller can retry with an exact block instead of applying a guess.

        // Disambiguation via startLine hint if multiple matches exist
        if (candidateMatches.length > 1 && resultBody.data.startLine) {
          const targetLineIdx = resultBody.data.startLine - 1;
          matchedIndex = candidateMatches.reduce((best, curr) =>
            Math.abs(curr - targetLineIdx) < Math.abs(best - targetLineIdx) ? curr : best,
          );
          matchCount = 1;
        } else if (candidateMatches.length === 1) {
          matchedIndex = candidateMatches[0];
          matchCount = 1;
        } else {
          matchCount = candidateMatches.length;
        }

        // Check results
        if (matchCount === 0) {
          const cleanSearchLines = searchLines.map((l) => l.trim());
          let bestIndex = -1;
          let bestScore = 0;

          const MAX_HINT_OPERATIONS = 500_000;
          const scanOperations = Math.max(0, fileLines.length - searchLines.length + 1) * searchLines.length;
          if (scanOperations <= MAX_HINT_OPERATIONS) {
            const tokenizeLine = (s) => s.split(/[^A-Za-z0-9_$]+/).filter(Boolean);
            const fileTokens = cleanFileLines.map(tokenizeLine);
            const searchTokens = cleanSearchLines.map((s) => {
              const tokens = tokenizeLine(s);
              return { tokens, set: new Set(tokens) };
            });

            const computeLineSimilarity = (s1, t1, s2, searchEntry) => {
              if (s1 === s2) return 1.0;
              if (!s1 || !s2) return 0;
              if (s1.includes(s2) || s2.includes(s1)) return 0.8;
              if (t1.length === 0 || searchEntry.tokens.length === 0) return 0;
              let matches = 0;
              for (const t of t1) {
                if (searchEntry.set.has(t)) matches++;
              }
              return matches / Math.max(t1.length, searchEntry.tokens.length);
            };

            for (let i = 0; i <= fileLines.length - searchLines.length; i++) {
              let score = 0;
              for (let j = 0; j < searchLines.length; j++) {
                score += computeLineSimilarity(
                  cleanFileLines[i + j],
                  fileTokens[i + j],
                  cleanSearchLines[j],
                  searchTokens[j],
                );
              }
              if (score > bestScore) {
                bestScore = score;
                bestIndex = i;
              }
            }
          }

          const cleanSearch = searchLines.map((l) => l.trim()).join('');
          const cleanFile = fileLines.map((l) => l.trim()).join('');
          const isFuzzyMatch = cleanFile.includes(cleanSearch);

          let errorMsg = `置換対象の SEARCH ブロックのコードが見つかりません。インデントや改行が既存ファイルの内容と完全に一致している必要があります。`;
          if (isFuzzyMatch) {
            errorMsg += `\nヒント: コードの内容は似ていますが、インデントや不可視文字（タブ/スペース）が異なっている可能性があります。`;
          } else if (bestIndex !== -1 && bestScore > 0.2) {
            const candidateSnippet = fileLines.slice(bestIndex, bestIndex + searchLines.length).join('\n');
            errorMsg += `\n\n【ヒント: ファイル内の最も近い該当箇所 (行 ${bestIndex + 1}〜${bestIndex + searchLines.length})】:\n${candidateSnippet}`;
          }
          errorMsg += `\n\n対象のコード:\n${block.search}`;
          // Blocks are matched against the pre-edit file (atomic semantics):
          // a block that searches for text produced by an earlier block in
          // the same diff will never match. Say so instead of leaving the
          // caller to debug a phantom mismatch.
          errorMsg +=
            '\n\nヒント: 複数のブロックは現在のファイル内容に対して照合されます。先行ブロックの置換結果に依存する編集は1つの大きなブロックにまとめるか、別々の呼び出しで適用してください。';

          return {
            status: 400,
            body: {
              error: errorMsg,
              hint:
                bestIndex !== -1 && bestScore > 0.2
                  ? {
                      startLine: bestIndex + 1,
                      endLine: bestIndex + searchLines.length,
                      snippet: fileLines.slice(bestIndex, bestIndex + searchLines.length).join('\n'),
                    }
                  : undefined,
            },
          };
        }

        if (matchCount > 1) {
          const safeLogPath = sanitizeLogText(
            path.relative(session.cwd, resolvedPath) || path.basename(resolvedPath),
          );
          logger.warn(
            `SEARCH block matched ${matchCount} times in ${safeLogPath}; requiring disambiguation`,
            {
              searchLines: searchLines.length,
            },
          );
          return {
            status: 400,
            body: {
              error: `置換対象の SEARCH ブロックのコードがファイル内に複数存在するため、一意に特定できません。前後の行も含めて指定してください：\n${block.search}`,
            },
          };
        }

        // Determine indentation mapping from the first non-empty matched line
        let fileIndent = '';
        let searchIndent = '';
        let foundIndentLine = false;

        for (let j = 0; j < searchLines.length; j++) {
          if (searchLines[j].trim() !== '') {
            fileIndent = fileLines[matchedIndex + j].match(/^\s*/)[0];
            searchIndent = searchLines[j].match(/^\s*/)[0];
            foundIndentLine = true;
            break;
          }
        }

        if (!foundIndentLine) {
          fileIndent = fileLines[matchedIndex].match(/^\s*/)[0];
          searchIndent = searchLines[0].match(/^\s*/)[0];
        }

        // Adjust replacement lines to match the file's indentation level.
        // When searchIndent is empty and fileIndent is non-empty, treat the block
        // as already-indented only if EVERY non-empty replacement line starts
        // with fileIndent; otherwise prepend fileIndent to all non-empty lines
        // so nested lines keep their relative indentation.
        const allNonEmptyHaveFileIndent =
          !searchIndent &&
          fileIndent &&
          replaceLines.every((line) => line.trim() === '' || line.startsWith(fileIndent));
        const adjustedReplaceLines = replaceLines.map((line) => {
          if (line.trim() === '') return '';
          if (searchIndent && line.startsWith(searchIndent)) {
            return fileIndent + line.slice(searchIndent.length);
          }
          if (!searchIndent && fileIndent) {
            return allNonEmptyHaveFileIndent ? line : fileIndent + line;
          }
          return line;
        });

        processedBlocks.push({
          matchedIndex,
          length: searchLines.length,
          lines: adjustedReplaceLines,
          searchBlock: block.search,
        });
      }

      // Sort blocks descending by their starting line index
      processedBlocks.sort((a, b) => b.matchedIndex - a.matchedIndex);

      // Check for overlapping blocks
      for (let i = 0; i < processedBlocks.length - 1; i++) {
        const current = processedBlocks[i];
        const next = processedBlocks[i + 1]; // next is visually ABOVE current in the file
        if (next.matchedIndex + next.length > current.matchedIndex) {
          return {
            status: 400,
            body: {
              error:
                '複数の SEARCH ブロックの対象範囲が重複しています。競合を避けるため別々の箇所を指定するか、1つの大きなブロックにまとめてください。',
            },
          };
        }
      }

      // Apply replacements in a linear pass without spreading pb.lines into splice()
      // to avoid V8 call-stack limits on large diffs. Untouched lines keep
      // their original terminator; inserted lines use the dominant EOL.
      processedBlocks.sort((a, b) => a.matchedIndex - b.matchedIndex);
      const parts = [];
      let cursor = 0;
      for (const pb of processedBlocks) {
        for (let idx = cursor; idx < pb.matchedIndex; idx++) {
          parts.push(fileLines[idx] + lineEndings[idx]);
        }
        for (const repLine of pb.lines) {
          parts.push(repLine + dominantEol);
        }
        cursor = pb.matchedIndex + pb.length;
      }
      for (let idx = cursor; idx < fileLines.length; idx++) {
        parts.push(fileLines[idx] + lineEndings[idx]);
      }

      let newContent = parts.join('');
      const touchedEof = processedBlocks.some((pb) => pb.matchedIndex + pb.length === fileLines.length);
      if (touchedEof && lineEndings[lineEndings.length - 1] === '' && newContent.endsWith(dominantEol)) {
        newContent = newContent.slice(0, -dominantEol.length);
      }

      if (!dryRun) {
        if (requestAbort.signal.aborted || res.writableEnded || res.destroyed) {
          return { status: 499, body: { error: 'Client Closed Request' } };
        }
        await atomicWriteTextFile(realPath, newContent);

        pushBoundedHistory(
          session,
          buildBoundedHistoryEntry({
            type: 'diff',
            path: realPath,
            timestamp: new Date().toISOString(),
          }),
        );
      }

      return {
        status: 200,
        body: {
          ok: true,
          path: realPath,
          // M-5: Only return newContent on dryRun to avoid sending large file contents
          // unnecessarily when the write has already been committed to disk.
          ...(dryRun ? { newContent } : {}),
          message: dryRun
            ? 'プレビューを生成しました。'
            : `${blocks.length}個のブロックの置換に成功しました。`,
        },
      };
    });

    if (!dryRun && responsePayload.status === 200) {
      await saveSessions();
    }

    if (!res.writableEnded && !res.destroyed) {
      const body = { ...responsePayload.body };
      // Keep the diff route on the same error envelope as every other API
      // failure: `code` must be present whenever the request failed.
      if (responsePayload.status >= 400 && typeof body.code !== 'string') {
        body.code = defaultErrorCodeForStatus(responsePayload.status);
      }
      res.status(responsePayload.status).json(body);
    }
  } catch (err) {
    next(err);
  } finally {
    requestAbort.cleanup();
  }
});

/**
 * Delete all sessions and pending commands.
 */
router.delete('/sessions/all', async (req, res, next) => {
  try {
    // Never clear sessions that are actively executing commands — doing so
    // would orphan the spawned child processes and confuse the client.
    let clearedCount = 0;
    let skippedRunning = 0;
    const sessionIds = Array.from(sessions.keys());
    for (const id of sessionIds) {
      await sessionLock.acquire(getSessionLockKey(id), async () => {
        const session = sessions.get(id);
        if (!session) return;
        if (session.status === 'running') {
          skippedRunning++;
        } else {
          sessions.delete(id);
          purgePendingCommandsForSession(id);
          clearedCount++;
        }
      });
    }
    // Clear any orphaned pending commands whose session no longer exists,
    // without disturbing pending commands queued on concurrently created sessions.
    for (const [token, pending] of pendingCommands) {
      if (!sessions.has(pending.sessionId)) {
        pendingCommands.delete(token);
      }
    }
    await saveSessions();
    savePendingCommands();
    logger.info('All sessions cleared', { cleared: clearedCount, skippedRunning });
    res.json({
      ok: true,
      cleared: clearedCount,
      skippedRunning,
      message: 'All idle sessions and pending commands cleared',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Delete a specific session and its pending commands.
 */
router.delete('/sessions/:id', async (req, res, next) => {
  try {
    const session = getSession(req);
    if (!session) return;

    const result = await sessionLock.acquire(getSessionLockKey(session.id), async () => {
      if (sessions.get(session.id) !== session) {
        return { status: 404, body: { error: 'Session not found', code: 'SESSION_NOT_FOUND' } };
      }
      if (session.status === 'running') {
        return {
          status: 409,
          body: { error: 'Cannot delete a running session', code: 'SESSION_RUNNING' },
        };
      }

      const sessionId = session.id;
      sessions.delete(sessionId);

      for (const [token, pending] of pendingCommands) {
        if (pending.sessionId === sessionId) {
          pendingCommands.delete(token);
        }
      }

      logger.info('Session deleted', { sessionId });
      return { status: 200, body: { ok: true, message: `Session ${sessionId} deleted` } };
    });

    if (result.status === 200) {
      await saveSessions();
      savePendingCommands();
    }

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/**
 * Get allowed roots.
 */
router.get('/config', (_req, res) => {
  res.json({
    enableCommandExecution: serverConfig.enableCommandExecution,
    commandTimeoutMs: serverConfig.commandTimeoutMs,
    agentAutoApprove: serverConfig.agentAutoApprove,
    maxLoops: serverConfig.agentMaxLoops,
    maxParseFailures: serverConfig.agentMaxParseFailures,
    maxContextTokens: serverConfig.agentMaxContextTokens,
    maxContextTokensCreditSaving: serverConfig.agentMaxContextTokensCreditSaving,
    allowedRoots: getAllowedRoots(),
  });
});

export async function flushPendingWriters() {
  logger.info('Flushing pending agent sessions and commands writers...');
  const results = await Promise.allSettled([
    sessionWriter.flush ? sessionWriter.flush() : Promise.resolve(),
    pendingWriter.flush ? pendingWriter.flush() : Promise.resolve(),
  ]);
  for (const r of results) {
    if (r.status === 'rejected') {
      logger.error('Failed to flush pending writer', { error: r.reason?.message });
    }
  }
}

/**
 * Force-terminate any rg processes still running for /sessions/:id/search.
 * Used during server shutdown so slow searches cannot outlive the server.
 */
export function killAllSearchProcesses() {
  if (activeSearchProcesses.size === 0) return;
  for (const child of activeSearchProcesses) {
    try {
      killProcessTree(child, true);
    } catch {
      // Best-effort cleanup
    }
  }
  activeSearchProcesses.clear();
}

export async function initAgentState() {
  logger.info('Initializing agent state from persistence...');
  await Promise.all([loadSessions(), loadPendingCommands()]);
}

export { cleanupExpiredSessions, pendingCommands, savePendingCommands };

export default router;
