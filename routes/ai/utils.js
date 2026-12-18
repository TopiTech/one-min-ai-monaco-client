import { serverConfig } from '../../config/server.js';
import { sendJsonError } from '../../utils/errors.js';
import { z } from 'zod';

export function getDefaultModel(type) {
  if (type === 'CODE_GENERATOR') return serverConfig.defaultCodeModel;
  if (type === 'IMAGE_GENERATOR') return serverConfig.defaultImageModel;
  if (type === 'IMAGE_EDITOR') return serverConfig.defaultImageEditorModel;
  return serverConfig.defaultChatModel;
}

/**
 * Strictly parses optional numeric inputs for Zod schemas without coercing
 * `null`, whitespace-only strings, or booleans into `0` or `1`.
 *
 * @template {z.ZodTypeAny} T
 * @param {T} schema
 */
export function optionalNumberInput(schema) {
  return z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed === '') return undefined;
      // Plain decimal only: `Number('0x10')` is 16 and `Number('1e3')` is 1000,
      // so a raw conversion accepted number spellings the documented bounds
      // never meant to allow. Returning the string lets Zod produce a type error.
      if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return val;
      return Number(trimmed);
    }
    if (typeof val === 'number') return val;
    return val;
  }, schema);
}

/**
 * Normalizes optional string fields by trimming surrounding whitespace and
 * collapsing empty strings or null to `undefined` while preserving type errors.
 *
 * @param {number} [maxLength=200]
 * @param {string} [tooLongMessage]
 */
export function optionalTrimmedString(maxLength = 200, tooLongMessage) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }
      return val;
    },
    tooLongMessage
      ? z.string().max(maxLength, tooLongMessage).optional()
      : z.string().max(maxLength).optional(),
  );
}

/**
 * Strictly parses boolean flags while honoring an explicit default when omitted/empty.
 * Rejects non-boolean types or arbitrary strings instead of silently coercing them to false.
 *
 * @param {boolean} [defaultValue=false]
 */
export function booleanFlagInput(defaultValue = false) {
  return z.preprocess((val) => {
    if (val === undefined || val === null) return defaultValue;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const trimmed = val.trim().toLowerCase();
      if (trimmed === '') return defaultValue;
      if (trimmed === 'true') return true;
      if (trimmed === 'false') return false;
    }
    return val;
  }, z.boolean().default(defaultValue));
}

/**
 * Strictly parses optional boolean flags, returning `undefined` when omitted,
 * null, or blank so provider/catalog defaults remain intact.
 */
export function optionalBooleanFlagInput() {
  return z.preprocess((val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const trimmed = val.trim().toLowerCase();
      if (trimmed === '') return undefined;
      if (trimmed === 'true') return true;
      if (trimmed === 'false') return false;
    }
    return val;
  }, z.boolean().optional());
}

/**
 * Binds an AbortController to `res` close before headers finish so upstream
 * calls abort promptly on client disconnect, with a cleanup callback for finally.
 *
 * @param {import('express').Response} res
 */
export function bindRequestAbortSignal(res) {
  const controller = new AbortController();
  if ((res.destroyed || res.closed) && !res.writableEnded) {
    controller.abort();
    return { controller, signal: controller.signal, cleanup: () => {} };
  }
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on('close', onClose);
  const cleanup = () => res.off?.('close', onClose);
  return { controller, signal: controller.signal, cleanup };
}

/**
 * Normalizes caught route errors with client-abort handling: skips closed
 * sockets, maps pre-header client aborts to 499, and forwards remaining errors.
 *
 * @param {unknown} err
 * @param {AbortController} controller
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function handleAbortedOrNext(err, controller, res, next) {
  if (controller.signal.aborted && (res.writableEnded || res.destroyed)) return;
  if (controller.signal.aborted && !res.headersSent) {
    sendJsonError(res, 499, 'Client Closed Request', 'CLIENT_CLOSED_REQUEST');
    return;
  }
  next(err);
}

export const outputCompressionSchema = z
  .preprocess(
    (val) => {
      if (val === undefined || val === null || val === '' || (typeof val === 'string' && val.trim() === '')) {
        return undefined;
      }
      return val;
    },
    z
      .unknown()
      .superRefine((val, ctx) => {
        if (val === undefined) return;
        if (typeof val !== 'number' && typeof val !== 'string') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'output_compression must be a finite number',
          });
          return;
        }
        const trimmed = typeof val === 'string' ? val.trim() : null;
        if (trimmed !== null && !/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'output_compression must be a finite number',
          });
          return;
        }
        const n = trimmed !== null ? Number(trimmed) : Number(val);
        if (isNaN(n) || !Number.isFinite(n)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'output_compression must be a finite number',
          });
          return;
        }
        if (!Number.isInteger(n) || n < 0 || n > 100) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'output_compression must be an integer between 0 and 100',
          });
        }
      })
      .transform((val) => {
        if (val === undefined) return undefined;
        return typeof val === 'string' ? Number(val.trim()) : Number(val);
      }),
  )
  .optional();
