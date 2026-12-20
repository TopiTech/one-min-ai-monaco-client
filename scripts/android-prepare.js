/**
 * Prepares the Android Capacitor + Node.js bundle:
 * 1. Copies vendored frontend assets (marked, DOMPurify) into public/vendor.
 * 2. Downloads & SHA-256 verifies the ICU-enabled Node.js for Mobile Apps
 *    Android binaries (fogtape/nodejs-mobile Node 24 LTS) into android/app/libnode.
 * 3. Stages an allowlisted, secret-free Node.js project in android/app/src/main/assets/nodejs-project.
 * 4. Installs production-only dependencies inside the staged directory and removes monaco-editor.
 * 5. Verifies no secrets/logs (.env, .onemin-ai, .mimocode, logs, *.log) exist in the staged assets.
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

// The upstream nodejs-mobile release is built with --with-intl=none: V8 then
// rejects every Unicode property escape (\p{...}) and Intl is unavailable.
// This fork is the same embeddable Node.js for Mobile Apps library, built from
// Node 24 LTS with ICU 78 statically linked and 16 KB page-size support.
// Release: https://github.com/fogtape/nodejs-mobile/releases/tag/v24.22.1-0
export const NODEJS_MOBILE_VERSION = 'v24.22.1-0';
export const NODEJS_MOBILE_ASSET = `nodejs-mobile-android-${NODEJS_MOBILE_VERSION.replace(/^v/, '')}.zip`;
export const NODEJS_MOBILE_URL = `https://github.com/fogtape/nodejs-mobile/releases/download/${NODEJS_MOBILE_VERSION}/${NODEJS_MOBILE_ASSET}`;
export const NODEJS_MOBILE_SHA256 = 'd6fd9f610fe5d81fede8f0d400c5a62723247725a19831835f15abf4f0604250';
const TARGET_ABIS = ['arm64-v8a', 'x86_64'];
const UNUSED_ABIS = ['armeabi-v7a'];
const RUNTIME_STAMP_FILE = '.runtime-version';

const COPY_FILES = ['server.js', 'package.json', 'package-lock.json'];
const COPY_DIRS = ['config', 'providers', 'routes', 'services', 'utils', 'middlewares'];
const FORBIDDEN_TOP_ENTRIES = new Set([
  '.env',
  '.onemin-ai',
  '.mimocode',
  '.commandcode',
  'logs',
  'bff_session.token',
  'api_keys.json',
]);

function fileContainsAllMarkers(filePath, markers) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkSize = 4 * 1024 * 1024;
    const overlap = 64;
    let carried = Buffer.alloc(0);
    let position = 0;
    const remaining = [...markers];

    for (;;) {
      const chunk = Buffer.allocUnsafe(chunkSize);
      const bytesRead = fs.readSync(fd, chunk, 0, chunkSize, position);
      if (bytesRead === 0) return remaining.length === 0;

      const data = Buffer.concat([carried, chunk.subarray(0, bytesRead)]);
      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        if (data.includes(Buffer.from(remaining[i]))) {
          remaining.splice(i, 1);
        }
      }
      if (remaining.length === 0) return true;

      carried = data.subarray(Math.max(0, data.length - overlap));
      position += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Fail the build if the downloaded runtime is not the ICU-enabled build.
 * `icu_78` is the versioned C++ namespace of statically linked ICU and
 * `u_getVersion` its stable C API symbol, so both are reliable markers.
 */
function assertIcuEnabled(libnodeDir) {
  for (const abi of TARGET_ABIS) {
    const soPath = path.join(libnodeDir, 'bin', abi, 'libnode.so');
    if (!fileContainsAllMarkers(soPath, ['icu_78', 'u_getVersion'])) {
      throw new Error(
        `[android-prepare] libnode for ${abi} has no ICU symbols. Refusing to stage a non-Intl runtime.`,
      );
    }
  }
  console.log(`[android-prepare] Verified ICU runtime in libnode (${TARGET_ABIS.join(', ')})`);
}

function buildSanitizedChildEnv() {
  const env = { ...process.env };
  // Strip npm 11 parent allow-scripts env vars that conflict with --ignore-scripts in child npm ci
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_allow_scripts') {
      delete env[key];
    }
  }
  return env;
}

function runChecked(command, args, cwd) {
  const env = buildSanitizedChildEnv();
  const useCmdWrapper = process.platform === 'win32' && command === 'npm';
  const execCommand = useCmdWrapper ? process.env.ComSpec || 'cmd.exe' : command;
  const execArgs = useCmdWrapper ? ['/d', '/s', '/c', command, ...args] : args;

  const result = spawnSync(execCommand, execArgs, {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(' ')}`);
  }
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function downloadFile(url, destPath, timeoutMs = 120_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed (${res.status} ${res.statusText}): ${url}`);
    }
    const readable = Readable.fromWeb(/** @type {any} */ (res.body));
    await pipeline(readable, fs.createWriteStream(destPath));
  } finally {
    clearTimeout(timer);
  }
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const tarRes = spawnSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'inherit' });
    if (tarRes.status === 0) return;
    runChecked(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
      destDir,
    );
    return;
  }
  const unzipRes = spawnSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'inherit' });
  if (unzipRes.status === 0) return;
  const pyRes = spawnSync('python3', ['-m', 'zipfile', '-e', zipPath, destDir], { stdio: 'inherit' });
  if (pyRes.status === 0) return;
  const jarRes = spawnSync('jar', ['xf', zipPath], { cwd: destDir, stdio: 'inherit' });
  if (jarRes.status === 0) return;
  const tarRes = spawnSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'inherit' });
  if (tarRes.status === 0) return;
  throw new Error(
    `Failed to extract zip archive ${zipPath}. Install "unzip", "python3", or a JDK providing "jar".`,
  );
}

async function renameWithRetry(from, to, maxAttempts = 5, delayMs = 100) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      const code = err?.code;
      if (attempt === maxAttempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}

async function swapDirectoryAtomic(stagingDir, targetDir) {
  const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`;
  let movedExisting = false;
  let swapped = false;
  let restoredBackup = false;
  try {
    if (fs.existsSync(targetDir)) {
      await renameWithRetry(targetDir, backupDir);
      movedExisting = true;
    }
    await renameWithRetry(stagingDir, targetDir);
    swapped = true;
  } catch (err) {
    if (movedExisting && !swapped) {
      try {
        await renameWithRetry(backupDir, targetDir);
        restoredBackup = true;
      } catch (restoreErr) {
        console.warn(`[android-prepare] Failed to restore backup ${backupDir}: ${restoreErr.message}`);
      }
    }
    throw err;
  } finally {
    if (!swapped) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (movedExisting && (swapped || restoredBackup) && fs.existsSync(backupDir)) {
      await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function ensureLibnode(projectRoot = DEFAULT_PROJECT_ROOT) {
  const libnodeDir = path.join(projectRoot, 'android', 'app', 'libnode');
  const stampMatches = (() => {
    try {
      return (
        fs.readFileSync(path.join(libnodeDir, RUNTIME_STAMP_FILE), 'utf8').trim() === NODEJS_MOBILE_VERSION
      );
    } catch {
      return false;
    }
  })();
  const allPresent =
    stampMatches &&
    fs.existsSync(path.join(libnodeDir, 'include', 'node', 'node.h')) &&
    TARGET_ABIS.every((abi) => fs.existsSync(path.join(libnodeDir, 'bin', abi, 'libnode.so')));

  if (allPresent) {
    // Re-verify even on the skip path: the stamp only proves a previous run
    // extracted something, not that the current .so files are intact.
    assertIcuEnabled(libnodeDir);
    console.log(`[android-prepare] libnode (${NODEJS_MOBILE_VERSION}) already present; skipping download.`);
    return libnodeDir;
  }

  const tmpWorkDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nodejs-mobile-'));
  if (process.platform !== 'win32') {
    await fsp.chmod(tmpWorkDir, 0o700).catch(() => {});
  }
  const tmpZip = path.join(tmpWorkDir, NODEJS_MOBILE_ASSET);
  const stagingLibnodeDir = path.join(
    path.dirname(libnodeDir),
    `.libnode-staging-${process.pid}-${Date.now()}`,
  );
  let swapped = false;
  try {
    console.log(`[android-prepare] Downloading nodejs-mobile ${NODEJS_MOBILE_VERSION}...`);
    await downloadFile(NODEJS_MOBILE_URL, tmpZip);

    const actualHash = await computeFileSha256(tmpZip);
    if (actualHash !== NODEJS_MOBILE_SHA256) {
      throw new Error(
        `SHA-256 mismatch for nodejs-mobile archive. Expected ${NODEJS_MOBILE_SHA256}, got ${actualHash}`,
      );
    }

    await fsp.rm(stagingLibnodeDir, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(libnodeDir), { recursive: true });
    extractZip(tmpZip, stagingLibnodeDir);

    for (const abi of UNUSED_ABIS) {
      await fsp.rm(path.join(stagingLibnodeDir, 'bin', abi), { recursive: true, force: true });
    }

    for (const abi of TARGET_ABIS) {
      const soPath = path.join(stagingLibnodeDir, 'bin', abi, 'libnode.so');
      if (!fs.existsSync(soPath)) {
        throw new Error(`Missing expected native library after extraction: ${soPath}`);
      }
    }

    assertIcuEnabled(stagingLibnodeDir);
    await fsp.writeFile(path.join(stagingLibnodeDir, RUNTIME_STAMP_FILE), `${NODEJS_MOBILE_VERSION}\n`);

    await swapDirectoryAtomic(stagingLibnodeDir, libnodeDir);
    swapped = true;
  } finally {
    await fsp.rm(tmpWorkDir, { recursive: true, force: true }).catch(() => {});
    if (!swapped) {
      await fsp.rm(stagingLibnodeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  console.log(`[android-prepare] Extracted libnode (${TARGET_ABIS.join(', ')}) into ${libnodeDir}`);
  return libnodeDir;
}

const NODE_MODULES_SAFE_ENV_DOCS = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
  '.env.dist',
]);

export async function assertNoSecretsInStagedDir(stagedDir) {
  const violations = [];

  async function walk(currentDir, depth = 0) {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(stagedDir, fullPath).replace(/\\/g, '/');

      // Skip checking inside node_modules for normal package files, except secret .env files
      const inNodeModules = relPath === 'node_modules' || relPath.startsWith('node_modules/');
      // Symlinks in staged project files can point outside the bundle
      // (e.g. at a developer's .env); packaging would dereference or ship
      // the link. node_modules is exempt (legitimate .bin links live there).
      if (!inNodeModules && entry.isSymbolicLink()) {
        violations.push(relPath);
        continue;
      }
      if (!inNodeModules) {
        const lowerName = entry.name.toLowerCase();
        if (
          FORBIDDEN_TOP_ENTRIES.has(lowerName) ||
          lowerName.startsWith('.env.') ||
          lowerName.endsWith('.log')
        ) {
          violations.push(relPath);
          continue;
        }
        if (relPath === 'public/vs' || relPath.startsWith('public/vs/')) {
          violations.push(relPath);
          continue;
        }
      } else {
        const lowerName = entry.name.toLowerCase();
        if (
          (lowerName === '.env' || lowerName.startsWith('.env.')) &&
          !NODE_MODULES_SAFE_ENV_DOCS.has(lowerName)
        ) {
          violations.push(relPath);
          continue;
        }
      }

      // Do not follow symlinks and keep recursion depth bounded against directory cycles.
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 64) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(stagedDir);
  if (violations.length > 0) {
    throw new Error(`Forbidden files/directories found in Android bundle: ${violations.join(', ')}`);
  }
}

export async function stageNodeProject(projectRoot = DEFAULT_PROJECT_ROOT, { installProdDeps = true } = {}) {
  const stagedDir = path.join(projectRoot, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project');
  const stagingDir = path.join(
    path.dirname(stagedDir),
    `.nodejs-project-staging-${process.pid}-${Date.now()}`,
  );
  let swapped = false;

  try {
    await fsp.rm(stagingDir, { recursive: true, force: true });
    await fsp.mkdir(stagingDir, { recursive: true });

    for (const file of COPY_FILES) {
      const src = path.join(projectRoot, file);
      if (!fs.existsSync(src)) {
        throw new Error(`Required project file missing: ${src}`);
      }
      await fsp.cp(src, path.join(stagingDir, file));
    }

    for (const dir of COPY_DIRS) {
      const src = path.join(projectRoot, dir);
      if (!fs.existsSync(src)) {
        throw new Error(`Required project directory missing: ${src}`);
      }
      await fsp.cp(src, path.join(stagingDir, dir), { recursive: true });
    }

    // Copy public/ excluding public/vs (Monaco Editor assets are not needed on Android)
    const publicSrc = path.join(projectRoot, 'public');
    const publicDest = path.join(stagingDir, 'public');
    await fsp.cp(publicSrc, publicDest, {
      recursive: true,
      filter: (srcPath) => {
        const rel = path.relative(publicSrc, srcPath).replace(/\\/g, '/');
        const topSegment = rel.split('/')[0];
        return (
          rel !== 'vs' &&
          !rel.startsWith('vs/') &&
          !topSegment.startsWith('.vs-staging-') &&
          !topSegment.startsWith('.vs-old-')
        );
      },
    });

    if (installProdDeps) {
      console.log(
        '[android-prepare] Installing production dependencies (npm ci --omit=dev --ignore-scripts)...',
      );
      runChecked('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stagingDir);
      // monaco-editor is in dependencies for desktop copy-monaco, but unused on Android (~80MB)
      await fsp.rm(path.join(stagingDir, 'node_modules', 'monaco-editor'), { recursive: true, force: true });
    }

    await assertNoSecretsInStagedDir(stagingDir);
    await swapDirectoryAtomic(stagingDir, stagedDir);
    swapped = true;
  } finally {
    if (!swapped) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  console.log(`[android-prepare] Staged secret-free Node.js project at ${stagedDir}`);
  return stagedDir;
}

export async function runAndroidPrepare({
  projectRoot = DEFAULT_PROJECT_ROOT,
  skipLibnode = false,
  installProdDeps = true,
} = {}) {
  console.log('[android-prepare] Copying vendored frontend assets...');
  runChecked(process.execPath, [path.join(projectRoot, 'scripts', 'copy-vendor.js')], projectRoot);

  if (!skipLibnode) {
    await ensureLibnode(projectRoot);
  }
  await stageNodeProject(projectRoot, { installProdDeps });
  console.log('[android-prepare] Done.');
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const entry = safeRealpath(process.argv[1]);
  const self = safeRealpath(__filename);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  runAndroidPrepare({
    skipLibnode: args.has('--skip-libnode') || process.env.SKIP_LIBNODE === 'true',
    installProdDeps: !args.has('--skip-install'),
  }).catch((err) => {
    console.error('[android-prepare] Failed:', err.message);
    process.exit(1);
  });
}
