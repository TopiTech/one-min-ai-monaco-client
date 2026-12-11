export class HttpError extends Error {
  constructor(status, message, code = 'UNKNOWN_ERROR', payload = null) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.payload = payload;
    /** @type {string|undefined} */
    this.field = undefined;
  }
}

export class BadRequestError extends HttpError {
  constructor(message = 'Bad Request', code = 'BAD_REQUEST') {
    super(400, message, code);
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'Unauthorized', code = 'UNAUTHORIZED') {
    super(401, message, code);
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'Forbidden', code = 'FORBIDDEN') {
    super(403, message, code);
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Not Found', code = 'NOT_FOUND') {
    super(404, message, code);
  }
}

export class PayloadTooLargeError extends HttpError {
  constructor(message = 'Payload Too Large', code = 'PAYLOAD_TOO_LARGE') {
    super(413, message, code);
  }
}

export class UnsupportedMediaTypeError extends HttpError {
  constructor(message = 'Unsupported Media Type', code = 'UNSUPPORTED_MEDIA_TYPE') {
    super(415, message, code);
  }
}

export class BadGatewayError extends HttpError {
  constructor(message = 'Bad Gateway', code = 'BAD_GATEWAY') {
    super(502, message, code);
  }
}

export class GatewayTimeoutError extends HttpError {
  constructor(message = 'Gateway Timeout', code = 'GATEWAY_TIMEOUT') {
    super(504, message, code);
  }
}

const STATUS_ERROR_CODES = Object.freeze({
  400: 'INVALID_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  408: 'REQUEST_TIMEOUT',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'TOO_MANY_REQUESTS',
  499: 'CLIENT_CLOSED_REQUEST',
  500: 'INTERNAL_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
});

/**
 * Default machine-readable code for an HTTP status. Every JSON error body the
 * API returns carries a `code`, so callers can branch on it without parsing
 * message text; this keeps that guarantee for call sites that have no more
 * specific code.
 *
 * @param {number} status
 * @returns {string}
 */
export function defaultErrorCodeForStatus(status) {
  const numericStatus = Number(status);
  if (STATUS_ERROR_CODES[numericStatus]) return STATUS_ERROR_CODES[numericStatus];
  return numericStatus >= 500 ? 'INTERNAL_ERROR' : 'UNKNOWN_ERROR';
}

/**
 * Builds the canonical JSON error body: `{ error, code }` plus optional extra
 * fields (e.g. `details`, `hint`).
 *
 * @param {string} message
 * @param {string} [code]
 * @param {Record<string, unknown>} [extra]
 * @returns {{ error: string, code: string } & Record<string, unknown>}
 */
export function buildErrorBody(message, code, extra) {
  /** @type {{ error: string, code: string } & Record<string, unknown>} */
  const body = {
    error: typeof message === 'string' && message ? message : 'Internal Server Error',
    code: typeof code === 'string' && code ? code : 'UNKNOWN_ERROR',
  };
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    Object.assign(body, extra);
  }
  return body;
}

/**
 * Sends the canonical JSON error body. Hand-rolled `res.status().json({ error })`
 * responses used to omit `code`, which made the API contract depend on which
 * layer produced the failure.
 *
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} message
 * @param {string} [code]
 * @param {Record<string, unknown>} [extra]
 */
export function sendJsonError(res, status, message, code, extra) {
  const numericStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
  res
    .status(numericStatus)
    .json(buildErrorBody(message, code || defaultErrorCodeForStatus(numericStatus), extra));
  return res;
}

/**
 * Builds a 400 error for request validation failures. The message is repeated
 * inside `payload` because the global error handler prefers `payload.message`
 * when sanitizing responses — without it a validation reason would be replaced
 * by the generic upstream-error text.
 *
 * @param {string} message
 * @param {string} [code]
 * @param {Record<string, unknown>} [details]
 */
export function invalidRequestError(message, code = 'INVALID_REQUEST', details = {}) {
  return new HttpError(400, message, code, { message, ...details });
}

/**
 * Determines whether the request originates from loopback both by peer socket
 * address and Host header (ignoring spoofed Host headers from remote peers).
 *
 * @param {import('express').Request | undefined} req
 * @returns {boolean}
 */
export function isLocalRequest(req) {
  if (!req) return false;
  const host = req.get?.('host') || '';
  const hostMatch = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i.exec(host);
  if (!hostMatch) return false;
  if (hostMatch[2] !== undefined) {
    const port = Number(hostMatch[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  const forwardedFor = req.get?.('x-forwarded-for');
  if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
    return false;
  }
  const remote = req.socket?.remoteAddress || req.ip || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

/**
 * Determines whether an error's message text can be exposed to the caller
 * (safe for client 4xx, non-production, or localhost requests).
 *
 * @param {number} status
 * @param {import('express').Request | undefined} req
 * @returns {boolean}
 */
export function shouldExposeErrorText(status, req) {
  const isDev = process.env.NODE_ENV === 'development';
  const exposeByEnv = String(process.env.EXPOSE_ERROR_DETAILS || '').toLowerCase() === 'true';
  const isProduction = process.env.NODE_ENV === 'production' || (!process.env.NODE_ENV && !exposeByEnv);
  const isLocalHost = isDev || isLocalRequest(req);
  return status < 500 || !isProduction || exposeByEnv || isLocalHost;
}
