import { serverConfig } from '../config/server.js';

/**
 * Checks whether a parsed URL targets one of the given AWS S3 buckets via
 * virtual-hosted or path-style S3 endpoints (optionally exact bucket host).
 *
 * @param {URL} parsed
 * @param {string[]} buckets
 * @param {{ allowExactHost?: boolean, allowDashRegion?: boolean }} [options]
 * @returns {boolean}
 */
export function isS3BucketUrl(parsed, buckets, { allowExactHost = false, allowDashRegion = false } = {}) {
  if (!parsed || !Array.isArray(buckets) || buckets.length === 0) return false;
  const regionSep = allowDashRegion ? '[.-]' : '\\.';
  const pathStyleRe = new RegExp(`^s3(?:${regionSep}[\\w-]+)?\\.amazonaws\\.com$`, 'i');

  for (const bucket of buckets) {
    if (!bucket) continue;
    const escapedBucket = bucket.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const isVirtualHostS3 =
      (allowExactHost && parsed.hostname.toLowerCase() === bucket.toLowerCase()) ||
      new RegExp(`^${escapedBucket}\\.s3(?:${regionSep}[\\w-]+)?\\.amazonaws\\.com$`, 'i').test(
        parsed.hostname,
      ) ||
      new RegExp(`^${escapedBucket}\\.s3-accelerate\\.amazonaws\\.com$`, 'i').test(parsed.hostname) ||
      new RegExp(`^${escapedBucket}\\.s3\\.dualstack\\.[\\w-]+\\.amazonaws\\.com$`, 'i').test(
        parsed.hostname,
      );
    const isPathStyleS3 =
      pathStyleRe.test(parsed.hostname) &&
      (parsed.pathname === `/${bucket}` || parsed.pathname.startsWith(`/${bucket}/`));
    if (isVirtualHostS3 || isPathStyleS3) {
      return true;
    }
  }
  return false;
}

function hasDisallowedProxyKeyChar(value) {
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch <= 0x1f || ch === 0x7f || ch === 0x3f || ch === 0x23 || ch === 0x5c) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a proxy `key` parameter is safe to append to the asset base URL.
 * Rejects control characters, `?`, `#`, `\`, path-traversal segments (`.`, `..`)
 * across repeated percent-decoding passes, and malformed or over-encoded escapes.
 * @param {unknown} key
 * @returns {boolean}
 */
export function isSafeAssetProxyKey(key) {
  if (typeof key !== 'string' || !key || key.length > 2048) return false;
  let decoded = key;
  for (let pass = 0; pass < 4; pass++) {
    if (hasDisallowedProxyKeyChar(decoded)) return false;
    if (decoded.split('/').some((segment) => segment === '..' || segment === '.')) return false;
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return false;
    }
    if (next === decoded) return true;
    decoded = next;
  }
  // Still encoded after four passes: refuse rather than guess what a server
  // further down the chain would decode it to.
  return false;
}

/**
 * Unwraps an internal `/api/assets/proxy?url=...` reference back to its decoded
 * upstream HTTPS/HTTP URL so external provider endpoints (e.g. 1forall.ai) receive
 * the public asset URL rather than an unresolvable localhost-relative proxy path.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function unwrapAssetProxyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/api/assets/proxy')) return trimmed;
  try {
    const parsedProxy = new URL(trimmed, 'http://localhost');
    if (parsedProxy.pathname === '/api/assets/proxy') {
      const urlParam = parsedProxy.searchParams.get('url');
      if (urlParam && /^https?:\/\//i.test(urlParam.trim())) {
        return urlParam.trim();
      }
      const keyParam = parsedProxy.searchParams.get('key');
      if (keyParam && keyParam.trim()) {
        const trimmedKey = keyParam.trim();
        if (isSafeAssetProxyKey(trimmedKey)) {
          return `${serverConfig.assetBaseUrl.replace(/\/$/, '')}/${trimmedKey.replace(/^\//, '')}`;
        }
      }
    }
  } catch {
    // ignore malformed proxy URL and return original
  }
  return trimmed;
}

const MAX_EXTRACT_ASSET_DEPTH = 5;

/**
 * Extracts a 1min.ai asset key from various URL formats.
 * Handles local proxy URLs, full HTTP/HTTPS URLs, and bare keys.
 *
 * @param {string} imageUrl - The image URL or asset key to extract from.
 * @param {number} [depth] - Internal recursion depth guard.
 * @returns {string} The extracted asset key.
 */
export function extractAssetKey(imageUrl, depth = 0) {
  if (!imageUrl || typeof imageUrl !== 'string') return imageUrl;

  let decoded = imageUrl.trim();
  if (!decoded) return '';

  // Handle local proxy URLs
  if (depth < MAX_EXTRACT_ASSET_DEPTH && decoded.startsWith('/api/assets/proxy')) {
    try {
      const parsedProxy = new URL(decoded, 'http://localhost');
      if (parsedProxy.pathname === '/api/assets/proxy') {
        const keyParam = parsedProxy.searchParams.get('key');
        const urlParam = parsedProxy.searchParams.get('url');
        if (keyParam) {
          return extractAssetKey(keyParam, depth + 1);
        }
        if (urlParam) {
          return extractAssetKey(urlParam, depth + 1);
        }
      }
    } catch {
      // ignore
    }
  }

  // Handle full HTTP/HTTPS URLs
  if (/^https?:\/\//i.test(decoded)) {
    try {
      const parsed = new URL(decoded);
      const s3Bucket = serverConfig.s3Bucket;
      if (
        isS3BucketUrl(parsed, [s3Bucket], { allowExactHost: true }) &&
        /^s3(?:\.[\w-]+)?\.amazonaws\.com$/i.test(parsed.hostname)
      ) {
        if (parsed.pathname === `/${s3Bucket}`) {
          return '';
        }
        if (parsed.pathname.startsWith(`/${s3Bucket}/`)) {
          return parsed.pathname.substring(`/${s3Bucket}/`.length);
        }
      }
      if (isS3BucketUrl(parsed, [s3Bucket], { allowExactHost: true })) {
        return parsed.pathname.replace(/^\//, '');
      }
    } catch {
      // ignore
    }
  }

  return decoded.replace(/^\//, '');
}
