import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { BadRequestError, ForbiddenError, NotFoundError } from './errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// B-3: Replace the brittle prefix list with explicit glob patterns. The
// previous implementation matched `.env` as a prefix and so protected any
// file starting with that string (e.g. `.envproduction`), but missed other
// secrets files like `.npmrc` and `secrets.json`. Glob patterns let us
// express both "exact match" and "any file/folder below this directory"
// uniformly.
const PROTECTED_PATH_GLOBS = [
  '.env',
  '.env.*',
  '.git',
  '.git/**',
  '.venv',
  '.venv/**',
  'node_modules',
  'node_modules/**',
  '.mimocode',
  '.mimocode/**',
  '.onemin-ai',
  '.onemin-ai/**',
  '.commandcode',
  '.commandcode/**',
  'package.json',
  'package-lock.json',
  '.gitignore',
  '.env.example',
  '*.pem',
  '*.key',
  'id_rsa',
  'id_rsa.pub',
  '.npmrc',
  'secrets.json',
  'credentials.json',
];

const WRITE_PROTECTED_PATH_GLOBS = [
  ...PROTECTED_PATH_GLOBS,
  'server.js',
  'scripts/**',
  'utils/**',
  'routes/**',
  'config/**',
  'public/**',
  'tests/**',
  'docs/**',
  'middlewares/**',
  'services/**',
  'providers/**',
  'android/**',
  'mobile/**',
  '.github/**',
  '.agent/**',
  '.freebuff/**',
  '.vscode/**',
  'eslint.config.js',
  'tsconfig.json',
  'capacitor.config.json',
  '.prettierrc',
  '.prettierignore',
  'README.md',
  'README.*.md',
  'ARCHITECTURE.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'LICENSE',
];

/**
 * Convert a simple glob (`*`, `**`, `?`) to a RegExp anchored at the start
 * and end. The `**` segment matches any number of path segments including
 * `/`, while `*` matches any path segment WITHOUT `/`.
 *
 * @param {string} glob  glob pattern using `*`, `**`, and `?`
 * @returns {RegExp}
 */
function globToRegExp(glob) {
  if (typeof glob !== 'string' || glob.length === 0) {
    return /^$/;
  }

  // Guard against extremely long patterns to prevent ReDoS on compilation
  if (glob.length > 256) {
    throw new Error('Glob pattern is too long');
  }

  // Normalize excessive stars (e.g. *** -> **)
  const normalizedGlob = glob.replace(/\*{3,}/g, '**');

  // B-3/B-4 Fix: If it ends with '/**' (e.g. scripts/**), we want to match
  // the parent directory itself ('scripts') as well. Strip the suffix, compile
  // the base path, and then add an optional trailing segment match.
  const isDirGlob = normalizedGlob.endsWith('/**');
  const baseGlob = isDirGlob ? normalizedGlob.slice(0, -3) : normalizedGlob;

  let regex = '';
  for (let i = 0; i < baseGlob.length; i++) {
    const c = baseGlob[i];
    if (c === '*') {
      if (baseGlob[i + 1] === '*') {
        // When `**/` appears at the start or right after a `/`, it represents
        // zero or more directory segments (`(?:.*/)?`), rather than `.*` which
        // would falsely match prefixes within a single filename (e.g. `**/foo` matching `barfoo`).
        if (baseGlob[i + 2] === '/' && (i === 0 || baseGlob[i - 1] === '/')) {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i++; // skip the second *
        }
      } else {
        regex += '[^/]*';
      }
    } else if (c === '?') {
      regex += '[^/]';
    } else if (/[.+^$(){}|[\]\\]/.test(c)) {
      regex += '\\' + c;
    } else {
      regex += c;
    }
  }

  if (isDirGlob) {
    return new RegExp('^' + regex + '(?:\\/.*)?$', 'i');
  }
  return new RegExp('^' + regex + '$', 'i');
}

function normalizeRootKey(targetPath) {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'win32' || /^[a-zA-Z]:(?:[\\/]|$)/.test(resolved)) {
    return resolved.toLowerCase();
  }
  return resolved;
}

function isSameRootPath(a, b) {
  if (!a || !b) return false;
  return normalizeRootKey(a) === normalizeRootKey(b);
}

function uniquePaths(paths) {
  const seen = new Set();
  const result = [];
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    if (!resolved) continue;
    const key = normalizeRootKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function getDefaultAllowedRoots() {
  return uniquePaths([PROJECT_ROOT]);
}

/**
 * Returns the list of allowed root directories.
 * If ALLOWED_ROOTS env var is set, it is split by comma and resolved.
 * Otherwise, PROJECT_ROOT is allowed.
 */
let _cachedAllowedRoots = null;
let _cachedAllowedRootsRaw = null;
let _cachedRealAllowedRoots = null;
let _cachedRealAllowedRootsRaw = null;

function realpathNativeSync(targetPath) {
  if (typeof fs.realpathSync?.native === 'function') {
    return fs.realpathSync.native(targetPath);
  }
  return fs.realpathSync(targetPath);
}

function resolveRootsRealpaths(roots) {
  return roots.map((root) => {
    try {
      return realpathNativeSync(root);
    } catch {
      // The root itself may be missing (e.g. a deleted workspace). Resolve the
      // deepest existing ancestor and rebuild the path from it so Windows
      // short/long names (RUNNER~1 vs runneradmin) still line up with paths
      // that were canonicalised earlier.
      try {
        return resolvePathWithAncestors(root).realPath;
      } catch {
        return root;
      }
    }
  });
}

export function getAllowedRoots() {
  const raw = (process.env.ALLOWED_ROOTS || '').trim();
  // Return cache only if the env var has not changed since last call.
  if (_cachedAllowedRoots && _cachedAllowedRootsRaw === raw && process.env.NODE_ENV !== 'test') {
    return [..._cachedAllowedRoots];
  }
  if (!raw) {
    _cachedAllowedRoots = getDefaultAllowedRoots();
    _cachedAllowedRootsRaw = raw;
    _cachedRealAllowedRoots = null;
    _cachedRealAllowedRootsRaw = null;
    return [..._cachedAllowedRoots];
  }
  const parsedRoots = raw
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
    .map((r) => {
      const resolved = path.resolve(r);
      return isSameRootPath(resolved, PROJECT_ROOT) ? PROJECT_ROOT : resolved;
    });
  const roots = uniquePaths(parsedRoots);
  if (!roots.some((r) => isSameRootPath(r, PROJECT_ROOT))) {
    roots.unshift(PROJECT_ROOT);
  }
  _cachedAllowedRoots = roots;
  _cachedAllowedRootsRaw = raw;
  _cachedRealAllowedRoots = null;
  _cachedRealAllowedRootsRaw = null;
  return [...roots];
}

/**
 * Clears the allowed roots cache. Useful for tests that mutate ALLOWED_ROOTS.
 */
export function clearAllowedRootsCache() {
  _cachedAllowedRoots = null;
  _cachedAllowedRootsRaw = null;
  _cachedRealAllowedRoots = null;
  _cachedRealAllowedRootsRaw = null;
}

/**
 * Validates that the provided path is within one of the allowed roots.
 * @param {string} targetPath The path to validate.
 * @returns {string} The resolved absolute path if valid.
 * @throws {Error} If the path is outside all allowed roots.
 */
// Windows reserved device names that must not be used as file/directory
// components.  Accessing e.g. "CON", "NUL", "AUX" on Windows can redirect
// to system devices (stdin/stdout/etc.) or cause unpredictable behaviour.
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

function hasWindowsReservedName(targetPath) {
  if (process.platform !== 'win32') return false;
  const parts = targetPath.split(/[\\/]/);
  for (const part of parts) {
    // Strip all extensions and trailing spaces (e.g. "CON.tar.gz" or "CON .txt" → "CON")
    const base = part.split('.')[0].trimEnd().toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(base)) return true;
  }
  return false;
}

function hasWindowsTrailingDotOrSpace(targetPath) {
  if (process.platform !== 'win32') return false;
  const parts = targetPath.split(/[\\/]/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') continue;
    if (/[.\s]$/.test(part)) return true;
  }
  return false;
}

const WINDOWS_SHORT_NAME_PATTERN = /^[^\\/]{1,6}~\d+(?:\.[^\\/]{1,3})?$/i;

function isUncOrDevicePath(targetPath) {
  return /^(?:\\\\|\/\/)/.test(targetPath);
}

function hasWindowsShortNameInRelativeSegments(resolvedPath, matchedRoot) {
  if (process.platform !== 'win32' || !matchedRoot) return false;
  const rel = path.relative(matchedRoot, resolvedPath);
  if (!rel || rel === '.') return false;
  return rel.split(/[\\/]/).some((part) => WINDOWS_SHORT_NAME_PATTERN.test(part));
}

/**
 * Checks whether candidatePath is equal to or inside basePath.
 * Accurately handles filesystem and drive roots (e.g. C:\ or /) where
 * basePath already ends in a directory separator.
 *
 * @param {string} candidatePath
 * @param {string} basePath
 * @returns {boolean}
 */
export function isSubPath(candidatePath, basePath) {
  if (!candidatePath || !basePath) return false;
  if (typeof candidatePath !== 'string' || typeof basePath !== 'string') return false;

  // Determine whether paths should follow Windows semantics (case-insensitive, drive letter roots)
  const isWindows =
    process.platform === 'win32' ||
    /^[a-zA-Z]:([/\\]|$)/.test(candidatePath) ||
    /^[a-zA-Z]:([/\\]|$)/.test(basePath);

  let normCandidate = candidatePath.replace(/\\/g, '/');
  let normBase = basePath.replace(/\\/g, '/');

  if (isWindows) {
    normCandidate = normCandidate.toLowerCase();
    normBase = normBase.toLowerCase();
  }

  const isRoot = (p) => p === '/' || (isWindows && /^[a-z]:\/$/i.test(p));

  // If basePath or candidatePath is a drive letter without slash (e.g. "C:"), treat root as "c:/"
  if (isWindows && /^[a-z]:$/i.test(normBase)) {
    normBase += '/';
  }
  if (isWindows && /^[a-z]:$/i.test(normCandidate)) {
    normCandidate += '/';
  }

  // Strip trailing slash unless it's a root
  if (!isRoot(normCandidate) && normCandidate.endsWith('/')) {
    normCandidate = normCandidate.slice(0, -1);
  }
  if (!isRoot(normBase) && normBase.endsWith('/')) {
    normBase = normBase.slice(0, -1);
  }

  if (normCandidate === normBase) return true;
  const prefix = isRoot(normBase) ? normBase : normBase + '/';
  return normCandidate.startsWith(prefix);
}

export function validatePath(targetPath, { resolveSymlinks = true } = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new BadRequestError('Path is required');
  }

  // Prevent null byte injection and other common attack patterns
  if (targetPath.includes('\0')) {
    throw new ForbiddenError('Access denied: Invalid path (null byte detected)');
  }

  // Block Alternate Data Streams (ADS) and unauthorized colons.
  // On Windows, colons are permitted only as part of a drive specifier at the start (e.g. C:\).
  // Any colon elsewhere is an alternate data stream or invalid path character.
  const pathWithoutDrive = targetPath.replace(/^[a-zA-Z]:[\\/]/, '');
  if (pathWithoutDrive.includes(':')) {
    throw new ForbiddenError('Access denied: Path contains an alternate data stream or illegal colon');
  }

  // Block Windows reserved device names (CON, NUL, AUX, etc.) to prevent
  // redirection to system devices or OS-level errors.
  if (hasWindowsReservedName(targetPath)) {
    throw new ForbiddenError('Access denied: Path contains a Windows reserved device name');
  }

  // On Windows, Win32/NTFS silently strips trailing dots and spaces from filenames
  // (e.g. ".npmrc." or "credentials.json "), which could otherwise bypass protected
  // file pattern checks when creating new files.
  if (hasWindowsTrailingDotOrSpace(targetPath)) {
    throw new ForbiddenError('Access denied: Path segment cannot end with a dot or space on Windows');
  }

  const isAbsolute = path.isAbsolute(targetPath);
  const resolvedPath = isAbsolute ? path.resolve(targetPath) : path.resolve(PROJECT_ROOT, targetPath);

  const allowedRoots = getAllowedRoots();
  const realAllowedRoots = getRealAllowedRoots();
  const matchedRawRoot = allowedRoots.find((root) => isSubPath(resolvedPath, root));
  const matchedRealRoot = matchedRawRoot
    ? undefined
    : realAllowedRoots.find((root) => isSubPath(resolvedPath, root));
  const matchedRoot = matchedRawRoot || matchedRealRoot;

  // Block Windows UNC/device paths BEFORE touching the filesystem (realpathSync
  // on \\attacker\share triggers outbound SMB/NTLM auth and blocks the event loop)
  // unless an allowed root explicitly uses a matching UNC prefix.
  if (
    (isUncOrDevicePath(targetPath) || isUncOrDevicePath(resolvedPath)) &&
    !(matchedRoot && isUncOrDevicePath(matchedRoot))
  ) {
    throw new ForbiddenError('Access denied: UNC or device paths are not permitted');
  }

  // SEC-VAL-1: Verify lexical containment against allowed roots (or their realpaths)
  // BEFORE invoking realpathSync on untrusted filesystem paths.
  if (!matchedRoot) {
    throw new ForbiddenError('Access denied: Path is outside the allowed directories');
  }

  // Reject NTFS 8.3 short-name aliases (e.g. ENV~1, PACKAG~2.JSO, ONEMIN~1)
  // in path segments below the matched allowed root so callers cannot bypass
  // protected-file globs even with { resolveSymlinks: false }.
  if (hasWindowsShortNameInRelativeSegments(resolvedPath, matchedRoot)) {
    throw new ForbiddenError('Access denied: Windows 8.3 short filenames are not permitted');
  }

  if (!resolveSymlinks) {
    return resolvedPath;
  }

  const { realPath } = resolvePathWithAncestors(resolvedPath);
  assertPathWithinRealRoots(realPath);
  return realPath;
}

function getRealAllowedRoots() {
  const raw = (process.env.ALLOWED_ROOTS || '').trim();
  if (_cachedRealAllowedRoots && _cachedRealAllowedRootsRaw === raw && process.env.NODE_ENV !== 'test') {
    return _cachedRealAllowedRoots;
  }
  const realRoots = resolveRootsRealpaths(getAllowedRoots());
  if (process.env.NODE_ENV !== 'test') {
    _cachedRealAllowedRoots = realRoots;
    _cachedRealAllowedRootsRaw = raw;
  }
  return realRoots;
}

function resolvePathWithAncestors(resolvedPath) {
  try {
    return { realPath: realpathNativeSync(resolvedPath), needsRevalidation: false };
  } catch {
    // Path does not exist (or is a dangling symlink). Walk up to find the
    // deepest existing ancestor, rejecting any dangling symbolic links
    // encountered along the way so they cannot bypass realpath containment.
    let current = resolvedPath;
    let existingAncestor = null;
    while (current !== path.dirname(current)) {
      try {
        existingAncestor = realpathNativeSync(current);
        break;
      } catch {
        try {
          const stat = fs.lstatSync(current);
          if (stat.isSymbolicLink()) {
            throw new ForbiddenError(
              'Access denied: Path traverses a symbolic link with an unresolved target',
            );
          }
        } catch (lstatErr) {
          if (lstatErr instanceof ForbiddenError) throw lstatErr;
        }
        current = path.dirname(current);
      }
    }
    const realPath = existingAncestor
      ? path.join(existingAncestor, resolvedPath.substring(current.length))
      : resolvedPath;
    return { realPath, needsRevalidation: true };
  }
}

function assertPathWithinRealRoots(targetPath) {
  const realRoots = getRealAllowedRoots();
  const isAllowed = realRoots.some((root) => isSubPath(targetPath, root));
  if (!isAllowed) {
    throw new ForbiddenError('Access denied: Path is outside the allowed directories');
  }
}

function normalizePathForMatching(targetPath) {
  return targetPath.replace(/\\/g, '/').toLowerCase();
}

// B-3: Compile glob patterns to RegExp once at module load so the matcher
// is O(patterns * segments) instead of recompiling on every file check.
const PROTECTED_PATTERNS = PROTECTED_PATH_GLOBS.map(globToRegExp);
const WRITE_PROTECTED_PATTERNS = WRITE_PROTECTED_PATH_GLOBS.map(globToRegExp);

// Static paths sets for O(1) lookup speedup
const STATIC_PROTECTED_PREFIXES = new Set([
  '.git',
  '.venv',
  'node_modules',
  '.mimocode',
  '.onemin-ai',
  '.commandcode',
]);

const STATIC_WRITE_PROTECTED_PREFIXES = new Set([
  ...STATIC_PROTECTED_PREFIXES,
  'scripts',
  'utils',
  'routes',
  'config',
  'public',
  'tests',
  'docs',
  'middlewares',
  'services',
  'providers',
  'android',
  'mobile',
  '.github',
  '.vscode',
  '.agent',
  '.freebuff',
]);

const STATIC_PROTECTED_EXACT = new Set([
  '.env',
  'package.json',
  'package-lock.json',
  '.gitignore',
  '.env.example',
  'id_rsa',
  'id_rsa.pub',
  '.npmrc',
  'secrets.json',
  'credentials.json',
]);

const STATIC_WRITE_PROTECTED_EXACT = new Set([
  ...STATIC_PROTECTED_EXACT,
  'server.js',
  'eslint.config.js',
  'tsconfig.json',
  'capacitor.config.json',
  '.prettierrc',
  '.prettierignore',
  'readme.md',
  'readme.en.md',
  'readme.ja.md',
  'readme.es.md',
  'readme.ko.md',
  'readme.zh.md',
  'architecture.md',
  'changelog.md',
  'security.md',
  'license',
]);

// Secret-like files can be placed below an otherwise writable workspace
// directory (for example `config/credentials.json` or `certs/server.pem`).
// Match the basename at every depth, not only at the workspace root.
const DYNAMIC_PROTECTED_FILE_GLOBS = [
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa',
  '**/id_rsa.pub',
  '**/.npmrc',
  '**/secrets.json',
  '**/credentials.json',
];

// Directory trees that are protected at *any* depth. The previous check only
// looked at the first path segment (`normalized.split('/')[0]`), so a nested
// repository's `.git/hooks/pre-commit` was writable — i.e. agent-authored code
// would run on the next `git commit` — and a nested `.git/config` (which often
// contains remote URLs with embedded tokens) was readable.
const DYNAMIC_PROTECTED_DIR_GLOBS = [
  '**/.git/**',
  '**/.mimocode/**',
  '**/.onemin-ai/**',
  '**/.commandcode/**',
];

// Directories that may be read but never written. Writing into a nested
// `node_modules`/`.github` is dependency-confusion or CI code execution;
// reading dependency sources is a legitimate agent operation.
const DYNAMIC_WRITE_ONLY_DIR_GLOBS = [
  '**/node_modules/**',
  '**/.venv/**',
  '**/.github/**',
  '**/.agent/**',
  '**/.freebuff/**',
];

const DYNAMIC_PROTECTED_PATTERNS = [...DYNAMIC_PROTECTED_FILE_GLOBS, ...DYNAMIC_PROTECTED_DIR_GLOBS].map(
  globToRegExp,
);

const DYNAMIC_WRITE_PROTECTED_PATTERNS = [
  ...DYNAMIC_PROTECTED_FILE_GLOBS,
  ...DYNAMIC_PROTECTED_DIR_GLOBS,
  ...DYNAMIC_WRITE_ONLY_DIR_GLOBS,
].map(globToRegExp);

function isProtectedByPatterns(relativePath, patterns) {
  const normalized = normalizePathForMatching(relativePath);

  // If path contains an Alternate Data Stream (colon), strip stream name and verify base path
  if (normalized.includes(':')) {
    const baseWithoutAds = normalized.split(':')[0];
    if (baseWithoutAds && isProtectedByPatterns(baseWithoutAds, patterns)) {
      return true;
    }
  }

  const isStandard = patterns === PROTECTED_PATTERNS;
  const isWrite = patterns === WRITE_PROTECTED_PATTERNS;

  if (isStandard || isWrite) {
    const exactSet = isWrite ? STATIC_WRITE_PROTECTED_EXACT : STATIC_PROTECTED_EXACT;
    if (exactSet.has(normalized)) return true;

    // Protect localized README.*.md files at the root level from write operations
    if (isWrite && !normalized.includes('/') && /^readme\..*\.md$/i.test(normalized)) {
      return true;
    }

    const firstSegment = normalized.split('/')[0];
    const prefixSet = isWrite ? STATIC_WRITE_PROTECTED_PREFIXES : STATIC_PROTECTED_PREFIXES;
    if (prefixSet.has(firstSegment)) return true;

    const dynamicRegexes = isWrite ? DYNAMIC_WRITE_PROTECTED_PATTERNS : DYNAMIC_PROTECTED_PATTERNS;
    for (let i = 0; i < dynamicRegexes.length; i++) {
      if (dynamicRegexes[i].test(normalized)) return true;
    }

    return false;
  }

  // Fallback for custom pattern lists (e.g. from tests)
  return patterns.some((re) => re.test(normalized));
}

function canonicalizeForMatching(targetPath) {
  try {
    const { realPath } = resolvePathWithAncestors(targetPath);
    return realPath;
  } catch {
    return null;
  }
}

function isPathProtectedByRoot(resolvedPath, root, realRoot, patterns) {
  const lexicalRoot = path.resolve(root);
  let candidatePath = resolvedPath;
  let matchedRoot = isSubPath(resolvedPath, realRoot) ? realRoot : null;
  if (!matchedRoot && isSubPath(resolvedPath, lexicalRoot)) {
    matchedRoot = lexicalRoot;
  }
  if (!matchedRoot) {
    // The path may be expressed with the lexical (possibly symlinked or
    // short-named) form of the root. Resolve its real path and retry so
    // protection checks cannot be bypassed with RUNNER~1-style aliases.
    const canonicalPath = canonicalizeForMatching(resolvedPath);
    if (canonicalPath && canonicalPath !== resolvedPath) {
      if (isSubPath(canonicalPath, realRoot)) {
        matchedRoot = realRoot;
        candidatePath = canonicalPath;
      } else if (isSubPath(canonicalPath, lexicalRoot)) {
        matchedRoot = lexicalRoot;
        candidatePath = canonicalPath;
      }
    }
  }
  if (!matchedRoot) {
    return false;
  }

  const relativePath = path.relative(matchedRoot, candidatePath);
  if (!relativePath) {
    return false;
  }

  if (isProtectedByPatterns(relativePath, patterns)) {
    return true;
  }

  // Symlink/junction alias inside the root: the lexical relative path can
  // hide a protected target (`alias/evil.js` → `scripts/evil.js`) because
  // the lexical root matched above and canonicalization was skipped. Always
  // also check the canonical form; callers that operate on the path
  // revalidate the real path, but this exported predicate must be correct
  // for unresolved paths too.
  const canonicalPath = canonicalizeForMatching(candidatePath);
  if (canonicalPath && canonicalPath !== candidatePath) {
    const canonRoot = isSubPath(canonicalPath, realRoot)
      ? realRoot
      : isSubPath(canonicalPath, lexicalRoot)
        ? lexicalRoot
        : null;
    if (canonRoot) {
      const canonRel = path.relative(canonRoot, canonicalPath);
      if (canonRel && isProtectedByPatterns(canonRel, patterns)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a validated path is protected from all filesystem operations.
 * @param {string} resolvedPath The resolved absolute path to check.
 * @returns {boolean} True if the path is protected.
 */
export function isProtectedPath(resolvedPath) {
  const roots = getAllowedRoots();
  const realRoots = getRealAllowedRoots();
  return roots.some((root, idx) =>
    isPathProtectedByRoot(resolvedPath, root, realRoots[idx], PROTECTED_PATTERNS),
  );
}

function normalizeRootComparisonPath(targetPath, isWindows) {
  if (isWindows) {
    let normalized = targetPath.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-zA-Z]:$/.test(normalized)) {
      normalized += '\\';
    }
    return normalized.toLowerCase();
  }
  return path.resolve(targetPath);
}

/**
 * Checks whether a validated path is protected from destructive filesystem operations.
 * Write/create/delete/rename operations use this stricter policy.
 * This also protects allowed roots themselves.
 * @param {string} resolvedPath The resolved absolute path to check.
 * @returns {boolean} True if the path is protected from destructive operations.
 */
export function isWriteProtectedPath(resolvedPath) {
  const isWindows = process.platform === 'win32' || /^[a-zA-Z]:([/\\]|$)/.test(resolvedPath);
  const normalizedResolvedPath = normalizeRootComparisonPath(resolvedPath, isWindows);
  const roots = getAllowedRoots();
  const realRoots = getRealAllowedRoots();
  if (
    roots.some((root, idx) => {
      const realRoot = realRoots[idx];
      if (normalizeRootComparisonPath(realRoot, isWindows) === normalizedResolvedPath) {
        return true;
      }
      const resolvedRoot = path.resolve(root);
      return normalizeRootComparisonPath(resolvedRoot, isWindows) === normalizedResolvedPath;
    })
  ) {
    return true;
  }
  return roots.some((root, idx) =>
    isPathProtectedByRoot(resolvedPath, root, realRoots[idx], WRITE_PROTECTED_PATTERNS),
  );
}

export function canWritePath(resolvedPath) {
  return !isWriteProtectedPath(resolvedPath);
}

/**
 * Checks whether a validated path is protected from listing operations.
 * Allowed roots themselves are listable; protected prefixes inside them are not.
 * @param {string} resolvedPath The resolved absolute path to check.
 * @returns {boolean} True if the path is protected from listing.
 */
export function isProtectedPathForListing(resolvedPath) {
  return isProtectedPath(resolvedPath);
}

function getRelativeProtectedPath(resolvedPath) {
  const roots = getAllowedRoots();
  const realRoots = getRealAllowedRoots();
  for (let i = 0; i < roots.length; i++) {
    const realRoot = realRoots[i];
    if (isSubPath(resolvedPath, realRoot)) {
      return path.relative(realRoot, resolvedPath).replace(/\\/g, '/') || '.';
    }
    const resolvedRoot = path.resolve(roots[i]);
    if (isSubPath(resolvedPath, resolvedRoot)) {
      return path.relative(resolvedRoot, resolvedPath).replace(/\\/g, '/') || '.';
    }
  }
  return path.relative(PROJECT_ROOT, resolvedPath).replace(/\\/g, '/') || '.';
}

/**
 * Ensures a validated path is not protected from all filesystem operations.
 * @param {string} resolvedPath The resolved absolute path to check.
 * @throws {Error} If the path is protected.
 */
export function assertNotProtectedPath(resolvedPath) {
  if (isProtectedPath(resolvedPath)) {
    const relativePath = getRelativeProtectedPath(resolvedPath);
    throw new ForbiddenError(`Access denied: Path is protected: ${relativePath}`);
  }
}

/**
 * Ensures a validated path is not protected from destructive filesystem operations.
 * @param {string} resolvedPath The resolved absolute path to check.
 * @throws {Error} If the path is protected from write/create/delete/rename operations.
 */
export function assertNotWriteProtectedPath(resolvedPath) {
  if (isWriteProtectedPath(resolvedPath)) {
    const relativePath = getRelativeProtectedPath(resolvedPath);
    throw new ForbiddenError(`Access denied: Path is protected from write operations: ${relativePath}`);
  }
}

/**
 * Re-validates an existing real path by following symlinks at the time
 * of the call. This is intended to be used between fs.stat and fs.readFile
 * to mitigate TOCTOU symlink swap attacks. Returns the real path if valid;
 * throws otherwise.
 */
export function revalidateRealPath(resolvedPath) {
  let real;
  try {
    real = realpathNativeSync(resolvedPath);
  } catch (err) {
    // Map filesystem failures to accurate client errors instead of calling
    // everything "not found": permission/loop problems are forbidden, and a
    // path through a regular file is a malformed request.
    const code = err?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
      const e = new ForbiddenError(`Access denied: cannot access path: ${resolvedPath}`);
      e.cause = err;
      throw e;
    }
    if (code === 'ENOTDIR') {
      const e = new BadRequestError('Path traverses a non-directory component');
      e.cause = err;
      throw e;
    }
    const e = new NotFoundError(`Path not found: ${resolvedPath}`);
    e.cause = err;
    throw e;
  }
  assertPathWithinRealRoots(real);
  return real;
}

/**
 * Safely resolves the real path of an existing target, or validates non-existent
 * paths against allowed roots, mitigating TOCTOU (Time-of-Check to Time-of-Use)
 * and symlink swap attacks.
 *
 * @param {string} resolvedPath Validated target path.
 * @returns {Promise<string>} Safely validated real path.
 */
export async function getSafeRealPath(resolvedPath) {
  let exists = false;
  let lstatResult = null;
  try {
    lstatResult = await fs.promises.lstat(resolvedPath);
    exists = true;
  } catch (err) {
    if (err.code === 'ENOTDIR') {
      const e = new BadRequestError('Path traverses a non-directory component');
      e.cause = err;
      throw e;
    }
    if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ELOOP') {
      const e = new ForbiddenError(`Access denied: cannot access path: ${resolvedPath}`);
      e.cause = err;
      throw e;
    }
    if (err.code !== 'ENOENT') throw err;
  }
  if (exists) {
    if (lstatResult.isSymbolicLink()) {
      throw new ForbiddenError('Access denied: Target path is a symbolic link, writing blocked');
    }
    const realPath = revalidateRealPath(resolvedPath);
    assertNotWriteProtectedPath(realPath);
    return realPath;
  }
  const { realPath: candidateRealPath } = resolvePathWithAncestors(resolvedPath);
  assertPathWithinRealRoots(candidateRealPath);
  assertNotWriteProtectedPath(candidateRealPath);
  return candidateRealPath;
}

/**
 * Returns the default workspace root.
 */
export function getDefaultRoot() {
  const raw = (process.env.ALLOWED_ROOTS || '').trim();
  if (!raw) {
    return PROJECT_ROOT;
  }

  const roots = getAllowedRoots();
  const customRoots = roots.filter((r) => !isSameRootPath(r, PROJECT_ROOT));
  return customRoots.length > 0 ? customRoots[0] : PROJECT_ROOT;
}

export { PROJECT_ROOT };
