import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { callOneMin } from '../utils/api-client.js';
import { callOneForAll } from '../providers/one-for-all/client.js';
import { registerOneForAllModelLimits, resetOneForAllModelLimits } from '../providers/one-for-all/models.js';
import { resetOneMinCompatModels, updateOneMinCompatModels } from '../providers/one-min/openai-compat.js';
import { hasApiKey } from '../services/key-store.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS_JSON_PATH = path.join(__dirname, 'models.json');

// A corrupt or hand-edited fallback catalog must not take the whole server
// down at import time: degrade to empty built-in lists (dynamic sync can
// still populate the catalogs once a provider key is configured).
function asModelList(value) {
  return Array.isArray(value) ? value : [];
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Reads the built-in fallback catalog. Every list is coerced to an array and
 * every nested object to an object, so a structurally valid JSON document with
 * the wrong value types (`{"chatModels": {}}`) cannot crash module evaluation
 * with `TypeError: models is not iterable` before the server has a listener.
 *
 * Exported so the degradation contract can be unit-tested against a temp file.
 *
 * @typedef {object} FallbackModelCatalog
 * @property {unknown[]} chatModels
 * @property {unknown[]} codeModels
 * @property {unknown[]} imageModels
 * @property {unknown[]} videoModels
 * @property {{ chatModels: unknown[], codeModels: unknown[], imageModels: unknown[], videoModels: unknown[] }} oneForAll
 *
 * @param {string} filePath
 * @returns {FallbackModelCatalog}
 */
export function loadFallbackModelCatalog(filePath) {
  let parsedRaw;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      logger.warn('config/models.json did not contain a JSON object; starting with empty fallback catalogs');
      parsedRaw = {};
    }
  } catch (err) {
    logger.warn('Failed to load config/models.json; starting with empty fallback catalogs', {
      error: err?.message || String(err),
    });
    parsedRaw = {};
  }
  const oneForAll = asPlainObject(parsedRaw.oneForAll);
  return {
    chatModels: asModelList(parsedRaw.chatModels),
    codeModels: asModelList(parsedRaw.codeModels),
    imageModels: asModelList(parsedRaw.imageModels),
    videoModels: asModelList(parsedRaw.videoModels),
    oneForAll: {
      chatModels: asModelList(oneForAll.chatModels),
      codeModels: asModelList(oneForAll.codeModels),
      imageModels: asModelList(oneForAll.imageModels),
      videoModels: asModelList(oneForAll.videoModels),
    },
  };
}

const raw = loadFallbackModelCatalog(MODELS_JSON_PATH);

const MODEL_FEATURES = Object.freeze({
  chat: 'UNIFY_CHAT_WITH_AI',
  code: 'CODE_GENERATOR',
  image: 'IMAGE_GENERATOR',
  imageEditor: 'IMAGE_EDITOR',
  textToVideo: 'TEXT_TO_VIDEO',
  imageToVideo: 'IMAGE_TO_VIDEO',
});

const PROVIDER_LABELS = new Map([
  ['alibaba', 'Alibaba'],
  ['aws-bedrock', 'AWS Bedrock'],
  ['anthropic', 'Anthropic'],
  ['cohere', 'Cohere'],
  ['deepseek', 'DeepSeek'],
  ['dzine', 'Dzine'],
  ['googleai', 'Google'],
  ['ideogram', 'Ideogram'],
  ['kling', 'Kling'],
  ['leonardoai', 'Leonardo'],
  ['luma', 'Luma'],
  ['minimax', 'MiniMax'],
  ['mistralai', 'Mistral'],
  ['openai', 'OpenAI'],
  ['openrouter', 'OpenRouter'],
  ['perplexity', 'Perplexity'],
  ['recraft', 'Recraft'],
  ['replicate', 'Replicate'],
  ['stabilityai', 'Stability'],
  ['ttapi', 'Magic Art'],
  ['xai', 'xAI'],
  ['zai', 'Z.AI'],
]);

const MAX_MODEL_ID_LENGTH = 200;
const MAX_MODEL_LABEL_LENGTH = 200;
const MAX_MODEL_PROVIDER_LENGTH = 100;
const MAX_MODEL_TAG_LENGTH = 50;
const MAX_MODEL_TAGS = 20;

let _chatModels = normalizeModelList(raw.chatModels || []);
let _codeModels = normalizeModelList(raw.codeModels || []);
let _imageModels = normalizeModelList(raw.imageModels || []);
let _videoModels = normalizeModelList(raw.videoModels || []);

const fallbackOneForAll = raw.oneForAll;
let _oneForAllChatModels = normalizeModelList(fallbackOneForAll.chatModels || []);
let _oneForAllCodeModels = normalizeModelList(fallbackOneForAll.codeModels || []);
let _oneForAllImageModels = normalizeModelList(fallbackOneForAll.imageModels || []);
let _oneForAllVideoModels = normalizeModelList(fallbackOneForAll.videoModels || []);

export const getChatModels = (providerId = '1min') =>
  providerId === '1forall' ? _oneForAllChatModels : _chatModels;
export const getCodeModels = (providerId = '1min') =>
  providerId === '1forall' ? _oneForAllCodeModels : _codeModels;
export const getImageModels = (providerId = '1min') =>
  providerId === '1forall' ? _oneForAllImageModels : _imageModels;
export const getVideoModels = (providerId = '1min') =>
  providerId === '1forall' ? _oneForAllVideoModels : _videoModels;

/**
 * Catalog entry (including `meta.sizes` / `meta.additionalFields`) for a
 * 1forall image model, or null when the catalog does not list it.
 * @param {string} [modelId]
 */
export function getOneForAllImageModel(modelId) {
  if (!modelId) return null;
  return _oneForAllImageModels.find((model) => model.id === modelId) || null;
}

/**
 * Catalog entry (including `meta.sizes` / `meta.additionalFields`) for a
 * 1forall video model, or null when the catalog does not list it.
 * @param {string} [modelId]
 */
export function getOneForAllVideoModel(modelId) {
  if (!modelId) return null;
  return _oneForAllVideoModels.find((model) => model.id === modelId) || null;
}

let lastFetchStatus = {
  ok: true,
  lastSync: null,
  error: null,
  source: 'fallback',
};

let lastOneForAllFetchStatus = {
  ok: true,
  lastSync: null,
  error: null,
  source: 'fallback',
};

function getModelId(model) {
  const id = model?.id ?? model?.modelId ?? model?.code;
  return typeof id === 'string' ? id.trim() : '';
}

function getModelLabel(model, id) {
  const label = model?.label ?? model?.name;
  return typeof label === 'string' && label.trim().length > 0 && label.length <= MAX_MODEL_LABEL_LENGTH
    ? label.trim()
    : id;
}

function getProviderLabel(provider) {
  if (typeof provider !== 'string' || provider.trim().length === 0) return 'Unknown';
  const trimmed = provider.trim();
  return PROVIDER_LABELS.get(trimmed.toLowerCase()) || trimmed.slice(0, MAX_MODEL_PROVIDER_LENGTH);
}

function inferModelTags(model, feature) {
  const tags = new Set(
    Array.isArray(model?.tags)
      ? model.tags
          .filter((tag) => typeof tag === 'string' && tag.trim().length > 0)
          .map((tag) => tag.trim().slice(0, MAX_MODEL_TAG_LENGTH))
          .slice(0, MAX_MODEL_TAGS)
      : [],
  );
  const id = getModelId(model);
  const label = typeof (model?.label ?? model?.name) === 'string' ? (model.label ?? model.name) : '';
  const searchText = `${id} ${label}`.toLowerCase();
  const features = Array.isArray(model?.features) ? model.features : [];

  if (feature === MODEL_FEATURES.code) tags.add('code');
  if (feature === MODEL_FEATURES.image || feature === MODEL_FEATURES.imageEditor) tags.add('image');
  if (feature === MODEL_FEATURES.imageEditor || features.includes(MODEL_FEATURES.imageEditor)) {
    tags.add('editor');
  }
  if (feature === MODEL_FEATURES.textToVideo || feature === MODEL_FEATURES.imageToVideo) {
    tags.add('video');
  }
  if (feature === MODEL_FEATURES.imageToVideo || features.includes(MODEL_FEATURES.imageToVideo)) {
    tags.add('image-to-video');
  }

  if (/(?:(?<!non[-_ ])reason|thinking|deep-research|(?:^|[-_.\s/])o[134](?:[-.\s]|$))/.test(searchText)) {
    tags.add('reasoning');
  }
  if (/(?:mini|nano|flash|fast|small|lite|schnell|turbo|\d+b(?:[-.\s]|$))/.test(searchText)) tags.add('fast');
  if (
    /(?:opus|sonnet|fable|max|plus|pro|large|maverick|phoenix|ultra|recraft|ideogram|gpt-image-2|gpt-5(?:[-.\s]|$)|gpt-4o(?:[-.\s]|$)|kimi-k3|grok-4(?:\.\d+)?(?:[-.\s]|$)|glm-5(?:\.\d+)?(?:[-.\s]|$)|magic-art[_-]7|flux-2-(?:pro|max))/.test(
      searchText,
    )
  ) {
    tags.add('flagship');
  }

  return [...tags].slice(0, MAX_MODEL_TAGS);
}

/**
 * @param {unknown} model
 * @param {{ feature?: string }} [options]
 */
function normalizeModel(model, { feature } = {}) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) return null;

  const id = getModelId(model);
  if (!id || id.length > MAX_MODEL_ID_LENGTH) return null;

  const label = getModelLabel(model, id);
  const modelRecord = /** @type {Record<string, any>} */ (model);
  const rawProvider =
    typeof modelRecord.provider_details?.name === 'string'
      ? modelRecord.provider_details.name
      : typeof modelRecord.provider === 'string'
        ? modelRecord.provider
        : undefined;
  const provider = getProviderLabel(rawProvider);
  const tags = inferModelTags(model, feature);

  const normalized = { id, label, provider, tags };
  if (modelRecord.meta && typeof modelRecord.meta === 'object' && !Array.isArray(modelRecord.meta)) {
    // Retain a bounded deep clone instead of the upstream object reference:
    // an oversized meta would otherwise live in the process-wide catalog and
    // be re-served on every models request.
    try {
      const serializedMeta = JSON.stringify(modelRecord.meta);
      if (serializedMeta.length <= 16384) {
        normalized.meta = JSON.parse(serializedMeta);
      } else {
        logger.warn('Dropping oversized model meta from catalog entry', { id });
      }
    } catch {
      // Unserializable meta is dropped rather than retained by reference.
    }
  }
  return normalized;
}

function normalizeModelList(models, options = {}) {
  const unique = new Map();
  for (const model of models) {
    const normalized = normalizeModel(model, options);
    if (normalized && !unique.has(normalized.id)) {
      unique.set(normalized.id, normalized);
    }
  }
  return [...unique.values()];
}

function mergeModelLists(modelLists) {
  const unique = new Map();
  for (const models of modelLists) {
    for (const model of models) {
      const existing = unique.get(model.id);
      if (!existing) {
        unique.set(model.id, { ...model, tags: [...model.tags] });
      } else {
        existing.tags = [...new Set([...existing.tags, ...model.tags])].slice(0, MAX_MODEL_TAGS);
        if (model.meta) {
          existing.meta = { ...(existing.meta || {}), ...model.meta };
        }
      }
    }
  }
  return [...unique.values()];
}

export function getModelSyncStatus(providerId = '1min') {
  return providerId === '1forall' ? lastOneForAllFetchStatus : lastFetchStatus;
}

export function getModelsForProvider(providerId = '1min') {
  return {
    chatModels: getChatModels(providerId),
    codeModels: getCodeModels(providerId),
    imageModels: getImageModels(providerId),
    videoModels: getVideoModels(providerId),
    sync: getModelSyncStatus(providerId),
  };
}

export function getAllProvidersModels() {
  return {
    '1min': getModelsForProvider('1min'),
    '1forall': getModelsForProvider('1forall'),
  };
}

let syncInterval = null;
let _oneMinResetGeneration = 0;
let _oneForAllResetGeneration = 0;

export async function initModels() {
  await fetchModels();
  if (!syncInterval) {
    syncInterval = setInterval(
      () => {
        fetchModels({ includeAll: true }).catch((err) => {
          logger.warn('Periodic model sync failed', { error: err?.message || String(err) });
        });
      },
      30 * 60 * 1000,
    );
    syncInterval.unref();
  }
}

export function stopModelSync() {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
}

/**
 * Restores a provider's model catalog and sync metadata back to the built-in
 * fallback lists (e.g. after the user deletes an API key).
 *
 * @param {'1min'|'1forall'} [providerId='1min']
 */
export function resetProviderModels(providerId = '1min') {
  if (providerId === '1forall') {
    _oneForAllResetGeneration++;
    _oneForAllFetchInFlight = null;
    _oneForAllFetchInFlightGeneration = _oneForAllResetGeneration;
    _oneForAllChatModels = normalizeModelList(fallbackOneForAll.chatModels || []);
    _oneForAllCodeModels = normalizeModelList(fallbackOneForAll.codeModels || []);
    _oneForAllImageModels = normalizeModelList(fallbackOneForAll.imageModels || []);
    _oneForAllVideoModels = normalizeModelList(fallbackOneForAll.videoModels || []);
    resetOneForAllModelLimits();
    lastOneForAllFetchStatus = {
      ok: true,
      lastSync: null,
      error: null,
      source: 'fallback',
    };
    return;
  }

  _oneMinResetGeneration++;
  _oneMinFetchInFlight = null;
  _oneMinFetchInFlightExtended = false;
  _oneMinFetchInFlightGeneration = _oneMinResetGeneration;
  _chatModels = normalizeModelList(raw.chatModels || []);
  _codeModels = normalizeModelList(raw.codeModels || []);
  _imageModels = normalizeModelList(raw.imageModels || []);
  _videoModels = normalizeModelList(raw.videoModels || []);
  resetOneMinCompatModels();
  lastFetchStatus = {
    ok: true,
    lastSync: null,
    error: null,
    source: 'fallback',
  };
}

export { fetchModels, fetchOneForAllModels };

function isActiveModel(model) {
  return model?.status === undefined || String(model.status).toUpperCase() === 'ACTIVE';
}

function getLegacyModelType(model) {
  return String(model?.type ?? model?.featureType ?? model?.modelType ?? '').toUpperCase();
}

function modelMatchesFeature(model, feature) {
  if (Array.isArray(model?.features) && model.features.length > 0) {
    return model.features.includes(feature);
  }

  const type = getLegacyModelType(model);
  if (feature === MODEL_FEATURES.chat) return ['CHAT', 'CHAT_WITH_AI', MODEL_FEATURES.chat].includes(type);
  if (feature === MODEL_FEATURES.code) return type === MODEL_FEATURES.code;
  if (feature === MODEL_FEATURES.image) return type === MODEL_FEATURES.image;
  if (feature === MODEL_FEATURES.imageEditor) return type === MODEL_FEATURES.imageEditor;
  if (feature === MODEL_FEATURES.textToVideo) return type === MODEL_FEATURES.textToVideo;
  if (feature === MODEL_FEATURES.imageToVideo) return type === MODEL_FEATURES.imageToVideo;
  return true;
}

async function fetchFeatureModels(feature) {
  const data = await callOneMin(`/models?feature=${encodeURIComponent(feature)}`, {
    method: 'GET',
    suppressJsonParseErrorLog: true,
  });
  if (!data || !Array.isArray(data.models)) {
    throw new Error(`Unexpected model API response for ${feature}`);
  }
  return normalizeModelList(
    data.models.filter((model) => isActiveModel(model) && modelMatchesFeature(model, feature)),
    { feature },
  );
}

async function fetchOneMinOpenAiCompatCatalog() {
  try {
    const data = await callOneMin('/openai/v1/models', {
      method: 'GET',
      suppressJsonParseErrorLog: true,
    });
    if (Array.isArray(data?.data)) {
      return data.data.map((item) => item?.id).filter(Boolean);
    }
  } catch {
    // Non-fatal: static 58-model catalog remains active
  }
  return null;
}

function isNotFoundError(error) {
  return error?.status === 404;
}

const MAX_IMAGE_SIZES = 64;
const MAX_ADDITIONAL_FIELDS = 64;
const MAX_FIELD_DESCRIPTION = 300;
const MAX_FIELD_OPTIONS = 2000;

function normalizeOneForAllSizes(rawSizes) {
  if (!Array.isArray(rawSizes)) return [];
  const sizes = [];
  for (const size of rawSizes.slice(0, MAX_IMAGE_SIZES)) {
    const code = typeof size?.code === 'string' ? size.code.trim().slice(0, MAX_MODEL_ID_LENGTH) : '';
    if (!code) continue;
    sizes.push({
      code,
      name: typeof size?.name === 'string' ? size.name.trim().slice(0, MAX_MODEL_LABEL_LENGTH) : code,
      ratio: typeof size?.ratio === 'string' ? size.ratio.trim().slice(0, 32) : '',
      default: Boolean(size?.default),
      enabled: size?.enabled !== false,
    });
  }
  return sizes;
}

function normalizeOneForAllFields(rawFields) {
  if (!Array.isArray(rawFields)) return [];
  const fields = [];
  for (const field of rawFields.slice(0, MAX_ADDITIONAL_FIELDS)) {
    const code = typeof field?.code === 'string' ? field.code.trim().slice(0, MAX_MODEL_ID_LENGTH) : '';
    if (!code || field?.enabled === false) continue;
    fields.push({
      code,
      name: typeof field?.name === 'string' ? field.name.trim().slice(0, MAX_MODEL_LABEL_LENGTH) : code,
      type: typeof field?.type === 'string' ? field.type.trim().toUpperCase().slice(0, 32) : 'TEXT',
      itemsType: typeof field?.items_type === 'string' ? field.items_type.trim().toUpperCase() : null,
      options: typeof field?.options === 'string' ? field.options.trim().slice(0, MAX_FIELD_OPTIONS) : '',
      default_value: field?.default_value ?? null,
      min: field?.min ?? null,
      max: field?.max ?? null,
      step: field?.step ?? null,
      required: Boolean(field?.required),
      enabled: true,
      description:
        typeof field?.description === 'string'
          ? field.description.trim().slice(0, MAX_FIELD_DESCRIPTION)
          : '',
    });
  }
  return fields;
}

function normalizeOneForAllModel(rawModel, kind) {
  if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) return null;
  if (rawModel.enabled === false || rawModel.deprecated === true) return null;

  const id = typeof rawModel.code === 'string' ? rawModel.code.trim() : '';
  if (!id || id.length > MAX_MODEL_ID_LENGTH) return null;

  const label = getModelLabel(rawModel, id);
  const provider = getProviderLabel(rawModel.provider_details?.name || rawModel.provider || '1forall');
  const mode = typeof rawModel.mode === 'string' ? rawModel.mode.toUpperCase() : '';
  const tags = new Set();

  if (kind === 'code') tags.add('code');
  if (kind === 'image') {
    tags.add('image');
    if (mode === 'IMAGE_TO_IMAGE') tags.add('editor');
    else tags.add('flagship');
  }
  if (kind === 'video') {
    tags.add('video');
    if (mode === 'IMAGE_TO_VIDEO') tags.add('image-to-video');
  }
  const searchText = `${id} ${label}`.toLowerCase();
  if (/(?:(?<!non[-_ ])reason|thinking|(?:^|[-_.\s/])o[134](?:[-.\s]|$))/.test(searchText))
    tags.add('reasoning');
  if (/(?:mini|nano|flash|fast|schnell|turbo)/.test(searchText)) tags.add('fast');
  if (rawModel.recommended) tags.add('flagship');

  const meta = {};
  if (rawModel.credits_at_defaults != null) meta.credits = rawModel.credits_at_defaults;
  else if (rawModel.credits_per_output_token != null)
    meta.creditsPerOutputToken = rawModel.credits_per_output_token;
  if (rawModel.min_max_tokens != null && rawModel.min_max_tokens !== '') {
    const parsedMinMax = Number(rawModel.min_max_tokens);
    if (Number.isFinite(parsedMinMax) && parsedMinMax > 0) meta.minMaxTokens = parsedMinMax;
  }
  if (rawModel.default_max_tokens != null && rawModel.default_max_tokens !== '') {
    const parsedDefaultMax = Number(rawModel.default_max_tokens);
    if (Number.isFinite(parsedDefaultMax) && parsedDefaultMax > 0) {
      meta.defaultMaxTokens = parsedDefaultMax;
    }
  }
  if (mode) meta.mode = mode;

  if (kind === 'image' || kind === 'video') {
    // The catalog is the only place that describes per-model image/video parameters:
    // `sizes` are the accepted aspect codes, `additional_fields` the extra
    // promptObject-equivalent options (mask, negative_prompt, steps, duration, ...).
    const sizes = normalizeOneForAllSizes(rawModel.sizes);
    if (sizes.length > 0) meta.sizes = sizes;
    const additionalFields = normalizeOneForAllFields(rawModel.additional_fields);
    if (additionalFields.length > 0) meta.additionalFields = additionalFields;
    if (rawModel.recommended) meta.recommended = true;
  }

  return {
    id,
    label,
    provider,
    tags: [...tags].slice(0, MAX_MODEL_TAGS),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

function dedupeNormalizedModels(models) {
  const unique = new Map();
  for (const model of models) {
    if (model && !unique.has(model.id)) {
      unique.set(model.id, model);
    }
  }
  return [...unique.values()];
}

let _oneMinFetchInFlight = null;
let _oneMinFetchInFlightExtended = false;
let _oneMinFetchInFlightGeneration = 0;
let _oneForAllFetchInFlight = null;
let _oneForAllFetchInFlightGeneration = 0;

async function fetchOneForAllModels() {
  if (_oneForAllFetchInFlight && _oneForAllFetchInFlightGeneration === _oneForAllResetGeneration) {
    return _oneForAllFetchInFlight;
  }
  const generation = _oneForAllResetGeneration;
  const promise = _runFetchOneForAllModels();
  _oneForAllFetchInFlight = promise;
  _oneForAllFetchInFlightGeneration = generation;
  try {
    await promise;
  } finally {
    if (_oneForAllFetchInFlight === promise) {
      _oneForAllFetchInFlight = null;
      _oneForAllFetchInFlightGeneration = _oneForAllResetGeneration;
    }
  }
}

async function _runFetchOneForAllModels() {
  const generationAtStart = _oneForAllResetGeneration;
  if (!hasApiKey('1forall')) {
    lastOneForAllFetchStatus = {
      ok: true,
      lastSync: lastOneForAllFetchStatus.lastSync,
      error: null,
      source: 'fallback',
    };
    return;
  }

  const endpoints = [
    ['llm', '/v1/external/llm/models/'],
    ['image', '/v1/external/image/models/'],
    ['video', '/v1/external/video/models/'],
  ];

  const results = await Promise.allSettled(
    endpoints.map(([, endpoint]) =>
      callOneForAll(endpoint, { method: 'GET', suppressJsonParseErrorLog: true }),
    ),
  );

  if (generationAtStart !== _oneForAllResetGeneration || !hasApiKey('1forall')) {
    return;
  }

  const failures = [];
  let updated = 0;

  // LLM catalog
  if (results[0].status === 'fulfilled' && Array.isArray(results[0].value)) {
    const llmModels = dedupeNormalizedModels(results[0].value.map((m) => normalizeOneForAllModel(m, 'chat')));
    const codeModels = dedupeNormalizedModels(
      results[0].value.map((m) => normalizeOneForAllModel(m, 'code')),
    );
    if (llmModels.length > 0) {
      _oneForAllChatModels = llmModels;
      _oneForAllCodeModels = codeModels;
      resetOneForAllModelLimits();
      registerOneForAllModelLimits(llmModels);
      updated++;
    }
  } else if (results[0].status === 'fulfilled') {
    failures.push(new Error('Invalid LLM model catalog response from 1forall.ai'));
  } else if (results[0].status === 'rejected') {
    failures.push(results[0].reason);
  }

  // Image catalog
  if (results[1].status === 'fulfilled' && Array.isArray(results[1].value)) {
    const imgModels = dedupeNormalizedModels(
      results[1].value.map((m) => normalizeOneForAllModel(m, 'image')),
    );
    if (imgModels.length > 0) {
      _oneForAllImageModels = imgModels;
      updated++;
    }
  } else if (results[1].status === 'fulfilled') {
    failures.push(new Error('Invalid image model catalog response from 1forall.ai'));
  } else if (results[1].status === 'rejected') {
    failures.push(results[1].reason);
  }

  // Video catalog
  if (results[2].status === 'fulfilled' && Array.isArray(results[2].value)) {
    const vidModels = dedupeNormalizedModels(
      results[2].value.map((m) => normalizeOneForAllModel(m, 'video')),
    );
    if (vidModels.length > 0) {
      _oneForAllVideoModels = vidModels;
      updated++;
    }
  } else if (results[2].status === 'fulfilled') {
    failures.push(new Error('Invalid video model catalog response from 1forall.ai'));
  } else if (results[2].status === 'rejected') {
    failures.push(results[2].reason);
  }

  const now = new Date().toISOString();
  if (updated > 0 && failures.length === 0) {
    lastOneForAllFetchStatus = { ok: true, lastSync: now, error: null, source: 'remote' };
    logger.info('Models dynamically fetched and updated from 1forall.ai API.');
  } else if (failures.length > 0) {
    lastOneForAllFetchStatus = {
      ok: false,
      lastSync: updated > 0 ? now : lastOneForAllFetchStatus.lastSync,
      error: failures.map((e) => e?.message || String(e)).join('; '),
      source: updated > 0 ? 'remote' : 'fallback',
    };
    logger.warn('Failed to fetch some or all 1forall.ai models; using fallback where needed.', {
      error: lastOneForAllFetchStatus.error,
    });
  } else {
    lastOneForAllFetchStatus = {
      ok: true,
      lastSync: now,
      error: 'No active 1forall.ai models were returned; using built-in fallbacks.',
      source: 'fallback',
    };
    logger.debug('1forall.ai model discovery returned no active models. Using fallbacks.');
  }
}

async function fetchOneMinModels({ includeExtended = false } = {}) {
  while (_oneMinFetchInFlight && _oneMinFetchInFlightGeneration === _oneMinResetGeneration) {
    if (!includeExtended || _oneMinFetchInFlightExtended) {
      return _oneMinFetchInFlight;
    }
    await _oneMinFetchInFlight.catch(() => {});
  }
  const generation = _oneMinResetGeneration;
  const promise = _runFetchOneMinModels({ includeExtended });
  _oneMinFetchInFlight = promise;
  _oneMinFetchInFlightExtended = Boolean(includeExtended);
  _oneMinFetchInFlightGeneration = generation;
  try {
    await promise;
  } finally {
    if (_oneMinFetchInFlight === promise) {
      _oneMinFetchInFlight = null;
      _oneMinFetchInFlightExtended = false;
      _oneMinFetchInFlightGeneration = _oneMinResetGeneration;
    }
  }
}

async function _runFetchOneMinModels({ includeExtended = false } = {}) {
  const generationAtStart = _oneMinResetGeneration;
  if (!hasApiKey('1min')) {
    lastFetchStatus = {
      ok: true,
      lastSync: lastFetchStatus.lastSync,
      error: null,
      source: 'fallback',
    };
    return;
  }

  const requestedFeatures = [
    ['chat', MODEL_FEATURES.chat],
    ['code', MODEL_FEATURES.code],
    ['image', MODEL_FEATURES.image],
    ['imageEditor', MODEL_FEATURES.imageEditor],
  ];
  if (includeExtended) {
    requestedFeatures.push(['textToVideo', MODEL_FEATURES.textToVideo]);
    requestedFeatures.push(['imageToVideo', MODEL_FEATURES.imageToVideo]);
  }

  const [results, compatIds] = await Promise.all([
    Promise.allSettled(requestedFeatures.map(([, feature]) => fetchFeatureModels(feature))),
    includeExtended ? fetchOneMinOpenAiCompatCatalog() : Promise.resolve(null),
  ]);

  if (generationAtStart !== _oneMinResetGeneration || !hasApiKey('1min')) {
    return;
  }

  if (compatIds) {
    updateOneMinCompatModels(compatIds);
  }

  const failures = [];
  const successfulModels = new Map();

  requestedFeatures.forEach(([key], index) => {
    const result = results[index];
    if (result.status === 'fulfilled') {
      successfulModels.set(key, result.value);
    } else {
      failures.push(result.reason);
    }
  });

  let updatedCategories = 0;
  const chatModels = successfulModels.get('chat');
  if (chatModels?.length > 0) {
    _chatModels = chatModels;
    updatedCategories++;
  }

  const codeModels = successfulModels.get('code');
  if (codeModels?.length > 0) {
    _codeModels = codeModels;
    updatedCategories++;
  }

  const imageModels = mergeModelLists([
    successfulModels.get('image') || [],
    successfulModels.get('imageEditor') || [],
  ]);
  if (imageModels.length > 0) {
    _imageModels = imageModels;
    updatedCategories++;
  }

  if (includeExtended) {
    const videoModels = mergeModelLists([
      successfulModels.get('textToVideo') || [],
      successfulModels.get('imageToVideo') || [],
    ]);
    if (videoModels.length > 0) {
      _videoModels = videoModels;
      updatedCategories++;
    }
  }

  const now = new Date().toISOString();
  if (updatedCategories > 0 && failures.length === 0) {
    lastFetchStatus = { ok: true, lastSync: now, error: null, source: 'remote' };
    logger.info('Models dynamically fetched and updated from 1min.ai API.');
    return;
  }

  if (updatedCategories > 0 && failures.length > 0) {
    lastFetchStatus = {
      ok: false,
      lastSync: now,
      error: failures.map((error) => error?.message || String(error)).join('; '),
      source: 'remote',
    };
    logger.error('Partially failed to fetch models dynamically from 1min.ai API.', {
      error: lastFetchStatus.error,
      failedRequests: failures.length,
    });
    return;
  }

  if (failures.length > 0 && failures.every(isNotFoundError)) {
    lastFetchStatus = {
      ok: true,
      lastSync: now,
      error: '1min.ai model discovery endpoints are unavailable; using built-in fallbacks.',
      source: 'fallback',
    };
    logger.info('1min.ai model discovery endpoints are unavailable (404). Using hardcoded fallback models.');
    return;
  }

  if (failures.length > 0) {
    lastFetchStatus = {
      ok: false,
      lastSync: lastFetchStatus.lastSync,
      error: failures.map((error) => error?.message || String(error)).join('; '),
      source: 'fallback',
    };
    logger.error('Failed to fetch models dynamically from 1min.ai API.', {
      error: lastFetchStatus.error,
      failedRequests: failures.length,
    });
    return;
  }

  lastFetchStatus = {
    ok: true,
    lastSync: now,
    error: 'No active models were returned; using built-in fallbacks.',
    source: 'fallback',
  };
  logger.debug('Model discovery returned no active models. Using fallbacks.');
}

/**
 * Fetches model catalogs from configured providers.
 * @param {{ provider?: string, includeAll?: boolean }} [options]
 */
async function fetchModels({ provider, includeAll = false } = {}) {
  if (provider === '1forall') {
    await fetchOneForAllModels();
    return;
  }
  if (provider === '1min') {
    await fetchOneMinModels({ includeExtended: includeAll });
    return;
  }

  const tasks = [fetchOneMinModels({ includeExtended: includeAll })];
  if (hasApiKey('1forall')) {
    tasks.push(fetchOneForAllModels());
  }
  await Promise.allSettled(tasks);
}
