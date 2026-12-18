#!/usr/bin/env node
/**
 * Regenerates config/image-specs/1min.json from the public 1min.AI API docs.
 *
 * The docs publish one page per (feature type, model) pair under
 * https://docs.1min.ai/docs/api/ai-for-image/<family>/<page>, each with a
 * "Parameters" / "Prompt Object Parameters" table. This script scrapes those
 * tables so the per-model payload shape is derived from the docs instead of
 * being guessed in code.
 *
 * Usage:
 *   node scripts/sync-image-specs.js            # write the JSON file
 *   node scripts/sync-image-specs.js --dry-run  # print a summary, write nothing
 *   node scripts/sync-image-specs.js --verbose  # per-page diagnostics
 *
 * The result is a review artifact: commit it and diff the changes. UI metadata
 * (labels, enums, ranges) lives in config/image-specs/1min-overrides.json so
 * this file stays a faithful transcription of the upstream docs.
 */
import fs from 'fs/promises';
import { realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'config', 'image-specs', '1min.json');

const DOCS_BASE = 'https://docs.1min.ai';
const SITEMAP_URL = `${DOCS_BASE}/sitemap.xml`;
// The sitemap lists http:// URLs; only the path identifies a page.
const PAGE_PATH_PREFIX = '/docs/api/ai-for-image/';
const FETCH_TIMEOUT_MS = 45_000;
const FETCH_CONCURRENCY = 6;
const MAX_RETRIES = 3;

/** Top-level fields of POST /api/features, not promptObject parameters. */
const NON_PROMPT_OBJECT_FIELDS = new Set([
  'type',
  'model',
  'promptObject',
  'async',
  'conversationId',
  'brandVoiceId',
  'metadata',
]);

/**
 * Doc folder -> feature type. Pages usually state the type explicitly
 * ("Must be IMAGE_GENERATOR"); the folder mapping is the fallback for pages
 * whose copy omits it.
 */
const FAMILY_FEATURE_MAP = {
  'image-generator': 'IMAGE_GENERATOR',
  'image-text-editor': 'IMAGE_EDITOR',
  'image-mask-editor': 'IMAGE_INPAINTER',
  'image-variator': 'IMAGE_VARIATOR',
  'image-upscaler': 'IMAGE_UPSCALER',
  'image-extender': 'IMAGE_EXTENDER',
  'background-remover': 'BACKGROUND_REMOVER',
  'background-replacer': 'BACKGROUND_REPLACER',
  'object-remover': 'IMAGE_OBJECT_REMOVER',
  'text-remover': 'TEXT_REMOVER',
  'search-and-replace': 'SEARCH_AND_REPLACE',
  'face-swapper': 'FACE_SWAPPER',
  'sketch-to-image': 'SKETCH_TO_IMAGE',
  '3d-image-generator': 'IMAGE_3D_GENERATOR',
  'image-to-prompt': 'IMAGE_TO_PROMPT',
  'image-analysis': 'IMAGE_ANALYSIS',
};

const FEATURE_TYPE_PATTERN =
  /\b(IMAGE_[A-Z0-9]+(?:_[A-Z0-9]+)*|FACE_SWAPPER|BACKGROUND_[A-Z_]+|SKETCH_TO_IMAGE|SEARCH_AND_REPLACE|TEXT_REMOVER)\b/;

/** Entity decode for the handful of entities Docusaurus emits in tables. */
function decodeEntities(input) {
  return String(input)
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, ' '))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugToModelGuess(slug) {
  return slug
    .replace(
      /-(image-generation|image-text-editor|image-mask-editor|image-variator|image-upscaler|image-extender|background-remover|background-replacer|object-remover|text-remover|search-and-replace|face-swapper|sketch-to-image|3d-image-generator|image-to-prompt|image-analysis)$/i,
      '',
    )
    .trim();
}

/**
 * Extracts every <table> whose header row starts with "Parameter".
 * Other tables on the page (quality options, size constraints, ...) are
 * descriptive and must not be mistaken for the request shape.
 */
export function extractParameterTables(html) {
  const rows = [];
  const seenNames = new Set();
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch;
  while ((tableMatch = tableRe.exec(html)) !== null) {
    const table = tableMatch[1];
    const headerMatch = table.match(/<thead\b[^>]*>[\s\S]*?<\/thead>/i);
    if (!headerMatch) continue;
    const headers = [...headerMatch[0].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) =>
      stripTags(m[1]).toLowerCase(),
    );
    if (headers[0] !== 'parameter') continue;

    const bodyMatch = table.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
    const body = bodyMatch ? bodyMatch[1] : '';
    for (const rowMatch of body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
      if (cells.length < 2) continue;
      const name = stripTags(cells[0]);
      // Skip decorative/range sub-rows (e.g. "1-10", "1024 x 1024") that are not valid JSON parameter keys
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || seenNames.has(name)) continue;
      seenNames.add(name);

      let type = stripTags(cells[1]);
      if (/^bool(?:ean)?$/i.test(type) || name === 'go_fast') {
        type = 'boolean';
      }
      rows.push({
        name,
        type,
        required: /^yes$/i.test(stripTags(cells[2] || '')),
        description: stripTags(cells[3] || ''),
        defaultValue: cells[4] === undefined ? undefined : stripTags(cells[4]),
      });
    }
  }
  return rows;
}

function extractModelId(html, slug) {
  const decoded = decodeEntities(html);
  const isPlausibleId = (value) =>
    Boolean(value) &&
    value.length <= 80 &&
    !/\s/.test(value) &&
    !/^[A-Z0-9_]+$/.test(value) &&
    !/^(one|a|an|the|in|of|or|and|divisible|provided|between|stable)$/i.test(value);

  // JSON examples are HTML-encoded in the docs source, so decode before matching.
  const example = decoded.match(/"model"\s*:\s*"([^"]+)"/)?.[1];
  if (isPlausibleId(example)) return example;

  const explicit = decoded.match(/Must be\s*<code>([^<]+)<\/code>/i)?.[1];
  const explicitClean = explicit ? stripTags(explicit) : '';
  if (isPlausibleId(explicitClean)) return explicitClean;

  return slugToModelGuess(slug);
}

function extractFeatureType(html, family) {
  const block = html.match(/Must be\s*<code>\s*([A-Z0-9_]+)\s*<\/code>/);
  if (block) return block[1];
  const text = stripTags(html);
  const explicit = text.match(FEATURE_TYPE_PATTERN);
  if (explicit) return explicit[1];
  return FAMILY_FEATURE_MAP[family] || null;
}

/** Pulls "(1-10)", "(15-50)", "(0-100, higher = better quality)", or multi-range hints. */
export function extractNumericRange(description) {
  const matches = [...String(description).matchAll(/\((\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)/g)];
  if (matches.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const match of matches) {
    const lo = Number(match[1]);
    const hi = Number(match[2]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) continue;
    if (lo < min) min = lo;
    if (hi > max) max = hi;
  }
  return min <= max ? { min, max } : null;
}

const MAX_DOC_PAGE_BYTES = 10 * 1024 * 1024;

class SpecFetchError extends Error {
  /**
   * @param {string} message
   * @param {boolean} retryable
   */
  constructor(message, retryable) {
    super(message);
    this.retryable = retryable;
  }
}

function createHttpError(message, retryable) {
  return new SpecFetchError(message, retryable);
}

export async function renameWithRetry(from, to, { maxAttempts = 5, delayMs = 100 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(from, to);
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

export async function fetchText(url, attempt = 1) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': 'one-min-ai-monaco-client/spec-sync' },
    });
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      throw createHttpError(`${res.status} ${res.statusText} for ${url}`, retryable);
    }
    // Bound the body read: docs pages are ~100KB, and an unbounded res.text()
    // would let a hostile/hung endpoint exhaust memory before the timeout.
    const declaredLength = Number(res.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_DOC_PAGE_BYTES) {
      throw createHttpError(`Response too large (${declaredLength} bytes) for ${url}`, false);
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_DOC_PAGE_BYTES) {
        throw createHttpError(`Response too large (> ${MAX_DOC_PAGE_BYTES} bytes) for ${url}`, false);
      }
      return text;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value?.byteLength ?? value?.length ?? 0;
      if (totalBytes > MAX_DOC_PAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw createHttpError(`Response too large (> ${MAX_DOC_PAGE_BYTES} bytes) for ${url}`, false);
      }
      if (value && value.byteLength > 0) chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString(
      'utf8',
    );
  } catch (err) {
    clearTimeout(timer);
    if (err?.retryable !== false && attempt < MAX_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      return fetchText(url, attempt + 1);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function listDocPages() {
  return listDocPagesWithFetcher(fetchText);
}

async function listDocPagesWithFetcher(fetchPage) {
  const sitemap = await fetchPage(SITEMAP_URL);
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  return urls
    .filter((url) => url.includes(PAGE_PATH_PREFIX))
    .map((url) => {
      const relative = url.slice(url.indexOf(PAGE_PATH_PREFIX) + PAGE_PATH_PREFIX.length);
      const [family, page] = relative.split('/');
      return { url: `${DOCS_BASE}${PAGE_PATH_PREFIX}${relative}`, family, page };
    })
    .filter((entry) => entry.family && entry.page && FAMILY_FEATURE_MAP[entry.family]);
}

function sanitizeDefaultValue(rawValue, type) {
  if (rawValue === undefined || rawValue === null) return undefined;
  let cleaned = String(rawValue).trim();
  while (cleaned.length >= 2) {
    const quote = cleaned[0];
    if (
      (quote === '"' || quote === "'") &&
      cleaned.endsWith(quote) &&
      cleaned.indexOf(quote, 1) === cleaned.length - 1
    ) {
      cleaned = cleaned.slice(1, -1).trim();
      continue;
    }
    break;
  }
  if (!cleaned || cleaned === '-') return undefined;
  const lowerType = String(type || '').toLowerCase();
  if (lowerType === 'number' || lowerType === 'integer' || lowerType === 'float') {
    if (!Number.isFinite(Number(cleaned))) return undefined;
  }
  if (lowerType === 'boolean') {
    if (/^(true|false)$/i.test(cleaned)) return cleaned.toLowerCase();
    return undefined;
  }
  if (lowerType === 'array' || lowerType.includes('[]')) {
    if (/^\[\s*\]$/.test(cleaned)) return undefined;
  }
  return cleaned;
}

export function toParam(entry) {
  const normalizedType =
    /^bool(?:ean)?$/i.test(entry.type || '') || entry.name === 'go_fast' ? 'boolean' : entry.type || 'string';
  const param = {
    name: entry.name,
    type: normalizedType,
    required: entry.required,
  };
  const range = extractNumericRange(entry.description);
  if (range) {
    param.min = range.min;
    param.max = range.max;
  }
  const normalizedDefault = sanitizeDefaultValue(entry.defaultValue, normalizedType);
  if (normalizedDefault !== undefined) {
    param.default = normalizedDefault;
  }
  if (entry.description) {
    param.description = entry.description;
  }
  return param;
}

export async function buildSpec({ verbose = false, fetchPage = fetchText } = {}) {
  const pages = await (fetchPage === fetchText ? listDocPages() : listDocPagesWithFetcher(fetchPage));
  if (verbose) console.log(`Found ${pages.length} documentation pages`);
  if (pages.length === 0) {
    throw new Error('No ai-for-image pages were found in the docs sitemap');
  }

  const failures = [];
  const skipped = [];
  const parsed = await mapWithConcurrency(pages, FETCH_CONCURRENCY, async (entry) => {
    try {
      const html = await fetchPage(entry.url);
      const feature = extractFeatureType(html, entry.family);
      if (!feature) {
        throw new Error('feature type not detected');
      }
      const model = extractModelId(html, entry.page);
      const rows = extractParameterTables(html).filter(
        (row) => row.name && !NON_PROMPT_OBJECT_FIELDS.has(row.name),
      );
      if (rows.length === 0) {
        // "-tag" pages are per-feature overviews with no request shape.
        if (/-tag$/.test(entry.page)) {
          skipped.push(entry.url);
          return null;
        }
        throw new Error('no parameter table found');
      }
      return { ...entry, feature, model, rows };
    } catch (err) {
      failures.push({ url: entry.url, error: err?.message || String(err) });
      return null;
    }
  });

  // Null-prototype maps: a scraped model id of "__proto__" (plausible via
  // `"model": "..."` examples) must become data, not mutate prototypes.
  const features = Object.create(null);
  const duplicates = [];
  let pageCount = 0;
  for (const result of parsed) {
    if (!result) continue;
    pageCount += 1;
    features[result.feature] ||= { models: Object.create(null) };
    const bucket = features[result.feature].models;
    if (bucket[result.model]) {
      duplicates.push({
        feature: result.feature,
        model: result.model,
        kept: result.url,
        ignored: bucket[result.model].source,
      });
    }
    // Later duplicates win: docs sometimes publish one page per alias.
    bucket[result.model] = {
      source: result.url,
      params: result.rows.map(toParam),
    };
  }

  const spec = {
    generatedAt: new Date().toISOString(),
    source: `${DOCS_BASE}/docs/api/ai-for-image`,
    pageCount,
    failures,
    skipped,
    duplicates,
    features,
  };
  if (verbose) {
    for (const [feature, value] of Object.entries(features)) {
      console.log(`${feature}: ${Object.keys(value.models).length} models`);
    }
    console.log(`Skipped ${skipped.length} overview pages`);
    for (const duplicate of duplicates) {
      console.warn(`DUPLICATE ${duplicate.feature} ${duplicate.model}: ignored ${duplicate.ignored}`);
    }
    for (const failure of failures) {
      console.warn(`FAILED ${failure.url}: ${failure.error}`);
    }
  }
  return spec;
}

/**
 * Groups model ids into the families the docs use, so the printed report (and
 * the API reference tables) can be read at a glance.
 */
export function classifyModelFamily(modelId) {
  const id = String(modelId || '');
  if (id.startsWith('gpt-image')) return 'gpt-image';
  if (id.startsWith('black-forest-labs/flux-2')) return 'flux-2';
  if (id.startsWith('black-forest-labs/flux-kontext')) return 'flux-kontext';
  if (id.startsWith('black-forest-labs/flux-fill')) return 'flux-fill';
  if (id.startsWith('black-forest-labs/flux')) return 'flux-1.x';
  if (id.startsWith('leonardo')) return 'leonardo';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return 'leonardo (uuid)';
  if (id.startsWith('magic-art')) return 'magic-art';
  if (id.startsWith('ideogram')) return 'ideogram';
  if (id.startsWith('qwen')) return 'qwen';
  if (id.startsWith('gemini')) return 'gemini';
  if (id.startsWith('stable') || id.startsWith('sd3')) return 'stable-diffusion';
  if (id.startsWith('Qubico')) return 'Qubico';
  return id;
}

/** Prints the parameter union per (feature, family) pair. */
export function reportSpec(spec) {
  for (const [feature, value] of Object.entries(spec.features)) {
    console.log(`\n## ${feature} (${Object.keys(value.models).length} models)`);
    const families = Object.create(null);
    for (const [modelId, model] of Object.entries(value.models)) {
      const family = classifyModelFamily(modelId);
      families[family] ||= { models: [], params: new Set() };
      families[family].models.push(modelId);
      for (const param of model.params) families[family].params.add(param.name);
    }
    for (const [family, group] of Object.entries(families)) {
      console.log(`- ${family} (${group.models.length}): ${[...group.params].join(', ')}`);
    }
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--report')) {
    const existing = JSON.parse(await fs.readFile(OUT_PATH, 'utf8'));
    reportSpec(existing);
    return;
  }
  const spec = await buildSpec({ verbose: args.has('--verbose') || args.has('--dry-run') });

  if (args.has('--dry-run')) {
    console.log(
      `Dry run: ${spec.pageCount} pages, ${Object.keys(spec.features).length} features, ${spec.failures.length} failures`,
    );
    return;
  }

  if (spec.pageCount === 0 || (spec.failures.length > 0 && !args.has('--allow-partial'))) {
    console.error(
      `Refusing to overwrite ${path.relative(ROOT, OUT_PATH)}: ` +
        `scraped ${spec.pageCount} pages with ${spec.failures.length} failure(s). ` +
        'Pass --allow-partial to write partial results.',
    );
    process.exitCode = 1;
    return;
  }

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  const tmpOutPath = `${OUT_PATH}.tmp-${process.pid}`;
  let renamed = false;
  try {
    await fs.writeFile(tmpOutPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
    await renameWithRetry(tmpOutPath, OUT_PATH);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(tmpOutPath).catch(() => {});
    }
  }
  console.log(
    `Wrote ${path.relative(ROOT, OUT_PATH)} (${spec.pageCount} pages, ${Object.keys(spec.features).length} features, ${spec.failures.length} failures)`,
  );
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const entry = safeRealpath(process.argv[1]);
  const self = safeRealpath(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
