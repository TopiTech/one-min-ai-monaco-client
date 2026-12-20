/**
 * 1forall.ai video payload construction and asset hand-off.
 *
 * Models whose catalog entry declares `additional_fields` run in catalog-strict
 * mode: normalized request fields are mapped onto the model's declared keys,
 * `IMAGE` / `ARRAY<IMAGE>` fields are ensured in the 1forall library,
 * `VIDEO` / `AUDIO` / `ARRAY<VIDEO|AUDIO|INPUT>` fields are passed as URL
 * strings without uploading, and all catalog parameters are validated.
 *
 * Models without catalog `additional_fields` (fallback catalog entries or
 * legacy uncatalogued model IDs) preserve the legacy compatibility payload
 * (`ratio`, `source_image_path`, `source_video_path`, and forwarded
 * `additional_fields`).
 */
import { invalidRequestError } from '../../utils/errors.js';
import { unwrapAssetProxyUrl } from '../../utils/asset-utils.js';
import {
  describeOneForAllParams,
  describeReferenceSupport,
  getCatalogImageFields,
  mapReferenceImages,
  normalizeReferenceImages,
  validateParamValues,
} from '../../services/image-schema.js';
import {
  buildOneForAllTitle,
  downloadImageForUpload,
  parseOptionalFiniteNumber,
  pickOneForAllSize,
  resolveOneForAllExtraImageFields,
  resolveOneForAllImageSource,
  uploadImageToLibrary,
} from './images.js';

const MAX_VIDEO_PROMPT_LENGTH = 5000;
const MAX_VIDEO_REFERENCES = 16;
const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const START_IMAGE_TARGETS = ['first_frame_image', 'start_image', 'first_frame', 'image'];
const FIRST_FRAME_TARGETS = ['first_frame_image', 'first_frame', 'start_image', 'image'];
const LAST_FRAME_TARGETS = ['last_frame_image', 'last_frame', 'end_image'];
const VIDEO_INPUT_TARGETS = ['video', 'first_clip'];
const AUDIO_INPUT_TARGETS = ['audio'];
const REFERENCE_IMAGE_ARRAY_TARGETS = ['reference_images', 'images', 'reference_image_urls'];
const REFERENCE_VIDEO_TARGETS = ['reference_videos', 'reference_video_urls'];
const REFERENCE_AUDIO_TARGETS = ['reference_audios', 'reference_audio_urls'];
const AUDIO_TOGGLE_TARGETS = ['audio', 'generate_audio', 'audio_enabled', 'generate_audio_switch'];
const NEGATIVE_PROMPT_TARGETS = ['negative_prompt', 'video_negative_prompt'];
const FPS_TARGETS = ['fps', 'frames_per_second'];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyFieldValue(value) {
  return value === undefined || value === null || value === '';
}

/**
 * @param {Map<string, Record<string, any>>} byKey
 * @param {string[]} candidates
 * @param {(d: Record<string, any>) => boolean} [predicate]
 */
function pickDescriptorKey(byKey, candidates, predicate = () => true) {
  for (const key of candidates) {
    const descriptor = byKey.get(key);
    if (descriptor && predicate(descriptor)) {
      return key;
    }
  }
  return null;
}

/**
 * Resolves a video/audio/URL input string without calling the image upload API
 * (1forall.ai provides an upload endpoint only for images).
 *
 * @param {string} rawUrl
 * @param {string} [fieldName='mediaUrl']
 * @returns {string}
 */
export function resolveOneForAllMediaUrl(rawUrl, fieldName = 'mediaUrl') {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const unwrapped = unwrapAssetProxyUrl(trimmed);
  if (/^data:/i.test(unwrapped)) {
    throw invalidRequestError(
      `${fieldName} does not support data URI uploads on 1forall.ai; provide a URL`,
      'INVALID_VIDEO_PARAMS',
      { parameter: fieldName },
    );
  }
  if (/^https?:\/\//i.test(unwrapped)) {
    return unwrapped;
  }
  return resolveOneForAllImageSource(unwrapped);
}

function mergeCompatExtraFields(target, source) {
  if (!isPlainObject(source)) return;
  for (const key of Object.getOwnPropertyNames(source)) {
    if (FORBIDDEN_PARAM_KEYS.has(key)) {
      throw invalidRequestError(`Invalid parameter key: ${key}`, 'INVALID_VIDEO_PARAMS', {
        parameter: key,
      });
    }
    const value = source[key];
    if (value === undefined) continue;
    target[key] = value;
  }
}

function collectStrictExplicitFields(descriptors, byKey, model, sources) {
  const explicit = {};
  const supported = descriptors.map((d) => d.key).join(', ');
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const key of Object.getOwnPropertyNames(source)) {
      if (FORBIDDEN_PARAM_KEYS.has(key)) {
        throw invalidRequestError(`Invalid parameter key: ${key}`, 'INVALID_VIDEO_PARAMS', {
          model,
          parameter: key,
        });
      }
      const value = source[key];
      if (isEmptyFieldValue(value)) continue;
      if (!byKey.has(key)) {
        throw invalidRequestError(
          `${key} is not a supported parameter for 1forall.ai model "${model}"`,
          'INVALID_VIDEO_PARAMS',
          { model, parameter: key, supported },
        );
      }
      explicit[key] = value;
    }
  }
  return explicit;
}

function assignIfAbsent(target, key, value) {
  if (!key || Object.hasOwn(target, key) || isEmptyFieldValue(value)) return;
  target[key] = value;
}

function mapStrictReferenceImages(descriptors, byKey, model, assembled, rawRefs) {
  const refs = normalizeReferenceImages(rawRefs);
  if (refs.length === 0) return;

  const arrayKey = pickDescriptorKey(byKey, REFERENCE_IMAGE_ARRAY_TARGETS, (d) => d.type === 'array');
  if (arrayKey) {
    if (refs.length > MAX_VIDEO_REFERENCES) {
      throw invalidRequestError(
        `1forall.ai model "${model}" supports at most ${MAX_VIDEO_REFERENCES} reference images`,
        'INVALID_VIDEO_PARAMS',
        { model, parameter: 'referenceImages', max: MAX_VIDEO_REFERENCES },
      );
    }
    assignIfAbsent(assembled, arrayKey, refs);
    return;
  }

  const refSupport = describeReferenceSupport(descriptors);
  if (!refSupport.supported) {
    // Unmapped normalized field in catalog mode is safely ignored.
    return;
  }
  const mapped = mapReferenceImages(descriptors, refs, { allowDataUris: true });
  if (mapped.issue) {
    throw invalidRequestError(`1forall.ai model "${model}" ${mapped.issue}`, 'INVALID_VIDEO_PARAMS', {
      model,
      parameter: 'referenceImages',
      max: mapped.targets.max,
    });
  }
  for (const [key, val] of Object.entries(mapped.values || {})) {
    assignIfAbsent(assembled, key, val);
  }
}

function mapStrictReferenceMediaArray(byKey, model, assembled, candidateKeys, parameterName, rawRefs) {
  const list = normalizeReferenceImages(rawRefs);
  if (list.length === 0) return;
  const key = pickDescriptorKey(byKey, candidateKeys, (d) => d.type === 'array');
  if (!key) return;
  if (list.length > MAX_VIDEO_REFERENCES) {
    throw invalidRequestError(
      `1forall.ai model "${model}" supports at most ${MAX_VIDEO_REFERENCES} ${parameterName}`,
      'INVALID_VIDEO_PARAMS',
      { model, parameter: parameterName, max: MAX_VIDEO_REFERENCES },
    );
  }
  assignIfAbsent(assembled, key, list);
}

function isImageUploadDescriptor(descriptor) {
  return descriptor.type === 'image' || (descriptor.type === 'array' && descriptor.itemType === 'image');
}

function isNonUploadMediaDescriptor(descriptor) {
  return (
    descriptor.type === 'video' ||
    descriptor.type === 'audio' ||
    (descriptor.type === 'array' &&
      (descriptor.itemType === 'video' || descriptor.itemType === 'audio' || descriptor.itemType === 'input'))
  );
}

function preflightStrictFields(descriptors, assembled, model) {
  for (const descriptor of descriptors) {
    const raw = assembled[descriptor.key];
    if (descriptor.required) {
      const missing =
        raw === undefined ||
        raw === null ||
        (typeof raw === 'string' && raw.trim() === '') ||
        (Array.isArray(raw) && raw.length === 0);
      if (missing) {
        throw invalidRequestError(`${descriptor.key} is required`, 'INVALID_VIDEO_PARAMS', {
          model,
          parameter: descriptor.key,
        });
      }
    }
    if (raw === undefined || raw === null || raw === '') continue;
    if (descriptor.type === 'image') {
      if (typeof raw !== 'string') {
        throw invalidRequestError(
          `${descriptor.key} must be a non-empty image reference`,
          'INVALID_VIDEO_PARAMS',
          { model, parameter: descriptor.key },
        );
      }
    } else if (descriptor.type === 'array' && descriptor.itemType === 'image') {
      if (Array.isArray(raw)) {
        if (raw.some((item) => item !== null && item !== undefined && typeof item === 'object')) {
          throw invalidRequestError(
            `${descriptor.key} entries must be primitive strings or numbers`,
            'INVALID_VIDEO_PARAMS',
            { model, parameter: descriptor.key },
          );
        }
        if (raw.length > 32) {
          throw invalidRequestError(
            `1forall.ai parameter "${descriptor.key}" exceeds maximum of 32 items`,
            'INVALID_VIDEO_PARAMS',
            { model, parameter: descriptor.key, max: 32 },
          );
        }
      }
    }
  }

  // Validate non-image fields before uploading any images so bad enum/range
  // parameters fail fast without making unnecessary upload requests.
  const nonImageDescriptors = descriptors.filter((d) => !isImageUploadDescriptor(d));
  if (nonImageDescriptors.length > 0) {
    const nonImageValues = {};
    for (const d of nonImageDescriptors) {
      if (Object.hasOwn(assembled, d.key)) {
        nonImageValues[d.key] = assembled[d.key];
      }
    }
    const { issues } = validateParamValues(nonImageDescriptors, nonImageValues);
    if (issues.length > 0) {
      throw invalidRequestError(issues[0], 'INVALID_VIDEO_PARAMS', { model, issues });
    }
  }
}

function resolveNonUploadMediaFields(descriptors, values) {
  let updated = null;
  for (const descriptor of descriptors) {
    if (!isNonUploadMediaDescriptor(descriptor)) continue;
    if (!Object.hasOwn(values, descriptor.key)) continue;
    const raw = values[descriptor.key];
    if (raw === undefined || raw === null || raw === '') continue;

    if (descriptor.type === 'video' || descriptor.type === 'audio') {
      if (typeof raw !== 'string') continue;
      const resolved = resolveOneForAllMediaUrl(raw, descriptor.key);
      if (resolved !== raw) {
        if (!updated) updated = { ...values };
        updated[descriptor.key] = resolved;
      }
    } else if (descriptor.type === 'array') {
      const items = Array.isArray(raw) || typeof raw === 'string' ? normalizeReferenceImages(raw) : null;
      if (items && items.length > 0) {
        const resolvedItems = items
          .map((item) => resolveOneForAllMediaUrl(String(item), descriptor.key))
          .filter(Boolean);
        if (!updated) updated = { ...values };
        updated[descriptor.key] = resolvedItems;
      }
    }
  }
  return updated || values;
}

/**
 * Builds and resolves the request body for `POST /v1/external/video/convert-to-video/`.
 *
 * @param {{
 *   entry?: Record<string, any>|null,
 *   model: string,
 *   prompt?: string,
 *   imageUrl?: string,
 *   sourceVideoPath?: string,
 *   sourceAudioPath?: string,
 *   firstFrameImage?: string,
 *   lastFrameImage?: string,
 *   referenceImages?: string[]|string,
 *   referenceVideos?: string[]|string,
 *   referenceAudios?: string[]|string,
 *   aspect_ratio?: string,
 *   duration?: number|string,
 *   resolution?: string,
 *   audio?: boolean,
 *   generateAudio?: boolean,
 *   negativePrompt?: string,
 *   mode?: string,
 *   fps?: number|string,
 *   quality?: string,
 *   numFrames?: number|string,
 *   speed?: number|string|null,
 *   params?: Record<string, any>,
 *   extra?: Record<string, any>,
 *   additionalFields?: Record<string, any>,
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<Record<string, any>>}
 */
export async function buildOneForAllVideoBody({
  entry = null,
  model,
  prompt = '',
  imageUrl,
  sourceVideoPath,
  sourceAudioPath,
  firstFrameImage,
  lastFrameImage,
  referenceImages,
  referenceVideos,
  referenceAudios,
  aspect_ratio,
  duration,
  resolution,
  audio,
  generateAudio,
  negativePrompt,
  mode,
  fps,
  quality,
  numFrames,
  speed,
  params = {},
  extra = {},
  additionalFields,
  signal,
}) {
  const resolvedSpeed = parseOptionalFiniteNumber(speed, 'speed', 'INVALID_VIDEO_PARAMS');
  const { sizes } = getCatalogImageFields(entry);
  const descriptors = describeOneForAllParams(entry);
  const trimmedPrompt = typeof prompt === 'string' ? prompt : String(prompt ?? '');

  // Legacy compatibility mode: models without catalog `additional_fields`
  // keep top-level `ratio`, `source_image_path`, `source_video_path` and pass
  // canonical/additional fields directly.
  if (descriptors.length === 0) {
    const startImage = imageUrl || firstFrameImage;
    let sourceImagePath;
    if (startImage) {
      const resolvedSource = resolveOneForAllImageSource(startImage);
      if (/^data:/i.test(resolvedSource)) {
        const blob = await downloadImageForUpload(resolvedSource, { signal });
        sourceImagePath = await uploadImageToLibrary(blob, {
          title: buildOneForAllTitle(trimmedPrompt, 'Video Source Image'),
          signal,
        });
      } else {
        sourceImagePath = resolvedSource;
      }
    }

    const resolvedSourceVideoPath = sourceVideoPath
      ? resolveOneForAllMediaUrl(sourceVideoPath, 'sourceVideoPath')
      : undefined;

    const effectiveAudio = generateAudio !== undefined && generateAudio !== null ? generateAudio : audio;
    const combinedAdditionalFields = {};
    if (duration !== undefined && duration !== null && duration !== '') {
      combinedAdditionalFields.duration = duration;
    }
    if (resolution) combinedAdditionalFields.resolution = resolution;
    if (effectiveAudio !== undefined) combinedAdditionalFields.audio = effectiveAudio;
    if (negativePrompt) combinedAdditionalFields.negative_prompt = negativePrompt;
    mergeCompatExtraFields(combinedAdditionalFields, params);
    mergeCompatExtraFields(combinedAdditionalFields, extra);
    mergeCompatExtraFields(combinedAdditionalFields, additionalFields);

    const effectiveAspect = aspect_ratio === undefined ? '16:9' : aspect_ratio;
    const resolvedRatio =
      sizes.length > 0 ? pickOneForAllSize(entry, { aspectRatio: effectiveAspect }) : effectiveAspect;

    return {
      title: buildOneForAllTitle(trimmedPrompt, 'Generated Video'),
      model,
      ...(trimmedPrompt ? { text: trimmedPrompt.slice(0, MAX_VIDEO_PROMPT_LENGTH) } : {}),
      ...(resolvedRatio ? { ratio: resolvedRatio } : {}),
      ...(sourceImagePath ? { source_image_path: sourceImagePath } : {}),
      ...(resolvedSourceVideoPath ? { source_video_path: resolvedSourceVideoPath } : {}),
      ...(resolvedSpeed !== undefined ? { speed: resolvedSpeed } : {}),
      ...(Object.keys(combinedAdditionalFields).length > 0
        ? { additional_fields: combinedAdditionalFields }
        : {}),
    };
  }

  // Catalog-strict mode
  const byKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor]));
  const assembled = collectStrictExplicitFields(descriptors, byKey, model, [params, extra, additionalFields]);

  if (firstFrameImage) {
    const key = pickDescriptorKey(byKey, FIRST_FRAME_TARGETS, (d) => d.type === 'image');
    assignIfAbsent(assembled, key, firstFrameImage);
  }
  if (imageUrl) {
    const key = pickDescriptorKey(byKey, START_IMAGE_TARGETS, (d) => d.type === 'image');
    assignIfAbsent(assembled, key, imageUrl);
  }
  if (lastFrameImage) {
    const key = pickDescriptorKey(byKey, LAST_FRAME_TARGETS, (d) => d.type === 'image');
    assignIfAbsent(assembled, key, lastFrameImage);
  }
  if (sourceVideoPath) {
    const key = pickDescriptorKey(byKey, VIDEO_INPUT_TARGETS, (d) => d.type === 'video');
    assignIfAbsent(assembled, key, sourceVideoPath);
  }
  if (sourceAudioPath) {
    const key = pickDescriptorKey(byKey, AUDIO_INPUT_TARGETS, (d) => d.type === 'audio');
    assignIfAbsent(assembled, key, sourceAudioPath);
  }

  mapStrictReferenceImages(descriptors, byKey, model, assembled, referenceImages);
  mapStrictReferenceMediaArray(
    byKey,
    model,
    assembled,
    REFERENCE_VIDEO_TARGETS,
    'referenceVideos',
    referenceVideos,
  );
  mapStrictReferenceMediaArray(
    byKey,
    model,
    assembled,
    REFERENCE_AUDIO_TARGETS,
    'referenceAudios',
    referenceAudios,
  );

  const effectiveAudioBool =
    typeof generateAudio === 'boolean' ? generateAudio : typeof audio === 'boolean' ? audio : undefined;
  if (effectiveAudioBool !== undefined) {
    const key = pickDescriptorKey(byKey, AUDIO_TOGGLE_TARGETS, (d) => d.type === 'boolean');
    assignIfAbsent(assembled, key, effectiveAudioBool);
  }
  if (negativePrompt) {
    const key = pickDescriptorKey(byKey, NEGATIVE_PROMPT_TARGETS, (d) => d.type === 'text');
    assignIfAbsent(assembled, key, negativePrompt);
  }
  if (duration !== undefined && duration !== null && duration !== '' && byKey.has('duration')) {
    assignIfAbsent(assembled, 'duration', duration);
  }
  if (resolution && byKey.has('resolution')) {
    assignIfAbsent(assembled, 'resolution', resolution);
  }
  if (fps !== undefined && fps !== null && fps !== '') {
    const key = pickDescriptorKey(byKey, FPS_TARGETS);
    assignIfAbsent(assembled, key, fps);
  }
  if (quality && byKey.has('quality')) {
    assignIfAbsent(assembled, 'quality', quality);
  }
  if (numFrames !== undefined && numFrames !== null && numFrames !== '' && byKey.has('num_frames')) {
    assignIfAbsent(assembled, 'num_frames', numFrames);
  }
  if (mode && byKey.has('mode')) {
    assignIfAbsent(assembled, 'mode', mode);
  }
  if (sizes.length === 0 && byKey.has('ratio') && aspect_ratio) {
    assignIfAbsent(assembled, 'ratio', aspect_ratio);
  }

  for (const descriptor of descriptors) {
    if (
      descriptor.required &&
      !Object.hasOwn(assembled, descriptor.key) &&
      descriptor.default !== undefined
    ) {
      assembled[descriptor.key] = descriptor.default;
    }
  }

  preflightStrictFields(descriptors, assembled, model);

  // Upload IMAGE / ARRAY<IMAGE> fields to 1forall library, and resolve
  // VIDEO / AUDIO / ARRAY<VIDEO|AUDIO|INPUT> as URL strings without upload.
  const withUploadedImages = await resolveOneForAllExtraImageFields(entry, assembled, {
    prompt: trimmedPrompt,
    signal,
    errorCode: 'INVALID_VIDEO_PARAMS',
  });
  const withResolvedMedia = resolveNonUploadMediaFields(descriptors, withUploadedImages);

  const { values: validatedFields, issues } = validateParamValues(descriptors, withResolvedMedia);
  if (issues.length > 0) {
    throw invalidRequestError(issues[0], 'INVALID_VIDEO_PARAMS', { model, issues });
  }

  const bodyRatio =
    sizes.length > 0 && !byKey.has('ratio')
      ? pickOneForAllSize(entry, { aspectRatio: aspect_ratio })
      : undefined;

  return {
    title: buildOneForAllTitle(trimmedPrompt, 'Generated Video'),
    model,
    ...(trimmedPrompt ? { text: trimmedPrompt.slice(0, MAX_VIDEO_PROMPT_LENGTH) } : {}),
    ...(bodyRatio ? { ratio: bodyRatio } : {}),
    ...(resolvedSpeed !== undefined ? { speed: resolvedSpeed } : {}),
    ...(Object.keys(validatedFields).length > 0 ? { additional_fields: validatedFields } : {}),
  };
}
