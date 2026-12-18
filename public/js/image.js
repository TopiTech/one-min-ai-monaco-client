/**
 * Image and Video generation/editing module
 */

import { api, assetUrl, extractImages } from './api.js';
import { setCriticalStyle, removeCriticalStylesByPrefix } from './dom-style.js';
import { getAllImageModels, getAllVideoModels } from './model-picker.js';
import { findTextCandidate } from './one-min-response.js';
import { getActiveProvider } from './settings.js';
import { t } from './i18n.js';
import { toast } from './toast.js';
import { copyTextSmart, saveMediaSmart, shareMediaSmart, triggerHaptic } from './android-bridge.js';
import { readIntInRange } from './utils.js';

const MAX_CARDS = 50;
const MAX_REFERENCE_IMAGES = 4;
// Mirrors services/image-schema.js MAX_IMAGE_OUTPUTS; the server rejects values
// outside 1..4 regardless of what the model declares.
const MAX_IMAGE_OUTPUTS = 4;
const JOB_POLL_INTERVAL_MS = 3000;
const JOB_POLL_MAX_MS = 10 * 60 * 1000;
const PENDING_JOB_STATUSES = new Set(['PROCESSING', 'PENDING', 'QUEUED', 'IN_PROGRESS']);
const COMPLETED_JOB_STATUSES = new Set(['COMPLETED', 'SUCCESS', 'SUCCEEDED', 'DONE', 'FINISHED']);
const TEXT_OUTPUT_FEATURES = new Set(['IMAGE_TO_PROMPT', 'IMAGE_ANALYSIS']);
const CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1000;

function parseArrayParamValue(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
      }
    } catch {
      // Fall through to line/comma parsing
    }
  }
  const items = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const dataMatch = /(?:^|,\s*)(data:[a-z0-9.+-]+\/)/i.exec(line);
    if (!dataMatch) {
      for (const part of line.split(',')) {
        const trimmed = part.trim();
        if (trimmed) items.push(trimmed);
      }
      continue;
    }
    const firstDataIndex = dataMatch.index + dataMatch[0].length - dataMatch[1].length;
    if (firstDataIndex > 0) {
      for (const part of line.slice(0, firstDataIndex).split(',')) {
        const trimmed = part.trim();
        if (trimmed) items.push(trimmed);
      }
    }
    for (const chunk of line.slice(firstDataIndex).split(/,\s*(?=data:[a-z0-9.+-]+\/)/i)) {
      const trimmed = chunk.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return items;
}

function formatArrayParamValue(value) {
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item ?? '').trim()).filter(Boolean);
    if (items.length === 0) return '';
    return items.some((item) => item.includes(',')) ? items.join('\n') : items.join(', ');
  }
  const str = String(value ?? '').trim();
  return /^\[\s*\]$/.test(str) ? '' : str;
}

/**
 * Request fields the fixed quick controls already cover. They are hidden from
 * the dynamic model-parameter grid so a model parameter never has two inputs.
 */
const QUICK_GENERATE_KEYS = new Set(['aspect_ratio', 'aspectRatio', 'num_outputs', 'n', 'num_images']);
const QUICK_EDIT_KEYS = new Set([
  'size',
  'quality',
  'n',
  'num_outputs',
  'num_images',
  'background',
  'output_format',
  'format',
  'output_compression',
]);
const QUICK_EDIT_FIELD_IDS = Object.freeze({
  size: 'editorSize',
  quality: 'editorQuality',
  n: 'editorN',
  background: 'editorBackground',
  output_format: 'editorOutputFormat',
  output_compression: 'editorOutputCompression',
});
const ALWAYS_HIDDEN_PARAM_KEYS = new Set(['prompt', 'imageUrl']);
const PARAM_STORE_KEY = 'monaco_image_model_params';
const FORBIDDEN_PARAM_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Reads the per-model parameter values remembered from earlier sessions. */
function readParamStore(storeKey) {
  try {
    if (typeof localStorage === 'undefined' || !storeKey || FORBIDDEN_PARAM_STORE_KEYS.has(storeKey)) {
      return {};
    }
    const raw = localStorage.getItem(PARAM_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.hasOwn(parsed, storeKey) &&
      parsed[storeKey] &&
      typeof parsed[storeKey] === 'object'
      ? parsed[storeKey]
      : {};
  } catch {
    return {};
  }
}

function writeParamStore(storeKey, values) {
  try {
    if (typeof localStorage === 'undefined' || !storeKey || FORBIDDEN_PARAM_STORE_KEYS.has(storeKey)) {
      return;
    }
    const raw = localStorage.getItem(PARAM_STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const store = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    // `Object.keys` is insertion order, so an existing entry keeps its original
    // position when re-assigned. Deleting first makes a re-write "recent".
    delete store[storeKey];
    store[storeKey] = values;
    // Keep the store bounded: only the most recently written 40 entries.
    const keys = Object.keys(store);
    if (keys.length > 40) {
      for (const key of keys.slice(0, keys.length - 40)) delete store[key];
    }
    localStorage.setItem(PARAM_STORE_KEY, JSON.stringify(store));
  } catch {
    // Storage may be unavailable (private mode, quota); persistence is best-effort.
  }
}

function hasPendingJobStatus(data) {
  return PENDING_JOB_STATUSES.has(String(data?.status || data?.aiRecord?.status || '').toUpperCase());
}

function isCompletedStatus(data) {
  return COMPLETED_JOB_STATUSES.has(String(data?.status || data?.aiRecord?.status || '').toUpperCase());
}

let _lazyImageObserver = null;
function getLazyImageObserver() {
  if (_lazyImageObserver) return _lazyImageObserver;
  if (typeof IntersectionObserver === 'undefined') {
    return {
      observe: (el) => {
        if (el.dataset.src) {
          el.src = el.dataset.src;
          delete el.dataset.src;
        }
      },
      unobserve: () => {},
    };
  }
  _lazyImageObserver = new IntersectionObserver(
    (entries, obs) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        if (el.dataset && el.dataset.src) {
          el.src = el.dataset.src;
          delete el.dataset.src;
        }
        obs.unobserve(el);
      }
    },
    { rootMargin: '200px 0px', threshold: 0.01 },
  );
  return _lazyImageObserver;
}
const lazyImageObserver = getLazyImageObserver();

/**
 * Releases the lazy-loading registration of every image inside `root` (or of
 * `root` itself when it is a lazy image).
 *
 * An IntersectionObserver keeps a strong reference to each observed target, so
 * gallery cards that are evicted or pruned must be unobserved explicitly or
 * their detached <img> nodes (and the blob-backed sources they hold) stay
 * reachable for the lifetime of the page.
 *
 * @param {Element | null} root
 * @param {{ unobserve?: (el: Element) => void }} [observer]
 * @returns {number} number of released images
 */
export function releaseLazyImages(root, observer = lazyImageObserver) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const images = [];
  if (root.classList?.contains?.('lazy-image')) images.push(root);
  for (const img of root.querySelectorAll('img.lazy-image') || []) images.push(img);
  if (images.length === 0 || typeof observer?.unobserve !== 'function') return 0;
  for (const img of images) observer.unobserve(img);
  return images.length;
}

export function createImageState() {
  return {
    mediaMode: 'image',
  };
}

export function createImageManager(dom, options = {}) {
  // Injectable so tests can observe registration/release without a real
  // IntersectionObserver; production always uses the module-level observer.
  const lazyObserver = options.lazyObserver || lazyImageObserver;
  let _mediaMode = 'image';
  let _isGenerating = false;
  // Aborted when the provider changes (or the page tears down) so a response for
  // the previous provider cannot be rendered into the new provider's gallery and
  // the poll loop stops instead of running for up to 10 minutes.
  let _generationAbortController = null;
  let _isUploading = false;
  let _assetUploadEpoch = 0;
  let _assetUploadController = null;
  let _referenceUploadCount = 0;
  let _referenceUploadEpoch = 0;
  const _referenceUploadControllers = new Set();
  let _lightboxKeyHandler = null;
  /** @type {string[]} Asset keys or URLs attached as reference images. */
  let _referenceImages = [];
  /** @type {{ supported: boolean, max: number }} */
  let _referenceSupport = { supported: false, max: MAX_REFERENCE_IMAGES };
  /** @type {Record<string, any>|null} */
  let _capabilities = null;
  /** @type {Record<string, any>|null} */
  let _videoCapabilities = null;
  /** @type {Map<string, { at: number, data: Record<string, any> }>} */
  const _capabilityCache = new Map();
  /** @type {Map<string, { at: number, data: Record<string, any> }>} */
  const _videoCapabilityCache = new Map();
  let _capabilityRequestId = 0;
  let _videoCapabilityRequestId = 0;
  /** @type {Array<{ value: string, label: string }>|null} */
  let _defaultVideoAspectOptions = null;

  function getFeatureSelect() {
    return typeof document !== 'undefined' ? document.getElementById('imageFeature') : null;
  }

  function currentFeature() {
    const select = getFeatureSelect();
    return (select && select.value) || 'IMAGE_GENERATOR';
  }

  function isEditModeActive() {
    if (currentFeature() === 'IMAGE_EDITOR') return true;
    return Boolean(dom.editorImageUrl?.value?.trim());
  }

  function isGenericFeatureMode() {
    const feature = currentFeature();
    return feature !== 'IMAGE_GENERATOR' && feature !== 'IMAGE_EDITOR';
  }

  function effectiveFeature() {
    if (isGenericFeatureMode()) return currentFeature();
    return isEditModeActive() ? 'IMAGE_EDITOR' : 'IMAGE_GENERATOR';
  }

  function getSupportedQuickEditMap(capabilities = _capabilities) {
    if (!capabilities || !Array.isArray(capabilities.params)) return null;
    if (capabilities.provider && capabilities.provider !== getActiveProvider()) {
      return null;
    }
    if (capabilities.feature && capabilities.feature !== effectiveFeature()) {
      return null;
    }
    if (capabilities.model && dom.imageModel?.value && capabilities.model !== dom.imageModel.value) {
      return null;
    }
    const byKey = new Map(capabilities.params.map((p) => [p.key, p]));
    const firstKey = (keys) => keys.find((k) => byKey.has(k)) || null;

    const imageSizeParam = byKey.get('imageSize');
    const supportsFreeformImageSize =
      imageSizeParam && (!Array.isArray(imageSizeParam.options) || imageSizeParam.options.length === 0);
    const qualityParam = byKey.get('quality');

    return {
      size: byKey.has('size') ? 'size' : supportsFreeformImageSize ? 'imageSize' : null,
      quality: qualityParam && qualityParam.type !== 'number' ? 'quality' : null,
      n: firstKey(['n', 'num_outputs', 'num_images']),
      background: byKey.has('background') ? 'background' : null,
      output_format: firstKey(['output_format', 'format']),
      output_compression: byKey.has('output_compression') ? 'output_compression' : null,
    };
  }

  function hiddenParamKeys(capabilities = _capabilities) {
    const hidden = new Set(ALWAYS_HIDDEN_PARAM_KEYS);
    if (isGenericFeatureMode()) return hidden;
    if (isEditModeActive()) {
      const quickEditMap = getSupportedQuickEditMap(capabilities);
      if (quickEditMap) {
        for (const matchedKey of Object.values(quickEditMap)) {
          if (matchedKey) hidden.add(matchedKey);
        }
        return hidden;
      }
      for (const key of QUICK_EDIT_KEYS) hidden.add(key);
      return hidden;
    }
    for (const key of QUICK_GENERATE_KEYS) hidden.add(key);
    return hidden;
  }

  function syncQuickEditControlsVisibility(capabilities = _capabilities) {
    if (typeof document === 'undefined') return;
    const imgToImgParams = document.getElementById('imageToImageParams');
    if (!imgToImgParams) return;

    if (!isEditModeActive() || isGenericFeatureMode()) {
      imgToImgParams.classList.remove('is-shown');
      return;
    }

    const quickEditMap = getSupportedQuickEditMap(capabilities);
    if (!quickEditMap) {
      const model = dom.imageModel?.value || '';
      const showLegacy = getActiveProvider() === '1min' && String(model).startsWith('gpt-image');
      if (showLegacy) {
        for (const elementId of Object.values(QUICK_EDIT_FIELD_IDS)) {
          const control = document.getElementById(elementId);
          if (!control) continue;
          const fieldWrap = control.closest?.('.u-flex-1, .u-flex-2') || control.parentElement;
          fieldWrap?.classList?.remove('u-hidden');
          fieldWrap?.parentElement?.classList?.remove('u-hidden');
        }
      }
      imgToImgParams.classList.toggle('is-shown', showLegacy);
      return;
    }

    let visibleCount = 0;
    const touchedRows = new Set();
    for (const [field, elementId] of Object.entries(QUICK_EDIT_FIELD_IDS)) {
      const control = document.getElementById(elementId);
      if (!control) continue;
      const supported = Boolean(quickEditMap[field]);
      if (supported) visibleCount++;
      const fieldWrap = control.closest?.('.u-flex-1, .u-flex-2') || control.parentElement;
      if (fieldWrap?.classList) {
        fieldWrap.classList.toggle('u-hidden', !supported);
      }
      const row = fieldWrap?.parentElement;
      if (row) touchedRows.add(row);
    }

    for (const row of touchedRows) {
      const wrappers = [...(row.children || [])];
      if (wrappers.length > 0 && row.classList) {
        const allHidden = wrappers.every((child) => child.classList?.contains('u-hidden'));
        row.classList.toggle('u-hidden', allHidden);
      }
    }

    imgToImgParams.classList.toggle('is-shown', visibleCount > 0);
  }

  function capabilityStoreKey() {
    return `${getActiveProvider()}|${effectiveFeature()}|${dom.imageModel?.value || ''}`;
  }

  function currentVideoModelId() {
    return (typeof document !== 'undefined' ? document.getElementById('videoModel')?.value : '') || '';
  }

  function effectiveVideoModelId() {
    const provider = getActiveProvider();
    return (
      currentVideoModelId() ||
      getAllVideoModels()[0]?.id ||
      (provider === '1forall' ? 'google/veo-3' : 'kling')
    );
  }

  function videoCapabilityStoreKey() {
    return `${getActiveProvider()}|video|${currentVideoModelId() || effectiveVideoModelId()}`;
  }

  function hasVideoCapabilityUi() {
    if (typeof document === 'undefined') return false;
    return Boolean(
      document.getElementById('videoModelParamsSection') || document.getElementById('videoModelParamsGrid'),
    );
  }

  function renderedGridParamsAreCurrent(gridId, expectedKey) {
    const grid = typeof document === 'undefined' ? null : document.getElementById(gridId);
    if (!grid) return true;
    const stamp = grid.dataset.renderedKey;
    // No stamp means the grid was not built by renderGridParamControls (tests,
    // legacy DOM); only a stamp for a different model is stale.
    return stamp === undefined || stamp === expectedKey;
  }

  /**
   * True when the rendered controls were built for the currently selected
   * provider/feature/model. The picker commits a model synchronously while the
   * capabilities request is still in flight, so without this check the
   * previous model's controls (and their persisted values) were posted under
   * the new model id, which the server rejects as undocumented parameters.
   */
  function renderedParamsAreCurrent() {
    return renderedGridParamsAreCurrent('modelParamsGrid', capabilityStoreKey());
  }

  function renderedVideoParamsAreCurrent() {
    return renderedGridParamsAreCurrent('videoModelParamsGrid', videoCapabilityStoreKey());
  }

  function persistCurrentParams() {
    // Never write the old model's control values under the new model's key.
    if (!renderedParamsAreCurrent()) return;
    writeParamStore(capabilityStoreKey(), collectModelParams());
  }

  function persistCurrentVideoParams() {
    if (!renderedVideoParamsAreCurrent()) return;
    writeParamStore(videoCapabilityStoreKey(), collectVideoParams());
  }

  function buildParamField(param, storedValue, scope = 'image') {
    const field = document.createElement('div');
    field.className =
      param.type === 'text' && param.multiline
        ? 'model-param-field model-param-field--wide'
        : 'model-param-field';

    const label = document.createElement('label');
    label.className = 'label-muted-sm';
    const labelText = param.labelKey ? t(param.labelKey, param.label) : param.label;
    label.textContent = labelText + (param.required ? ' *' : '');
    if (param.description) label.title = param.description;
    field.appendChild(label);

    let control;
    if (param.type === 'select') {
      if (param.allowOther) {
        // Free-form values stay possible: the server validates against the
        // model's enum and returns the accepted list when it rejects one.
        control = document.createElement('input');
        control.type = 'text';
        const datalistId = `cap-options-${scope}-${param.key}`;
        control.setAttribute('list', datalistId);
        const datalist = document.createElement('datalist');
        datalist.id = datalistId;
        for (const option of param.options || []) {
          const optionEl = document.createElement('option');
          optionEl.value = String(option);
          datalist.appendChild(optionEl);
        }
        field.appendChild(datalist);
        if (param.default !== undefined) control.value = String(param.default);
      } else {
        control = document.createElement('select');
        if (!param.required) {
          const empty = document.createElement('option');
          empty.value = '';
          empty.textContent = '—';
          control.appendChild(empty);
        }
        for (const option of param.options || []) {
          const optionEl = document.createElement('option');
          optionEl.value = String(option);
          optionEl.textContent = String(option);
          control.appendChild(optionEl);
        }
        if (param.default !== undefined) control.value = String(param.default);
      }
    } else if (param.type === 'boolean') {
      control = document.createElement('input');
      control.type = 'checkbox';
      control.checked = param.default === true || param.default === 'true';
    } else if (param.type === 'number') {
      control = document.createElement('input');
      control.type = 'number';
      if (param.min !== undefined) control.min = String(param.min);
      if (param.max !== undefined) control.max = String(param.max);
      control.step = String(param.step ?? 1);
      if (param.default !== undefined) control.value = String(param.default);
    } else if (param.type === 'array' || (param.type === 'text' && param.multiline)) {
      control = document.createElement('textarea');
      control.rows = 2;
      control.placeholder = param.type === 'array' ? t('img_param_array_hint', 'カンマ区切り') : '';
      if (param.type === 'array') {
        const formattedDefault = formatArrayParamValue(param.default);
        if (formattedDefault) control.value = formattedDefault;
      } else if (param.default !== undefined) {
        control.value = String(param.default);
      }
    } else {
      control = document.createElement('input');
      control.type = 'text';
      if (param.default !== undefined) control.value = String(param.default);
      if (param.type === 'image') {
        control.placeholder = t('img_param_image_hint', 'asset key または URL');
      } else if (param.type === 'video') {
        control.placeholder = t('video_param_video_hint', '動画 URL (https://...)');
      } else if (param.type === 'audio') {
        control.placeholder = t('video_param_audio_hint', '音声 URL (https://...)');
      }
    }

    if (storedValue !== undefined && storedValue !== null) {
      if (param.type === 'boolean') {
        control.checked = storedValue === true || storedValue === 'true';
      } else if (param.type === 'array') {
        // Only primitive arrays / strings are legitimate stored values;
        // corrupted objects must not become "[object Object]" entries.
        if (
          typeof storedValue === 'string' ||
          (Array.isArray(storedValue) &&
            storedValue.every(
              (item) => item === null || ['string', 'number', 'boolean'].includes(typeof item),
            ))
        ) {
          control.value = formatArrayParamValue(storedValue);
        }
      } else if (['string', 'number', 'boolean'].includes(typeof storedValue)) {
        control.value = String(storedValue);
      }
      // Object/array stored values are ignored (descriptor default stays).
    }

    control.dataset.paramKey = param.key;
    control.dataset.paramType = param.type;
    if (param.type !== 'boolean') control.classList.add('u-w-full');
    field.appendChild(control);
    return field;
  }

  function renderGridParamControls({
    sectionId,
    gridId,
    capabilities,
    storeKey,
    hiddenKeys,
    onPersist,
    scope = 'image',
  }) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById(sectionId);
    const grid = document.getElementById(gridId);
    if (!section || !grid) return;
    grid.textContent = '';
    // Stamp the inputs with the active store key; collectors/persisters refuse stale controls.
    grid.dataset.renderedKey = storeKey;

    const params = (capabilities?.params || []).filter((param) => !hiddenKeys.has(param.key));
    if (params.length === 0) {
      section.classList.add('u-hidden');
      return;
    }
    const stored = readParamStore(storeKey);
    for (const param of params) {
      grid.appendChild(buildParamField(param, stored[param.key], scope));
    }
    section.classList.remove('u-hidden');

    if (!grid.dataset.persistBound) {
      grid.dataset.persistBound = '1';
      grid.addEventListener('change', onPersist);
      grid.addEventListener('input', onPersist);
    }
  }

  function renderParamControls(capabilities) {
    if (typeof document === 'undefined') return;
    syncQuickEditControlsVisibility(capabilities);
    renderGridParamControls({
      sectionId: 'modelParamsSection',
      gridId: 'modelParamsGrid',
      capabilities,
      storeKey: capabilityStoreKey(),
      hiddenKeys: hiddenParamKeys(capabilities),
      onPersist: () => persistCurrentParams(),
    });
  }

  function videoHiddenParamKeys(capabilities = _videoCapabilities) {
    const hidden = new Set(ALWAYS_HIDDEN_PARAM_KEYS);
    if (Array.isArray(capabilities?.sizes) && capabilities.sizes.length > 0) {
      hidden.add('ratio');
    }
    return hidden;
  }

  function syncVideoAspectOptions(aspectSelect, sizes) {
    if (!aspectSelect || typeof aspectSelect.appendChild !== 'function') return;
    if (_defaultVideoAspectOptions === null) {
      const children = aspectSelect.children ? Array.from(aspectSelect.children) : [];
      const existing = children
        .filter((el) => el && el.value !== undefined)
        .map((el) => ({ value: String(el.value), label: String(el.textContent || el.value) }));
      _defaultVideoAspectOptions =
        existing.length > 0
          ? existing
          : [
              { value: '16:9', label: '16:9' },
              { value: '9:16', label: '9:16' },
              { value: '1:1', label: '1:1' },
            ];
    }

    if (Array.isArray(sizes) && sizes.length > 0) {
      const prevValue = aspectSelect.value;
      aspectSelect.textContent = '';
      for (const size of sizes) {
        if (!size?.code) continue;
        const opt = document.createElement('option');
        opt.value = size.code;
        opt.textContent = size.label || size.code;
        aspectSelect.appendChild(opt);
      }
      const codes = sizes.map((s) => s?.code).filter(Boolean);
      const defaultSize = sizes.find((s) => s?.default)?.code || codes[0] || '';
      aspectSelect.value = codes.includes(prevValue) ? prevValue : defaultSize;
      if (aspectSelect.dataset) aspectSelect.dataset.catalogCustomized = '1';
      return;
    }

    if (aspectSelect.dataset?.catalogCustomized === '1') {
      aspectSelect.textContent = '';
      for (const item of _defaultVideoAspectOptions) {
        const opt = document.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        aspectSelect.appendChild(opt);
      }
      aspectSelect.value = _defaultVideoAspectOptions[0]?.value || '16:9';
      delete aspectSelect.dataset.catalogCustomized;
    }
  }

  function syncVideoFixedControls(capabilities = _videoCapabilities) {
    if (typeof document === 'undefined') return;
    const isOneForAll = capabilities?.provider === '1forall';
    const hasCatalogParams =
      isOneForAll && Array.isArray(capabilities?.params) && capabilities.params.length > 0;
    const hasCatalogSizes =
      isOneForAll && Array.isArray(capabilities?.sizes) && capabilities.sizes.length > 0;

    const aspectSelect = document.getElementById('videoAspectRatio');
    syncVideoAspectOptions(aspectSelect, hasCatalogSizes ? capabilities.sizes : null);

    const showAspectWrap = !hasCatalogParams || hasCatalogSizes;
    const showLegacyControls = !hasCatalogParams;

    document.getElementById('videoAspectRatioWrap')?.classList?.toggle('u-hidden', !showAspectWrap);
    document.getElementById('videoDurationWrap')?.classList?.toggle('u-hidden', !showLegacyControls);
    document.getElementById('videoResolutionWrap')?.classList?.toggle('u-hidden', !showLegacyControls);
    document.getElementById('videoLegacyExtraRow')?.classList?.toggle('u-hidden', !showLegacyControls);
    document
      .getElementById('videoFixedParamsGroup')
      ?.classList?.toggle('u-hidden', !showAspectWrap && !showLegacyControls);
  }

  function renderVideoParamControls(capabilities) {
    if (typeof document === 'undefined') return;
    syncVideoFixedControls(capabilities);
    renderGridParamControls({
      sectionId: 'videoModelParamsSection',
      gridId: 'videoModelParamsGrid',
      capabilities,
      storeKey: videoCapabilityStoreKey(),
      hiddenKeys: videoHiddenParamKeys(capabilities),
      onPersist: () => persistCurrentVideoParams(),
      scope: 'video',
    });
  }

  function uploadedAssetValue(data) {
    const key = data?.key || data?.asset?.key || data?.fileContent?.path || data?.asset?.location || '';
    return data?.url || (key ? assetUrl(key) : '');
  }

  function referenceSupportOf(capabilities) {
    const info = capabilities?.referenceImages;
    if (!info || typeof info !== 'object') return { supported: false, max: 0 };
    const max = Math.min(Math.max(Number(info.max) || 0, 0), MAX_REFERENCE_IMAGES);
    return { supported: Boolean(info.supported) && max > 0, max };
  }

  function renderReferenceImages() {
    if (typeof document === 'undefined') return;
    const list = document.getElementById('referenceImageList');
    if (!list) return;
    list.textContent = '';
    for (const value of _referenceImages) {
      const chip = document.createElement('div');
      chip.className = 'reference-image-chip';

      const thumb = document.createElement('img');
      thumb.src = assetUrl(value);
      thumb.alt = '';
      thumb.loading = 'lazy';
      chip.appendChild(thumb);

      const label = document.createElement('span');
      label.className = 'reference-image-label';
      label.textContent = value.length > 28 ? `${value.slice(0, 25)}...` : value;
      label.title = value;
      chip.appendChild(label);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'reference-image-remove';
      removeBtn.setAttribute('aria-label', t('img_reference_remove'));
      removeBtn.textContent = '×';
      removeBtn.onclick = () => removeReferenceImage(value);
      chip.appendChild(removeBtn);

      list.appendChild(chip);
    }
  }

  // Keep data-i18n in sync with the dynamic label so a language switch
  // re-translates the CURRENT mode (video/edit) instead of the static
  // "Generate Image" key baked into the HTML.
  function setGenerateBtnText(key) {
    const btnText = document.getElementById('generateImageBtnText');
    if (!btnText) return;
    btnText.dataset.i18n = key;
    btnText.textContent = t(key);
  }

  function syncReferenceUi(capabilities = _capabilities) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById('referenceImagesSection');
    const hint = document.getElementById('referenceImageHint');
    if (!section) return;

    if (!capabilities || typeof capabilities !== 'object') {
      // Capabilities unknown (initial state or a failed/transient load via
      // clearStaleCapabilities): never truncate attached reference images
      // against an absent payload — their uploaded asset keys would be
      // irreversibly lost. Only an explicit successful capabilities
      // response may shrink the list.
      renderReferenceImages();
      return;
    }

    _referenceSupport = referenceSupportOf(capabilities);
    if (_referenceImages.length > _referenceSupport.max) {
      _referenceImages = _referenceImages.slice(0, _referenceSupport.max);
    }
    renderReferenceImages();
    if (hint) {
      hint.textContent = _referenceSupport.supported
        ? t('img_reference_hint', { max: _referenceSupport.max })
        : '';
      hint.classList.toggle('u-hidden', !_referenceSupport.supported);
    }
    section.classList.toggle('u-hidden', _mediaMode === 'video' || !_referenceSupport.supported);
  }

  function addReferenceImage(rawValue) {
    const value = String(rawValue || '').trim();
    if (!value) return false;
    if (!_referenceSupport.supported) {
      toast.warning(t('img_reference_unsupported'));
      return false;
    }
    if (_referenceImages.includes(value)) return false;
    if (_referenceImages.length >= _referenceSupport.max) {
      toast.warning(t('img_reference_limit', { max: _referenceSupport.max }));
      return false;
    }
    _referenceImages.push(value);
    renderReferenceImages();
    return true;
  }

  function removeReferenceImage(value) {
    const index = _referenceImages.indexOf(value);
    if (index === -1) return;
    _referenceImages.splice(index, 1);
    renderReferenceImages();
  }

  async function uploadReferenceFiles(files) {
    const fileList = Array.from(files || []);
    if (fileList.length === 0) return;

    const provider = getActiveProvider();
    const uploadEpoch = _referenceUploadEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) _referenceUploadControllers.add(controller);
    const generateBtn = dom.generateImage;
    _referenceUploadCount++;
    if (generateBtn) generateBtn.disabled = true;

    try {
      for (const file of fileList) {
        if (
          _referenceUploadEpoch !== uploadEpoch ||
          getActiveProvider() !== provider ||
          controller?.signal?.aborted
        ) {
          break;
        }
        if (_referenceImages.length >= _referenceSupport.max) {
          toast.warning(t('img_reference_limit', { max: _referenceSupport.max }));
          break;
        }
        try {
          const formData = new FormData();
          formData.append('asset', file);
          const data = await api(`/api/assets/upload?provider=${encodeURIComponent(provider)}`, {
            method: 'POST',
            body: formData,
            signal: controller?.signal,
          });
          if (
            _referenceUploadEpoch !== uploadEpoch ||
            getActiveProvider() !== provider ||
            controller?.signal?.aborted
          ) {
            break;
          }
          const value = uploadedAssetValue(data);
          if (!value) throw new Error('no asset key returned');
          addReferenceImage(value);
        } catch (err) {
          if (
            _referenceUploadEpoch !== uploadEpoch ||
            getActiveProvider() !== provider ||
            controller?.signal?.aborted ||
            err?.name === 'AbortError'
          ) {
            break;
          }
          toast.error(t('img_upload_failed', { error: err?.message || err }));
        }
      }
    } finally {
      if (controller) _referenceUploadControllers.delete(controller);
      if (_referenceUploadEpoch === uploadEpoch) {
        _referenceUploadCount = Math.max(0, _referenceUploadCount - 1);
        if (generateBtn) {
          generateBtn.disabled = _isGenerating || _isUploading || _referenceUploadCount > 0;
        }
        const input = document.getElementById('referenceImageInput');
        if (input) input.value = '';
      }
    }
  }

  function currentReferenceImages() {
    return _referenceImages.slice(0, _referenceSupport.max || 0);
  }

  function initReferenceImageControls() {
    if (typeof document === 'undefined') return;
    const input = document.getElementById('referenceImageInput');
    input?.addEventListener('change', () => uploadReferenceFiles(input.files));

    const urlInput = document.getElementById('referenceImageUrl');
    const addBtn = document.getElementById('addReferenceImageBtn');
    const addFromUrlInput = () => {
      if (urlInput && addReferenceImage(urlInput.value)) urlInput.value = '';
    };
    addBtn?.addEventListener('click', addFromUrlInput);
    urlInput?.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addFromUrlInput();
    });
    renderReferenceImages();
  }

  function syncModelInputSelection(modelId) {
    if (!modelId) return;
    if (dom.imageModel) dom.imageModel.value = modelId;
    if (dom.imageModelLabel) {
      const match = getAllImageModels().find((model) => model.id === modelId);
      dom.imageModelLabel.textContent = match?.label || modelId;
    }
  }

  function applyCapabilities(capabilities) {
    _capabilities = capabilities;
    syncReferenceUi(capabilities);
    const models = Array.isArray(capabilities?.models) ? capabilities.models : [];
    const featureEl = getFeatureSelect();
    if (featureEl) {
      featureEl.dataset.supportedFeature = effectiveFeature();
      featureEl.dataset.supportedModels = models.length > 0 ? JSON.stringify(models) : '';
    }
    const currentModel = dom.imageModel?.value;
    if (models.length > 0 && currentModel && !models.includes(currentModel)) {
      // The feature is model-specific; fall back to a documented model instead
      // of letting the request fail upstream.
      syncModelInputSelection(models[0]);
    } else if (capabilities?.model && (!currentModel || !models.length)) {
      syncModelInputSelection(capabilities.model);
    }
    renderParamControls(capabilities);
  }

  async function loadCapabilities({ force = false, fallbackOnUnsupported = false } = {}) {
    const provider = getActiveProvider();
    const feature = effectiveFeature();
    const model = dom.imageModel?.value || '';
    const key = `${provider}|${feature}|${model}`;
    const cached = _capabilityCache.get(key);
    if (!force && cached && Date.now() - cached.at < CAPABILITY_CACHE_TTL_MS) {
      ++_capabilityRequestId;
      applyCapabilities(cached.data);
      return cached.data;
    }

    const requestId = ++_capabilityRequestId;
    const fetchCapabilities = async (requestedModel) => {
      const query = new URLSearchParams({ provider, feature });
      if (requestedModel) query.set('model', requestedModel);
      return api(`/api/images/capabilities?${query.toString()}`);
    };

    try {
      let data;
      try {
        data = await fetchCapabilities(model);
      } catch (err) {
        const shouldRecoverModel =
          Boolean(model) &&
          (fallbackOnUnsupported || err?.code === 'UNSUPPORTED_IMAGE_MODEL' || err?.status === 400);
        if (!shouldRecoverModel || requestId !== _capabilityRequestId) {
          throw err;
        }
        data = await fetchCapabilities('');
        if (requestId !== _capabilityRequestId) return cached?.data || null;
        if (data?.model) {
          syncModelInputSelection(data.model);
        }
      }
      if (requestId !== _capabilityRequestId) return cached?.data || null;
      const effectiveKey = `${provider}|${feature}|${data?.model || model}`;
      _capabilityCache.set(effectiveKey, { at: Date.now(), data });
      applyCapabilities(data);
      return data;
    } catch (err) {
      if (requestId === _capabilityRequestId) {
        console.warn('[image] failed to load image capabilities:', err?.message || err);
        clearStaleCapabilities();
      }
      return null;
    }
  }

  function clearStaleCapabilities() {
    _capabilities = null;
    syncReferenceUi(null);
    const featureEl = getFeatureSelect();
    if (featureEl?.dataset) {
      delete featureEl.dataset.supportedFeature;
      delete featureEl.dataset.supportedModels;
    }
    renderParamControls(null);
  }

  function applyVideoCapabilities(capabilities) {
    _videoCapabilities = capabilities;
    renderVideoParamControls(capabilities);
  }

  function clearStaleVideoCapabilities() {
    _videoCapabilities = null;
    renderVideoParamControls(null);
  }

  async function loadVideoCapabilities({ force = false } = {}) {
    const provider = getActiveProvider();
    const model = currentVideoModelId() || effectiveVideoModelId();
    const key = `video|${provider}|${model}`;
    const cached = _videoCapabilityCache.get(key);
    if (!force && cached && Date.now() - cached.at < CAPABILITY_CACHE_TTL_MS) {
      ++_videoCapabilityRequestId;
      applyVideoCapabilities(cached.data);
      return cached.data;
    }

    const requestId = ++_videoCapabilityRequestId;
    const query = new URLSearchParams({ provider });
    if (model) query.set('model', model);

    try {
      const data = await api(`/api/videos/capabilities?${query.toString()}`);
      if (requestId !== _videoCapabilityRequestId) return cached?.data || null;
      const effectiveKey = `video|${provider}|${data?.model || model}`;
      _videoCapabilityCache.set(effectiveKey, { at: Date.now(), data });
      applyVideoCapabilities(data);
      return data;
    } catch (err) {
      if (requestId === _videoCapabilityRequestId) {
        console.warn('[image] failed to load video capabilities:', err?.message || err);
        clearStaleVideoCapabilities();
      }
      return null;
    }
  }

  function collectGridParams(gridId, expectedKey) {
    const grid = typeof document === 'undefined' ? null : document.getElementById(gridId);
    const params = {};
    if (!grid) return params;
    // The controls describe a different provider/feature/model than the one
    // being submitted (capability round-trip still pending): send nothing so
    // the server is not handed undocumented parameters for this model.
    if (!renderedGridParamsAreCurrent(gridId, expectedKey)) return params;
    for (const control of grid.querySelectorAll('[data-param-key]')) {
      const key = control.dataset.paramKey;
      const type = control.dataset.paramType;
      if (!key || FORBIDDEN_PARAM_STORE_KEYS.has(key)) continue;
      if (type === 'boolean') {
        params[key] = Boolean(control.checked);
        continue;
      }
      const raw = String(control.value ?? '').trim();
      if (raw === '') continue;
      if (type === 'number') {
        const num = Number(raw);
        if (Number.isFinite(num)) params[key] = num;
        continue;
      }
      if (type === 'array') {
        const list = parseArrayParamValue(raw);
        if (list.length > 0) params[key] = list;
        continue;
      }
      params[key] = raw;
    }
    return params;
  }

  /**
   * Reads the rendered model-specific controls back into a plain object.
   * Empty values are omitted so the model keeps its documented default.
   */
  function collectModelParams() {
    return collectGridParams('modelParamsGrid', capabilityStoreKey());
  }

  function collectVideoParams() {
    return collectGridParams('videoModelParamsGrid', videoCapabilityStoreKey());
  }

  async function refreshCapabilities(options = {}) {
    return loadCapabilities(options);
  }

  async function refreshVideoCapabilities(options = {}) {
    return loadVideoCapabilities(options);
  }

  function removeCardCriticalStyles(card) {
    const cmpEl = card?.querySelector?.('.image-comparison-slider');
    if (!cmpEl) return;
    for (const cls of cmpEl.classList) {
      if (cls.startsWith('cmp-')) {
        removeCriticalStylesByPrefix(`.${cls} `);
      }
    }
  }

  const _cardCleanups = typeof WeakMap === 'function' ? new WeakMap() : null;

  function registerCardCleanup(card, fn) {
    if (!card || typeof fn !== 'function' || !_cardCleanups) return;
    const existing = _cardCleanups.get(card);
    if (existing) {
      existing.push(fn);
    } else {
      _cardCleanups.set(card, [fn]);
    }
  }

  /**
   * Releases everything a gallery card owns before it leaves the DOM: pending
   * animation frames, generated comparison-slider rules, and lazy-image observers.
   */
  function disposeImageCard(card) {
    if (!card) return;
    const cleanups = _cardCleanups?.get(card);
    if (cleanups) {
      _cardCleanups.delete(card);
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // ignore cleanup failure
        }
      }
    }
    removeCardCriticalStyles(card);
    card.querySelectorAll?.('video')?.forEach?.((vid) => {
      try {
        vid.pause?.();
        vid.removeAttribute?.('src');
        vid.load?.();
      } catch {
        // ignore video teardown errors
      }
    });
    releaseLazyImages(card, lazyObserver);
  }

  function pruneImageGallery() {
    const gallery = dom.imageGallery;
    if (!gallery) return;
    while (gallery.children.length > MAX_CARDS) {
      const removed = gallery.lastChild;
      disposeImageCard(removed);
      gallery.removeChild(removed);
    }
  }

  function renderJsonFallback(gallery, data) {
    // Replace rather than append: repeated empty/unsupported responses used
    // to grow an unbounded stack of identical <pre> blocks.
    gallery.querySelector('pre.json')?.remove();
    const pre = document.createElement('pre');
    pre.className = 'json';
    pre.textContent = JSON.stringify(data, null, 2);
    gallery.prepend(pre);
    pruneImageGallery();
  }

  function syncImageFeatureVisibility() {
    if (typeof document === 'undefined') return;
    document
      .getElementById('imageFeatureWrap')
      ?.classList.toggle('u-hidden', _mediaMode === 'video' || getActiveProvider() !== '1min');
  }

  function setMediaMode(mode) {
    _mediaMode = mode === 'video' ? 'video' : 'image';
    const tabImage = document.getElementById('mediaTabImage');
    const tabVideo = document.getElementById('mediaTabVideo');
    const imageModelWrap = document.getElementById('imageModelPickerWrap');
    const videoModelWrap = document.getElementById('videoModelPickerWrap');
    const imageParamsBox = document.getElementById('imageParamsSection');
    const videoParamsBox = document.getElementById('videoParams');

    tabImage?.classList.toggle('active', _mediaMode === 'image');
    tabImage?.setAttribute('aria-selected', String(_mediaMode === 'image'));
    tabVideo?.classList.toggle('active', _mediaMode === 'video');
    tabVideo?.setAttribute('aria-selected', String(_mediaMode === 'video'));

    imageModelWrap?.classList.toggle('u-hidden', _mediaMode === 'video');
    videoModelWrap?.classList.toggle('u-hidden', _mediaMode !== 'video');
    imageParamsBox?.classList.toggle('u-hidden', _mediaMode === 'video');
    videoParamsBox?.classList.toggle('u-hidden', _mediaMode !== 'video');
    syncImageFeatureVisibility();

    if (_mediaMode === 'video') {
      setGenerateBtnText('btn_generate_video');
    } else {
      const hasSource = Boolean(dom.editorImageUrl?.value?.trim());
      setGenerateBtnText(hasSource ? 'img_edit_btn' : 'img_generate_btn');
    }
    syncReferenceUi(_capabilities);
    if (_mediaMode === 'video') {
      if (hasVideoCapabilityUi()) {
        loadVideoCapabilities();
      }
    } else {
      loadCapabilities();
    }
  }

  function initMediaModeTabs() {
    const tabImage = document.getElementById('mediaTabImage');
    const tabVideo = document.getElementById('mediaTabVideo');
    tabImage?.addEventListener('click', () => setMediaMode('image'));
    tabVideo?.addEventListener('click', () => setMediaMode('video'));
  }

  function initCapabilityListeners() {
    const featureSelect = getFeatureSelect();
    const syncFeaturePanelVisibility = () => {
      const isFeature = isGenericFeatureMode();
      const textToImageParams = document.getElementById('textToImageParams');
      const imageToImageParams = document.getElementById('imageToImageParams');
      if (isFeature) {
        textToImageParams?.classList.add('is-hidden');
        imageToImageParams?.classList.remove('is-shown');
      } else {
        textToImageParams?.classList.remove('is-hidden');
        updateEditorImagePreview(dom.editorImageUrl?.value || '', { skipCapabilityRefresh: true });
      }
    };

    featureSelect?.addEventListener('change', () => {
      syncFeaturePanelVisibility();
      if (_mediaMode !== 'video') {
        loadCapabilities({ force: true, fallbackOnUnsupported: true });
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('model-selected', (event) => {
        if (event?.detail?.type === 'video') {
          clearStaleVideoCapabilities();
          if (_mediaMode === 'video' && hasVideoCapabilityUi()) {
            loadVideoCapabilities({ force: true });
          }
          return;
        }
        if (event?.detail?.type !== 'image' || _mediaMode === 'video') return;
        clearStaleCapabilities();
        loadCapabilities({ force: true, fallbackOnUnsupported: true });
      });
      window.addEventListener('provider-changed', () => {
        ++_assetUploadEpoch;
        ++_referenceUploadEpoch;
        if (_assetUploadController) {
          _assetUploadController.abort();
          _assetUploadController = null;
        }
        for (const ctrl of _referenceUploadControllers) {
          ctrl.abort();
        }
        _referenceUploadControllers.clear();
        // A generation/edit for the previous provider must not land in the new
        // provider's gallery (and its poll must stop instead of running on).
        _generationAbortController?.abort();
        _isUploading = false;
        _referenceUploadCount = 0;
        if (dom.generateImage) dom.generateImage.disabled = _isGenerating;
        if (dom.uploadAsset) dom.uploadAsset.disabled = false;
        if (typeof document !== 'undefined') {
          const assetInput = document.getElementById('assetInput');
          if (assetInput) {
            assetInput.disabled = false;
            assetInput.value = '';
          }
          const refInput = document.getElementById('referenceImageInput');
          if (refInput) refInput.value = '';
        }
        if (_referenceImages.length > 0) {
          _referenceImages = [];
          renderReferenceImages();
        }
        if (dom.editorImageUrl?.value) {
          dom.editorImageUrl.value = '';
          updateEditorImagePreview('', { skipCapabilityRefresh: true });
        }
        if (getActiveProvider() !== '1min') {
          if (featureSelect) featureSelect.value = 'IMAGE_GENERATOR';
          syncFeaturePanelVisibility();
        }
        syncImageFeatureVisibility();
        if (_mediaMode === 'video') {
          clearStaleCapabilities();
          if (hasVideoCapabilityUi()) {
            loadVideoCapabilities({ force: true });
          } else {
            clearStaleVideoCapabilities();
          }
        } else {
          clearStaleVideoCapabilities();
          clearStaleCapabilities();
          loadCapabilities({ force: true, fallbackOnUnsupported: true });
        }
      });
    }
  }

  initMediaModeTabs();
  initCapabilityListeners();
  syncImageFeatureVisibility();
  initReferenceImageControls();

  function syncStudioResultsIndicators({ switchToResultsOnMobile = false } = {}) {
    if (typeof document === 'undefined') return;
    const gallery = dom.imageGallery;
    const badge = document.getElementById('studioResultsCountBadge');
    const count = gallery?.querySelectorAll?.('.imageCard:not(.job-polling-card)')?.length || 0;
    if (badge) {
      badge.textContent = String(count);
      badge.classList?.toggle('u-hidden', count === 0);
    }
    if (switchToResultsOnMobile && typeof window !== 'undefined' && window.innerWidth <= 768) {
      const viewportH = window.innerHeight || 0;
      const isShortLandscape = viewportH > 0 && viewportH <= 600 && window.innerWidth > viewportH;
      if (!isShortLandscape) {
        setStudioMobilePane('results');
      }
    }
  }

  function setStudioMobilePane(pane) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById('image');
    if (!section) return;
    const normalized = pane === 'results' ? 'results' : 'controls';
    section.dataset.mobileStudioPane = normalized;
    const tabs = document.querySelectorAll('#studioMobilePaneTabs [data-studio-pane]');
    tabs?.forEach?.((tab) => {
      const active = tab.dataset.studioPane === normalized;
      tab.classList?.toggle('active', active);
      tab.setAttribute?.('aria-selected', String(active));
    });
  }

  function openMediaLightbox({ url, isVideo = false, rawSource = '' }) {
    if (typeof document === 'undefined') return;
    const modal = document.getElementById('mediaLightboxModal');
    const imgEl = document.getElementById('mediaLightboxImage');
    const vidEl = document.getElementById('mediaLightboxVideo');
    const editBtn = document.getElementById('lightboxEditBtn');
    const shareBtn = document.getElementById('lightboxShareBtn');
    const saveBtn = document.getElementById('lightboxSaveBtn');
    const closeBtn = document.getElementById('lightboxCloseBtn');
    if (!modal || !imgEl || !vidEl) return;

    if (isVideo) {
      imgEl.classList?.add('u-hidden');
      imgEl.removeAttribute('src');
      vidEl.classList?.remove('u-hidden');
      vidEl.src = url;
    } else {
      vidEl.classList?.add('u-hidden');
      vidEl.pause?.();
      vidEl.removeAttribute('src');
      imgEl.classList?.remove('u-hidden');
      imgEl.src = url;
    }

    if (editBtn) {
      editBtn.classList?.toggle('u-hidden', isVideo || !rawSource);
      editBtn.onclick = () => {
        if (dom.editorImageUrl) {
          dom.editorImageUrl.value = rawSource;
          updateEditorImagePreview(rawSource);
        }
        closeMediaLightbox();
        setStudioMobilePane('controls');
      };
    }
    if (saveBtn) {
      bindMediaAction(saveBtn, () => saveMediaSmart(url));
    }
    if (shareBtn) {
      bindMediaAction(shareBtn, () => shareMediaSmart(url));
    }
    if (closeBtn) {
      closeBtn.onclick = closeMediaLightbox;
    }
    modal.onclick = (e) => {
      if (e.target === modal) closeMediaLightbox();
    };
    if (_lightboxKeyHandler) {
      document.removeEventListener?.('keydown', _lightboxKeyHandler);
    }
    _lightboxKeyHandler = (e) => {
      if (e.key === 'Escape') closeMediaLightbox();
    };
    document.addEventListener?.('keydown', _lightboxKeyHandler);
    modal.classList?.remove('u-hidden');
  }

  function closeMediaLightbox() {
    if (typeof document === 'undefined') return;
    if (_lightboxKeyHandler) {
      document.removeEventListener?.('keydown', _lightboxKeyHandler);
      _lightboxKeyHandler = null;
    }
    const modal = document.getElementById('mediaLightboxModal');
    const vidEl = document.getElementById('mediaLightboxVideo');
    if (vidEl) {
      vidEl.pause?.();
      vidEl.removeAttribute('src');
    }
    modal?.classList?.add('u-hidden');
  }

  function bindMediaAction(btn, action) {
    if (!btn || typeof action !== 'function') return;
    btn.onclick = async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await action();
      } finally {
        btn.disabled = false;
      }
    };
  }

  function appendCardActions(card, { url, isVideo = false, rawSource = '' }) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const row = document.createElement('div');
    row.className = 'image-card-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ghost small image-card-action-btn';
    saveBtn.textContent = t('btn_save_media');
    bindMediaAction(saveBtn, () => saveMediaSmart(url));
    row.appendChild(saveBtn);

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'ghost small image-card-action-btn';
    shareBtn.textContent = t('btn_share');
    bindMediaAction(shareBtn, () => shareMediaSmart(url));
    row.appendChild(shareBtn);

    if (!isVideo && rawSource) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'ghost small image-card-action-btn';
      editBtn.textContent = t('btn_use_for_edit');
      editBtn.onclick = () => {
        if (dom.editorImageUrl) {
          dom.editorImageUrl.value = rawSource;
          updateEditorImagePreview(rawSource);
        }
        setStudioMobilePane('controls');
      };
      row.appendChild(editBtn);
    }

    card.appendChild(row);
  }

  function renderTextResultCard(data, feature) {
    const gallery = dom.imageGallery;
    const text = findTextCandidate(data?.aiRecord || data) || findTextCandidate(data) || '';
    if (!text) {
      if (gallery) renderJsonFallback(gallery, data);
      return false;
    }
    if (!gallery) return true;

    const card = document.createElement('div');
    card.className = 'imageCard textResultCard';

    const header = document.createElement('div');
    header.className = 'image-card-info';
    const title = document.createElement('span');
    title.className = 'image-card-model';
    title.textContent = feature;
    header.appendChild(title);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'ghost small';
    copyBtn.textContent = t('btn_copy', 'Copy');
    copyBtn.onclick = async () => {
      try {
        const copied = await copyTextSmart(text);
        if (copied) {
          toast.success(t('copied_to_clipboard', 'Copied!'));
        } else {
          toast.error(t('status_error', 'Error'));
        }
      } catch {
        toast.error(t('status_error', 'Error'));
      }
    };
    header.appendChild(copyBtn);
    card.appendChild(header);

    const pre = document.createElement('pre');
    pre.className = 'image-text-result';
    pre.textContent = text;
    card.appendChild(pre);

    gallery.prepend(card);
    pruneImageGallery();
    triggerHaptic('confirm');
    syncStudioResultsIndicators({ switchToResultsOnMobile: true });
    return true;
  }

  function renderVideos(data) {
    const urls = extractImages(data);
    const gallery = dom.imageGallery;

    if (!urls.length) {
      if (gallery) renderJsonFallback(gallery, data);
      return false;
    }
    if (!gallery) return true;

    for (const rawUrl of urls) {
      const proxied = assetUrl(rawUrl);
      const card = document.createElement('div');
      card.className = 'imageCard videoCard';

      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.className = 'generated-video';
      video.src = proxied;
      card.appendChild(video);

      const infoRow = document.createElement('div');
      infoRow.className = 'image-card-info';

      const link = document.createElement('a');
      link.href = proxied;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = rawUrl.length > 36 ? rawUrl.slice(0, 33) + '...' : rawUrl;
      link.title = rawUrl;
      link.className = 'image-card-link';
      link.onclick = (e) => {
        e.preventDefault();
        openMediaLightbox({ url: proxied, isVideo: true, rawSource: rawUrl });
      };
      infoRow.appendChild(link);

      const modelName = document.getElementById('videoModelLabel')?.textContent?.trim() || 'Video AI';
      const badge = document.createElement('span');
      badge.className = 'image-card-model';
      badge.textContent = modelName;
      infoRow.appendChild(badge);

      card.appendChild(infoRow);
      appendCardActions(card, { url: proxied, isVideo: true, rawSource: rawUrl });
      gallery.prepend(card);
    }

    pruneImageGallery();
    triggerHaptic('confirm');
    syncStudioResultsIndicators({ switchToResultsOnMobile: true });
    return true;
  }

  /**
   * One card holding every image of a multi-image response, instead of N
   * separate cards that push each other out of the gallery. Each cell links to
   * the full asset and keeps the lazy loading of single results.
   */
  function buildResultGroup(pending) {
    const card = document.createElement('div');
    card.className = 'imageCard image-result-group';

    const grid = document.createElement('div');
    grid.className = 'image-result-grid';
    pending.forEach(({ url, label }, index) => {
      const cell = document.createElement('a');
      cell.className = 'image-result-cell';
      cell.href = url;
      cell.target = '_blank';
      cell.rel = 'noopener noreferrer';
      cell.title = label;
      cell.onclick = (e) => {
        e.preventDefault();
        openMediaLightbox({ url, isVideo: false, rawSource: label });
      };

      const imgEl = document.createElement('img');
      imgEl.dataset.src = url;
      imgEl.alt = t('img_result_index', { index: index + 1 });
      imgEl.loading = 'lazy';
      imgEl.decoding = 'async';
      imgEl.classList.add('lazy-image');
      imgEl.onerror = function () {
        this.classList.add('is-error-hidden');
        const errorSpan = document.createElement('span');
        errorSpan.className = 'img-error-placeholder';
        errorSpan.textContent = t('img_load_failed');
        this.after(errorSpan);
      };
      lazyObserver.observe(imgEl);
      cell.appendChild(imgEl);

      const badge = document.createElement('span');
      badge.className = 'image-result-index';
      badge.textContent = String(index + 1);
      cell.appendChild(badge);

      grid.appendChild(cell);
    });
    card.appendChild(grid);

    const infoRow = document.createElement('div');
    infoRow.className = 'image-card-info';
    const count = document.createElement('span');
    count.className = 'image-card-model';
    count.textContent = t('img_result_count', { count: pending.length });
    infoRow.appendChild(count);
    card.appendChild(infoRow);

    return card;
  }

  function renderImages(data, sourceImageUrl = null) {
    const images = extractImages(data);
    const gallery = dom.imageGallery;

    if (!images.length) {
      if (gallery) renderJsonFallback(gallery, data);
      return false;
    }
    if (!gallery) return true;

    // Compare the authored (relative/proxied) URLs. The .src/.href DOM
    // properties resolve to absolute URLs, while assetUrl() returns a
    // relative /api/assets/proxy URL — using the properties never matched
    // and recreated (or leaked comparison styles from) every card render.
    const existingCards = new Map();
    const cardUrls = new Map();
    gallery.querySelectorAll('.imageCard').forEach((card) => {
      if (card.classList?.contains?.('videoCard') || card.classList?.contains?.('textResultCard')) return;
      const urls = new Set();
      card.querySelectorAll('img:not(.image-before)').forEach((imgEl) => {
        const key = imgEl.getAttribute?.('src') || imgEl.dataset?.src;
        if (key) urls.add(key);
      });
      card.querySelectorAll('a').forEach((link) => {
        const href = link.getAttribute?.('href') || link.href;
        if (href) urls.add(href);
      });
      cardUrls.set(card, urls);
      urls.forEach((url) => existingCards.set(url, card));
    });

    const newUrls = new Set();
    const pending = [];
    for (const img of images) {
      const url = assetUrl(img);
      newUrls.add(url);
      if (existingCards.has(url)) continue;
      pending.push({ url, label: img });
    }

    if (pending.length > 1) {
      gallery.prepend(buildResultGroup(pending));
    } else {
      for (const { url, label: img } of pending) {
        const card = document.createElement('div');
        card.className = 'imageCard';

        if (sourceImageUrl) {
          const sourceUrl = assetUrl(sourceImageUrl);
          const cmpId = `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const slider = document.createElement('div');
          slider.className = `image-comparison-slider ${cmpId}`;

          const handleSliderImgError = function () {
            this.classList.add('is-error-hidden');
            const errorSpan = document.createElement('span');
            errorSpan.className = 'img-error-placeholder';
            errorSpan.textContent = t('img_load_failed');
            this.after(errorSpan);
          };

          const afterImg = document.createElement('img');
          afterImg.src = url;
          afterImg.alt = 'After';
          afterImg.className = 'image-after';
          afterImg.onerror = handleSliderImgError;
          slider.appendChild(afterImg);

          const beforeImg = document.createElement('img');
          beforeImg.src = sourceUrl;
          beforeImg.alt = 'Before';
          beforeImg.className = 'image-before';
          beforeImg.onerror = handleSliderImgError;
          slider.appendChild(beforeImg);

          const range = document.createElement('input');
          range.type = 'range';
          range.min = '0';
          range.max = '100';
          range.value = '50';
          range.className = 'slider-range';
          range.setAttribute('aria-label', t('img_compare_slider'));
          range.setAttribute('role', 'slider');
          range.setAttribute('tabindex', '0');
          range.addEventListener('keydown', (e) => {
            const step = e.shiftKey ? 10 : 5;
            let val = parseInt(range.value, 10);
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              val = Math.max(0, val - step);
            } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              val = Math.min(100, val + step);
            } else {
              return;
            }
            range.value = val;
            range.dispatchEvent(new Event('input', { bubbles: true }));
          });
          slider.appendChild(range);

          const divider = document.createElement('div');
          divider.className = 'slider-divider';
          const handle = document.createElement('div');
          handle.className = 'slider-handle';
          divider.appendChild(handle);
          slider.appendChild(divider);

          setCriticalStyle(
            `.${cmpId} .image-before { clip-path: polygon(0 0, 50% 0, 50% 100%, 0 100%); } ` +
              `.${cmpId} .slider-divider { left: 50%; }`,
          );

          let _sliderRaf = null;
          let _sliderDisposed = false;
          const applySlider = (val) => {
            if (_sliderDisposed || (card.isConnected === false && _cardCleanups?.has(card) === false)) return;
            setCriticalStyle(
              `.${cmpId} .image-before { clip-path: polygon(0 0, ${val}% 0, ${val}% 100%, 0 100%); } ` +
                `.${cmpId} .slider-divider { left: ${val}%; }`,
            );
          };
          registerCardCleanup(card, () => {
            _sliderDisposed = true;
            if (_sliderRaf !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(_sliderRaf);
              _sliderRaf = null;
            }
          });
          range.addEventListener('input', (e) => {
            const val = e.target.value;
            if (_sliderRaf !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(_sliderRaf);
            }
            if (typeof requestAnimationFrame === 'function') {
              _sliderRaf = requestAnimationFrame(() => {
                _sliderRaf = null;
                applySlider(val);
              });
            } else {
              applySlider(val);
            }
          });
          range.addEventListener('change', (e) => {
            if (_sliderRaf !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(_sliderRaf);
              _sliderRaf = null;
            }
            applySlider(e.target.value);
          });
          card.appendChild(slider);
        } else {
          const imgEl = document.createElement('img');
          imgEl.dataset.src = url;
          imgEl.alt = t('img_generated');
          imgEl.loading = 'lazy';
          imgEl.decoding = 'async';
          imgEl.classList.add('lazy-image', 'is-previewable');
          imgEl.onclick = () => openMediaLightbox({ url, isVideo: false, rawSource: img });
          imgEl.onerror = function () {
            this.classList.add('is-error-hidden');
            const errorSpan = document.createElement('span');
            errorSpan.className = 'img-error-placeholder';
            errorSpan.textContent = t('img_load_failed');
            this.after(errorSpan);
          };
          lazyObserver.observe(imgEl);
          card.appendChild(imgEl);
        }

        const infoRow = document.createElement('div');
        infoRow.className = 'image-card-info';

        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = img.length > 30 ? img.slice(0, 27) + '...' : img;
        link.title = img;
        link.className = 'image-card-link';
        link.onclick = (e) => {
          e.preventDefault();
          openMediaLightbox({ url, isVideo: false, rawSource: img });
        };
        infoRow.appendChild(link);

        if (sourceImageUrl) {
          const modelName = document.getElementById('imageModelLabel')?.textContent?.trim() || 'AI Model';
          const modelLabel = document.createElement('span');
          modelLabel.textContent = t('img_edit_model', { model: modelName });
          modelLabel.className = 'image-card-model';
          infoRow.appendChild(modelLabel);
        }

        card.appendChild(infoRow);
        appendCardActions(card, { url, isVideo: false, rawSource: img });
        gallery.prepend(card);
      }
    }

    cardUrls.forEach((urls, card) => {
      // Cards without any discovered image/link URL (progress card, JSON
      // fallback, externally seeded cards) are not ours to evict.
      if (urls.size === 0) return;
      const stillPresent = [...urls].some((url) => newUrls.has(url));
      if (stillPresent) return;
      disposeImageCard(card);
      card.remove();
    });

    pruneImageGallery();
    if (pending.length > 0) {
      triggerHaptic('confirm');
      syncStudioResultsIndicators({ switchToResultsOnMobile: true });
    } else {
      syncStudioResultsIndicators();
    }
    return true;
  }

  async function pollJobUntilComplete({ provider, kind, jobId, signal }) {
    const gallery = dom.imageGallery;
    const progressCard = document.createElement('div');
    progressCard.className = 'imageCard job-polling-card';

    const statusText = document.createElement('div');
    statusText.className = 'job-polling-status';
    statusText.textContent = t('job_polling_progress', { sec: 0 });
    progressCard.appendChild(statusText);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ghost small';
    cancelBtn.textContent = t('btn_cancel');
    progressCard.appendChild(cancelBtn);

    if (gallery) {
      gallery.prepend(progressCard);
    }

    let cancelled = false;
    let pollTimerId = null;
    let resolvePollSleep = null;
    const pollAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    const cancelPolling = () => {
      if (cancelled) return;
      cancelled = true;
      if (pollTimerId !== null) {
        clearTimeout(pollTimerId);
        pollTimerId = null;
      }
      if (resolvePollSleep) {
        const wake = resolvePollSleep;
        resolvePollSleep = null;
        wake();
      }
      pollAbortController?.abort();
      progressCard.remove();
      signal?.removeEventListener?.('abort', cancelPolling);
    };
    cancelBtn.onclick = cancelPolling;
    // Abort the poll when the owning generation is cancelled (provider switch,
    // teardown) instead of continuing to poll another provider's job.
    signal?.addEventListener?.('abort', cancelPolling, { once: true });
    if (signal?.aborted) cancelPolling();

    const startedAt = Date.now();
    try {
      while (!cancelled) {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        statusText.textContent = t('job_polling_progress', { sec: elapsedSec });

        if (Date.now() - startedAt > JOB_POLL_MAX_MS) {
          throw new Error(t('job_polling_timeout'));
        }

        await new Promise((resolve) => {
          resolvePollSleep = resolve;
          pollTimerId = setTimeout(() => {
            pollTimerId = null;
            resolvePollSleep = null;
            resolve();
          }, JOB_POLL_INTERVAL_MS);
        });
        if (cancelled) break;

        let job;
        try {
          job = await api(
            `/api/jobs/${encodeURIComponent(provider)}/${encodeURIComponent(kind)}/${encodeURIComponent(jobId)}`,
            { signal: pollAbortController?.signal },
          );
        } catch (pollErr) {
          if (cancelled || pollAbortController?.signal?.aborted) {
            break;
          }
          throw pollErr;
        }
        // The request may complete after the user pressed Cancel. Re-check
        // before acting on the payload so a cancelled job is not rendered.
        if (cancelled) break;
        if (dom.assetResult) {
          dom.assetResult.textContent = JSON.stringify(job, null, 2);
        }

        if (job.status === 'completed') {
          progressCard.remove();
          return job;
        }
        if (job.status === 'failed') {
          throw new Error(job.error || t('job_failed_generic'));
        }
      }
      // Flagged so callers can tell a user-initiated cancel (normal outcome)
      // apart from a failed job that deserves an error toast.
      const cancelledError = new Error(t('job_cancelled'));
      cancelledError.cancelled = true;
      throw cancelledError;
    } catch (err) {
      progressCard.remove();
      throw err;
    }
  }

  async function generateVideo() {
    if (_isGenerating) return;
    const imageUrl = dom.editorImageUrl?.value?.trim() || '';
    const prompt = dom.imagePrompt?.value?.trim() || '';
    const provider = getActiveProvider();
    const model = effectiveVideoModelId();

    const videoCapsMatch =
      Boolean(_videoCapabilities) &&
      (!_videoCapabilities.provider || _videoCapabilities.provider === provider) &&
      (!_videoCapabilities.model || _videoCapabilities.model === model);
    const hasCatalogParams =
      provider === '1forall' &&
      videoCapsMatch &&
      _videoCapabilities?.provider === '1forall' &&
      Array.isArray(_videoCapabilities?.params) &&
      _videoCapabilities.params.length > 0;
    const hasCatalogSizes =
      provider === '1forall' &&
      videoCapsMatch &&
      _videoCapabilities?.provider === '1forall' &&
      Array.isArray(_videoCapabilities?.sizes) &&
      _videoCapabilities.sizes.length > 0;
    const videoParams = hasCatalogParams ? collectVideoParams() : {};
    const videoMediaKeys = new Set(
      (videoCapsMatch ? _videoCapabilities?.params || [] : [])
        .filter(
          (p) =>
            p.type === 'image' ||
            p.type === 'video' ||
            p.type === 'audio' ||
            (p.type === 'array' && ['image', 'video', 'audio', 'input'].includes(p.itemType)),
        )
        .map((p) => p.key),
    );
    const hasDynamicMediaInput = Object.entries(videoParams).some(([key, value]) => {
      if (!videoMediaKeys.has(key)) return false;
      return Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value.trim().length > 0;
    });

    if (!prompt && !imageUrl && !hasDynamicMediaInput) {
      toast.warning(t('video_enter_prompt_or_image'));
      return;
    }

    // Sora models only produce landscape/portrait sizes. The aspect select still
    // offers 1:1, so surface that before spending a request instead of letting
    // the server reject it as a generic failure.
    const aspectRatio = document.getElementById('videoAspectRatio')?.value || '16:9';
    if (
      provider === '1min' &&
      String(model).toLowerCase().includes('sora') &&
      !['16:9', '9:16'].includes(aspectRatio)
    ) {
      toast.warning(t('video_sora_aspect_unsupported', { aspect: aspectRatio }));
      return;
    }

    const generateBtn = dom.generateImage;
    _isGenerating = true;
    if (generateBtn) generateBtn.disabled = true;
    const generationController = typeof AbortController === 'function' ? new AbortController() : null;
    _generationAbortController = generationController;

    try {
      const requestBody = {
        provider,
        prompt,
        imageUrl: imageUrl || undefined,
        model,
      };
      if (hasCatalogParams) {
        if (hasCatalogSizes) {
          requestBody.aspect_ratio = aspectRatio;
        }
        if (Object.keys(videoParams).length > 0) {
          requestBody.params = videoParams;
        }
      } else {
        requestBody.aspect_ratio = aspectRatio;
        requestBody.duration = Number(document.getElementById('videoDuration')?.value || 5);
        requestBody.resolution = document.getElementById('videoResolution')?.value || '720p';
        requestBody.audio = Boolean(document.getElementById('videoAudio')?.checked ?? true);
        requestBody.negativePrompt =
          document.getElementById('videoNegativePrompt')?.value?.trim() || undefined;
      }

      let data = await api('/api/videos/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: generationController?.signal,
        body: JSON.stringify(requestBody),
      });
      if (generationController?.signal?.aborted) return;
      if (dom.assetResult) dom.assetResult.textContent = JSON.stringify(data, null, 2);

      const jobId = data?.jobId || data?.code_ref || data?.aiRecord?.uuid;
      const isPending =
        hasPendingJobStatus(data) ||
        Boolean(jobId && !isCompletedStatus(data) && !data?.temporaryUrl && extractImages(data).length === 0);

      if (isPending && jobId) {
        toast.info(t('video_job_started'));
        data = await pollJobUntilComplete({
          provider,
          kind: 'video',
          jobId,
          signal: generationController?.signal,
        });
      }

      if (dom.assetResult) dom.assetResult.textContent = JSON.stringify(data, null, 2);
      if (renderVideos(data)) {
        toast.success(t('video_generated_toast'));
      } else {
        toast.warning(t('video_no_result'));
      }
    } catch (e) {
      if (!e?.cancelled && !generationController?.signal?.aborted) {
        toast.error(t('video_process_failed', { error: e.message }));
      }
    } finally {
      _isGenerating = false;
      if (_generationAbortController === generationController) _generationAbortController = null;
      if (generateBtn) generateBtn.disabled = _isGenerating || _isUploading || _referenceUploadCount > 0;
    }
  }

  async function generateImage() {
    if (_mediaMode === 'video') {
      return generateVideo();
    }
    if (_isGenerating) return;

    // Claim the single-flight slot before the first await below: the pending
    // editor-image URL sync can await a capability refresh, and a second click
    // during that window used to start a second (paid) generation.
    const generateBtn = dom.generateImage;
    _isGenerating = true;
    if (generateBtn) generateBtn.disabled = true;
    const generationController = typeof AbortController === 'function' ? new AbortController() : null;
    _generationAbortController = generationController;

    try {
      // Flush any pending editor-image URL sync (250ms debounce in app.js)
      // before capturing the model: generating within the debounce window
      // previously used the pre-sync generator model for an edit request.
      const pendingImageUrl = dom.editorImageUrl?.value?.trim() || '';
      if (pendingImageUrl) {
        const modelBeforeSync = dom.imageModel?.value || '';
        updateEditorImagePreview(pendingImageUrl, { skipCapabilityRefresh: true });
        if ((dom.imageModel?.value || '') !== modelBeforeSync) {
          await loadCapabilities({ force: true });
        }
      }

      const imageUrl = dom.editorImageUrl?.value?.trim() || '';
      const prompt = dom.imagePrompt?.value?.trim() || '';
      const model = dom.imageModel?.value;
      const provider = getActiveProvider();
      const feature = currentFeature();
      const isFeatureMode = isGenericFeatureMode();
      const modelParams = collectModelParams();
      const referenceImages = currentReferenceImages();

      let effectiveFeaturePrompt = prompt;
      let effectiveFeatureImageUrl = imageUrl;

      if (isFeatureMode) {
        const capMatchesFeature =
          Boolean(_capabilities) &&
          (!_capabilities.provider || _capabilities.provider === provider) &&
          (!_capabilities.feature || _capabilities.feature === feature) &&
          (!model || !_capabilities.model || _capabilities.model === model) &&
          Array.isArray(_capabilities.params);
        if (capMatchesFeature) {
          const capKeys = new Set(_capabilities.params.map((p) => p.key));
          if (!capKeys.has('prompt')) effectiveFeaturePrompt = '';
          if (!capKeys.has('imageUrl') && !capKeys.has('image_url') && !capKeys.has('image')) {
            effectiveFeatureImageUrl = '';
          }
        }
        const featureInputKeys = new Set(
          (capMatchesFeature ? _capabilities.params : [])
            .filter((p) => ['image', 'video', 'audio', 'text', 'array'].includes(p.type))
            .map((p) => p.key),
        );
        const hasDynamicFeatureInput = Object.entries(modelParams).some(([key, value]) => {
          if (capMatchesFeature && !featureInputKeys.has(key)) return false;
          if (Array.isArray(value)) return value.length > 0;
          return typeof value === 'string' && value.trim().length > 0;
        });
        if (
          !effectiveFeaturePrompt &&
          !effectiveFeatureImageUrl &&
          referenceImages.length === 0 &&
          !hasDynamicFeatureInput
        ) {
          toast.warning(t('img_enter_prompt_or_image', 'プロンプトまたは画像を指定してください'));
          return;
        }
      } else if (!prompt) {
        toast.warning(t('img_enter_prompt'));
        return;
      }

      const isEditMode = !isFeatureMode && (!!imageUrl || feature === 'IMAGE_EDITOR');
      if (isEditMode && !imageUrl) {
        toast.warning(t('img_enter_source_image', '編集する画像を指定してください'));
        return;
      }

      let data;
      if (isFeatureMode) {
        data = await api('/api/images/feature', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: generationController?.signal,
          body: JSON.stringify({
            provider,
            feature,
            model,
            prompt: effectiveFeaturePrompt || undefined,
            imageUrl: effectiveFeatureImageUrl || undefined,
            referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
            params: modelParams,
          }),
        });
      } else if (isEditMode) {
        const quickEditMap = getSupportedQuickEditMap();
        const isGptImageFallback =
          !quickEditMap && provider === '1min' && String(model || '').startsWith('gpt-image');
        const editPayload = {
          provider,
          imageUrl,
          prompt,
          model,
          referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
          params: modelParams,
        };
        // The quick control for size may be bound to either the canonical
        // `size` parameter or a model-specific `imageSize` parameter. Sending
        // the canonical key regardless made the server reject the whole
        // request ("size is not supported by model ...") for every model that
        // only documents imageSize, so forward the value under the exact key
        // the model declares.
        if (quickEditMap?.size || isGptImageFallback) {
          const sizeValue = document.getElementById('editorSize')?.value?.trim() || '1024x1024';
          if (quickEditMap?.size === 'imageSize') {
            editPayload.params = { ...(editPayload.params || {}), imageSize: sizeValue };
          } else {
            editPayload.size = sizeValue;
          }
        }
        if (quickEditMap?.quality || isGptImageFallback) {
          editPayload.quality = document.getElementById('editorQuality')?.value || 'medium';
        }
        if (quickEditMap?.n || isGptImageFallback) {
          // Clamp instead of forwarding the raw input: browsers do not clamp a
          // typed value on type="number", so "0"/"2.5" reached the server and
          // produced a 400 for a request the user believed was valid.
          const editCount = readIntInRange(document.getElementById('editorN'), 1, MAX_IMAGE_OUTPUTS);
          editPayload.n = editCount ?? 1;
        }
        if (quickEditMap?.background || isGptImageFallback) {
          editPayload.background = document.getElementById('editorBackground')?.value || 'auto';
        }
        if (quickEditMap?.output_format || isGptImageFallback) {
          editPayload.output_format = document.getElementById('editorOutputFormat')?.value || 'webp';
        }
        if (quickEditMap?.output_compression || isGptImageFallback) {
          // 0 is a valid compression value; the previous truthiness check
          // dropped it while still accepting out-of-range strings.
          const compression = readIntInRange(document.getElementById('editorOutputCompression'), 0, 100);
          if (compression !== undefined) editPayload.output_compression = compression;
        }
        data = await api('/api/images/text-editor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: generationController?.signal,
          body: JSON.stringify(editPayload),
        });
      } else {
        data = await api('/api/images/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: generationController?.signal,
          body: JSON.stringify({
            provider,
            prompt,
            model,
            num_outputs: readIntInRange(document.getElementById('numOutputs'), 1, MAX_IMAGE_OUTPUTS) ?? 1,
            aspect_ratio: document.getElementById('aspectRatio')?.value || '1:1',
            referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
            params: modelParams,
          }),
        });
      }

      if (generationController?.signal?.aborted) return;
      const jobId = data?.jobId || data?.code_ref || data?.aiRecord?.uuid;
      const hasImmediateTextResult =
        TEXT_OUTPUT_FEATURES.has(feature) &&
        Boolean(findTextCandidate(data?.aiRecord || data) || findTextCandidate(data));
      // Both providers can answer with an async job id for generate as well as
      // edit (1forall forces the native route when reference images are used),
      // so poll whenever the response carries no finished images and is not already complete.
      const isPending =
        !hasImmediateTextResult &&
        (hasPendingJobStatus(data) ||
          Boolean(jobId && !isCompletedStatus(data) && extractImages(data).length === 0));

      if (isPending && jobId) {
        data = await pollJobUntilComplete({
          provider,
          kind: 'image',
          jobId,
          signal: generationController?.signal,
        });
      }

      if (dom.assetResult) dom.assetResult.textContent = JSON.stringify(data, null, 2);
      const rendered = TEXT_OUTPUT_FEATURES.has(feature)
        ? renderTextResultCard(data, feature)
        : renderImages(data, isEditMode ? imageUrl : null);
      if (rendered) {
        toast.success(
          isFeatureMode
            ? t('img_feature_done', '画像処理が完了しました')
            : isEditMode
              ? t('img_edited')
              : t('img_generated_toast'),
        );
      } else {
        toast.warning(t('img_no_result'));
      }
    } catch (e) {
      if (!e?.cancelled && !generationController?.signal?.aborted) {
        toast.error(t('img_process_failed', { error: e.message }));
      }
    } finally {
      _isGenerating = false;
      if (_generationAbortController === generationController) _generationAbortController = null;
      if (generateBtn) generateBtn.disabled = _isGenerating || _isUploading || _referenceUploadCount > 0;
    }
  }

  async function performAssetUpload(file, onStatusChange) {
    if (!file || _isUploading) return;
    _isUploading = true;
    const generateBtn = dom.generateImage;
    const uploadBtn =
      dom.uploadAsset || (typeof document !== 'undefined' ? document.getElementById('uploadAsset') : null);
    const assetInput = typeof document !== 'undefined' ? document.getElementById('assetInput') : null;
    const provider = getActiveProvider();
    const uploadEpoch = _assetUploadEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    _assetUploadController = controller;

    if (generateBtn) generateBtn.disabled = true;
    if (uploadBtn) uploadBtn.disabled = true;
    if (assetInput) assetInput.disabled = true;
    if (onStatusChange) onStatusChange(t('img_upload_status'), 'warn');

    const fd = new FormData();
    fd.append('asset', file);
    try {
      const data = await api(`/api/assets/upload?provider=${encodeURIComponent(provider)}`, {
        method: 'POST',
        body: fd,
        signal: controller?.signal,
      });
      if (
        _assetUploadEpoch !== uploadEpoch ||
        getActiveProvider() !== provider ||
        controller?.signal?.aborted
      ) {
        return;
      }
      if (dom.assetResult) dom.assetResult.textContent = JSON.stringify(data, null, 2);
      const key = data?.key || data?.asset?.key || data?.fileContent?.path || data?.asset?.location || '';
      const url = data?.url || (key ? assetUrl(key) : '');
      if (key || url) {
        const val = url || key;
        if (dom.editorImageUrl) dom.editorImageUrl.value = val;
        updateEditorImagePreview(val);
      }
      toast.success(t('img_upload_complete'));
    } catch (e) {
      if (
        _assetUploadEpoch !== uploadEpoch ||
        getActiveProvider() !== provider ||
        controller?.signal?.aborted ||
        e?.name === 'AbortError'
      ) {
        return;
      }
      toast.error(t('img_upload_failed', { error: e.message }));
    } finally {
      if (_assetUploadController === controller) {
        _assetUploadController = null;
      }
      if (_assetUploadEpoch === uploadEpoch) {
        _isUploading = false;
        if (generateBtn) generateBtn.disabled = _isGenerating || _isUploading || _referenceUploadCount > 0;
        if (uploadBtn) uploadBtn.disabled = false;
        if (assetInput) {
          assetInput.disabled = false;
          assetInput.value = '';
        }
        if (onStatusChange) onStatusChange(t('status_ready'), 'ok');
      }
    }
  }

  function updateEditorImagePreview(imageUrl, { skipCapabilityRefresh = false } = {}) {
    const input = dom.editorImageUrl;
    const preview = dom.editorImagePreview;
    const clearBtn = dom.clearImageBtn;
    const imgToImgParams = document.getElementById('imageToImageParams');
    const textToImgParams = document.getElementById('textToImageParams');
    const value = String(imageUrl !== undefined ? imageUrl : input?.value || '').trim();
    const isFeatureMode = isGenericFeatureMode();

    const currentModelId = dom.imageModel?.value;
    const modelObj = getAllImageModels().find((m) => m.id === currentModelId) || null;

    if (!value) {
      if (preview) preview.classList.remove('is-shown');
      if (clearBtn) clearBtn.classList.remove('is-shown');
      if (imgToImgParams) imgToImgParams.classList.remove('is-shown');
      if (!isFeatureMode && textToImgParams) textToImgParams.classList.remove('is-hidden');
      setGenerateBtnText(_mediaMode === 'video' ? 'btn_generate_video' : 'img_generate_btn');

      if (
        !isFeatureMode &&
        modelObj &&
        modelObj.tags &&
        modelObj.tags.includes('editor') &&
        !modelObj.tags.includes('flagship') &&
        !modelObj.tags.includes('fast')
      ) {
        const fallbackGen =
          getActiveProvider() === '1forall'
            ? { id: 'black-forest-labs/flux-schnell', label: 'FLUX.1 Schnell' }
            : { id: 'gpt-image-2', label: 'GPT Image 2' };
        const defaultGen =
          getAllImageModels().find(
            (m) => m.tags && (m.tags.includes('flagship') || m.tags.includes('fast')),
          ) ||
          getAllImageModels().find((m) => !m.tags?.includes('editor')) ||
          fallbackGen;
        if (dom.imageModel) dom.imageModel.value = defaultGen.id;
        if (dom.imageModelLabel) dom.imageModelLabel.textContent = defaultGen.label;
      }
      if (!skipCapabilityRefresh && _mediaMode !== 'video') {
        loadCapabilities({ fallbackOnUnsupported: true });
      }
      return;
    }

    if (preview) {
      preview.src = assetUrl(value);
      preview.classList.add('is-shown');
    }
    if (clearBtn) clearBtn.classList.add('is-shown');
    syncQuickEditControlsVisibility(_capabilities);
    if (!isFeatureMode && textToImgParams) textToImgParams.classList.add('is-hidden');
    setGenerateBtnText(_mediaMode === 'video' ? 'btn_generate_video' : 'img_edit_btn');

    const isEditorModel = modelObj && modelObj.tags && modelObj.tags.includes('editor');
    if (!isFeatureMode && !isEditorModel) {
      const defaultEditor = getAllImageModels().find((m) => m.tags && m.tags.includes('editor'));
      if (defaultEditor) {
        if (dom.imageModel) dom.imageModel.value = defaultEditor.id;
        if (dom.imageModelLabel) dom.imageModelLabel.textContent = defaultEditor.label;
      }
    }
    if (!skipCapabilityRefresh && _mediaMode !== 'video') {
      loadCapabilities({ fallbackOnUnsupported: true });
    }
  }

  function clearImage() {
    if (dom.editorImageUrl) dom.editorImageUrl.value = '';
    const assetInput = document.getElementById('assetInput');
    if (assetInput) assetInput.value = '';
    updateEditorImagePreview();
  }

  return {
    renderImages,
    renderVideos,
    generateImage,
    generateVideo,
    setMediaMode,
    setStudioMobilePane,
    closeMediaLightbox,
    performAssetUpload,
    updateEditorImagePreview,
    clearImage,
    pruneImageGallery,
    refreshCapabilities,
    refreshVideoCapabilities,
    collectModelParams,
    collectVideoParams,
  };
}
