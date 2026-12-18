/**
 * Provider-agnostic description and validation of image-generation payloads.
 *
 * Two sources feed it:
 * - 1min.AI: the per-model promptObject transcription in
 *   config/image-specs/1min.json (regenerated from the public docs by
 *   scripts/sync-image-specs.js) plus hand-verified UI metadata in
 *   config/image-specs/1min-overrides.json.
 * - 1forall.ai: the live model catalog (`GET /v1/external/image/models/`),
 *   whose `sizes` and `additional_fields` already describe every parameter.
 *
 * The route layer only ever sees normalized descriptors, so adding a model
 * upstream does not require touching the request handlers.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SPEC_DIR = path.resolve(__dirname, '..', 'config', 'image-specs');

/**
 * Loads a bundled image-spec JSON file without letting a corrupt or
 * hand-edited copy crash the process at import time (same policy as
 * config/models.js). The fallback preserves the shape consumers read at
 * module scope (`features`), so degradation is an empty catalog, not a throw.
 * @param {string} fileName
 * @param {Record<string, unknown>} fallback
 * @returns {Record<string, any>}
 */
function loadImageSpecJson(fileName, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, fileName), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${fileName} did not contain a JSON object`);
    }
    return parsed;
  } catch (err) {
    logger.warn(`Failed to load image spec ${fileName}; using empty fallback catalog`, {
      error: err?.message || String(err),
    });
    return fallback;
  }
}

const ONE_MIN_SPEC = loadImageSpecJson('1min.json', { features: {} });
const ONE_MIN_OVERRIDES = loadImageSpecJson('1min-overrides.json', {});

const IMAGE_REF_PATTERN =
  /(?:^|[_-])(?:image|mask)(?:[_-]?(?:url|path|reference|prompt)s?)?\d*$|^(?:swap|target|reference)image(?:url)?\d*$|^(?:character|style|omni)_reference$/i;
const DEFAULT_PROMPT_MAX_LENGTH = 5000;
const DEFAULT_REF_MAX_LENGTH = 4096;

const OVERRIDE_MODELS_BY_FEATURE = (() => {
  /** @type {Record<string, string[]>} */
  const map = Object.create(null);
  for (const compositeKey of Object.keys(ONE_MIN_OVERRIDES.modelParams || {})) {
    const colonIdx = compositeKey.indexOf(':');
    if (colonIdx <= 0) continue;
    const feature = compositeKey.slice(0, colonIdx).toUpperCase();
    const modelId = compositeKey.slice(colonIdx + 1);
    if (!modelId) continue;
    if (!map[feature]) map[feature] = [];
    if (!map[feature].includes(modelId)) map[feature].push(modelId);
  }
  return map;
})();

export const IMAGE_FEATURE_TYPES = Object.freeze(
  Array.from(
    new Set([...Object.keys(ONE_MIN_SPEC.features), ...Object.keys(OVERRIDE_MODELS_BY_FEATURE)]),
  ).sort((a, b) => a.localeCompare(b)),
);

const FEATURE_PARAM_DEFAULTS = Object.freeze({
  IMAGE_GENERATOR: 'IMAGE_GENERATOR',
  IMAGE_EDITOR: 'IMAGE_EDITOR',
});

function humanizeKey(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

function inferUiType(param, metaOverride) {
  const rawType = String(param.type || 'string').toLowerCase();
  const meta = metaOverride !== undefined ? metaOverride : ONE_MIN_OVERRIDES.paramMeta?.[param.name] || {};
  if (meta.ui) return meta.ui;
  if (rawType === 'boolean') return 'boolean';
  if (rawType === 'number' || rawType === 'integer' || rawType === 'float' || rawType === 'double') {
    return 'number';
  }
  if (rawType === 'array' || rawType.includes('[]')) return 'array';
  if (IMAGE_REF_PATTERN.test(param.name)) return 'image';
  return 'text';
}

/**
 * @typedef {Object} ImageParamDescriptor
 * @property {string} key
 * @property {'select'|'number'|'boolean'|'text'|'image'|'video'|'audio'|'array'} type
 * @property {string} [itemType]
 * @property {boolean} required
 * @property {string|null} labelKey
 * @property {string} label
 * @property {string} group
 * @property {string} description
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {boolean} [integer]
 * @property {Array<string|number>} [options]
 * @property {boolean} [allowOther]
 * @property {Array<string>} [presets]
 * @property {string} [pattern]
 * @property {boolean} [multiline]
 * @property {boolean} [multiple]
 * @property {*} [default]
 */

function parseJsonArrayIfValid(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function splitArrayLinePreservingDataUris(line, out) {
  const dataMatch = /(?:^|,\s*)(data:)/i.exec(line);
  if (!dataMatch) {
    for (const part of line.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
    return;
  }
  const firstDataIndex = dataMatch.index + dataMatch[0].length - dataMatch[1].length;
  if (firstDataIndex > 0) {
    const prefix = line.slice(0, firstDataIndex);
    for (const part of prefix.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  const dataSegment = line.slice(firstDataIndex);
  // Split between adjacent URLs/data: URIs on the same line, never inside a data: URI payload comma
  for (const chunk of dataSegment.split(
    /,\s*(?=(?:data:[a-z0-9.+-]+\/|https?:\/\/|\/api\/assets\/proxy))/i,
  )) {
    const trimmed = chunk.trim();
    if (trimmed) out.push(trimmed);
  }
}

/**
 * @param {{ key: string, source: Record<string, any>, meta?: Record<string, any>, fallbackDescription?: string }} input
 * @returns {ImageParamDescriptor}
 */
function buildDescriptor({ key, source, meta = {}, fallbackDescription = '' }) {
  const rawType = String(source.type || '').toLowerCase();
  const isSourceNumeric =
    rawType === 'number' || rawType === 'integer' || rawType === 'float' || rawType === 'double';
  // Never let a generic string-select paramMeta override (e.g. "quality" or "megapixels")
  // turn a model's numeric schema into a string enum and drop min/max bounds.
  const effectiveMeta = isSourceNumeric && meta.ui === 'select' ? {} : meta;
  const ui = effectiveMeta.ui || inferUiType(source, effectiveMeta);
  /** @type {ImageParamDescriptor} */
  const descriptor = {
    key,
    type: ui,
    required: Boolean(source.required),
    labelKey: meta.labelKey || null,
    label: humanizeKey(key),
    group: effectiveMeta.group || meta.group || 'advanced',
    description: source.description || fallbackDescription || '',
  };

  const rawMin = effectiveMeta.min !== undefined ? effectiveMeta.min : source.min;
  const rawMax = effectiveMeta.max !== undefined ? effectiveMeta.max : source.max;
  const min = toNumberOrUndefined(rawMin);
  const max = toNumberOrUndefined(rawMax);
  if (ui === 'number') {
    if (min !== undefined) descriptor.min = min;
    if (max !== undefined) descriptor.max = max;
    const explicitStep =
      effectiveMeta.step !== undefined
        ? toNumberOrUndefined(effectiveMeta.step)
        : toNumberOrUndefined(source.step);
    const isFloatType = rawType === 'float' || rawType === 'double' || effectiveMeta.integer === false;
    const isNarrowContinuousRange =
      min !== undefined &&
      max !== undefined &&
      max - min <= 2 &&
      rawType !== 'integer' &&
      !effectiveMeta.integer;
    descriptor.step =
      explicitStep !== undefined
        ? explicitStep
        : isFloatType || isNarrowContinuousRange
          ? 0.1
          : min !== undefined || max !== undefined
            ? 1
            : undefined;
    descriptor.integer =
      !isFloatType &&
      !isNarrowContinuousRange &&
      (Boolean(effectiveMeta.integer) ||
        rawType === 'integer' ||
        (explicitStep !== undefined && Number.isInteger(explicitStep)));
  }

  if (ui === 'select' && Array.isArray(effectiveMeta.options) && effectiveMeta.options.length > 0) {
    descriptor.options = [...effectiveMeta.options];
    descriptor.allowOther = Boolean(effectiveMeta.allowOther);
  }
  if (ui === 'text' && Array.isArray(effectiveMeta.presets)) {
    descriptor.presets = [...effectiveMeta.presets];
  }
  if (ui === 'text' && effectiveMeta.pattern) {
    descriptor.pattern = effectiveMeta.pattern;
  }
  if (effectiveMeta.multiline) descriptor.multiline = true;
  if (ui === 'array') descriptor.multiple = true;

  const defaultValue = source.default ?? effectiveMeta.default;
  if (defaultValue !== undefined && defaultValue !== '' && defaultValue !== '-') {
    if (ui === 'array') {
      if (Array.isArray(defaultValue)) {
        if (defaultValue.length > 0) descriptor.default = [...defaultValue];
      } else if (typeof defaultValue === 'string') {
        const parsedDefault = parseJsonArrayIfValid(defaultValue);
        if (parsedDefault) {
          if (parsedDefault.length > 0) descriptor.default = parsedDefault;
        } else {
          descriptor.default = defaultValue;
        }
      }
    } else if (
      ui !== 'boolean' ||
      typeof defaultValue === 'boolean' ||
      defaultValue === 'true' ||
      defaultValue === 'false'
    ) {
      descriptor.default = defaultValue;
    }
  }
  return descriptor;
}

function getFeatureSpec(feature) {
  const normalized = String(feature || '').toUpperCase();
  return ONE_MIN_SPEC.features[normalized] || null;
}

/** All 1min image feature types, with their model counts. */
export function listOneMinImageFeatures() {
  return IMAGE_FEATURE_TYPES.map((feature) => ({
    feature,
    labelKey: ONE_MIN_OVERRIDES.featureMeta?.[feature]?.labelKey || null,
    group: ONE_MIN_OVERRIDES.featureMeta?.[feature]?.group || 'generation',
    modelCount: listOneMinImageModels(feature).length,
  }));
}

/** Model ids documented for a feature type (docs order, plus manual overrides). */
export function listOneMinImageModels(feature) {
  const normalized = String(feature || '').toUpperCase();
  const spec = getFeatureSpec(normalized);
  const specModels = spec?.models ? Object.keys(spec.models) : [];
  const overrideModels = OVERRIDE_MODELS_BY_FEATURE[normalized] || [];
  if (overrideModels.length === 0) return specModels;
  const merged = [...specModels];
  for (const modelId of overrideModels) {
    if (!merged.includes(modelId)) merged.push(modelId);
  }
  return merged;
}

/**
 * Chooses a supported model for a feature: the requested one when the docs
 * describe it, otherwise the first documented model.
 */
export function pickOneMinModel(feature, requestedModel) {
  const models = listOneMinImageModels(feature);
  if (requestedModel && models.includes(requestedModel)) return requestedModel;
  return models[0] || requestedModel || null;
}

function getOneMinModelParams(feature, model) {
  const normalizedFeature = String(feature || '').toUpperCase();
  const spec = getFeatureSpec(normalizedFeature);
  const documented = spec?.models?.[model]?.params;
  if (Array.isArray(documented) && documented.length > 0) return documented;
  return ONE_MIN_OVERRIDES.modelParams?.[`${normalizedFeature}:${model}`] || [];
}

/** Normalized parameter descriptors for a 1min feature/model pair. */
export function describeOneMinParams(feature, model) {
  const params = getOneMinModelParams(feature, model);
  return params.map((param) =>
    buildDescriptor({
      key: param.name,
      source: param,
      meta: ONE_MIN_OVERRIDES.paramMeta?.[param.name] || {},
    }),
  );
}

/**
 * Maximum number of reference images a single request may carry.
 * The generation cap is 4 images per request, and reference inputs use the
 * same bound so a form can never exceed what the UI enforces.
 */
export const MAX_REFERENCE_IMAGES = 4;

/** Maximum generated images per request (UI and API share this bound). */
export const MAX_IMAGE_OUTPUTS = 4;

const OUTPUT_COUNT_KEYS = new Set(['num_outputs', 'n', 'num_images', 'samples']);

/**
 * Keys that are the primary source image (or mask) of a feature, never a
 * reference input.
 */
const PRIMARY_IMAGE_KEYS = new Set([
  'imageUrl',
  'image_url',
  'image',
  'maskUrl',
  'mask',
  'swapImageUrl',
  'targetImageUrl',
  'file_reference',
  'fileReference',
  'source_image_path',
]);

/** Documented image-array parameters, in the order the UI prefers them. */
const REFERENCE_ARRAY_PRIORITY = [
  'additional_images',
  'style_reference_images',
  'character_reference_images',
  'leonardo_image_prompts',
  'reference_images',
  'referenceImages',
  'images',
  'reference_image_urls',
];

/**
 * True when a documented parameter accepts an additional reference image.
 * The 1min docs mark these as `referenceImage1/2`, `*_reference(_images)`,
 * `additional_images`, `leonardo_image_prompts` or `image_prompt`; the 1forall
 * catalog marks them as `IMAGE` / `ARRAY` (items_type `IMAGE`) fields.
 */
export function isReferenceImageKey(key) {
  const value = String(key || '').trim();
  if (!value || PRIMARY_IMAGE_KEYS.has(value)) return false;
  if (/mask|source|weight|strength|init_image|file_reference|imageSize/i.test(value)) return false;
  if (/video|audio/i.test(value)) return false;
  if (value === 'additional_images') return true;
  return /reference/i.test(value) || /image_prompt/i.test(value);
}

function describeReferenceTargets(descriptors) {
  const arrays = [];
  const singles = [];
  for (const descriptor of descriptors) {
    const isNonImageMediaArray = descriptor.itemType === 'video' || descriptor.itemType === 'audio';
    const isImageArray =
      descriptor.type === 'array' &&
      !isNonImageMediaArray &&
      (descriptor.itemType === 'image' ||
        REFERENCE_ARRAY_PRIORITY.includes(descriptor.key) ||
        isReferenceImageKey(descriptor.key));
    const isImageSingle = descriptor.type === 'image' && isReferenceImageKey(descriptor.key);
    if (isImageArray) arrays.push(descriptor.key);
    else if (isImageSingle) singles.push(descriptor.key);
  }
  arrays.sort((a, b) => {
    const ai = REFERENCE_ARRAY_PRIORITY.indexOf(a);
    const bi = REFERENCE_ARRAY_PRIORITY.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  singles.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const arrayKey = arrays[0] || null;
  const singleKeys = singles.slice(0, MAX_REFERENCE_IMAGES);
  const max = arrayKey ? MAX_REFERENCE_IMAGES : singleKeys.length;
  return { supported: max > 0, max, arrayKey, singleKeys };
}

/** UI-facing reference-image support for a model's parameter list. */
export function describeReferenceSupport(descriptors) {
  const { supported, max, arrayKey, singleKeys } = describeReferenceTargets(descriptors);
  return {
    supported,
    max,
    target: arrayKey || singleKeys[0] || null,
    keys: arrayKey ? [arrayKey] : singleKeys,
  };
}

/**
 * Splits a reference-image input into a clean list. Accepts an array or the
 * comma/newline separated text a textarea would submit.
 */
export function normalizeReferenceImages(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const jsonArray = parseJsonArrayIfValid(raw);
    if (jsonArray) {
      return jsonArray.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
    }
    const items = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      splitArrayLinePreservingDataUris(line, items);
    }
    return items;
  }
  return [];
}

/**
 * Validates a reference-image list against what the model documents and maps
 * it onto that model's own parameter names.
 *
 * @param {Array<{key: string}>} descriptors
 * @param {unknown} raw
 * @param {{ allowDataUris?: boolean }} [options]
 * @returns {{ values?: Record<string, unknown>, issue?: string, targets: ReturnType<typeof describeReferenceTargets> }}
 */
export function mapReferenceImages(descriptors, raw, { allowDataUris = false } = {}) {
  const list = normalizeReferenceImages(raw);
  const targets = describeReferenceTargets(descriptors);
  if (list.length === 0) return { targets };
  if (!targets.supported) {
    return { issue: 'does not support reference images', targets };
  }
  if (list.length > targets.max) {
    return { issue: `supports at most ${targets.max} reference images`, targets };
  }
  if (list.some((item) => !(allowDataUris && /^data:/i.test(item)) && item.length > DEFAULT_REF_MAX_LENGTH)) {
    return {
      issue: `reference images exceed ${DEFAULT_REF_MAX_LENGTH} characters`,
      targets,
    };
  }
  if (targets.arrayKey) {
    return { values: { [targets.arrayKey]: list }, targets };
  }
  const values = {};
  targets.singleKeys.forEach((key, index) => {
    if (list[index] !== undefined) values[key] = list[index];
  });
  return { values, targets };
}

export function describeOneMinFeature(feature, model) {
  const normalizedFeature = String(feature || '').toUpperCase();
  const meta = ONE_MIN_OVERRIDES.featureMeta?.[normalizedFeature] || {};
  const models = listOneMinImageModels(normalizedFeature);
  const params = describeOneMinParams(normalizedFeature, model);
  return {
    provider: '1min',
    feature: normalizedFeature,
    labelKey: meta.labelKey || null,
    group: meta.group || 'generation',
    promptParam: meta.promptParam || null,
    model,
    models,
    params,
    referenceImages: describeReferenceSupport(params),
  };
}

function toNumberOrUndefined(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function splitOptions(raw) {
  return String(raw || '')
    .split(',')
    .map((option) => option.trim())
    .filter(Boolean);
}

function mapOneForAllFieldType(field) {
  const raw = String(field?.type || '').toUpperCase();
  if (raw === 'BOOLEAN') return 'boolean';
  if (raw === 'SELECT' || raw === 'SELECT_INTEGER') return 'select';
  if (raw === 'SLIDER' || raw === 'INTEGER' || raw === 'NUMBER' || raw === 'FLOAT') return 'number';
  if (raw === 'IMAGE') return 'image';
  if (raw === 'VIDEO') return 'video';
  if (raw === 'AUDIO') return 'audio';
  if (raw === 'ARRAY') return 'array';
  return 'text';
}

/**
 * Reads the image-specific catalog metadata. Normalized models keep it under
 * `meta` (config/models.js), while a raw catalog entry carries it at the top
 * level; both shapes are accepted.
 */
export function getCatalogImageFields(entry) {
  const sizes = Array.isArray(entry?.sizes)
    ? entry.sizes
    : Array.isArray(entry?.meta?.sizes)
      ? entry.meta.sizes
      : [];
  const additionalFields = Array.isArray(entry?.additionalFields)
    ? entry.additionalFields
    : Array.isArray(entry?.meta?.additionalFields)
      ? entry.meta.additionalFields
      : Array.isArray(entry?.additional_fields)
        ? entry.additional_fields
        : [];
  return {
    sizes,
    additionalFields,
    mode: entry?.mode || entry?.meta?.mode || null,
  };
}

/**
 * Normalizes a 1forall catalog entry (`sizes` + `additional_fields`) into the
 * same descriptor shape used for 1min, so both providers share one UI.
 */
export function describeOneForAllParams(entry) {
  const { additionalFields } = getCatalogImageFields(entry);
  return additionalFields
    .filter((field) => field?.code && field.enabled !== false)
    .map((field) => {
      const type = mapOneForAllFieldType(field);
      const rawItemType = field?.items_type ?? field?.itemsType;
      const itemType =
        type === 'array' && typeof rawItemType === 'string' && rawItemType.trim()
          ? rawItemType.trim().toLowerCase()
          : undefined;
      /** @type {Record<string, any>} */
      const descriptor = {
        key: field.code,
        type,
        ...(itemType ? { itemType } : {}),
        required: Boolean(field.required),
        labelKey: null,
        label: field.name || humanizeKey(field.code),
        group: type === 'number' || type === 'boolean' ? 'advanced' : 'output',
        description: field.description || '',
      };
      if (type === 'select') {
        const rawFieldType = String(field?.type || '').toUpperCase();
        descriptor.options = splitOptions(field.options);
        if (rawFieldType === 'SELECT_INTEGER') {
          descriptor.integer = true;
        }
        descriptor.allowOther = descriptor.options.length === 0;
      }
      if (type === 'number') {
        const min = toNumberOrUndefined(field.min);
        const max = toNumberOrUndefined(field.max);
        const step = toNumberOrUndefined(field.step);
        const rawFieldType = String(field?.type || '').toUpperCase();
        if (min !== undefined) descriptor.min = min;
        if (max !== undefined) descriptor.max = max;
        descriptor.step = step !== undefined ? step : rawFieldType === 'FLOAT' ? 0.1 : 1;
        descriptor.integer =
          rawFieldType === 'INTEGER' ||
          (step !== undefined && rawFieldType !== 'FLOAT' && Number.isInteger(step));
      }
      if (field.default_value !== undefined && field.default_value !== null && field.default_value !== '') {
        if (type === 'boolean') {
          if (typeof field.default_value === 'boolean') {
            descriptor.default = field.default_value;
          } else if (typeof field.default_value === 'string') {
            const normalizedDefault = field.default_value.trim().toLowerCase();
            if (normalizedDefault === 'true') descriptor.default = true;
            else if (normalizedDefault === 'false') descriptor.default = false;
          }
        } else {
          descriptor.default = /^-?\d+(?:\.\d+)?$/.test(String(field.default_value))
            ? Number(field.default_value)
            : field.default_value;
        }
      }
      return descriptor;
    });
}

/** Size codes a 1forall model accepts (empty when the catalog has none). */
export function describeOneForAllSizes(entry) {
  const { sizes } = getCatalogImageFields(entry);
  return sizes
    .filter((size) => size?.code && size.enabled !== false)
    .map((size) => ({
      code: size.code,
      label: size.name || size.code,
      ratio: size.ratio || size.code,
      default: Boolean(size.default),
    }));
}

export function describeOneForAllImage(entry, model) {
  const { mode } = getCatalogImageFields(entry);
  const params = describeOneForAllParams(entry);
  return {
    provider: '1forall',
    feature: mode === 'IMAGE_TO_IMAGE' ? 'IMAGE_EDITOR' : 'IMAGE_GENERATOR',
    labelKey: null,
    group: 'generation',
    promptParam: null,
    model,
    mode,
    sizes: describeOneForAllSizes(entry),
    params,
    referenceImages: describeReferenceSupport(params),
  };
}

export function describeOneForAllVideo(entry, model) {
  const { mode } = getCatalogImageFields(entry);
  const params = describeOneForAllParams(entry);
  return {
    provider: '1forall',
    kind: 'video',
    feature: mode,
    model,
    mode,
    sizes: describeOneForAllSizes(entry),
    params,
    referenceImages: describeReferenceSupport(params),
  };
}

/**
 * GPT Image (gpt-image-*) accepts arbitrary dimensions within strict bounds:
 * both sides divisible by 16, 655,360-8,294,400 total pixels, longest edge
 * <= 3840 and aspect ratio <= 3:1.
 *
 * @param {string} size
 * @returns {string|null} error message, or null when valid
 */
export function validateGptImageSize(size) {
  const match = String(size || '').match(/^(\d+)x(\d+)$/);
  if (!match) return 'size must be in WxH format (e.g. 1024x1024)';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'size must be positive integers in WxH format';
  }
  if (width % 16 !== 0 || height % 16 !== 0) {
    return 'width and height must be divisible by 16';
  }
  const pixels = width * height;
  if (pixels < 655360 || pixels > 8294400) {
    return 'total pixels must be between 655,360 and 8,294,400';
  }
  if (Math.max(width, height) > 3840) {
    return 'max edge must be <= 3840px';
  }
  if (Math.max(width, height) / Math.min(width, height) > 3) {
    return 'aspect ratio must be <= 3:1';
  }
  return null;
}

function coerceSingleValue(descriptor, raw) {
  const { key, type } = descriptor;
  if (raw === undefined || raw === null || raw === '') {
    if (descriptor.required) return { issue: `${key} is required` };
    return { skip: true };
  }

  if (type === 'number') {
    if (typeof raw === 'string' && raw.trim() === '') {
      if (descriptor.required) return { issue: `${key} is required` };
      return { skip: true };
    }
    if (typeof raw !== 'number' && typeof raw !== 'string') {
      return { issue: `${key} must be a finite number` };
    }
    let num;
    if (typeof raw === 'number') {
      num = raw;
    } else {
      // Only plain decimal input is a number. `Number('0x10')` is 16 and
      // `Number('1e1')` is 10, so accepting the raw string silently rewrote
      // values the documented range/enum never meant to allow.
      const trimmed = raw.trim();
      if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { issue: `${key} must be a finite number` };
      num = Number(trimmed);
    }
    if (!Number.isFinite(num)) return { issue: `${key} must be a finite number` };
    if (descriptor.integer && !Number.isInteger(num)) return { issue: `${key} must be an integer` };
    if (descriptor.min !== undefined && num < descriptor.min) {
      return { issue: `${key} must be >= ${descriptor.min}` };
    }
    if (descriptor.max !== undefined && num > descriptor.max) {
      return { issue: `${key} must be <= ${descriptor.max}` };
    }
    // Output counts are bounded 1..MAX regardless of descriptor min/max
    // (some documented descriptors carry no bounds, and 0/negative/float
    // counts previously reached upstream unchecked).
    if (OUTPUT_COUNT_KEYS.has(key)) {
      if (!Number.isInteger(num) || num < 1) {
        return { issue: `${key} must be an integer between 1 and ${MAX_IMAGE_OUTPUTS}` };
      }
      if (num > MAX_IMAGE_OUTPUTS) {
        return { issue: `${key} must be <= ${MAX_IMAGE_OUTPUTS}` };
      }
    }
    return { value: num };
  }

  if (type === 'boolean') {
    if (typeof raw === 'boolean') return { value: raw };
    if (raw === 1) return { value: true };
    if (raw === 0) return { value: false };
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      if (normalized === '1' || normalized === 'true') return { value: true };
      if (normalized === '0' || normalized === 'false') return { value: false };
    }
    return { issue: `${key} must be a boolean` };
  }

  if (type === 'image' || type === 'video' || type === 'audio') {
    const typeError =
      type === 'image'
        ? `${key} must be a non-empty image reference`
        : `${key} must be a non-empty ${type} URL`;
    if (typeof raw !== 'string') {
      return { issue: typeError };
    }
    const value = raw.trim();
    if (!value) {
      if (descriptor.required) return { issue: typeError };
      return { skip: true };
    }
    if (value.length > DEFAULT_REF_MAX_LENGTH) {
      return { issue: `${key} exceeds ${DEFAULT_REF_MAX_LENGTH} characters` };
    }
    return { value };
  }

  if (type === 'array') {
    const parsedJsonArray = typeof raw === 'string' ? parseJsonArrayIfValid(raw) : null;
    const rawItems = Array.isArray(raw)
      ? raw
      : parsedJsonArray
        ? parsedJsonArray
        : typeof raw === 'string'
          ? normalizeReferenceImages(raw)
          : typeof raw === 'number'
            ? [String(raw)]
            : null;
    if (!rawItems) {
      return { issue: `${key} entries must be primitive strings or numbers` };
    }
    const list = [];
    for (const item of rawItems) {
      if (item === undefined || item === null) continue;
      if (typeof item === 'object') {
        return { issue: `${key} entries must be primitive strings or numbers` };
      }
      const trimmed = String(item).trim();
      if (!trimmed) continue;
      if (trimmed.length > DEFAULT_REF_MAX_LENGTH) {
        return { issue: `${key} entries exceed ${DEFAULT_REF_MAX_LENGTH} characters` };
      }
      list.push(trimmed);
    }
    if (list.length > 32) {
      return { issue: `${key} exceeds maximum of 32 items` };
    }
    if (list.length === 0) {
      if (descriptor.required) return { issue: `${key} requires at least one value` };
      return { skip: true };
    }
    return { value: list };
  }

  if (type === 'select') {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      return { issue: `${key} must be a string or number option` };
    }
    const value = String(raw).trim();
    if (!value) {
      if (descriptor.required) return { issue: `${key} is required` };
      return { skip: true };
    }
    if (value.length > DEFAULT_REF_MAX_LENGTH) {
      return { issue: `${key} exceeds ${DEFAULT_REF_MAX_LENGTH} characters` };
    }
    if (descriptor.integer) {
      if (!/^-?\d+$/.test(value)) {
        return { issue: `${key} must be an integer` };
      }
      const num = Number(value);
      if (!Number.isSafeInteger(num)) {
        return { issue: `${key} must be a finite integer` };
      }
      if (OUTPUT_COUNT_KEYS.has(key) && num < 1) {
        return { issue: `${key} must be an integer between 1 and ${MAX_IMAGE_OUTPUTS}` };
      }
      if (OUTPUT_COUNT_KEYS.has(key) && num > MAX_IMAGE_OUTPUTS) {
        return { issue: `${key} must be <= ${MAX_IMAGE_OUTPUTS}` };
      }
    }
    if (OUTPUT_COUNT_KEYS.has(key) && !descriptor.integer) {
      const countNum = Number(value);
      if (Number.isFinite(countNum) && !Number.isInteger(countNum)) {
        return { issue: `${key} must be an integer between 1 and ${MAX_IMAGE_OUTPUTS}` };
      }
      if (Number.isFinite(countNum) && countNum < 1) {
        return { issue: `${key} must be between 1 and ${MAX_IMAGE_OUTPUTS}` };
      }
      if (Number.isFinite(countNum) && countNum > MAX_IMAGE_OUTPUTS) {
        return { issue: `${key} must be <= ${MAX_IMAGE_OUTPUTS}` };
      }
    }
    if (Array.isArray(descriptor.options) && descriptor.options.length > 0) {
      const match = descriptor.options.find((option) => String(option) === value);
      if (match === undefined && !descriptor.allowOther) {
        return { issue: `${key} must be one of: ${descriptor.options.join(', ')}` };
      }
      if (match !== undefined) {
        return { value: match };
      }
    }
    return { value };
  }

  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
    return { issue: `${key} must be a string value` };
  }
  const value = String(raw).trim();
  if (!value) {
    if (descriptor.required) return { issue: `${key} is required` };
    return { skip: true };
  }
  const maxLength = key === 'prompt' ? DEFAULT_PROMPT_MAX_LENGTH : DEFAULT_REF_MAX_LENGTH;
  if (value.length > maxLength) return { issue: `${key} exceeds ${maxLength} characters` };
  if (descriptor.pattern && !new RegExp(descriptor.pattern).test(value)) {
    return { issue: `${key} must match ${descriptor.pattern}` };
  }
  return { value };
}

/**
 * Validates and coerces `values` against `descriptors`, dropping unknown keys.
 * Unknown keys are reported so a caller can decide between 400 and ignore.
 *
 * @param {Array<ReturnType<typeof buildDescriptor>>} descriptors
 * @param {Record<string, unknown>} values
 * @param {{ rejectUnknown?: boolean }} [options]
 */
export function validateParamValues(descriptors, values = {}, { rejectUnknown = false } = {}) {
  const byKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor]));
  const issues = [];
  const clean = {};

  for (const [key, raw] of Object.entries(values || {})) {
    const descriptor = byKey.get(key);
    if (!descriptor) {
      if (rejectUnknown) issues.push(`${key} is not a supported parameter for this model`);
      continue;
    }
    const result = coerceSingleValue(descriptor, raw);
    if (result.issue) {
      issues.push(result.issue);
      continue;
    }
    if (result.skip) continue;
    clean[key] = result.value;
  }

  for (const descriptor of descriptors) {
    if (!descriptor.required) continue;
    if (clean[descriptor.key] !== undefined) continue;
    if (values?.[descriptor.key] !== undefined) continue;
    // Required-but-missing is reported once, not per descriptor copy.
    if (!issues.some((issue) => issue.startsWith(`${descriptor.key} `))) {
      issues.push(`${descriptor.key} is required`);
    }
  }

  return { values: clean, issues };
}

export const IMAGE_FEATURE_DEFAULTS = FEATURE_PARAM_DEFAULTS;
