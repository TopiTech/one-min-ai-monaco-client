import express from 'express';
import { z } from 'zod';
import { HttpError } from '../../utils/errors.js';
import { assertCapability, getProvider, resolveProviderId } from '../../providers/index.js';
import { unwrapAssetProxyUrl } from '../../utils/asset-utils.js';
import {
  bindRequestAbortSignal,
  booleanFlagInput,
  handleAbortedOrNext,
  optionalNumberInput,
  optionalTrimmedString,
} from './utils.js';

const router = express.Router();

const videoAdditionalPrimitiveSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean()]);

const videoAdditionalFieldValueSchema = z.union([
  videoAdditionalPrimitiveSchema,
  z.array(videoAdditionalPrimitiveSchema).max(16, 'additionalFields array exceeds 16 items'),
]);

const videoAdditionalFieldsSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'additionalFields must be an object',
      });
      return;
    }
    const ownKeys = Object.getOwnPropertyNames(raw);
    if (ownKeys.length > 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'additionalFields exceeds 32 entries',
      });
      return;
    }
    for (const key of ownKeys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid additionalFields key: ${key}`,
        });
        return;
      }
    }
  })
  .pipe(
    z
      .record(
        z.string().min(1).max(100, 'additionalFields key exceeds 100 characters'),
        videoAdditionalFieldValueSchema,
      )
      .superRefine((obj, ctx) => {
        if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > 16 * 1024) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'additionalFields exceeds 16KB size limit',
          });
        }
      }),
  );

const videoGenerateSchema = z
  .object({
    provider: z.enum(['1min', '1forall']).optional(),
    prompt: z
      .preprocess((v) => (v === undefined || v === null ? '' : v), z.string().max(20_000))
      .optional()
      .default(''),
    imageUrl: z
      .preprocess((v) => (v === undefined || v === null ? '' : v), z.string().max(4096))
      .optional()
      .default(''),
    model: optionalTrimmedString(200, 'model is too long'),
    aspect_ratio: z.string().max(32, 'aspect_ratio is too long').default('16:9'),
    // No route-level defaults for duration/resolution/audio: providers apply
    // their own defaults, and presence must mean "explicitly requested" so
    // providers that consume these fields natively (1forall additional_fields)
    // only receive them when the caller actually sent them.
    duration: optionalNumberInput(
      z
        .number({ message: 'duration must be a number' })
        .int('duration must be an integer')
        .min(1, 'duration must be between 1 and 60 seconds')
        .max(60, 'duration must be between 1 and 60 seconds')
        .optional(),
    ),
    resolution: z.string().max(32).optional(),
    audio: booleanFlagInput(undefined),
    negativePrompt: optionalTrimmedString(5000),
    mode: optionalTrimmedString(32),
    version: optionalTrimmedString(32),
    speed: optionalNumberInput(z.number().min(0.1).max(10).optional()),
    additionalFields: videoAdditionalFieldsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.prompt.trim() && !data.imageUrl.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'prompt or imageUrl is required',
      });
    }
  });

router.post('/generate', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const parsed = videoGenerateSchema.safeParse(req.body);
    if (!parsed.success) {
      return next(
        new HttpError(400, parsed.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }

    const data = parsed.data;
    const providerId = resolveProviderId(data.provider);
    assertCapability(providerId, 'videoGeneration', 'Video generation');
    if (data.imageUrl.trim()) {
      assertCapability(providerId, 'imageToVideo', 'Image-to-Video');
    }

    const rawImageUrl = data.imageUrl.trim();
    const resolvedImageUrl =
      rawImageUrl && providerId === '1forall' ? unwrapAssetProxyUrl(rawImageUrl) : rawImageUrl;

    const provider = getProvider(providerId);
    const result = await provider.generateVideo({
      prompt: data.prompt.trim(),
      imageUrl: resolvedImageUrl || undefined,
      model: data.model,
      aspect_ratio: data.aspect_ratio,
      duration: data.duration,
      resolution: data.resolution,
      audio: data.audio,
      negativePrompt: data.negativePrompt,
      mode: data.mode,
      version: data.version,
      speed: data.speed,
      additionalFields: data.additionalFields,
      signal: controller.signal,
    });

    res.json(result);
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

export default router;
