/**
 * 1forall.ai image payload construction and asset hand-off.
 *
 * The native API is asynchronous (`code_ref` + `check-status`) and expects
 * `additional_fields` values that the model catalog documents per model.
 * The OpenAI-compatible `/v1/images/generations` route is synchronous and takes
 * a pixel size plus `n` (1..4).
 */
import { serverConfig } from '../../config/server.js';
import { HttpError, invalidRequestError } from '../../utils/errors.js';
import { sanitizePayload } from '../../utils/sanitize.js';
import { isTrustedAssetUrl } from '../../services/asset-proxy.js';
import { validateBufferMimeType } from '../../utils/mime-guard.js';
import {
  describeOneForAllParams,
  getCatalogImageFields,
  mapReferenceImages,
  normalizeReferenceImages,
  validateParamValues,
} from '../../services/image-schema.js';
import { isS3BucketUrl, unwrapAssetProxyUrl } from '../../utils/asset-utils.js';
import { callOneForAll } from './client.js';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_REDIRECTS = 5;
const MAX_PROMPT_LENGTH = 5000;
const MAX_TITLE_LENGTH = 100;
const SNIFFABLE_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function sniffImageMimeType(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length === 0) return '';
  return SNIFFABLE_IMAGE_MIMES.find((candidate) => validateBufferMimeType(buf, candidate)) || '';
}

/** Ratio code -> pixel size used by the OpenAI-compatible endpoint. */
const RATIO_TO_PIXELS = Object.freeze({
  '1:1': '1024x1024',
  '16:9': '1792x1024',
  '9:16': '1024x1792',
  '3:2': '1536x1024',
  '2:3': '1024x1536',
  '4:3': '1280x1024',
  '3:4': '1024x1280',
  '4:5': '1024x1280',
  '5:4': '1280x1024',
  '21:9': '1792x768',
  '9:21': '768x1792',
});

/** Canonical request field -> catalog `additional_fields` keys. */
const CANONICAL_TARGETS = Object.freeze({
  output_format: ['output_format', 'format'],
  quality: ['quality', 'output_quality'],
  output_quality: ['output_quality', 'quality'],
  background: ['background'],
  output_compression: ['output_compression'],
  negative_prompt: ['negative_prompt', 'negativePrompt'],
  seed: ['seed'],
  steps: ['steps', 'num_inference_steps'],
  guidance: ['guidance', 'guidance_scale'],
  num_outputs: ['num_outputs', 'n', 'num_images'],
});

/** True when `entry`'s catalog metadata defines a target field for `canonicalKey`. */
export function hasOneForAllCanonicalParamSupport(entry, canonicalKey) {
  const targets = CANONICAL_TARGETS[canonicalKey];
  if (!targets || targets.length === 0) return false;
  const keys = new Set(describeOneForAllParams(entry).map((descriptor) => descriptor.key));
  return targets.some((target) => keys.has(target));
}

export function buildOneForAllTitle(prompt, fallback = 'AI Generation') {
  if (typeof prompt !== 'string') return fallback;
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  // eslint-disable-next-line no-control-regex
  const clean = firstLine.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const title = clean ? clean.slice(0, 80) : fallback;
  return title.slice(0, MAX_TITLE_LENGTH);
}

function clampPrompt(prompt) {
  return String(prompt ?? '').slice(0, MAX_PROMPT_LENGTH);
}

/**
 * True when the URL is already stored for the 1forall account, i.e. usable as
 * `file_reference` without re-uploading.
 */
export function isOneForAllOwnedUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const apiOrigin = new URL(serverConfig.oneForAllApiBaseUrl).origin;
  if (parsed.origin === apiOrigin) return true;
  if (parsed.protocol !== 'https:' || parsed.port !== '') return false;
  const buckets = Array.isArray(serverConfig.oneForAllS3Buckets) ? serverConfig.oneForAllS3Buckets : [];
  return isS3BucketUrl(parsed, buckets, { allowExactHost: true, allowDashRegion: true });
}

/** Resolves a bare asset key or proxy URL into an absolute upstream URL. */
export function resolveOneForAllImageSource(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const unwrapped = unwrapAssetProxyUrl(rawUrl.trim());
  if (/^https?:\/\//i.test(unwrapped) || /^data:/i.test(unwrapped)) return unwrapped;
  const base = serverConfig.assetBaseUrl.replace(/\/$/, '');
  return `${base}/${unwrapped.replace(/^\//, '')}`;
}

function estimateBase64DecodedBytes(rawBase64) {
  const compact = rawBase64.replace(/\s+/g, '');
  if (compact.length === 0) return 0;
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function decodeDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i);
  if (!match) return null;
  if (estimateBase64DecodedBytes(match[2]) > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, 'image payload is too large to upload', 'IMAGE_TOO_LARGE');
  }
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, 'image payload is too large to upload', 'IMAGE_TOO_LARGE');
  }
  // Sniff the actual bytes: trusting the declared MIME labeled GIF/SVG/AVIF
  // payloads as PNG uploads. Types the upload format mapping cannot express
  // are rejected instead of mislabeled.
  const sniffed = sniffImageMimeType(buffer);
  if (!sniffed || !SNIFFABLE_IMAGE_MIMES.includes(sniffed)) {
    throw new HttpError(
      415,
      `unsupported image type for upload: ${sniffed || match[1].toLowerCase()}`,
      'INVALID_IMAGE_TYPE',
    );
  }
  return new Blob([buffer], { type: sniffed });
}

async function readBoundedUploadBytes(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const byteLen = value?.byteLength ?? value?.length ?? 0;
        totalBytes += byteLen;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(413, 'source image exceeds the 20MB upload limit', 'IMAGE_TOO_LARGE');
        }
        if (byteLen > 0) {
          chunks.push(value);
        }
      }
      return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new HttpError(413, 'source image exceeds the 20MB upload limit', 'IMAGE_TOO_LARGE');
  }
  return buffer;
}

/**
 * Downloads an image so it can be re-uploaded to the 1forall library.
 * Hosts and every HTTP redirect hop are restricted to the same allowlist the
 * asset proxy uses (SSRF guard).
 *
 * @param {string} rawUrl
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Blob>}
 */
export async function downloadImageForUpload(rawUrl, { signal } = {}) {
  if (/^data:/i.test(rawUrl)) {
    const blob = decodeDataUrl(rawUrl);
    if (!blob) throw new HttpError(400, 'unsupported data URI for image upload', 'INVALID_IMAGE_URL');
    return blob;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'imageUrl must be an absolute URL or asset key', 'INVALID_IMAGE_URL');
  }
  if (!isTrustedAssetUrl(parsed)) {
    throw new HttpError(400, `imageUrl host is not allowed: ${parsed.hostname}`, 'INVALID_IMAGE_URL');
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else {
    signal?.addEventListener?.('abort', onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DOWNLOAD_TIMEOUT_MS);
  try {
    let currentUrl = parsed;
    let redirectCount = 0;
    let response;
    while (true) {
      response = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { accept: 'image/*' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
        const locationHeader = response.headers.get('location');
        await response.body?.cancel?.().catch(() => {});
        redirectCount += 1;
        if (redirectCount > MAX_DOWNLOAD_REDIRECTS) {
          throw new HttpError(502, 'too many redirects fetching source image', 'IMAGE_FETCH_FAILED');
        }
        let redirectTarget;
        try {
          redirectTarget = new URL(locationHeader, currentUrl);
        } catch {
          throw new HttpError(502, 'invalid redirect location from upstream', 'IMAGE_FETCH_FAILED');
        }
        if (!isTrustedAssetUrl(redirectTarget)) {
          throw new HttpError(
            400,
            `imageUrl redirect host is not allowed: ${redirectTarget.hostname}`,
            'INVALID_IMAGE_URL',
          );
        }
        currentUrl = redirectTarget;
        continue;
      }
      break;
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new HttpError(502, `failed to download source image (${response.status})`, 'IMAGE_FETCH_FAILED');
    }
    const contentType = String(response.headers.get('content-type') || 'image/png')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const needsMagicSniff = !SNIFFABLE_IMAGE_MIMES.includes(contentType);
    if (!contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
      await response.body?.cancel?.().catch(() => {});
      throw new HttpError(
        415,
        `source image has unsupported content type: ${contentType}`,
        'INVALID_IMAGE_TYPE',
      );
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw new HttpError(413, 'source image exceeds the 20MB upload limit', 'IMAGE_TOO_LARGE');
    }
    const payload = await readBoundedUploadBytes(response, MAX_UPLOAD_BYTES);
    let resolvedMimeType = contentType;
    if (needsMagicSniff) {
      const sniffed = sniffImageMimeType(payload);
      if (!sniffed) {
        throw new HttpError(
          415,
          `source image has unsupported content type: ${contentType}`,
          'INVALID_IMAGE_TYPE',
        );
      }
      resolvedMimeType = sniffed;
    }
    return new Blob([payload], { type: resolvedMimeType });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (signal?.aborted) {
      const abortErr = new HttpError(499, 'Request aborted by client', 'REQUEST_ABORTED');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (timedOut) {
      throw new HttpError(504, 'Timed out downloading source image', 'IMAGE_FETCH_TIMEOUT');
    }
    throw new HttpError(502, 'Failed to download source image', 'IMAGE_FETCH_FAILED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

function extensionForMimeType(type) {
  const normalized = String(type || '').toLowerCase();
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return { ext: 'jpg', format: 'jpeg' };
  if (normalized.includes('webp')) return { ext: 'webp', format: 'webp' };
  if (normalized.includes('gif')) return { ext: 'gif', format: 'gif' };
  return { ext: 'png', format: 'png' };
}

/** Filename wins over MIME type because it is what the user picked. */
function resolveUploadFormat(blob, filename) {
  const match = String(filename || '').match(/\.(jpe?g|png|webp|gif)$/i);
  if (match) {
    const ext = match[1].toLowerCase();
    if (ext.startsWith('jp')) return { ext: 'jpg', format: 'jpeg' };
    if (ext === 'webp') return { ext: 'webp', format: 'webp' };
    if (ext === 'gif') return { ext: 'gif', format: 'gif' };
    return { ext: 'png', format: 'png' };
  }
  return extensionForMimeType(blob?.type);
}

/**
 * Uploads a blob to the 1forall image library and returns its `uploaded_image_url`.
 *
 * @param {Blob} blob
 * @param {{ title?: string, filename?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function uploadImageToLibrary(blob, { title = 'Uploaded Image', filename, signal } = {}) {
  const { ext, format } = resolveUploadFormat(blob, filename);
  const fieldName = process.env.ONE_FOR_ALL_UPLOAD_FIELD || 'file';
  const formData = new FormData();
  formData.append('title', buildOneForAllTitle(title, 'Uploaded Image'));
  formData.append('format', format);
  formData.append(fieldName, blob, filename ? String(filename) : `upload.${ext}`);

  const data = await callOneForAll('/v1/external/image/upload/', {
    method: 'POST',
    body: formData,
    idempotent: false,
    signal,
  });
  const url = data?.uploaded_image_url || data?.url_file || data?.source_image_path || '';
  if (!url) {
    throw new HttpError(
      502,
      '1forall.ai upload did not return an image URL',
      'UPSTREAM_API_ERROR',
      sanitizePayload(data),
    );
  }
  return url;
}

/**
 * Makes any supported image reference usable as `file_reference`: already owned
 * URLs pass through, everything else is downloaded and re-uploaded.
 *
 * @param {string} rawUrl
 * @param {{ title?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function ensureOneForAllFileReference(rawUrl, { title, signal } = {}) {
  const source = resolveOneForAllImageSource(rawUrl);
  if (!source) {
    throw new HttpError(400, 'imageUrl is required', 'INVALID_IMAGE_URL');
  }
  if (/^https?:\/\//i.test(source) && isOneForAllOwnedUrl(source)) {
    return source;
  }
  const blob = await downloadImageForUpload(source, { signal });
  return uploadImageToLibrary(blob, { title, signal });
}

/**
 * Picks the `size` code to send: an explicit supported code wins, then the
 * aspect ratio, then the catalog default.
 *
 * @param {Record<string, any>|null} entry
 * @param {{ size?: string, aspectRatio?: string }} [options]
 * @returns {string}
 */
export function pickOneForAllSize(entry, { size, aspectRatio } = {}) {
  const { sizes } = getCatalogImageFields(entry);
  const enabled = sizes.filter((item) => item?.code && item.enabled !== false);
  const codes = enabled.map((item) => item.code);

  if (size && codes.includes(String(size))) return String(size);
  if (aspectRatio) {
    if (codes.includes(String(aspectRatio))) return String(aspectRatio);
    const ratioMatch = enabled.find((item) => item.ratio === String(aspectRatio));
    if (ratioMatch) return ratioMatch.code;
  }

  if (size && /^\d+x\d+$/.test(String(size)) && codes.length > 0) {
    // Match a pixel size to the ratio the catalog advertises for it.
    const [wStr, hStr] = String(size).split('x');
    const w = Number(wStr);
    const h = Number(hStr);
    if (w > 0 && h > 0) {
      const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
      const d = gcd(w, h);
      const reducedRatio = `${w / d}:${h / d}`;
      const exactMatch = enabled.find((item) => item.ratio === reducedRatio || item.code === reducedRatio);
      if (exactMatch) return exactMatch.code;

      const targetAspect = w / h;
      let closest = null;
      let bestDiff = Infinity;
      for (const item of enabled) {
        const match = String(item.ratio || item.code || '').match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
        if (!match) continue;
        const rw = Number(match[1]);
        const rh = Number(match[2]);
        if (rw <= 0 || rh <= 0) continue;
        const diff = Math.abs(Math.log(targetAspect / (rw / rh)));
        if (diff < bestDiff) {
          bestDiff = diff;
          closest = item;
        }
      }
      if (closest) return closest.code;
    }
  }

  const defaultSize = enabled.find((item) => item.default);
  if (defaultSize) return defaultSize.code;
  if (codes.length > 0) return codes[0];
  return String(aspectRatio || size || '1:1');
}

/**
 * Keeps any documented image-count field within the 1..4 bound the UI and the
 * OpenAI-compatible endpoint enforce.
 */
function clampAdditionalFieldCounts(additionalFields) {
  for (const key of ['num_outputs', 'n', 'num_images', 'samples']) {
    if (additionalFields[key] === undefined) continue;
    const value = Number(additionalFields[key]);
    if (!Number.isFinite(value)) continue;
    additionalFields[key] = Math.min(Math.max(Math.round(value), 1), ONE_FOR_ALL_SYNC_MAX_IMAGES);
  }
  return additionalFields;
}

/** Converts a catalog ratio/size code into a pixel size for the sync endpoint. */
export function toOpenAiPixelSize(sizeOrRatio) {
  const value = String(sizeOrRatio || '').trim();
  if (/^\d+x\d+$/.test(value)) return value;
  if (value === 'auto') return 'auto';
  return Object.hasOwn(RATIO_TO_PIXELS, value) ? RATIO_TO_PIXELS[value] : '1024x1024';
}

/**
 * Splits canonical request params into the model's `additional_fields`.
 * Unknown parameters raise a 400 that lists what the catalog declares.
 *
 * @param {Record<string, any>|null} entry
 * @param {string} model
 * @param {Record<string, any>} [params]
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
export function buildOneForAllAdditionalFields(entry, model, params = {}, extra = {}) {
  const descriptors = describeOneForAllParams(entry);
  const byKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor]));
  const nested = {};
  const passthrough = new Set(['speed']);

  for (const [canonicalKey, rawValue] of Object.entries(params)) {
    if (rawValue === undefined || rawValue === null || rawValue === '') continue;
    if (passthrough.has(canonicalKey)) continue;
    if (['prompt', 'imageUrl', 'size', 'aspect_ratio', 'async'].includes(canonicalKey)) continue;
    if (
      canonicalKey === 'n' &&
      params.num_outputs !== undefined &&
      params.num_outputs !== null &&
      params.num_outputs !== ''
    ) {
      continue;
    }
    const effectiveCanonicalKey = canonicalKey === 'n' ? 'num_outputs' : canonicalKey;
    if (effectiveCanonicalKey === 'referenceImages' || effectiveCanonicalKey === 'reference_images') {
      const mapped = mapReferenceImages(descriptors, rawValue);
      if (mapped.issue) {
        throw invalidRequestError(`1forall.ai model "${model}" ${mapped.issue}`, 'INVALID_IMAGE_PARAMS', {
          model,
          parameter: 'referenceImages',
          max: mapped.targets.max,
        });
      }
      Object.assign(nested, mapped.values);
      continue;
    }
    const targets = Object.hasOwn(CANONICAL_TARGETS, effectiveCanonicalKey)
      ? CANONICAL_TARGETS[effectiveCanonicalKey]
      : undefined;
    if (!targets) {
      // Object.prototype member names (constructor, toString, __proto__, ...)
      // are pollution probes, not parameters: ignore them silently. Genuinely
      // unmapped canonical keys fail loudly (documented 400) instead of being
      // silently discarded while the caller believes they were applied.
      if (Object.hasOwn(Object.prototype, effectiveCanonicalKey)) {
        continue;
      }
      throw invalidRequestError(
        `${effectiveCanonicalKey} is not supported by 1forall.ai model "${model}"`,
        'INVALID_IMAGE_PARAMS',
        { model, parameter: effectiveCanonicalKey, supported: descriptors.map((d) => d.key).join(', ') },
      );
    }
    const targetKey = targets.find((key) => byKey.has(key));
    if (targetKey) {
      nested[targetKey] = rawValue;
      continue;
    }
    if (effectiveCanonicalKey === 'num_outputs') {
      continue;
    }
    throw invalidRequestError(
      `${effectiveCanonicalKey} is not supported by 1forall.ai model "${model}"`,
      'INVALID_IMAGE_PARAMS',
      { model, parameter: effectiveCanonicalKey, supported: descriptors.map((d) => d.key).join(', ') },
    );
  }

  for (const [key, rawValue] of Object.entries(extra || {})) {
    if (rawValue === undefined || rawValue === null || rawValue === '') continue;
    if (!byKey.has(key)) {
      throw invalidRequestError(
        `${key} is not a supported parameter for 1forall.ai model "${model}"`,
        'INVALID_IMAGE_PARAMS',
        { model, parameter: key, supported: descriptors.map((d) => d.key).join(', ') },
      );
    }
    nested[key] = rawValue;
  }

  if (Object.keys(nested).length === 0 && !descriptors.some((descriptor) => descriptor.required)) {
    return {};
  }

  for (const descriptor of descriptors) {
    if (!Object.hasOwn(nested, descriptor.key)) continue;
    if (descriptor.type === 'image' && typeof nested[descriptor.key] === 'string') {
      nested[descriptor.key] = unwrapAssetProxyUrl(nested[descriptor.key]);
    } else if (descriptor.type === 'array' && descriptor.itemType === 'image') {
      if (Array.isArray(nested[descriptor.key])) {
        nested[descriptor.key] = nested[descriptor.key].map((item) =>
          typeof item === 'string' ? unwrapAssetProxyUrl(item) : item,
        );
      } else if (typeof nested[descriptor.key] === 'string') {
        nested[descriptor.key] = normalizeReferenceImages(nested[descriptor.key])
          .map((item) => unwrapAssetProxyUrl(item))
          .filter(Boolean);
      }
    }
  }

  // Fill required descriptors from their catalog default (mirrors the 1min
  // builder): a field the catalog marks required AND defaulted must not 400
  // when the caller omits it.
  for (const descriptor of descriptors) {
    if (descriptor.required && !Object.hasOwn(nested, descriptor.key) && descriptor.default !== undefined) {
      nested[descriptor.key] = descriptor.default;
    }
  }

  const { values, issues } = validateParamValues(descriptors, nested);
  if (issues.length > 0) {
    throw invalidRequestError(issues[0], 'INVALID_IMAGE_PARAMS', { model, issues });
  }
  return values;
}

/**
 * @param {{
 *   entry: Record<string, any>|null,
 *   model: string,
 *   prompt: string,
 *   params?: Record<string, any>,
 *   extra?: Record<string, any>,
 * }} options
 * @returns {Record<string, any>}
 */
export function buildOneForAllTextToImageBody({ entry, model, prompt, params = {}, extra = {} }) {
  const size = pickOneForAllSize(entry, {
    size: params.size,
    aspectRatio: params.aspect_ratio,
  });
  const additionalFields = clampAdditionalFieldCounts(
    buildOneForAllAdditionalFields(entry, model, params, extra),
  );
  const body = {
    title: buildOneForAllTitle(prompt, 'Generated Image'),
    model,
    size,
    text: clampPrompt(prompt),
  };
  const speed = parseOptionalFiniteNumber(params.speed, 'speed', 'INVALID_IMAGE_PARAMS');
  if (speed !== undefined) {
    body.speed = speed;
  }
  if (Object.keys(additionalFields).length > 0) {
    body.additional_fields = additionalFields;
  }
  return body;
}

/**
 * Parses an optional finite numeric parameter while rejecting booleans, objects,
 * and whitespace strings instead of silently coercing them.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {string} errorCode
 * @returns {number | undefined}
 */
export function parseOptionalFiniteNumber(value, fieldName, errorCode) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new HttpError(400, `${fieldName} must be a finite number`, errorCode);
    }
    return parsed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  throw new HttpError(400, `${fieldName} must be a finite number`, errorCode);
}

/**
 * @param {{
 *   entry: Record<string, any>|null,
 *   model: string,
 *   prompt: string,
 *   fileReference: string,
 *   params?: Record<string, any>,
 *   extra?: Record<string, any>,
 * }} options
 * @returns {Record<string, any>}
 */
export function buildOneForAllImageToImageBody({
  entry,
  model,
  prompt,
  fileReference,
  params = {},
  extra = {},
}) {
  if (!fileReference) {
    throw new HttpError(400, 'imageUrl is required', 'INVALID_IMAGE_PARAMS');
  }
  const additionalFields = clampAdditionalFieldCounts(
    buildOneForAllAdditionalFields(entry, model, params, extra),
  );
  const body = {
    title: buildOneForAllTitle(prompt, 'Edited Image'),
    model,
    file_reference: fileReference,
    text: clampPrompt(prompt),
  };
  const speed = parseOptionalFiniteNumber(params.speed, 'speed', 'INVALID_IMAGE_PARAMS');
  if (speed !== undefined) {
    body.speed = speed;
  }
  if (Object.keys(additionalFields).length > 0) {
    body.additional_fields = additionalFields;
  }
  return body;
}

/** Flattens `url_file`, `urls` and `child_conversions` into a URL list. */
export function normalizeOneForAllOutputs(data) {
  const urls = [];
  const push = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (!urls.includes(trimmed)) urls.push(trimmed);
  };

  const pushUrls = (rawUrls) => {
    if (typeof rawUrls === 'string') {
      const trimmed = rawUrls.trim();
      if (trimmed) {
        for (const item of normalizeReferenceImages(trimmed)) {
          if (!/^data:/i.test(item) && /\s/.test(item)) {
            item.split(/\s+/).forEach(push);
          } else {
            push(item);
          }
        }
      }
    } else if (Array.isArray(rawUrls)) {
      rawUrls.forEach(push);
    }
  };

  if (typeof data?.url_file === 'string') push(data.url_file);
  pushUrls(data?.urls);

  for (const child of Array.isArray(data?.child_conversions) ? data.child_conversions : []) {
    push(child?.url_file);
    pushUrls(child?.urls);
    push(child?.uploaded_image_url);
  }

  return urls;
}

/**
 * Resolves any `IMAGE` or `ARRAY<IMAGE>` catalog fields in `extra` by
 * uploading external/data-URI assets to the 1forall library.
 *
 * @param {Record<string, any>|null} entry
 * @param {Record<string, any>|undefined} extra
 * @param {{ prompt?: string, signal?: AbortSignal, errorCode?: string }} [options]
 */
export async function resolveOneForAllExtraImageFields(entry, extra, options = {}) {
  const { prompt, signal, errorCode = 'INVALID_IMAGE_PARAMS' } = options;
  if (!extra || typeof extra !== 'object' || Object.keys(extra).length === 0) {
    return extra;
  }
  const descriptors = describeOneForAllParams(entry);
  if (descriptors.length === 0) return extra;
  const byKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor]));
  let updated = null;

  for (const [key, rawValue] of Object.entries(extra)) {
    if (rawValue === undefined || rawValue === null || rawValue === '') continue;
    if (typeof rawValue === 'string' && rawValue.trim() === '') continue;
    const descriptor = byKey.get(key);
    if (!descriptor) continue;

    if (descriptor.type === 'image' && typeof rawValue === 'string') {
      const resolved = await ensureOneForAllFileReference(rawValue, {
        title: buildOneForAllTitle(prompt, 'Extra Image'),
        signal,
      });
      if (!updated) updated = { ...extra };
      updated[key] = resolved;
    } else if (descriptor.type === 'array' && descriptor.itemType === 'image') {
      const items =
        Array.isArray(rawValue) || typeof rawValue === 'string' ? normalizeReferenceImages(rawValue) : null;
      if (items && items.length > 32) {
        throw invalidRequestError(`1forall.ai parameter "${key}" exceeds maximum of 32 items`, errorCode, {
          parameter: key,
          max: 32,
        });
      }
      if (items && items.length > 0) {
        const resolvedItems = await Promise.all(
          items.map((item) =>
            ensureOneForAllFileReference(String(item).trim(), {
              title: buildOneForAllTitle(prompt, 'Extra Image'),
              signal,
            }),
          ),
        );
        if (!updated) updated = { ...extra };
        updated[key] = resolvedItems;
      }
    }
  }
  return updated || extra;
}

/** Maximum image count the synchronous OpenAI-compatible endpoint accepts. */
export const ONE_FOR_ALL_SYNC_MAX_IMAGES = 4;
