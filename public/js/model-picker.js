import { api } from './api.js';
import { t } from './i18n.js';
import { toast } from './toast.js';
import { getActiveProvider } from './settings.js';

let _allChatModels = [];
let _allCodeModels = [];
let _allImageModels = [];
let _allVideoModels = [];
let _providerCatalogs = { '1min': null, '1forall': null };
let _activePickerBtn = null;
let _activePickerType = null;
let _activeTag = 'all';
let _creditSaving = false; // synced from app state; gates fast-only filtering
let _modelsCache = []; // cached models for current picker session
let _loadModelsSeq = 0;

/**
 * Sync the credit-saving flag from app state so the picker can restrict the
 * model list to `fast` tagged models. Previously the picker read `state`
 * directly, but it is a separate module and `state` was never in scope, so
 * the check silently always evaluated to false (typeof guard).
 * @param {boolean} enabled
 */
export function setCreditSavingMode(enabled) {
  _creditSaving = Boolean(enabled);
}

// Shared handler refs for cleanup
let _searchHandler = null;
let _tabHandlers = [];
let _outsideClickTimer = null;

export function getAllChatModels() {
  return _allChatModels;
}
export function getAllCodeModels() {
  return _allCodeModels;
}
export function getAllImageModels() {
  return _allImageModels;
}
export function getAllVideoModels() {
  return _allVideoModels;
}

const FALLBACK_CHAT_MODELS = [
  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra (Fallback)', provider: 'OpenAI', tags: ['flagship'] },
  { id: 'claude-opus-5', label: 'Claude 5 Opus (Fallback)', provider: 'Anthropic', tags: ['flagship'] },
  { id: 'qwen3.7-flash', label: 'Qwen 3.7 Flash (Fallback)', provider: 'Alibaba', tags: ['fast'] },
  { id: 'gpt-4o-mini', label: 'GPT-4o mini (Fallback)', provider: 'OpenAI', tags: ['fast'] },
  {
    id: 'deepseek-v4-flash',
    label: 'DeepSeek V4 Flash (Fallback)',
    provider: 'DeepSeek',
    tags: ['fast'],
  },
];

const FALLBACK_CODE_MODELS = [
  {
    id: 'qwen3.7-plus',
    label: 'Qwen 3.7 Plus (Fallback)',
    provider: 'Alibaba',
    tags: ['code', 'flagship'],
  },
  {
    id: 'qwen3-coder-plus',
    label: 'Qwen3 Coder Plus (Fallback)',
    provider: 'Alibaba',
    tags: ['code', 'flagship'],
  },
  {
    id: 'claude-opus-5',
    label: 'Claude 5 Opus (Fallback)',
    provider: 'Anthropic',
    tags: ['code', 'flagship'],
  },
  {
    id: 'grok-code-fast-1',
    label: 'Grok Code Fast 1 (Fallback)',
    provider: 'xAI',
    tags: ['code', 'fast'],
  },
];

const FALLBACK_IMAGE_MODELS = [
  {
    id: 'gpt-image-2',
    label: 'GPT Image 2 (Fallback)',
    provider: 'OpenAI',
    tags: ['image', 'flagship', 'editor'],
  },
  {
    id: 'qwen-image-max',
    label: 'Qwen Image Max (Fallback)',
    provider: 'Alibaba',
    tags: ['image', 'flagship'],
  },
  {
    id: 'black-forest-labs/flux-2-pro',
    label: 'Flux 2 Pro (Fallback)',
    provider: 'Replicate',
    tags: ['image', 'flagship', 'editor'],
  },
  {
    id: 'gemini-3.1-flash-image-preview',
    label: 'Gemini 3.1 Flash Image Preview (Fallback)',
    provider: 'Google',
    tags: ['image', 'fast', 'editor'],
  },
];

const FALLBACK_VIDEO_MODELS = [
  { id: 'kling', label: 'Kling AI (Fallback)', provider: 'Kling', tags: ['video', 'flagship'] },
  {
    id: 'veo3-video',
    label: 'Google Veo3 Video (Fallback)',
    provider: 'Google',
    tags: ['video', 'flagship'],
  },
  { id: 'sora-2', label: 'OpenAI Sora 2 (Fallback)', provider: 'OpenAI', tags: ['video', 'fast'] },
];

const FALLBACK_1FORALL_CHAT_MODELS = [
  { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini (Fallback)', provider: 'OpenAI', tags: ['fast'] },
  { id: 'openai/gpt-4o', label: 'GPT-4o (Fallback)', provider: 'OpenAI', tags: ['flagship'] },
  {
    id: 'anthropic/claude-4.5-sonnet',
    label: 'Claude 4.5 Sonnet (Fallback)',
    provider: 'Anthropic',
    tags: ['flagship'],
  },
  {
    id: 'anthropic/claude-4.5-haiku',
    label: 'Claude 4.5 Haiku (Fallback)',
    provider: 'Anthropic',
    tags: ['fast'],
  },
];

const FALLBACK_1FORALL_CODE_MODELS = [
  { id: 'openai/gpt-4o', label: 'GPT-4o (Fallback)', provider: 'OpenAI', tags: ['code', 'flagship'] },
  { id: 'openai/gpt-4.1', label: 'GPT-4.1 (Fallback)', provider: 'OpenAI', tags: ['code', 'flagship'] },
  {
    id: 'ibm-granite/granite-8b-code-instruct-128k',
    label: 'Granite 8B Code Instruct (Fallback)',
    provider: 'IBM',
    tags: ['code', 'fast'],
  },
];

const FALLBACK_1FORALL_IMAGE_MODELS = [
  {
    id: 'black-forest-labs/flux-schnell',
    label: 'FLUX.1 Schnell (Fallback)',
    provider: 'Black Forest Labs',
    tags: ['image', 'fast'],
    meta: { mode: 'TEXT_TO_IMAGE' },
  },
  {
    id: 'dall-e-3',
    label: 'DALL-E 3 (Fallback)',
    provider: 'OpenAI',
    tags: ['image', 'flagship'],
    meta: { mode: 'TEXT_TO_IMAGE' },
  },
  {
    id: 'stable-diffusion-image',
    label: 'Stable Diffusion Image Edit (Fallback)',
    provider: 'Stability',
    tags: ['image', 'editor'],
    meta: { mode: 'IMAGE_TO_IMAGE' },
  },
];

const FALLBACK_1FORALL_VIDEO_MODELS = [
  {
    id: 'google/veo-3',
    label: 'Google Veo 3 (Fallback)',
    provider: 'Google',
    tags: ['video', 'flagship'],
    meta: { mode: 'TEXT_TO_VIDEO' },
  },
  {
    id: 'wan-video/wan-2.5-i2v',
    label: 'Wan 2.5 (Image to Video) (Fallback)',
    provider: 'Alibaba',
    tags: ['video', 'image-to-video'],
    meta: { mode: 'IMAGE_TO_VIDEO' },
  },
];

const FALLBACK_MODELS_BY_PROVIDER = Object.freeze({
  '1min': Object.freeze({
    chatModels: FALLBACK_CHAT_MODELS,
    codeModels: FALLBACK_CODE_MODELS,
    imageModels: FALLBACK_IMAGE_MODELS,
    videoModels: FALLBACK_VIDEO_MODELS,
  }),
  '1forall': Object.freeze({
    chatModels: FALLBACK_1FORALL_CHAT_MODELS,
    codeModels: FALLBACK_1FORALL_CODE_MODELS,
    imageModels: FALLBACK_1FORALL_IMAGE_MODELS,
    videoModels: FALLBACK_1FORALL_VIDEO_MODELS,
  }),
});

function getFallbackCatalog(providerId = getActiveProvider()) {
  return Object.hasOwn(FALLBACK_MODELS_BY_PROVIDER, providerId)
    ? FALLBACK_MODELS_BY_PROVIDER[providerId]
    : FALLBACK_MODELS_BY_PROVIDER['1min'];
}

function applyActiveProviderCatalog(providerId = getActiveProvider(), { notifyImage = false } = {}) {
  const fallback = getFallbackCatalog(providerId);
  const cat = Object.hasOwn(_providerCatalogs, providerId) ? _providerCatalogs[providerId] : null;
  _allChatModels =
    Array.isArray(cat?.chatModels) && cat.chatModels.length > 0 ? cat.chatModels : fallback.chatModels;
  _allCodeModels =
    Array.isArray(cat?.codeModels) && cat.codeModels.length > 0 ? cat.codeModels : fallback.codeModels;
  _allImageModels =
    Array.isArray(cat?.imageModels) && cat.imageModels.length > 0 ? cat.imageModels : fallback.imageModels;
  _allVideoModels =
    Array.isArray(cat?.videoModels) && cat.videoModels.length > 0 ? cat.videoModels : fallback.videoModels;
  syncPickerSelectionsToCatalog(providerId, { notifyImage });
}

function syncPickerSelectionsToCatalog(providerId = getActiveProvider(), { notifyImage = false } = {}) {
  const isImageEditorMode =
    (providerId === '1min' && document.getElementById('imageFeature')?.value === 'IMAGE_EDITOR') ||
    Boolean(document.getElementById('editorImageUrl')?.value?.trim());
  const pairs = [
    {
      inputId: 'chatModel',
      labelId: 'chatModelLabel',
      models: _allChatModels,
      fallbackId: providerId === '1forall' ? 'openai/gpt-4o-mini' : 'gpt-4o-mini',
    },
    {
      inputId: 'codeModel',
      labelId: 'codeModelLabel',
      models: _allCodeModels,
      fallbackId: providerId === '1forall' ? 'openai/gpt-4o' : 'qwen3-coder-plus',
    },
    {
      inputId: 'imageModel',
      labelId: 'imageModelLabel',
      models: _allImageModels,
      fallbackId: providerId === '1forall' ? 'black-forest-labs/flux-schnell' : 'gpt-image-2',
      preferTag: isImageEditorMode ? 'editor' : null,
    },
    {
      inputId: 'videoModel',
      labelId: 'videoModelLabel',
      models: _allVideoModels,
      fallbackId: providerId === '1forall' ? 'google/veo-3' : 'kling',
    },
  ];

  let imageModelChanged = false;
  let nextImageModelId = '';
  for (const { inputId, labelId, models, fallbackId, preferTag } of pairs) {
    const inputEl = document.getElementById(inputId);
    const labelEl = document.getElementById(labelId);
    if (!inputEl || !Array.isArray(models) || models.length === 0) continue;

    const prevValue = inputEl.value;
    let selected = models.find((m) => m.id === inputEl.value);
    if (preferTag && selected && !selected.tags?.includes(preferTag)) {
      selected = undefined;
    }
    if (!selected) {
      selected =
        (preferTag ? models.find((m) => m.tags?.includes(preferTag)) : null) ||
        models.find((m) => m.id === fallbackId) ||
        models[0];
      inputEl.value = selected.id;
    }
    if (inputId === 'imageModel' && inputEl.value !== prevValue) {
      imageModelChanged = true;
      nextImageModelId = inputEl.value;
    }
    if (labelEl && selected) {
      labelEl.textContent = selected.label;
    }
  }
  if (
    notifyImage &&
    imageModelChanged &&
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    window.dispatchEvent(
      new CustomEvent('model-selected', { detail: { type: 'image', id: nextImageModelId } }),
    );
  }
}

function computeModelsForPicker(type) {
  let models =
    type === 'video'
      ? _allVideoModels
      : type === 'image'
        ? _allImageModels
        : type === 'code'
          ? _allCodeModels
          : _allChatModels;

  if (type === 'image') {
    const featureEl = document.getElementById('imageFeature');
    const selectedFeature = featureEl?.value || 'IMAGE_GENERATOR';
    const hasSourceImage = !!document.getElementById('editorImageUrl')?.value?.trim();
    const isEditMode =
      selectedFeature === 'IMAGE_EDITOR' || (selectedFeature === 'IMAGE_GENERATOR' && hasSourceImage);
    const activeFeature =
      selectedFeature !== 'IMAGE_GENERATOR' && selectedFeature !== 'IMAGE_EDITOR'
        ? selectedFeature
        : isEditMode
          ? 'IMAGE_EDITOR'
          : 'IMAGE_GENERATOR';

    let supportedSet = null;
    if (featureEl?.dataset?.supportedFeature === activeFeature && featureEl.dataset.supportedModels) {
      try {
        const parsedModels = JSON.parse(featureEl.dataset.supportedModels);
        if (Array.isArray(parsedModels) && parsedModels.length > 0) {
          supportedSet = new Set(parsedModels);
        }
      } catch {
        // Ignore malformed capability cache metadata
      }
    }

    if (supportedSet) {
      const featureModels = models.filter((m) => supportedSet.has(m.id));
      if (featureModels.length > 0) {
        models = featureModels;
      } else if (isEditMode) {
        const editorModels = models.filter((m) => m.tags && m.tags.includes('editor'));
        models = editorModels.length > 0 ? editorModels : models;
      }
    } else if (isEditMode) {
      const editorModels = models.filter((m) => m.tags && m.tags.includes('editor'));
      models = editorModels.length > 0 ? editorModels : models;
    } else {
      models = models.filter((m) => {
        if (!m.tags) return true;
        if (m.tags.includes('editor') && !m.tags.includes('flagship') && !m.tags.includes('fast'))
          return false;
        return true;
      });
    }
  }

  if (type === 'video') {
    const isI2V = !!document.getElementById('editorImageUrl')?.value?.trim();
    if (isI2V) {
      const i2vModels = models.filter(
        (m) =>
          !m.meta?.mode ||
          m.meta.mode === 'IMAGE_TO_VIDEO' ||
          m.tags?.includes('image-to-video') ||
          getActiveProvider() === '1min',
      );
      if (i2vModels.length > 0) models = i2vModels;
    }
  }

  if (_creditSaving) {
    const fastModels = models.filter((m) => m.tags && m.tags.includes('fast'));
    if (fastModels.length > 0) models = fastModels;
  }

  return models;
}

export async function loadModels() {
  const reqSeq = ++_loadModelsSeq;
  try {
    const data = await api('/api/models');
    if (reqSeq !== _loadModelsSeq) return;

    if (data?.providers) {
      _providerCatalogs = {
        '1min': data.providers['1min'] || null,
        '1forall': data.providers['1forall'] || null,
      };
    }

    const activeProvider = getActiveProvider();
    if (_providerCatalogs[activeProvider]) {
      applyActiveProviderCatalog(activeProvider, { notifyImage: true });
    } else {
      const fallback = getFallbackCatalog(activeProvider);
      _allChatModels =
        Array.isArray(data.chatModels) && data.chatModels.length > 0 ? data.chatModels : fallback.chatModels;
      _allCodeModels =
        Array.isArray(data.codeModels) && data.codeModels.length > 0 ? data.codeModels : fallback.codeModels;
      _allImageModels =
        Array.isArray(data.imageModels) && data.imageModels.length > 0
          ? data.imageModels
          : fallback.imageModels;
      _allVideoModels =
        Array.isArray(data.videoModels) && data.videoModels.length > 0
          ? data.videoModels
          : fallback.videoModels;
      syncPickerSelectionsToCatalog(activeProvider, { notifyImage: true });
    }

    if (isModelPickerOpen() && _activePickerBtn && _activePickerType) {
      // Rebuild cache from fresh catalog and re-render without resetting search/tag/focus.
      _modelsCache = computeModelsForPicker(_activePickerType);
      refreshPickerList();
    }

    const activeSync = Object.hasOwn(_providerCatalogs, activeProvider)
      ? _providerCatalogs[activeProvider]?.sync
      : null;
    if (activeSync?.source === 'fallback') {
      console.info(activeSync.error || t('model_fetch_warning'));
    }
  } catch (e) {
    if (reqSeq !== _loadModelsSeq) return;
    console.warn(t('model_fetch_failed'), e);
    const activeProvider = getActiveProvider();
    const fallback = getFallbackCatalog(activeProvider);
    _allChatModels = fallback.chatModels;
    _allCodeModels = fallback.codeModels;
    _allImageModels = fallback.imageModels;
    _allVideoModels = fallback.videoModels;
    // Keep the hidden inputs and labels consistent with the fallback lists,
    // otherwise a model from the previous catalog stays selected (and every
    // request fails with "unknown model") after a transient fetch error.
    syncPickerSelectionsToCatalog(activeProvider, { notifyImage: true });
    toast.warning(t('model_fetch_warning'));
  }
}

/**
 * Force the active provider's catalog to be re-fetched from the upstream API
 * (POST /api/models/refresh) and reload every picker. Returns the provider's
 * last sync status so callers can surface partial failures.
 * @param {{ provider?: string, silent?: boolean }} [options]
 */
export async function refreshModels({ provider, silent = false } = {}) {
  const providerId = provider || getActiveProvider();
  await api('/api/models/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: providerId }),
  });
  await loadModels();

  const sync = Object.hasOwn(_providerCatalogs, providerId) ? _providerCatalogs[providerId]?.sync : null;
  if (silent) return sync;

  if (sync?.ok === false) {
    toast.warning(t('models_refresh_partial', { error: sync.error || '' }));
  } else if (sync?.source === 'fallback') {
    toast.warning(sync.error || t('model_fetch_warning'));
  } else {
    toast.success(t('models_refresh_success'));
  }
  return sync;
}

async function handleModelRefreshClick(e) {
  e?.stopPropagation?.();
  const btn = document.getElementById('modelPickerRefresh');
  if (!btn || btn.disabled) return;

  btn.disabled = true;
  btn.classList.add('is-loading');
  btn.setAttribute('aria-busy', 'true');
  try {
    await refreshModels({ provider: getActiveProvider() });
  } catch (err) {
    toast.error(t('models_refresh_failed', { error: err?.message || String(err) }));
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    btn.removeAttribute('aria-busy');
  }
}

function providerToSlug(provider) {
  return (
    String(provider || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'default'
  );
}

function syncPickerActiveDescendant() {
  const search = document.getElementById('modelPickerSearch');
  const selected = document.querySelector('#modelPickerList .model-picker-item.selected');
  if (!search) return;
  if (selected?.id) {
    search.setAttribute('aria-activedescendant', selected.id);
  } else {
    search.removeAttribute('aria-activedescendant');
  }
}

function setPickerSelectedItem(item) {
  const list = item?.closest('#modelPickerList') || document.getElementById('modelPickerList');
  if (!list) return;
  for (const other of list.querySelectorAll('.model-picker-item')) {
    const isSelected = other === item;
    other.classList.toggle('selected', isSelected);
    other.setAttribute('aria-selected', String(isSelected));
  }
  syncPickerActiveDescendant();
}

function renderPickerList(models, search = '', tag = 'all') {
  const list = document.getElementById('modelPickerList');
  if (!list) return;
  list.textContent = '';
  list.setAttribute('role', 'listbox');

  const q = search.toLowerCase();
  let filtered = models;

  if (tag !== 'all') {
    filtered = filtered.filter((m) => m.tags && m.tags.includes(tag));
  }

  if (q) {
    filtered = filtered.filter(
      (m) =>
        String(m.label || '')
          .toLowerCase()
          .includes(q) ||
        String(m.id || '')
          .toLowerCase()
          .includes(q) ||
        String(m.provider || '')
          .toLowerCase()
          .includes(q),
    );
  }

  // Use a Map instead of a plain object so an upstream provider name such as
  // "__proto__" cannot change the grouping object's prototype or crash the UI.
  const groups = new Map();
  for (const m of filtered) {
    if (!groups.has(m.provider)) groups.set(m.provider, []);
    groups.get(m.provider).push(m);
  }

  if (!groups.size) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'model-picker-empty';
    emptyDiv.textContent = t('model_not_found');
    list.appendChild(emptyDiv);
    return;
  }

  const usedOptionIds = new Set();
  for (const [provider, items] of groups.entries()) {
    const header = document.createElement('div');
    header.className = `model-picker-group-header model-picker-group-header--${providerToSlug(provider)}`;
    header.textContent = provider;
    list.appendChild(header);

    for (const m of items) {
      const item = document.createElement('button');
      item.className = 'model-picker-item';
      item.dataset.id = m.id;
      item.dataset.label = m.label;
      item.setAttribute('role', 'option');
      const targetInput = _activePickerBtn
        ? document.getElementById(_activePickerBtn.dataset.targetInput)
        : null;
      const isSelected = Boolean(targetInput && targetInput.value === m.id);
      if (isSelected) item.classList.add('selected');
      item.setAttribute('aria-selected', String(isSelected));

      const contentRow = document.createElement('div');
      contentRow.className = 'model-picker-item-content';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'model-picker-item-label';
      labelSpan.textContent = m.label;
      contentRow.appendChild(labelSpan);

      // Dynamic credit cost badge based on tags
      let costBadge = null;
      if (m.tags) {
        if (m.tags.includes('reasoning')) {
          costBadge = { text: t('cost_reasoning'), class: 'cost-high-reasoning', icon: '🧠💰💰' };
        } else if (m.tags.includes('flagship')) {
          costBadge = { text: t('cost_flagship'), class: 'cost-high', icon: '💰💰' };
        } else if (m.tags.includes('fast')) {
          costBadge = { text: t('cost_fast'), class: 'cost-low', icon: '⚡💰' };
        }
      }

      if (costBadge) {
        const bSpan = document.createElement('span');
        bSpan.className = `model-cost-badge ${costBadge.class}`;
        bSpan.textContent = `${costBadge.icon} ${costBadge.text}`;
        contentRow.appendChild(bSpan);
      }

      if (m.meta?.credits != null) {
        const cSpan = document.createElement('span');
        cSpan.className = 'model-tag tag-credits';
        cSpan.textContent = `${m.meta.credits} cr`;
        contentRow.appendChild(cSpan);
      } else if (m.meta?.creditsPerOutputToken != null) {
        const cSpan = document.createElement('span');
        cSpan.className = 'model-tag tag-credits';
        cSpan.textContent = `${m.meta.creditsPerOutputToken}/tok`;
        contentRow.appendChild(cSpan);
      }

      // Tags display
      if (m.tags && m.tags.length > 0) {
        const tagsDiv = document.createElement('div');
        tagsDiv.className = 'model-picker-item-tags';
        for (const tagName of m.tags) {
          const tSpan = document.createElement('span');
          const tagSlug =
            String(tagName || '')
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, '-')
              .replace(/^-+|-+$/g, '') || 'tag';
          tSpan.className = `model-tag tag-${tagSlug}`;
          tSpan.textContent = tagName;
          tagsDiv.appendChild(tSpan);
        }
        contentRow.appendChild(tagsDiv);
      }

      item.appendChild(contentRow);

      const idSpan = document.createElement('span');
      idSpan.className = 'model-picker-item-id';
      idSpan.textContent = String(m.id || '');
      item.appendChild(idSpan);

      // Assign a unique, stable id for aria-activedescendant support
      if (!item.id) {
        const baseId = `picker-opt-${String(m.id || '').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
        let candidateId = baseId;
        let suffix = 1;
        while (usedOptionIds.has(candidateId)) {
          candidateId = `${baseId}-${++suffix}`;
        }
        usedOptionIds.add(candidateId);
        item.id = candidateId;
      }
      item.addEventListener('focus', () => {
        setPickerSelectedItem(item);
      });
      item.onclick = () => selectModel(m);
      list.appendChild(item);
    }
  }
}

function selectModel(m) {
  if (!_activePickerBtn) return;
  const targetId = _activePickerBtn.dataset.targetInput;
  const hiddenInput = document.getElementById(targetId);
  const labelSpan = _activePickerBtn.querySelector('span:first-of-type');
  const pickerType = _activePickerType;
  if (hiddenInput) hiddenInput.value = m.id;
  if (labelSpan) labelSpan.textContent = m.label;
  closeModelPicker();
  // Consumers (image.js) re-render model-specific controls on change; the
  // hidden input's value is set programmatically, so no `change` event fires.
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(
        new CustomEvent('model-selected', {
          detail: { type: pickerType, id: m.id, label: m.label },
        }),
      );
    } catch {
      // CustomEvent is unavailable in some test harnesses; ignore.
    }
  }
}

function openModelPicker(btn, type) {
  // Switching straight from one picker button to another never runs
  // closeModelPicker() for the outgoing button (they stop propagation), so
  // reset its expanded state explicitly.
  if (_activePickerBtn && _activePickerBtn !== btn) {
    _activePickerBtn.setAttribute('aria-expanded', 'false');
  }
  _activePickerBtn = btn;
  _activePickerType = type;
  _activeTag = 'all';

  btn.setAttribute('aria-expanded', 'true');
  _modelsCache = computeModelsForPicker(type);

  const dropdown = document.getElementById('modelPickerDropdown');
  const search = document.getElementById('modelPickerSearch');
  const scopedTabs = document.querySelectorAll('#modelPickerTabs .picker-tab');
  const dropdownTabs = scopedTabs.length > 0 ? scopedTabs : dropdown.querySelectorAll?.('.picker-tab');
  const pickerTabs =
    dropdownTabs && dropdownTabs.length > 0
      ? dropdownTabs
      : Array.from(document.querySelectorAll('.picker-tab')).filter(
          (tab) =>
            !tab.closest?.('#mediaModeTabs') && !tab.dataset?.mediaMode && !tab.id?.startsWith('mediaTab'),
        );

  // Reset tabs
  pickerTabs.forEach((tab) => {
    const isActive = tab.dataset.tag === 'all';
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', String(isActive));
  });

  search.value = '';
  search.setAttribute('aria-expanded', 'true');
  refreshPickerList();

  // A11Y-5: Set aria-selected on initial render
  const firstItem = document.querySelector('#modelPickerList .model-picker-item');
  const currentItem = document.querySelector('#modelPickerList .model-picker-item.selected');
  setPickerSelectedItem(currentItem || firstItem);

  // Hide before making visible to prevent layout shift
  // Remove the u-hidden class first; the class applies display:none !important
  // which overrides any inline style.display we set afterwards.
  dropdown.classList.remove('u-hidden');
  dropdown.style.visibility = 'hidden';

  dropdown.style.display = 'flex';

  const viewportW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
  const viewportH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
  const isMobileSheet = viewportW <= 640 || (viewportW <= 1024 && viewportH <= 500);
  const backdrop = document.getElementById('modelPickerBackdrop');
  if (backdrop?.classList) {
    backdrop.classList.toggle('u-hidden', !isMobileSheet);
  }

  if (isMobileSheet) {
    dropdown.style.top = '';
    dropdown.style.left = '';
    dropdown.style.width = '';
    dropdown.style.maxHeight = '';
  } else {
    const rect = btn.getBoundingClientRect();
    const dropH = dropdown.offsetHeight || 480;
    const dropW = Math.min(Math.max(rect.width, 360), Math.max(260, viewportW - 16));
    const spaceBelow = viewportH - rect.bottom - 8;
    const spaceAbove = rect.top - 8;

    let topPx;
    let maxHeightPx;
    if (spaceBelow >= Math.min(dropH, 240) || spaceBelow >= spaceAbove) {
      topPx = rect.bottom + 6;
      maxHeightPx = Math.max(spaceBelow - 4, 120);
    } else {
      const availH = Math.max(spaceAbove - 4, 120);
      maxHeightPx = availH;
      topPx = Math.max(8, rect.top - Math.min(dropH, availH) - 6);
    }

    const leftPx = Math.max(8, Math.min(rect.left, viewportW - dropW - 8));

    // Apply calculated positions directly to avoid layout shift
    dropdown.style.top = `${topPx}px`;
    dropdown.style.left = `${leftPx}px`;
    dropdown.style.width = `${dropW}px`;
    dropdown.style.maxHeight = `${maxHeightPx}px`;
  }
  dropdown.style.visibility = '';

  if (!isMobileSheet) {
    search.focus();
  }

  // Attach search handler (removed on close)
  if (_searchHandler) {
    search.removeEventListener('input', _searchHandler);
  }
  _searchHandler = refreshPickerList;
  search.addEventListener('input', _searchHandler);

  // Attach tab click handlers via capsuled function references
  _tabHandlers.forEach((h) => h.remove());
  _tabHandlers = [];
  pickerTabs.forEach((tab) => {
    const handler = () => {
      pickerTabs.forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      _activeTag = tab.dataset.tag;
      refreshPickerList();
      const firstItem = document.querySelector('#modelPickerList .model-picker-item');
      if (firstItem) firstItem.focus();
      syncPickerActiveDescendant();
    };
    tab.addEventListener('click', handler);
    _tabHandlers.push({ remove: () => tab.removeEventListener('click', handler) });
  });

  document.removeEventListener('click', closePicker);
  if (_outsideClickTimer !== null) {
    clearTimeout(_outsideClickTimer);
    _outsideClickTimer = null;
  }
  _outsideClickTimer = setTimeout(() => {
    _outsideClickTimer = null;
    if (_activePickerBtn) {
      document.addEventListener('click', closePicker);
    }
  }, 10);
}

/** Re-render the picker list from current cache/state */
function refreshPickerList() {
  const search = document.getElementById('modelPickerSearch');
  if (!search) return;
  renderPickerList(_modelsCache, search.value, _activeTag);
  syncPickerActiveDescendant();
}

function closePicker(e) {
  const dropdown = document.getElementById('modelPickerDropdown');
  if (dropdown && !dropdown.contains(e.target)) {
    // Outside click: the user is moving focus to whatever they clicked —
    // never steal it back to the picker button.
    closeModelPicker({ restoreFocus: false });
  }
}

export function isModelPickerOpen() {
  const dropdown = typeof document !== 'undefined' ? document.getElementById('modelPickerDropdown') : null;
  return Boolean(dropdown && !dropdown.classList?.contains?.('u-hidden') && _activePickerType);
}

export function closeModelPicker(options = {}) {
  // Restore focus to the trigger only for explicit closes (selection,
  // Escape, toggle, backdrop); implicit closes (outside click,
  // provider-changed) must not steal focus from what the user is doing.
  const restoreFocus = options?.restoreFocus !== false;
  if (_outsideClickTimer !== null) {
    clearTimeout(_outsideClickTimer);
    _outsideClickTimer = null;
  }
  document.removeEventListener('click', closePicker);
  const backdrop = document.getElementById('modelPickerBackdrop');
  if (backdrop?.classList) {
    backdrop.classList.add('u-hidden');
  }
  const dropdown = document.getElementById('modelPickerDropdown');
  const search = document.getElementById('modelPickerSearch');
  if (dropdown) {
    dropdown.style.display = 'none';
    dropdown.classList.add('u-hidden');
    // Clear inline positioning styles set by openModelPicker
    dropdown.style.top = '';
    dropdown.style.left = '';
    dropdown.style.width = '';
    dropdown.style.maxHeight = '';
    dropdown.style.visibility = '';
  }
  // Clean up event handlers to prevent listener leaks
  if (search) {
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
  }
  if (search && _searchHandler) {
    search.removeEventListener('input', _searchHandler);
    _searchHandler = null;
  }
  _tabHandlers.forEach((h) => h.remove());
  _tabHandlers = [];
  _modelsCache = [];
  if (_activePickerBtn) {
    _activePickerBtn.setAttribute('aria-expanded', 'false');
    if (
      restoreFocus &&
      _activePickerBtn.isConnected !== false &&
      typeof _activePickerBtn.focus === 'function'
    ) {
      _activePickerBtn.focus();
    }
  }
  _activePickerBtn = null;
  _activePickerType = null;
}

function navigatePickerItems(direction) {
  const list = document.getElementById('modelPickerList');
  if (!list) return;
  const items = Array.from(list.querySelectorAll('.model-picker-item'));
  if (!items.length) return;

  const currentIdx = items.findIndex((item) => item === document.activeElement);
  let nextIdx;
  if (currentIdx === -1) {
    nextIdx = direction === 'down' ? 0 : items.length - 1;
  } else {
    nextIdx = direction === 'down' ? Math.min(currentIdx + 1, items.length - 1) : Math.max(currentIdx - 1, 0);
  }
  items[nextIdx].focus();
  syncPickerActiveDescendant();
  items[nextIdx].scrollIntoView({ block: 'nearest' });
}

const _boundPickerWindows = typeof WeakSet === 'function' ? new WeakSet() : null;
const _boundPickerDocuments = typeof WeakSet === 'function' ? new WeakSet() : null;

export function initModelPickers() {
  if (
    _allChatModels.length === 0 &&
    _allCodeModels.length === 0 &&
    _allImageModels.length === 0 &&
    _allVideoModels.length === 0
  ) {
    applyActiveProviderCatalog(getActiveProvider());
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    (!_boundPickerWindows || !_boundPickerWindows.has(window))
  ) {
    _boundPickerWindows?.add(window);
    window.addEventListener('provider-changed', (e) => {
      if (isModelPickerOpen()) {
        closeModelPicker({ restoreFocus: false });
      }
      const nextProvider = e?.detail?.provider || getActiveProvider();
      applyActiveProviderCatalog(nextProvider);
    });
    window.addEventListener('models-refresh-requested', async (e) => {
      try {
        await refreshModels({ provider: e?.detail?.provider, silent: true });
      } catch (err) {
        console.warn('Model refresh failed:', err);
      }
    });
  }

  const refreshBtn = document.getElementById('modelPickerRefresh');
  if (refreshBtn && refreshBtn.dataset?.refreshBound !== 'true') {
    if (refreshBtn.dataset) refreshBtn.dataset.refreshBound = 'true';
    refreshBtn.addEventListener('click', handleModelRefreshClick);
  }

  const backdrop = document.getElementById('modelPickerBackdrop');
  if (backdrop && backdrop.dataset?.pickerBound !== 'true') {
    if (backdrop.dataset) backdrop.dataset.pickerBound = 'true';
    backdrop.addEventListener('click', () => closeModelPicker());
  }

  document.querySelectorAll('.model-picker-btn').forEach((btn) => {
    if (btn.dataset?.pickerBound === 'true') return;
    if (btn.dataset) btn.dataset.pickerBound = 'true';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const dropdown = document.getElementById('modelPickerDropdown');
      const isOpen = dropdown && !dropdown.classList.contains('u-hidden');
      if (isOpen && _activePickerBtn === btn) {
        closeModelPicker();
      } else {
        openModelPicker(btn, btn.dataset.modelType);
      }
    });
  });
  if (
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    (!_boundPickerDocuments || !_boundPickerDocuments.has(document))
  ) {
    _boundPickerDocuments?.add(document);
    document.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && _activePickerType) {
        e.preventDefault?.();
        e.stopPropagation?.();
        closeModelPicker();
        return;
      }
      if (_activePickerType) {
        const dropdown = document.getElementById('modelPickerDropdown');
        const insideDropdown = Boolean(dropdown?.contains?.(e.target));
        const isTrigger = e.target === _activePickerBtn;
        if (!insideDropdown && !isTrigger) return;
        const tag = e.target?.tagName;
        const isPickerItem = e.target?.classList?.contains('model-picker-item');
        if (tag === 'TEXTAREA' || (tag === 'BUTTON' && !isPickerItem && !isTrigger)) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          navigatePickerItems('down');
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          navigatePickerItems('up');
        } else if (e.key === 'Enter') {
          if (isPickerItem) {
            e.preventDefault();
            e.target.click();
          } else if (e.target?.id === 'modelPickerSearch') {
            e.preventDefault();
            const selectedOrFirst =
              document.querySelector('#modelPickerList .model-picker-item.selected') ||
              document.querySelector('#modelPickerList .model-picker-item');
            if (selectedOrFirst) {
              selectedOrFirst.click();
            }
          }
        }
      }
    });
  }
}
