import { serverConfig } from '../config/server.js';
import { isS3BucketUrl } from '../utils/asset-utils.js';
import { sendJsonError } from '../utils/errors.js';

export class ProxySizeLimitError extends Error {
  constructor(limitBytes) {
    super(`Asset proxy response exceeds maximum size of ${limitBytes} bytes`);
    this.name = 'ProxySizeLimitError';
    this.status = 413;
    this.code = 'ASSET_PROXY_RESPONSE_TOO_LARGE';
  }
}

export function buildAssetProxyAbortSignal(timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    isTimedOut: () => timedOut,
    clear: () => clearTimeout(timeoutId),
  };
}

/**
 * A proxy `key` is interpolated into `${assetBaseUrl}/${key}`. Reject keys
 * that could escape the asset origin's path space (`.`/`..` segments) or
 * smuggle a query/fragment/backslash into the composed URL. Legitimate
 * 1min.ai asset keys are plain S3-style paths (`images/abc.png`).
 *
 * Segments are checked after repeatedly percent-decoding: the WHATWG URL
 * parser normalizes `%2e%2e` / `%2e` to `..` / `.`, so a literal-only check
 * would let `images/%2e%2e/%2e%2e/secret` reach `/secret` on the asset host.
 * A malformed escape sequence is rejected too: the parser keeps it literal,
 * but deciding which half of a mixed string it decodes is exactly the kind
 * of ambiguity this guard must not have.
 * @param {unknown} key
 * @returns {boolean}
 */
export function isSafeAssetProxyKey(key) {
  if (typeof key !== 'string' || !key || key.length > 2048) return false;
  let decoded = key;
  for (let pass = 0; pass < 4; pass++) {
    // eslint-disable-next-line no-control-regex
    if (/[?#\\\u0000-\u001f\u007f]/.test(decoded)) return false;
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

export function parseContentLength(value) {
  if (!value) return null;
  // HTTP Content-Length is `1*DIGIT`; Number() would also accept '1e3',
  // '3.0', hex, and surrounding-garbage forms that must be treated as
  // absent rather than as a byte count we then forward upstream.
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

export function createByteLimitTransform(limitBytes) {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk?.byteLength ?? chunk?.length ?? 0;
      if (total > limitBytes) {
        throw new ProxySizeLimitError(limitBytes);
      }
      controller.enqueue(chunk);
    },
  });
}

export function isTrustedAssetUrl(parsed) {
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return false;
  }
  const allowedOrigins = [
    new URL(serverConfig.assetBaseUrl).origin,
    new URL(serverConfig.apiBaseUrl).origin,
    new URL(serverConfig.oneForAllApiBaseUrl).origin,
    'https://storage.1min.ai',
  ];

  if (allowedOrigins.includes(parsed.origin)) {
    return true;
  }

  // Cloud S3 buckets are only trusted over standard HTTPS without custom ports.
  if (parsed.protocol !== 'https:' || parsed.port !== '') {
    return false;
  }

  if (serverConfig.s3Bucket && isS3BucketUrl(parsed, [serverConfig.s3Bucket])) {
    return true;
  }

  const oneForAllBuckets = Array.isArray(serverConfig.oneForAllS3Buckets)
    ? serverConfig.oneForAllS3Buckets.filter(Boolean)
    : [];

  return isS3BucketUrl(parsed, oneForAllBuckets, { allowDashRegion: true });
}

export async function assetProxyHandler(req, res, next) {
  let abort = null;
  const clientClosedRef = { value: false };
  try {
    const { url: rawUrl, key: rawKey } = req.query;
    if (
      (rawUrl !== undefined && typeof rawUrl !== 'string') ||
      (rawKey !== undefined && typeof rawKey !== 'string')
    ) {
      return sendJsonError(res, 400, 'url and key must be strings', 'INVALID_ASSET_QUERY');
    }
    const url = typeof rawUrl === 'string' ? rawUrl : '';
    const key = typeof rawKey === 'string' ? rawKey : '';
    if (!url && !key) {
      return sendJsonError(res, 400, 'url or key is required', 'INVALID_ASSET_QUERY');
    }

    let targetUrl = url;
    if (!targetUrl && key) {
      if (!isSafeAssetProxyKey(key)) {
        return sendJsonError(res, 400, 'Invalid asset key', 'INVALID_ASSET_KEY');
      }
      targetUrl = `${serverConfig.assetBaseUrl}/${key.replace(/^\//, '')}`;
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return sendJsonError(res, 400, 'Invalid URL format', 'INVALID_ASSET_URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return sendJsonError(
        res,
        400,
        'Only http and https protocols are supported',
        'UNSUPPORTED_ASSET_PROTOCOL',
      );
    }

    if (!isTrustedAssetUrl(parsed)) {
      return sendJsonError(res, 403, 'Access denied: Untrusted asset host', 'UNTRUSTED_ASSET_HOST');
    }

    abort = buildAssetProxyAbortSignal(serverConfig.assetProxyTimeoutMs);
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosedRef.value = true;
        abort.abort();
      }
    };
    res.on?.('close', onClose);

    let response;
    let currentUrl = targetUrl;
    let redirectCount = 0;
    const MAX_REDIRECTS = 3;

    try {
      while (true) {
        try {
          /** @type {RequestInit} */
          const fetchOpts = { signal: abort.signal, redirect: 'manual' };
          if (req.headers?.range) {
            fetchOpts.headers = { Range: String(req.headers.range) };
          }
          response = await fetch(currentUrl, fetchOpts);
        } catch (err) {
          if (clientClosedRef.value || res.destroyed || res.writableEnded) {
            return;
          }
          if (err?.name === 'AbortError' || abort.isTimedOut()) {
            return sendJsonError(res, 504, 'Asset proxy request timed out', 'ASSET_PROXY_TIMEOUT');
          }
          throw err;
        }

        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
          const locationHeader = response.headers.get('location');
          await response.body?.cancel?.().catch(() => {});
          redirectCount++;
          if (redirectCount > MAX_REDIRECTS) {
            return sendJsonError(
              res,
              502,
              'Too many redirects from upstream asset host',
              'ASSET_PROXY_TOO_MANY_REDIRECTS',
            );
          }
          let redirectTarget;
          try {
            redirectTarget = new URL(locationHeader, currentUrl);
          } catch {
            return sendJsonError(
              res,
              502,
              'Invalid redirect location from upstream',
              'ASSET_PROXY_INVALID_REDIRECT',
            );
          }
          if (!isTrustedAssetUrl(redirectTarget)) {
            return sendJsonError(
              res,
              403,
              'Access denied: Untrusted redirect host',
              'UNTRUSTED_REDIRECT_HOST',
            );
          }
          currentUrl = redirectTarget.toString();
          continue;
        }
        break;
      }

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return sendJsonError(
          res,
          response.status,
          `Failed to fetch asset: ${response.statusText}`,
          'ASSET_FETCH_FAILED',
        );
      }

      const contentLength = parseContentLength(response.headers.get('content-length'));
      if (contentLength !== null && contentLength > serverConfig.assetProxyMaxSize) {
        await response.body?.cancel?.().catch(() => {});
        return sendJsonError(res, 413, 'Asset proxy response too large', 'ASSET_PROXY_RESPONSE_TOO_LARGE');
      }

      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const normalizedMime = contentType.split(';')[0].trim().toLowerCase();
      if (
        /^(?:text\/html|application\/(?:x-)?(?:javascript|ecmascript)|text\/(?:javascript|ecmascript|xsl)|multipart\/x-mixed-replace|text\/xml|application\/xml)$/i.test(
          normalizedMime,
        ) ||
        /\+xml$/i.test(normalizedMime)
      ) {
        await response.body?.cancel?.().catch(() => {});
        return sendJsonError(
          res,
          403,
          'Unsupported content type from upstream',
          'UNSUPPORTED_ASSET_CONTENT_TYPE',
        );
      }
      const isInlineSafeMedia =
        /^image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/.test(normalizedMime) ||
        normalizedMime.startsWith('video/') ||
        normalizedMime.startsWith('audio/') ||
        normalizedMime === 'application/pdf';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', isInlineSafeMedia ? 'inline' : 'attachment');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300, stale-while-revalidate=600');
      const acceptRanges = response.headers.get('accept-ranges');
      if (acceptRanges) {
        res.setHeader('Accept-Ranges', acceptRanges);
      }
      if (
        !response.headers.get('content-encoding') &&
        contentLength !== null &&
        Number.isFinite(contentLength) &&
        contentLength >= 0
      ) {
        res.setHeader('Content-Length', String(contentLength));
      }
      if (response.status === 206) {
        res.status(206);
        const contentRange = response.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);
      }

      if (response.body) {
        const limitedBody = response.body.pipeThrough(
          createByteLimitTransform(serverConfig.assetProxyMaxSize),
        );
        const reader = limitedBody.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (clientClosedRef.value || res.destroyed || res.writableEnded) {
              await reader.cancel().catch(() => {});
              return;
            }
            if (value && value.byteLength > 0) {
              const canContinue = res.write(value);
              if (!canContinue && res.once) {
                if (
                  !abort.signal?.aborted &&
                  !clientClosedRef.value &&
                  !res.destroyed &&
                  !res.writableEnded
                ) {
                  await new Promise((resolve) => {
                    const doneWait = () => {
                      res.off?.('drain', doneWait);
                      res.off?.('close', doneWait);
                      res.off?.('error', doneWait);
                      abort.signal?.removeEventListener?.('abort', doneWait);
                      resolve(undefined);
                    };
                    res.once('drain', doneWait);
                    res.once('close', doneWait);
                    res.once('error', doneWait);
                    abort.signal?.addEventListener?.('abort', doneWait, { once: true });
                    if (
                      abort.signal?.aborted ||
                      clientClosedRef.value ||
                      res.destroyed ||
                      res.writableEnded
                    ) {
                      doneWait();
                    }
                  });
                }
                if (abort.signal?.aborted || clientClosedRef.value || res.destroyed || res.writableEnded) {
                  await reader.cancel().catch(() => {});
                  if (abort.signal?.aborted && !res.destroyed && !res.writableEnded) {
                    res.destroy();
                  }
                  return;
                }
              }
            }
          }
          res.end();
        } catch (streamErr) {
          await reader.cancel().catch(() => {});
          throw streamErr;
        }
      } else {
        res.end();
      }
    } finally {
      res.off?.('close', onClose);
      abort.clear();
    }
  } catch (err) {
    if (clientClosedRef.value || res.destroyed || res.writableEnded) {
      return;
    }
    const clearResponseStreamHeaders = () => {
      res.removeHeader?.('Content-Type');
      res.removeHeader?.('Content-Length');
      res.removeHeader?.('Content-Disposition');
      res.removeHeader?.('Content-Range');
      res.removeHeader?.('Accept-Ranges');
      res.removeHeader?.('Cache-Control');
    };
    if (!res.headersSent) {
      clearResponseStreamHeaders();
    }
    if (err?.name === 'ProxySizeLimitError') {
      if (!res.headersSent) {
        return sendJsonError(
          res,
          err.status,
          'Asset proxy response too large',
          'ASSET_PROXY_RESPONSE_TOO_LARGE',
        );
      }
      res.destroy(err);
      return;
    }
    if ((err?.name === 'AbortError' || abort?.isTimedOut?.()) && !res.headersSent) {
      return sendJsonError(res, 504, 'Asset proxy request timed out', 'ASSET_PROXY_TIMEOUT');
    }
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    next(err);
  }
}
