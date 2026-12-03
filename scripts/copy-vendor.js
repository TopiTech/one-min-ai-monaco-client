/**
 * Copy small, pinned third-party assets from node_modules into public/vendor
 * so the SPA no longer depends on a CDN at runtime.
 *
 * Only the marked.min.js and DOMPurify purify.min.js bundles are vendored;
 * Monaco is handled separately by copy-monaco.js.
 */
import { cpSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');
const vendorDir = join(projectRoot, 'public', 'vendor');

if (!existsSync(vendorDir)) mkdirSync(vendorDir, { recursive: true });

const files = [
  {
    src: join(projectRoot, 'node_modules', 'dompurify', 'dist', 'purify.min.js'),
    dest: join(vendorDir, 'purify.min.js'),
  },
  {
    // marked 18+ no longer ships a marked.min.js bundle; the UMD build at
    // lib/marked.umd.js is what the package.json "browser" field points to.
    src: join(projectRoot, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
    dest: join(vendorDir, 'marked.min.js'),
  },
];

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function renameWithRetry(from, to, maxAttempts = 5, delayMs = 100) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = err?.code;
      if (attempt === maxAttempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        throw err;
      }
      Atomics.wait(sleepBuffer, 0, 0, delayMs);
    }
  }
}

let copied = 0;
for (const f of files) {
  if (!existsSync(f.src)) {
    console.error(`Vendor source missing: ${f.src}`);
    process.exit(1);
  }
  // Always overwrite vendored files via temp+rename so dependency updates (especially
  // security fixes in DOMPurify/marked) are reflected atomically on the next start.
  const tmpDest = `${f.dest}.tmp-${process.pid}`;
  try {
    cpSync(f.src, tmpDest, { recursive: false });
    renameWithRetry(tmpDest, f.dest);
    copied++;
  } catch (err) {
    try {
      unlinkSync(tmpDest);
    } catch {
      // Best-effort cleanup of incomplete temp file
    }
    console.error(`Failed to copy vendor asset from ${f.src} to ${f.dest}:`, err.message);
    console.error(
      `Please verify that you have write permissions to ${vendorDir} and that node_modules is properly installed (npm install).`,
    );
    process.exit(1);
  }
}

if (copied > 0) {
  console.log(`Vendored ${copied} file(s) into ${vendorDir}`);
}
