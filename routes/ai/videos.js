import express from 'express';
import { z } from 'zod';
import { HttpError } from '../../utils/errors.js';
import { assertCapability, getProvider, resolveProviderId } from '../../providers/index.js';
import { unwrapAssetProxyUrl } from '../../utils/asset-utils.js';
import { serverConfig } from '../../config/server.js';
import { getOneForAllVideoModel, getVideoModels } from '../../config/models.js';
import { describeOneForAllVideo, normalizeReferenceImages } from '../../services/image-schema.js';
import {
  bindRequestAbortSignal,
  handleAbortedOrNext,
  optionalBooleanFlagInput,
  optionalNumberInput,
  optionalTrimmedString,
} from './utils.js';

const router = express.Router();

const VIDEO_MODEL_MAX_LENGTH = 200;
const VIDEO_REF_MAX_LENGTH = 4096;
const VIDEO_MAX_REFERENCES = 16;
const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const videoAdditionalPrimitiveSchema = z.union([
  z.string().max(VIDEO_REF_MAX_LENGTH),
  z.number().finite(),
  z.boolean(),
]);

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
      if (FORBIDDEN_PARAM_KEYS.has(key)) {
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

const videoParamsSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'params must be an object',
      });
      return;
    }
    const ownKeys = Object.getOwnPropertyNames(raw);
    if (ownKeys.length > 64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'params exceeds 64 entries',
      });
      return;
    }
    for (const key of ownKeys) {
      if (FORBIDDEN_PARAM_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid params key: ${key}`,
        });
        return;
      }
    }
  })
  .pipe(z.record(z.string().min(1).max(100, 'params key exceeds 100 characters'), z.unknown()));

const videoRefItemSchema = z
  .string({ message: 'media reference must be a string' })
  .trim()
  .min(1, 'media reference cannot be empty')
  .max(VIDEO_REF_MAX_LENGTH, `media reference exceeds ${VIDEO_REF_MAX_LENGTH} characters`);

const videoRefListSchema = (fieldName) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string') {
        const items = normalizeReferenceImages(val);
        return items.length > 0 ? items : undefined;
      }
      return val;
    },
    z
      .array(videoRefItemSchema)
      .max(VIDEO_MAX_REFERENCES, `${fieldName} exceeds ${VIDEO_MAX_REFERENCES} items`)
      .optional(),
  );

const videoGenerateSchema = z
  .object({
    provider: z.enum(['1min', '1forall']).optional(),
    prompt: z
      .preprocess((v) => (v === undefined || v === null ? '' : v), z.string().max(20_000))
      .optional()
      .default(''),
    imageUrl: z
      .preprocess((v) => (v === undefined || v === null ? '' : v), z.string().max(VIDEO_REF_MAX_LENGTH))
      .optional()
      .default(''),
    sourceVideoPath: optionalTrimmedString(VIDEO_REF_MAX_LENGTH, 'sourceVideoPath is too long'),
    sourceAudioPath: optionalTrimmedString(VIDEO_REF_MAX_LENGTH, 'sourceAudioPath is too long'),
    firstFrameImage: optionalTrimmedString(VIDEO_REF_MAX_LENGTH, 'firstFrameImage is too long'),
    lastFrameImage: optionalTrimmedString(VIDEO_REF_MAX_LENGTH, 'lastFrameImage is too long'),
    referenceImages: videoRefListSchema('referenceImages'),
    referenceVideos: videoRefListSchema('referenceVideos'),
    referenceAudios: videoRefListSchema('referenceAudios'),
    model: optionalTrimmedString(VIDEO_MODEL_MAX_LENGTH, 'model is too long'),
    aspect_ratio: optionalTrimmedString(32, 'aspect_ratio is too long'),
    // No route-level defaults for duration/resolution/audio/aspect_ratio:
    // providers apply their own defaults, and presence must mean "explicitly
    // requested" so catalog-driven 1forall models use their catalog defaults
    // and only validate fields the caller actually sent.
    duration: optionalNumberInput(
      z
        .number({ message: 'duration must be a number' })
        .min(-1, 'duration must be between -1 and 60 seconds')
        .max(60, 'duration must be between -1 and 60 seconds')
        .optional(),
    ),
    resolution: optionalTrimmedString(32),
    audio: optionalBooleanFlagInput(),
    generateAudio: optionalBooleanFlagInput(),
    negativePrompt: optionalTrimmedString(5000),
    mode: optionalTrimmedString(64),
    version: optionalTrimmedString(32),
    fps: optionalNumberInput(
      z
        .number({ message: 'fps must be a number' })
        .int('fps must be an integer')
        .min(1, 'fps must be between 1 and 240')
        .max(240, 'fps must be between 1 and 240')
        .optional(),
    ),
    quality: optionalTrimmedString(64),
    numFrames: optionalNumberInput(
      z
        .number({ message: 'numFrames must be an integer' })
        .int('numFrames must be an integer')
        .min(1, 'numFrames must be between 1 and 10000')
        .max(10_000, 'numFrames must be between 1 and 10000')
        .optional(),
    ),
    speed: optionalNumberInput(z.number().min(0.1).max(10).optional()),
    params: videoParamsSchema.optional(),
    additionalFields: videoAdditionalFieldsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const hasMediaInput =
      Boolean(data.imageUrl.trim()) ||
      Boolean(data.firstFrameImage) ||
      Boolean(data.lastFrameImage) ||
      Boolean(data.sourceVideoPath) ||
      Boolean(data.sourceAudioPath) ||
      Boolean(data.referenceImages?.length) ||
      Boolean(data.referenceVideos?.length) ||
      Boolean(data.referenceAudios?.length) ||
      Object.keys(data.params || {}).length > 0 ||
      Object.keys(data.additionalFields || {}).length > 0;
    if (!data.prompt.trim() && !hasMediaInput) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'prompt or imageUrl is required',
      });
    }
  });

router.get('/capabilities', (req, res, next) => {
  try {
    const providerId = resolveProviderId(req.query.provider);
    let requestedModel = null;
    if (req.query.model !== undefined) {
      if (typeof req.query.model !== 'string') {
        throw new HttpError(400, 'model must be a string', 'INVALID_REQUEST');
      }
      const trimmed = req.query.model.trim();
      if (trimmed.length > VIDEO_MODEL_MAX_LENGTH) {
        throw new HttpError(400, 'model is too long', 'INVALID_REQUEST');
      }
      requestedModel = trimmed || null;
    }

    if (providerId === '1forall') {
      const model = requestedModel || serverConfig.defaultVideoModel1ForAll;
      const entry = getOneForAllVideoModel(model);
      return res.json(describeOneForAllVideo(entry, model));
    }

    const model = requestedModel || serverConfig.defaultVideoModel;
    const models = getVideoModels('1min').map((item) => item.id);
    return res.json({
      provider: '1min',
      kind: 'video',
      feature: 'TEXT_TO_VIDEO',
      labelKey: null,
      group: 'generation',
      promptParam: null,
      model,
      mode: null,
      models,
      sizes: [],
      params: [],
      referenceImages: {
        supported: false,
        max: 0,
        target: null,
        keys: [],
      },
    });
  } catch (err) {
    next(err);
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
    if (data.imageUrl.trim() || data.firstFrameImage || data.lastFrameImage) {
      assertCapability(providerId, 'imageToVideo', 'Image-to-Video');
    }

    const unwrapForOneForAll = (val) => (val && providerId === '1forall' ? unwrapAssetProxyUrl(val) : val);

    const rawImageUrl = data.imageUrl.trim();
    const resolvedImageUrl = unwrapForOneForAll(rawImageUrl) || undefined;
    const resolvedFirstFrame = unwrapForOneForAll(data.firstFrameImage);
    const resolvedLastFrame = unwrapForOneForAll(data.lastFrameImage);
    const resolvedSourceVideo = unwrapForOneForAll(data.sourceVideoPath);
    const resolvedSourceAudio = unwrapForOneForAll(data.sourceAudioPath);

    const provider = getProvider(providerId);
    const resolvedModel =
      providerId === '1forall' ? data.model || serverConfig.defaultVideoModel1ForAll : data.model;
    const entry = providerId === '1forall' ? getOneForAllVideoModel(resolvedModel) : null;

    const result = await provider.generateVideo({
      prompt: data.prompt.trim(),
      imageUrl: resolvedImageUrl,
      sourceVideoPath: resolvedSourceVideo,
      sourceAudioPath: resolvedSourceAudio,
      firstFrameImage: resolvedFirstFrame,
      lastFrameImage: resolvedLastFrame,
      referenceImages: data.referenceImages,
      referenceVideos: data.referenceVideos,
      referenceAudios: data.referenceAudios,
      model: resolvedModel,
      entry,
      aspect_ratio: data.aspect_ratio,
      duration: data.duration,
      resolution: data.resolution,
      audio: data.audio,
      generateAudio: data.generateAudio,
      negativePrompt: data.negativePrompt,
      mode: data.mode,
      version: data.version,
      fps: data.fps,
      quality: data.quality,
      numFrames: data.numFrames,
      speed: data.speed,
      params: data.params,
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
