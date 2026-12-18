/**
 * Cross-platform Gradle wrapper invocation for `npm run android:build`.
 *
 * `gradlew.bat` only exists for Windows and `./gradlew` only works on
 * POSIX hosts, so the npm script used to be Windows-only. This wrapper
 * picks the right launcher for the current platform.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOWS_SAFE_GRADLE_ARG_RE = /^[A-Za-z0-9:._=,/@+\\-]+$/;

export function validateGradleArgs(args, platformIsWindows = process.platform === 'win32') {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length === 0) {
      throw new Error('Gradle argument must be a non-empty string.');
    }
    if (/[\0\r\n]/.test(arg)) {
      throw new Error(`Unsafe control character in Gradle argument: ${JSON.stringify(arg)}`);
    }
    if (platformIsWindows && !WINDOWS_SAFE_GRADLE_ARG_RE.test(arg)) {
      throw new Error(`Unsafe character in Windows Gradle argument: ${JSON.stringify(arg)}`);
    }
  }
  return args;
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function main() {
  const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const androidDir = join(projectRoot, 'android');
  const isWindows = process.platform === 'win32';
  const launcher = join(androidDir, isWindows ? 'gradlew.bat' : 'gradlew');

  if (!existsSync(launcher)) {
    console.error(`Gradle wrapper not found: ${launcher}`);
    console.error('Run "npx cap add android" (or sync the android/ directory) before building.');
    process.exit(1);
  }

  const extraArgs = process.argv.slice(2);
  let gradleArgs;
  try {
    gradleArgs = validateGradleArgs(extraArgs.length > 0 ? extraArgs : ['assembleDebug'], isWindows);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const result = isWindows
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '.\\gradlew.bat', ...gradleArgs], {
        cwd: androidDir,
        stdio: 'inherit',
        shell: false,
      })
    : spawnSync('./gradlew', gradleArgs, {
        cwd: androidDir,
        stdio: 'inherit',
        shell: false,
      });

  if (result.error) {
    console.error(`Failed to run Gradle: ${result.error.message}`);
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const entry = safeRealpath(process.argv[1]);
  const self = safeRealpath(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

if (isDirectRun) {
  main();
}
