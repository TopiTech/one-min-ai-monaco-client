import helmet from 'helmet';
import crypto from 'crypto';
import logger from '../utils/logger.js';
import { sendJsonError } from '../utils/errors.js';
import { isAndroidPlatform, isTrustTlsProxy, shouldUseHttpsOnlyHeaders } from '../config/server.js';

const customOrigins = (process.env.ALLOWED_CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const ALLOWED_CORS_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';
const ALLOWED_CORS_HEADERS = 'Content-Type, x-local-bff-token';

// Parse custom origins into normalized origin strings for reliable comparison.
// Supports both full URLs (http://myapp.local:8080) and bare hosts (myapp.local).
const normalizedCustomOrigins = customOrigins
  .map((o) => {
    try {
      const u = new URL(o.includes('://') ? o : `http://${o}`);
      return u.origin;
    } catch {
      return null;
    }
  })
  .filter(Boolean);

function isValidPortString(portStr) {
  if (!portStr) return true;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isAllowedHostHeader(hostStr) {
  const localHostMatch = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(hostStr || '');
  if (localHostMatch) return isValidPortString(localHostMatch[1]);
  const normalizedHost = String(hostStr).toLowerCase();
  for (const o of customOrigins) {
    try {
      if (new URL(o.includes('://') ? o : `http://${o}`).host.toLowerCase() === normalizedHost) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function isAllowedOriginStr(originStr) {
  if (!originStr || typeof originStr !== 'string') return false;
  const localOriginMatch = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i.exec(originStr);
  if (localOriginMatch) return isValidPortString(localOriginMatch[1]);
  if (/^https?:\/\//i.test(originStr)) {
    try {
      const parsed = new URL(originStr);
      // Require an exact canonical origin string (no trailing slash, path, query, hash, or credentials)
      if (
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash ||
        originStr.endsWith('/')
      ) {
        return false;
      }
      if (normalizedCustomOrigins.includes(parsed.origin)) return true;
      return customOrigins.some((o) => o.toLowerCase() === parsed.origin);
    } catch {
      return false;
    }
  }
  // Fallback: exact match against raw custom origins
  return customOrigins.includes(originStr);
}

// Host header validation to prevent DNS Rebinding
export function hostHeaderValidation(req, res, next) {
  const host = req.get('host');
  if (!host) {
    return sendJsonError(res, 400, 'Host header is required', 'MISSING_HOST_HEADER');
  }
  if (!isAllowedHostHeader(host)) {
    logger.warn('Blocked request with suspicious Host header', { host });
    return sendJsonError(res, 403, 'Access denied: Invalid Host header', 'INVALID_HOST_HEADER');
  }
  next();
}

// Per-request nonce middleware
export function generateNonce(req, res, next) {
  res.locals.nonce = crypto.randomBytes(16).toString('base64');
  next();
}

// CSP configuration middleware
// SEC: script-src uses nonce-based policy. When a nonce is present,
// 'unsafe-inline' is ignored by browsers, blocking inline scripts without the nonce.
// style-src and style-src-attr require 'unsafe-inline' for Monaco's CSSOM insertRule
// and inline element.style assignments (enforced by tests/csp-style-src.test.js).
export function configureCSP() {
  const enableUpgradeInsecure =
    process.env.NODE_ENV === 'production' && !isAndroidPlatform() && isTrustTlsProxy();
  return helmet({
    contentSecurityPolicy: {
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", (_req, /** @type {any} */ res) => `'nonce-${res.locals.nonce}'`, 'blob:'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'style-src-attr': ["'unsafe-inline'"],
        // Local plain-HTTP loopback (desktop or Android WebView) must not force HTTPS
        // unless running in production behind an explicit TLS proxy (TRUST_TLS_PROXY=true).
        // null deletes helmet's default upgrade-insecure-requests directive.
        'upgrade-insecure-requests': enableUpgradeInsecure ? [] : null,
        'img-src': ["'self'", 'data:', 'https:', 'blob:'],
        'connect-src': ["'self'"],
        'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
        'object-src': ["'none'"],
        'media-src': ["'self'", 'data:', 'blob:'],
        'frame-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'worker-src': ["'self'", 'blob:'],
      },
    },
    crossOriginEmbedderPolicy: false,
    xFrameOptions: { action: 'deny' },
    // HSTS is controlled exclusively by `securityHeaders` so it is emitted
    // only in production (non-Android) environments.
    hsts: false,
  });
}

// CORS middleware
export function corsHeaders(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    if (isAllowedOriginStr(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      const existingVary = res.getHeader?.('Vary');
      if (!existingVary) {
        res.setHeader('Vary', 'Origin');
      } else {
        const varyStr = Array.isArray(existingVary) ? existingVary.join(', ') : String(existingVary);
        if (
          !varyStr
            .toLowerCase()
            .split(',')
            .map((s) => s.trim())
            .includes('origin')
        ) {
          res.setHeader('Vary', `${varyStr}, Origin`);
        }
      }
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Max-Age', '86400');
    } else {
      logger.warn('CORS request blocked from origin', { origin });
      return sendJsonError(res, 403, 'CORS request blocked: Origin not allowed', 'CORS_ORIGIN_NOT_ALLOWED');
    }
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
}

// Security headers middleware (Additional headers)
export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

  // Apply Strict-Transport-Security (HSTS) only in production when TLS is enabled
  // to avoid breaking plain-HTTP loopback environments (desktop or Android WebView).
  if (shouldUseHttpsOnlyHeaders(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}
