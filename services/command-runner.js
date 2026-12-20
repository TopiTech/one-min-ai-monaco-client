import { spawn, execFile } from 'child_process';
import fs from 'fs';
import { platform } from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import { PROJECT_ROOT } from '../config/paths.js';
import { serverConfig } from '../config/server.js';
import { getSafeEnv } from '../utils/env-guard.js';
import { getMaxTrackedSecretLength, redactSecrets } from '../utils/sanitize.js';
import logger from '../utils/logger.js';
import { HttpError } from '../utils/errors.js';

const activeProcesses = new Set();

/**
 * Register a spawned child process for lifecycle tracking so that
 * graceful shutdown can terminate it cleanly.
 * @param {import('child_process').ChildProcess} child
 * @returns {() => void} Cleanup function to remove process from tracker
 */
export function trackActiveProcess(child) {
  activeProcesses.add(child);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeProcesses.delete(child);
  };
  child.once('close', cleanup);
  child.once('error', cleanup);
  return cleanup;
}

/**
 * Force terminate all active spawned processes.
 * Used during server shutdown to prevent zombie processes.
 * @returns {Promise<void>}
 */
export function killAllActiveProcesses() {
  if (activeProcesses.size === 0) return Promise.resolve();
  /** @type {Promise<void>[]} */
  const pending = [];
  for (const child of activeProcesses) {
    try {
      const killer = killProcessTree(child, true, { unref: false });
      if (killer) {
        pending.push(
          new Promise((resolve) => {
            killer.once('close', () => resolve());
            killer.once('error', () => resolve());
          }),
        );
      }
    } catch {
      // Best-effort cleanup
    }
  }
  activeProcesses.clear();
  return pending.length > 0 ? Promise.all(pending).then(() => undefined) : Promise.resolve();
}

/**
 * Command execution service with timeout, output collection, and safety checks.
 */

const DEFAULT_TIMEOUT_MS = serverConfig.commandTimeoutMs;

function resolveDefaultCommandTimeoutMs() {
  const configured = Number(serverConfig.commandTimeoutMs);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}
const MAX_COMMAND_LENGTH = 4096;
const MAX_COMMAND_ARGS = 128;

// Dedicated timeout for diagnostic commands that could be used for DoS
// (e.g. "ping -t localhost", "sleep 86400"). Bounded to 5 seconds to
// prevent resource exhaustion while still allowing basic diagnostics.
const DIAGNOSTIC_COMMAND_TIMEOUT_MS = 5_000;
const DIAGNOSTIC_COMMANDS = new Set(['ping', 'sleep']);

const ALLOWED_COMMAND_NAMES = new Set([
  'npm',
  'node',
  'git',
  'jest',
  'tsc',
  'ls',
  'cat',
  'grep',
  'pwd',
  'whoami',
  'python',
  'python3',
  // NOTE: "ping" and "sleep" are included for basic network/timing diagnostics in
  // agent workflows. Both are bounded by COMMAND_TIMEOUT_MS (default 30s) to
  // mitigate denial-of-service via "ping -t" or "sleep 86400". If you do not
  // need these commands, remove them from this list for a tighter security posture.
  'ping',
  'sleep',
  'exit',
]);

// Dangerous patterns that are blocked by default
const DANGEROUS_PATTERNS = [
  /rm\s+-rf\s+\//,
  /rm\s+-rf\s+\*/,
  /rm\s+-rf\s+~/,
  /del\s+\/s\s+\/q/i,
  /format\s+[a-z]:/i,
  /sudo\s+/i,
  /curl\s+.*\|\s*(ba)?sh/i,
  /wget\s+.*\|\s*(ba)?sh/i,
  /\/dev\/(sda|hd[a-z])/,
  /dd\s+if=.*of=\/dev/i,
  /mkfs\./i,
  /:()\s*\{.*\}\s*;/, // Fork bomb
  // PowerShell & Windows dangerous patterns
  /Remove-Item\s+-Recurse/i,
  /Invoke-Expression/i,
  /iex\s+/i,
  /Invoke-WebRequest/i,
  /iwr\s+/i,
  /Start-Process/i,
  /Set-ExecutionPolicy/i,
  /powershell\s+-enc/i,
  /wmic\s+/i,
  // Sensitive file access
  /(?:^|\s)(?:cat|grep|type|Get-Content|gc|more|less|head|tail|string|awk|sed)\s+.*(?:\*\.env|\.env(?:[.\w-]*)?)(?:\s|$)/i,
  /ssh-add\s+-L/i,
  /(?:^|\s)(?:cat|grep|type|Get-Content|gc|more|less|head|tail|string|awk|sed)\s+.*(?:^|[~./\\])\.(?:ssh|aws|kube)(?:[/\\]|$)/i,
  /(?:^|\s)(?:cat|grep|type|Get-Content|gc|more|less|head|tail|string|awk|sed)\s+.*(?:api_keys\.json|bff_session\.token)(?:\s|$)/i,
  /(?:^|\s)(?:cat|grep|type|Get-Content|gc|more|less|head|tail|string|awk|sed)\s+(?:.*[\s/\\])?\.(?:onemin-ai|mimocode|commandcode)(?:[/\\\s]|$)/i,
  /(?:^|\s)(?:cat|grep|type|Get-Content|gc|more|less|head|tail|string|awk|sed)\s+.*\.git[/\\]config(?:\s|$)/i,
  // Network exploration
  /nmap\s+/i,
  /netstat\s+/i,
  /nc\s+-l/i,
  /curl\s+-X\s*POST\s*.*localhost/i,
  // Additional script execution patterns (node -e, python -c, etc.)
  /(?:^|\s)node\s+-{1,2}(e|p|eval|print|require|input-type|experimental|inspect|loader|conditions)(?:[\s=]|$)/i,
  /(?:^|\s)python(?:3)?\s+-(c|m|command|module)\b/i,
  /(?:^|\s)perl\s+-(e|M)\b/i,
  /(?:^|\s)ruby\s+-(e|r)\b/i,
  /(?:^|\s)php\s+-(r|f)\b/i,
  /(?:^|\s)bash\s+-(c|l)\b/i,
  /(?:^|\s)sh\s+-(c|l)\b/i,
  /(?:^|\s)cmd\.exe\s+\/c\b/i,
  /(?:^|\s)powershell(?:\.exe)?\s+-(c|enc|Command|EncodedCommand|File)\b/i,
];

// B-3/B-4: Shell metacharacters that enable injection attacks.
// These must be blocked regardless of the command prefix allowlist.
const SHELL_INJECTION_PATTERN = /[\n\r;|`<>&]|&&|\|\||\$\(|\$\{|%(?:0[aAdD]|\d{2})/;

function normalizeCommandName(commandName) {
  if (!commandName) return '';
  return commandName
    .replace(/\.exe$/i, '')
    .replace(/\.cmd$/i, '')
    .toLowerCase();
}

function parseCommand(command) {
  const trimmed = command.trim();
  if (!trimmed) throw new Error('Command is empty');
  if (trimmed.length > MAX_COMMAND_LENGTH) throw new Error('Command is too long');

  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];

    if (escaped) {
      current += char;
      hasToken = true;
      escaped = false;
      continue;
    }

    // Handle backslash escaping outside quotes (except on Windows where it serves as a path separator)
    if (process.platform !== 'win32' && !quote && char === '\\') {
      escaped = true;
      continue;
    }

    if (quote) {
      // Handle escaped quotes and escaped backslashes inside quoted strings
      // (e.g., "say \"hello\"", "foo\\" so the trailing quote closes properly)
      if (
        char === '\\' &&
        i + 1 < trimmed.length &&
        (trimmed[i + 1] === quote || (quote === '"' && trimmed[i + 1] === '\\'))
      ) {
        escaped = true;
        continue;
      }
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += char;
    hasToken = true;
  }

  if (quote) throw new Error('Command contains unclosed quote');
  if (escaped) throw new Error('Command contains trailing backslash');
  if (hasToken) tokens.push(current);
  if (tokens.length > MAX_COMMAND_ARGS) throw new Error('Command has too many arguments');

  return tokens;
}

function isAllowedCommandName(commandName) {
  const name = normalizeCommandName(commandName);
  if (ALLOWED_COMMAND_NAMES.has(name)) return true;
  if (serverConfig.allowedExtraCommands && serverConfig.allowedExtraCommands.has(name)) return true;
  return false;
}

function isExitCommand(commandName) {
  return normalizeCommandName(commandName) === 'exit';
}

function executeExitCommand(commandParts) {
  const parsed = Number.parseInt(commandParts[1] || '0', 10);
  const exitCode = Number.isNaN(parsed) ? 1 : ((parsed % 256) + 256) % 256;
  return {
    exitCode,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const WIN32_NODE_WRAPPED_COMMANDS = new Set(['npm', 'jest', 'tsc']);

function findNodeCliEntrypoint(commandName, cwd) {
  const candidates = [];
  if (commandName === 'npm') {
    if (process.env.npm_execpath && /\.(?:[cm]?js)$/i.test(process.env.npm_execpath)) {
      candidates.push(process.env.npm_execpath);
    }
    candidates.push(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    for (const entry of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(entry, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    }
  } else {
    const relTarget =
      commandName === 'jest'
        ? path.join('node_modules', 'jest', 'bin', 'jest.js')
        : path.join('node_modules', 'typescript', 'bin', 'tsc');
    let dir = path.resolve(cwd || process.cwd());
    for (let i = 0; i < 8; i++) {
      candidates.push(path.join(dir, relTarget));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    candidates.push(path.join(PROJECT_ROOT, relTarget));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore invalid path entries
    }
  }
  return null;
}

function resolveSpawnInvocation(commandName, commandArgs, cwd) {
  if (platform() === 'win32' && WIN32_NODE_WRAPPED_COMMANDS.has(commandName)) {
    const cliEntry = findNodeCliEntrypoint(commandName, cwd);
    if (cliEntry) {
      return { executable: process.execPath, args: [cliEntry, ...commandArgs] };
    }
  }
  return { executable: commandName, args: commandArgs };
}

function runProcess(commandParts, options = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = resolveDefaultCommandTimeoutMs(),
    onOutput = null,
    maxOutputSize = serverConfig.maxCommandOutputSize,
    signal,
  } = options;
  const commandName = normalizeCommandName(commandParts[0]);

  if (isExitCommand(commandName)) {
    return executeExitCommand(commandParts);
  }

  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'Command aborted',
      timedOut: false,
      aborted: true,
    });
  }

  const { executable, args } = resolveSpawnInvocation(commandName, commandParts.slice(1), cwd);
  const child = spawn(executable, args, {
    cwd,
    env: getSafeEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform() !== 'win32',
  });

  const cleanUp = trackActiveProcess(child);

  return collectProcessOutput(child, { timeoutMs, onOutput, maxOutputSize, signal }).then(
    (res) => {
      cleanUp();
      return res;
    },
    (err) => {
      cleanUp();
      throw err;
    },
  );
}

function createOutputCollector(limit, streamName, onOutput) {
  const decoder = new StringDecoder('utf8');
  const streamDecoder = onOutput ? new StringDecoder('utf8') : null;
  let text = '';
  let bytes = 0;
  let truncated = false;
  let emittedTruncated = false;
  let streamPending = '';

  const safeEmitOutput = (chunk) => {
    if (!onOutput || !chunk) return;
    // A disconnected SSE client can make its response writer throw.
    // Streaming output is best-effort and must not turn that UI event
    // into an unhandled exception in the command process.
    try {
      onOutput(streamName, chunk);
    } catch {
      // Ignore consumer callback failures; continue collecting output.
    }
  };

  const pushChunk = (data) => {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    const chunkBytes = buffer.byteLength;
    const wasTruncated = truncated;
    let streamBuffer = buffer;
    if (bytes < limit) {
      if (bytes + chunkBytes > limit) {
        const allowedLen = limit - bytes;
        streamBuffer = buffer.subarray(0, allowedLen);
        text += decoder.write(streamBuffer) + '\n...[output truncated]';
        bytes = limit;
        truncated = true;
      } else {
        text += decoder.write(buffer);
        bytes += chunkBytes;
      }
    } else if (!truncated) {
      truncated = true;
      streamBuffer = Buffer.alloc(0);
      text += '\n...[output truncated]';
    }
    if (onOutput && streamDecoder) {
      if (!wasTruncated) {
        // Holdback must cover the longest tracked secret in full: clamping it
        // (previously 255) lets a longer secret split across chunks emit its
        // head before the tail arrives to complete the match.
        const overlapLen = Math.max(getMaxTrackedSecretLength() - 1, 0);
        const decodedPart = streamDecoder.write(streamBuffer);
        const combined = streamPending + decodedPart;
        if (truncated) {
          streamPending = '';
          const flushedTail = streamDecoder.end();
          safeEmitOutput(redactSecrets(`${combined}${flushedTail}\n...[output truncated]`));
          emittedTruncated = true;
        } else {
          const redacted = redactSecrets(combined);
          const cut = Math.max(0, redacted.length - overlapLen);
          streamPending = redacted.slice(cut);
          if (cut > 0) {
            safeEmitOutput(redacted.slice(0, cut));
          }
        }
      } else if (!emittedTruncated) {
        emittedTruncated = true;
        safeEmitOutput('\n...[output truncated]');
      }
    }
  };

  const finalize = () => {
    if (!truncated) {
      const tail = decoder.end();
      if (tail) text += tail;
    }
    if (onOutput && streamDecoder && !truncated) {
      const tail = streamDecoder.end();
      const remainder = redactSecrets(`${streamPending}${tail}`);
      streamPending = '';
      safeEmitOutput(remainder);
    } else if (streamPending && !emittedTruncated) {
      const remainder = redactSecrets(streamPending);
      streamPending = '';
      safeEmitOutput(remainder);
    }
    return { text: redactSecrets(text.trim()), truncated };
  };

  return { pushChunk, finalize };
}

/**
 * Collect bounded stdout/stderr output with timeout and tree kill cleanup.
 * @param {import('child_process').ChildProcess} child
 * @param {{ timeoutMs?: number, onOutput?: ((type: string, text: string) => void) | null, maxOutputSize?: number, nullExitCode?: number, rawError?: boolean, signal?: AbortSignal }} [options]
 */
export function collectProcessOutput(child, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onOutput = null,
    maxOutputSize = serverConfig.maxCommandOutputSize,
    nullExitCode = 1,
    rawError = false,
    signal,
  } = options;

  return new Promise((resolve, reject) => {
    const limit =
      typeof maxOutputSize === 'number' && maxOutputSize > 0 ? Math.floor(maxOutputSize) : 10 * 1024 * 1024;
    const stdoutCollector = createOutputCollector(limit, 'stdout', onOutput);
    const stderrCollector = createOutputCollector(limit, 'stderr', onOutput);
    let timedOut = false;
    let aborted = false;
    let killed = false;

    child.stdout?.on('data', stdoutCollector.pushChunk);
    child.stderr?.on('data', stderrCollector.pushChunk);

    let forceKillTimeoutId = null;

    const triggerKill = (isTimeout) => {
      if (killed) return;
      if (isTimeout) timedOut = true;
      killed = true;
      killProcessTree(child, false);

      // Force kill after grace period
      forceKillTimeoutId = setTimeout(() => {
        if (child.exitCode === null) {
          killProcessTree(child, true);
        }
      }, 5000);
      forceKillTimeoutId.unref?.();
    };

    const timeoutId = setTimeout(() => {
      triggerKill(true);
    }, timeoutMs);

    const onAbort = () => {
      if (killed) return;
      aborted = true;
      triggerKill(false);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanupListeners = () => {
      clearTimeout(timeoutId);
      if (forceKillTimeoutId) {
        clearTimeout(forceKillTimeoutId);
      }
      signal?.removeEventListener?.('abort', onAbort);
    };

    child.on('close', (exitCode) => {
      cleanupListeners();

      if (killed && exitCode === null) {
        exitCode = timedOut ? 124 : 1; // 124 = timeout exit code
      }

      const finalOut = stdoutCollector.finalize();
      const finalErr = stderrCollector.finalize();

      resolve({
        exitCode: exitCode ?? nullExitCode,
        stdout: finalOut.text,
        stderr: finalErr.text,
        timedOut,
        aborted,
        stdoutTruncated: finalOut.truncated,
        stderrTruncated: finalErr.truncated,
      });
    });

    child.on('error', (err) => {
      cleanupListeners();
      reject(rawError ? err : new Error(`Failed to execute command: ${err.message}`));
    });
  });
}

/**
 * Strip contents inside single/double quotes using the same escape rules as parseCommand.
 * @param {string} command
 * @returns {string}
 */
function stripQuotedContents(command) {
  let out = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (escaped) {
      if (!quote) out += char;
      escaped = false;
      continue;
    }
    if (process.platform !== 'win32' && !quote && char === '\\') {
      escaped = true;
      out += char;
      continue;
    }
    if (quote) {
      if (
        char === '\\' &&
        i + 1 < command.length &&
        (command[i + 1] === quote || (quote === '"' && command[i + 1] === '\\'))
      ) {
        escaped = true;
        continue;
      }
      if (char === quote) {
        out += quote;
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += quote;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Structural token-based check for dangerous interpreter execution flags
 * regardless of leading options (e.g. `node --no-warnings -e`), bundled short
 * flags (e.g. `node -pe`, `python3 -uc`), or full executable paths.
 *
 * @param {string[]} tokens Parsed command tokens
 * @returns {string | null} Reason string if blocked, null otherwise
 */
function hasDangerousInterpreterInvocation(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const rawExe = tokens[0].split(/[/\\]/).pop() || '';
  const exeBase = normalizeCommandName(rawExe);

  const collectFlagsBeforeScript = (args, scriptExtRe, valueFlagsRe = null) => {
    const flags = [];
    let expectValueForPrevFlag = false;
    for (const arg of args) {
      if (arg === '--') break;
      if (expectValueForPrevFlag) {
        expectValueForPrevFlag = false;
        if (!arg.startsWith('-')) {
          continue;
        }
      }
      if (arg.startsWith('-')) {
        flags.push(arg);
        if (!arg.includes('=')) {
          if (valueFlagsRe && valueFlagsRe.test(arg)) {
            expectValueForPrevFlag = true;
          } else if (/^--[a-z0-9-]+$/i.test(arg) && !arg.startsWith('--no-')) {
            // Long flags like `--title x.js` or `--max-old-space-size 4096` can take a separate value token
            expectValueForPrevFlag = true;
          }
        }
        continue;
      }
      if (scriptExtRe && scriptExtRe.test(arg)) break;
    }
    return flags;
  };

  if (exeBase === 'node') {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.(?:[cm]?js|ts)$/i, /^-[Cr]$/)) {
      const head = flag.split('=')[0];
      if (
        /^--(?:eval|print|require|import|input-type|experimental.*|inspect.*|loader|conditions|env-file.*)$/.test(
          head.toLowerCase(),
        ) ||
        /^-[^C\W_\d]*[epr]/.test(head)
      ) {
        return `node execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (/^python(?:\d+(?:\.\d+)*)?$/.test(exeBase)) {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.(?:py|pyw)$/i, /^-[XWQ]$/)) {
      const head = flag.split('=')[0];
      const lowerHead = head.toLowerCase();
      if (lowerHead === '--command' || lowerHead === '--module' || /^-[^XWQ\W_\d]*[cm]/.test(head)) {
        return `python execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (exeBase === 'perl') {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.(?:pl|pm)$/i, /^-[If]$/)) {
      const head = flag.split('=')[0];
      if (head.toLowerCase() === '--eval' || /^-[^IfFxi\W_\d]*[eEM]/.test(head)) {
        return `perl execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (exeBase === 'ruby') {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.rb$/i, /^-[IC]$/)) {
      const head = flag.split('=')[0];
      if (
        head.toLowerCase() === '--eval' ||
        head.toLowerCase() === '--require' ||
        /^-[^ICEFiKT\W_\d]*[er]/.test(head)
      ) {
        return `ruby execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (exeBase === 'php') {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.php$/i, /^-[cdz]$/)) {
      const head = flag.split('=')[0];
      if (head.toLowerCase() === '--run' || /^-[^cdz\W_\d]*(?:[rf]|[BRFE])/.test(head)) {
        return `php execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (exeBase === 'bash' || exeBase === 'sh' || exeBase === 'dash' || exeBase === 'zsh') {
    for (const flag of collectFlagsBeforeScript(tokens.slice(1), /\.(?:sh|bash|zsh)$/i)) {
      const head = flag.toLowerCase().split('=')[0];
      if (head === '--command' || /^-[^o\W_\d]*[cl]/.test(head)) {
        return `shell execution flag: ${flag}`;
      }
    }
    return null;
  }

  if (exeBase === 'git') {
    const args = tokens.slice(1);
    let expectGlobalValue = false;
    let subcommand = null;
    let subcommandArg = null;
    for (const arg of args) {
      if (arg === '--') break;
      if (expectGlobalValue) {
        expectGlobalValue = false;
        continue;
      }
      if (arg.startsWith('-')) {
        const head = arg.split('=')[0];
        const lowerHead = head.toLowerCase();
        if (
          head === '-c' ||
          /^-c.+/.test(head) ||
          head === '-x' ||
          /^-x.+/.test(head) ||
          (subcommand === 'rebase' && /^-[^-]*x/.test(head)) ||
          (subcommand === 'clone' && /^-[^-]*u/.test(head)) ||
          /^--(?:config|config-env|upload-pack|receive-pack|exec-path|exec|extcmd|tool)$/i.test(head)
        ) {
          return `git config/exec flag: ${arg}`;
        }
        // `git grep -O<cmd>` / `--open-files-in-pager[=<cmd>]` runs <cmd> as the
        // pager — an interpreter-exec bypass of the same class as `node -e`.
        // Bundled short form (`-Oecho`) and separate-arg form (`-O echo`) both
        // execute, so block the flag itself however it is spelled. `--paginate`
        // (and global `-p` before the subcommand) likewise forces execution of
        // the configured pager; `git log -p` *after* the subcommand means
        // "show patch" and stays allowed.
        if (
          lowerHead === '--open-files-in-pager' ||
          arg === '-O' ||
          /^-[^-]*O.+/.test(arg) ||
          lowerHead === '--paginate' ||
          (!subcommand && /^-[^-]*p/.test(head))
        ) {
          return `git pager flag: ${arg}`;
        }
        // `git log|diff|show --output=<path>` and `archive|format-patch -o <path>`
        // turn allowlisted inspection commands into arbitrary file create/truncate
        // sinks outside the fs-guard write path.
        if (
          lowerHead === '--output' ||
          ((subcommand === 'archive' || subcommand === 'format-patch') &&
            (head === '-o' || /^-o.+/.test(head) || /^-[^-]*o/.test(head)))
        ) {
          return `git output file flag: ${arg}`;
        }
        if (
          !arg.includes('=') &&
          /^-(?:C|git-dir|work-tree|namespace|super-prefix)$/i.test(head.replace(/^--/, '-'))
        ) {
          expectGlobalValue = true;
        }
        continue;
      }
      if (!subcommand) {
        subcommand = arg.toLowerCase();
        if (
          subcommand === 'config' ||
          subcommand === 'filter-branch' ||
          subcommand === 'difftool' ||
          subcommand === 'mergetool'
        ) {
          return `git ${subcommand} subcommand`;
        }
      } else if (!subcommandArg) {
        subcommandArg = arg.toLowerCase();
        if (
          (subcommand === 'submodule' && subcommandArg === 'foreach') ||
          (subcommand === 'bisect' && subcommandArg === 'run')
        ) {
          return `git ${subcommand} ${subcommandArg} subcommand`;
        }
      }
    }
    return null;
  }

  if (exeBase === 'npm') {
    const args = tokens.slice(1);
    const blockedNpmSubcommands = new Set([
      'exec',
      'x',
      'config',
      'c',
      'set',
      'init',
      'create',
      'explore',
      'pkg',
    ]);
    const isUnsafeNpmPrefix = (value) => {
      const v = String(value || '').trim();
      if (!v) return true;
      if (/^(?:[a-zA-Z]:|[/\\~])/.test(v)) return true;
      return v.split(/[/\\]+/).includes('..');
    };
    const valueTakingNpmFlags = new Set([
      '--prefix',
      '-c',
      '--loglevel',
      '--cache',
      '--registry',
      '--workspace',
      '-w',
      '--tag',
      '--userconfig',
      '--globalconfig',
      '--cafile',
      '--otp',
      '--scope',
      '--cpu',
      '--os',
      '--libc',
      '--fetch-retries',
      '--fetch-timeout',
      '--maxsockets',
      '--proxy',
      '--https-proxy',
      '--noproxy',
    ]);
    let subcommand = null;
    let skipNextValue = false;
    let checkNextPrefix = false;
    for (const arg of args) {
      if (skipNextValue) {
        if (checkNextPrefix && isUnsafeNpmPrefix(arg)) {
          return `npm unsafe prefix flag: --prefix ${arg}`;
        }
        checkNextPrefix = false;
        skipNextValue = false;
        continue;
      }
      if (arg === '--') break;
      if (arg.startsWith('-')) {
        const eqIdx = arg.indexOf('=');
        const head = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
        if (
          head === '--script-shell' ||
          head === '--shell' ||
          head === '--userconfig' ||
          head === '--globalconfig'
        ) {
          return `npm shell override flag: ${arg}`;
        }
        if (head === '--prefix') {
          if (eqIdx !== -1) {
            if (isUnsafeNpmPrefix(arg.slice(eqIdx + 1))) {
              return `npm unsafe prefix flag: ${arg}`;
            }
          } else {
            skipNextValue = true;
            checkNextPrefix = true;
          }
          continue;
        }
        if (eqIdx === -1 && valueTakingNpmFlags.has(head)) {
          skipNextValue = true;
        }
        continue;
      }
      if (!subcommand) {
        subcommand = arg.toLowerCase();
        if (blockedNpmSubcommands.has(subcommand)) {
          return `npm subcommand: ${subcommand}`;
        }
      }
    }
    return null;
  }

  if (exeBase === 'cmd') {
    for (const arg of tokens.slice(1)) {
      if (/^\/[ck](?:$|[:=])/i.test(arg)) {
        return `cmd execution switch: ${arg}`;
      }
    }
    return null;
  }

  if (exeBase === 'powershell' || exeBase === 'pwsh') {
    for (const arg of tokens.slice(1)) {
      const head = arg.toLowerCase().split('=')[0];
      if (/^-(?:c(?:ommand)?|e(?:nc(?:odedcommand)?)?|f(?:ile)?)$/i.test(head)) {
        return `powershell execution flag: ${arg}`;
      }
    }
    return null;
  }

  return null;
}

/**
 * Check if a command contains dangerous patterns.
 * @param {string} command The command to check.
 * @returns {{ safe: boolean, reason?: string }}
 */
export function checkCommandSafety(command) {
  if (!command || typeof command !== 'string') {
    return { safe: false, reason: 'Command is empty or invalid' };
  }

  const trimmed = command.trim();
  if (!trimmed) {
    return { safe: false, reason: 'Command is empty' };
  }
  if (trimmed.length > MAX_COMMAND_LENGTH) {
    return { safe: false, reason: 'Command is too long' };
  }
  // A NUL byte makes spawn() throw synchronously (ERR_INVALID_ARG_VALUE)
  // instead of producing a child 'error' event; block it here so every
  // caller gets a clean rejection rather than an unhandled 500.
  if (trimmed.includes('\0')) {
    return { safe: false, reason: 'Command contains a null byte' };
  }

  let tokens;
  try {
    tokens = parseCommand(trimmed);
  } catch (err) {
    return { safe: false, reason: err.message };
  }

  // B-3: Block shell metacharacters before allowlist check.
  // Developers do not need ; | && || ` $() > < in legitimate build/lint commands.
  // To avoid false positives on valid arguments (e.g. git commit -m "fix & update"),
  // we strip the contents inside quotes using the same escape rules as parseCommand.
  const unquoted = stripQuotedContents(trimmed);
  if (SHELL_INJECTION_PATTERN.test(unquoted)) {
    return { safe: false, reason: 'Command contains shell metacharacters that could enable injection' };
  }

  const commandName = normalizeCommandName(tokens[0]);
  if (!isAllowedCommandName(commandName)) {
    return { safe: false, reason: 'Command not in allowlist' };
  }

  const dangerousInterpreter = hasDangerousInterpreterInvocation(tokens);
  if (dangerousInterpreter) {
    return {
      safe: false,
      reason: `Command contains blocked ${dangerousInterpreter}`,
    };
  }

  // Sensitive-path reads must not depend on the leading word: the cat-family
  // regexes in DANGEROUS_PATTERNS miss `git show HEAD:.env`, `git cat-file`,
  // `git log -p -- .env`, `ls .ssh`, etc. Scan every non-flag argument token
  // of every allowlisted command for a sensitive path component (including
  // `rev:path` forms) and block the whole command. Flag tokens (starting
  // with '-') are skipped so values like `--grep=.env` in a commit-message
  // search are not mistaken for paths.
  const SENSITIVE_PATH_TOKEN =
    /(?:^|[/\\:*])(?:\.env(?:[.\w-]*)?|\.ssh|\.aws|\.kube|\.onemin-ai|\.mimocode|\.commandcode)(?:[/\\]|$)|(?:^|[/\\:])\.git[/\\](?:config$|hooks(?:[/\\]|$))|(?:^|[/\\:])(?:api_keys\.json|bff_session\.token|credentials\.json|secrets\.json|id_rsa(?:\.pub)?|\.npmrc)$|(?:^|[/\\])[^/\\]+\.(?:pem|key)$/i;
  const NON_PATH_VALUE_FLAGS = new Map([
    ['git', new Set(['--grep', '--grep-reflog', '--author', '--committer'])],
    ['jest', new Set(['--testnamepattern'])],
    ['npm', new Set(['--testnamepattern'])],
  ]);
  const exeBase = normalizeCommandName(tokens[0].split(/[/\\]/).pop() || '');

  const extractSensitivePathCandidates = (token) => {
    if (!token || token === '-' || token === '--') return [];
    if (!token.startsWith('-')) return [token];

    const candidates = [];
    const pushCandidate = (value) => {
      if (!value) return;
      candidates.push(value);
      const eqIdx = value.indexOf('=');
      if (eqIdx > 0) {
        const left = value.slice(0, eqIdx);
        const right = value.slice(eqIdx + 1);
        if (left) candidates.push(left);
        if (right) candidates.push(right);
      }
    };

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1) return [];
      const flagHead = token.slice(0, eqIdx).toLowerCase();
      if (NON_PATH_VALUE_FLAGS.get(exeBase)?.has(flagHead)) return [];
      pushCandidate(token.slice(eqIdx + 1));
      return candidates;
    }

    const afterFirst = token.slice(2);
    pushCandidate(afterFirst.startsWith('=') ? afterFirst.slice(1) : afterFirst);
    const afterBundled = token.replace(/^-[a-zA-Z]+/, '');
    if (afterBundled && afterBundled !== afterFirst) {
      pushCandidate(afterBundled.startsWith('=') ? afterBundled.slice(1) : afterBundled);
    }
    return candidates;
  };

  for (const token of tokens.slice(1)) {
    const candidates = extractSensitivePathCandidates(token);
    if (candidates.some((candidate) => SENSITIVE_PATH_TOKEN.test(candidate))) {
      return { safe: false, reason: 'Command references a sensitive file path' };
    }
  }

  // B-4: Normalize command to catch obfuscation (quote removal + slash normalization)
  const normalized = trimmed.replace(/["'`]/g, '').replace(/\\/g, '/');

  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(trimmed) || pattern.test(normalized)) {
      return {
        safe: false,
        reason: `Command matches dangerous pattern: ${pattern.toString()}`,
      };
    }
  }

  return { safe: true };
}

/**
 * Execute a command with timeout and output collection.
 * @param {string} command The command to execute.
 * @param {object} [options] Execution options.
 * @param {string} [options.cwd] Working directory.
 * @param {number} [options.timeoutMs] Timeout in milliseconds.
 * @param {function} [options.onOutput] Callback for streaming output.
 * @param {number} [options.maxOutputSize] Maximum output buffer size in bytes.
 * @param {AbortSignal} [options.signal] Optional AbortSignal to cancel execution.
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, timedOut: boolean, aborted?: boolean, stdoutTruncated?: boolean, stderrTruncated?: boolean }>}
 */
export async function executeCommand(command, options = {}) {
  const effectiveDefaultTimeout = resolveDefaultCommandTimeoutMs();
  const {
    cwd = process.cwd(),
    timeoutMs = effectiveDefaultTimeout,
    onOutput = null,
    maxOutputSize = serverConfig.maxCommandOutputSize,
    signal,
  } = options;

  // Safety check
  const safety = checkCommandSafety(command);
  if (!safety.safe) {
    throw new HttpError(400, `Command blocked: ${safety.reason}`, 'COMMAND_BLOCKED');
  }

  let tokens;
  try {
    tokens = parseCommand(command);
  } catch (err) {
    throw new HttpError(400, `Command blocked: ${err.message}`, 'COMMAND_BLOCKED');
  }

  // Clamp timeout between 1 second and configured max
  // Use dedicated timeout for diagnostic commands (ping, sleep) to prevent DoS
  const commandName = normalizeCommandName(tokens[0]);
  const isDiagnostic = DIAGNOSTIC_COMMANDS.has(commandName);
  const maxTimeout = isDiagnostic
    ? Math.min(DIAGNOSTIC_COMMAND_TIMEOUT_MS, effectiveDefaultTimeout)
    : effectiveDefaultTimeout;
  const rawTimeout = timeoutMs ?? effectiveDefaultTimeout;
  const clampedTimeout = Math.max(1000, Math.min(Number(rawTimeout) || effectiveDefaultTimeout, maxTimeout));

  return runProcess(tokens, {
    cwd,
    timeoutMs: clampedTimeout,
    onOutput,
    maxOutputSize,
    signal,
  });
}

/**
 * Kill a running process tree.
 * @param {import('child_process').ChildProcess} childProcess The process to kill.
 * @param {boolean} force Whether to force kill (SIGKILL).
 * @param {{ unref?: boolean }} [options]
 * @returns {import('child_process').ChildProcess | undefined}
 */
export function killProcessTree(childProcess, force = false, { unref = true } = {}) {
  if (!childProcess || childProcess.exitCode !== null) return undefined;
  const pid = childProcess.pid;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform() === 'win32') {
      // SEC-KILL-1: Handle taskkill errors to detect zombie processes.
      // The /T flag terminates the process tree, /F forces termination.
      // Fall back to direct childProcess.kill() if taskkill is blocked or errors
      // (for example inside restricted sandboxes) so processes do not linger.
      // Windows console processes have no graceful termination signal:
      // `taskkill` without `/F` refuses ("can only be terminated forcefully")
      // and `child.kill('SIGTERM')` is a no-op for them, so timeout cleanup
      // would hang until the child's own exit. `/F` is therefore always
      // required here; the caller's SIGTERM→SIGKILL grace escalation only
      // applies to the POSIX branch below.
      const tkArgs = ['/PID', String(pid), '/T', '/F'];
      const tkProc = execFile(
        'taskkill',
        tkArgs,
        { windowsHide: true, timeout: 1500, killSignal: 'SIGKILL' },
        (err) => {
          if (!err) return;
          // Check if the process already exited (not an error during cleanup/shutdown).
          // On Windows, taskkill returns exit code 128 or 1 when process was not found,
          // and message contains "not found" or similar. Node's exec returns numeric code or errno string.
          const msg = err.message || '';
          const isNotFound =
            err.code === 'ESRCH' ||
            err.code === 128 ||
            (err.code === 1 && /not found/i.test(msg)) ||
            /not found/i.test(msg);
          if (!isNotFound) {
            logger.warn(`Failed to kill process tree (PID ${pid}): ${msg}`);
            try {
              if (typeof childProcess.kill === 'function' && childProcess.exitCode === null) {
                childProcess.kill(force ? 'SIGKILL' : 'SIGTERM');
              }
            } catch {
              // Ignore secondary kill failures
            }
          }
        },
      );
      if (unref) {
        tkProc.unref?.();
      }
      return tkProc;
    } else {
      const signal = force ? 'SIGKILL' : 'SIGTERM';
      try {
        process.kill(-pid, signal);
      } catch (pgErr) {
        if (
          pgErr?.code === 'ESRCH' &&
          childProcess.exitCode === null &&
          typeof childProcess.kill === 'function'
        ) {
          childProcess.kill(signal);
        } else {
          throw pgErr;
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ESRCH') {
      logger.warn(`Failed to kill process tree: ${err.message || err}`);
    }
  }
}

export function killProcess(childProcess, force = false) {
  killProcessTree(childProcess, force);
}

export { DEFAULT_TIMEOUT_MS };
