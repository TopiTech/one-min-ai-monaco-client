/**
 * Settings management module
 * Handles localStorage persistence for user preferences, active AI provider,
 * and BFF-side API key management.
 */

import { t } from './i18n.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { getAndroidAppInfo, isAndroidNativeApp } from './android-bridge.js';

const STORAGE_KEYS = {
  WEB_SEARCH: 'monaco_client_code_web_search',
  NUM_OF_SITE: 'monaco_client_code_num_of_site',
  MAX_WORD: 'monaco_client_code_max_word',
  CHAT_WEB_SEARCH: 'monaco_client_chat_web_search',
  CHAT_NUM_OF_SITE: 'monaco_client_chat_num_of_site',
  CHAT_MAX_WORD: 'monaco_client_chat_max_word',
  ACTIVE_PROVIDER: 'monaco_client_active_provider',
};

const LOCAL_STORAGE_KEYS = [
  ...Object.values(STORAGE_KEYS),
  'monaco_client_conversation',
  'monaco_client_chat_sessions',
  'monaco_client_active_session',
  'monaco_client_credit_saving',
  'monaco_client_perf_mode',
  'monaco_client_theme',
  'monaco_client_font_size',
  'monaco_client_word_wrap',
  'monaco_client_minimap',
  'monaco_client_tab_size',
  'monaco_client_lang',
  'monaco_image_model_params',
  'diffRenderInline',
];

const DEFAULT_CAPABILITIES = {
  '1min': {
    webSearch: true,
    memories: true,
    serverConversations: true,
    chatAttachments: true,
    imageEdit: true,
    videoGeneration: true,
    imageToVideo: true,
    maxImagesPerRequest: 4,
  },
  '1forall': {
    webSearch: false,
    memories: false,
    serverConversations: false,
    chatAttachments: false,
    imageEdit: true,
    videoGeneration: true,
    imageToVideo: true,
    maxImagesPerRequest: 4,
  },
};

let _providersMeta = {
  '1min': { configured: false, source: 'none', masked: null, capabilities: DEFAULT_CAPABILITIES['1min'] },
  '1forall': {
    configured: false,
    source: 'none',
    masked: null,
    capabilities: DEFAULT_CAPABILITIES['1forall'],
  },
};

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(value));
    }
  } catch {
    // Ignore storage quota/access errors
  }
}

function safeStorageRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors
  }
}

export function getActiveProvider() {
  const saved = safeStorageGet(STORAGE_KEYS.ACTIVE_PROVIDER);
  if (saved === '1min' || saved === '1forall') return saved;
  return '1min';
}

export function getProviderCapabilities(providerId = getActiveProvider()) {
  return (
    _providersMeta[providerId]?.capabilities ||
    DEFAULT_CAPABILITIES[providerId] ||
    DEFAULT_CAPABILITIES['1min']
  );
}

export function setActiveProvider(providerId, { notify = true } = {}) {
  const normalized = providerId === '1forall' ? '1forall' : '1min';
  safeStorageSet(STORAGE_KEYS.ACTIVE_PROVIDER, normalized);

  if (typeof document !== 'undefined') {
    const topSelect = document.getElementById('activeProviderSelect');
    if (topSelect && topSelect.value !== normalized) topSelect.value = normalized;
    const settingsSelect = document.getElementById('defaultProviderSelect');
    if (settingsSelect && settingsSelect.value !== normalized) settingsSelect.value = normalized;

    applyProviderCapabilitiesToUi(normalized);
  }

  if (notify && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('provider-changed', { detail: { provider: normalized } }));
  }
  return normalized;
}

export function applyProviderCapabilitiesToUi(providerId = getActiveProvider()) {
  const caps = getProviderCapabilities(providerId);
  const unsupportedTip = t('provider_feature_unsupported', {
    provider: providerId === '1forall' ? '1forall.ai' : '1min.ai',
  });
  const creditSavingToggle = document.getElementById('creditSavingToggle');
  const isCreditSaving = creditSavingToggle
    ? Boolean(creditSavingToggle.checked)
    : safeStorageGet('monaco_client_credit_saving') === 'true';

  const setControlState = (id, enabled) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.disabled = !enabled;
    const container = el.closest('label') || el;
    if (!enabled) {
      if (!container.dataset.providerDisabledTip) {
        container.dataset.origTitle = container.title || '';
        container.dataset.providerDisabledTip = '1';
      }
      container.classList.add('is-provider-disabled');
      container.title = unsupportedTip;
    } else {
      container.classList.remove('is-provider-disabled');
      if (container.dataset.providerDisabledTip === '1') {
        container.title = container.dataset.origTitle || '';
        delete container.dataset.providerDisabledTip;
        delete container.dataset.origTitle;
      }
    }
  };

  setControlState('webSearch', caps.webSearch);
  if (isCreditSaving) {
    const ws = document.getElementById('webSearch');
    if (ws) ws.disabled = true;
  }
  setControlState('chatNumOfSite', caps.webSearch);
  setControlState('chatMaxWord', caps.webSearch);
  setControlState('withMemories', caps.memories);
  setControlState('isMixed', caps.serverConversations);
  setControlState('brandVoiceId', caps.serverConversations);
  setControlState('createConversation', caps.serverConversations);
  setControlState('conversationId', caps.serverConversations);
  setControlState('attachImageBtn', caps.chatAttachments);
  setControlState('codeWebSearch', caps.webSearch);
  setControlState('codeNumOfSite', caps.webSearch);
  setControlState('codeMaxWord', caps.webSearch);
  if (isCreditSaving) {
    const cws = document.getElementById('codeWebSearch');
    const cnos = document.getElementById('codeNumOfSite');
    const cmw = document.getElementById('codeMaxWord');
    if (cws) cws.disabled = true;
    if (cnos) cnos.disabled = true;
    if (cmw) cmw.disabled = true;
  }

  const numOutputsInput = document.getElementById('numOutputs');
  const maxImgs = caps.maxImagesPerRequest || 4;
  if (numOutputsInput) {
    numOutputsInput.max = String(maxImgs);
    if (Number(numOutputsInput.value) > maxImgs) {
      numOutputsInput.value = String(maxImgs);
    }
  }
  const editorNInput = document.getElementById('editorN');
  if (editorNInput) {
    editorNInput.max = String(maxImgs);
    if (Number(editorNInput.value) > maxImgs) {
      editorNInput.value = String(maxImgs);
    }
  }

  const dot = document.getElementById('providerConfigDot');
  const configured = Boolean(_providersMeta[providerId]?.configured);
  if (dot) {
    dot.classList.toggle('is-configured', configured);
    dot.title = configured ? t('provider_key_configured') : t('provider_key_missing');
  }
  const chatBanner = document.getElementById('chatApiKeyBanner');
  if (chatBanner?.classList && _providersStatusLoaded) {
    chatBanner.classList.toggle('u-hidden', configured);
  }
}

function renderKeyRowStatus(providerId, info) {
  const prefix = providerId === '1forall' ? 'oneForAll' : 'oneMin';
  const badge = document.getElementById(`${prefix}KeyStatus`);
  const maskedEl = document.getElementById(`${prefix}KeyMasked`);
  const deleteBtn =
    document.getElementById(`${prefix}KeyDeleteBtn`) ||
    document.getElementById(`delete${providerId === '1forall' ? 'OneForAll' : 'OneMin'}KeyBtn`);

  if (badge) {
    badge.classList.remove('status-configured', 'status-missing');
    if (info?.configured) {
      badge.classList.add('status-configured');
      badge.textContent = info.source === 'ui' ? t('key_status_ui') : t('key_status_env');
    } else {
      badge.classList.add('status-missing');
      badge.textContent = t('key_status_none');
    }
  }
  if (maskedEl) {
    maskedEl.textContent = info?.masked ? info.masked : '-';
  }
  if (deleteBtn) {
    deleteBtn.disabled = info?.source !== 'ui';
  }
}

let _providersStatusLoaded = false;
// Bumped whenever a key save/delete completes. A status refresh that STARTED
// before the mutation must not overwrite newer state with its stale snapshot
// when it eventually resolves.
let _providersMutationEpoch = 0;

/**
 * Loads provider key status/capabilities.
 *
 * A single transient failure used to be swallowed: the rows stayed on their
 * "not configured" defaults forever, the delete buttons stayed disabled, and
 * the user was never told their configured keys could not be read. Retry once,
 * then surface the failure.
 *
 * @param {{ retry?: boolean }} [options]
 */
export async function refreshProvidersStatus({ retry = true } = {}) {
  const epochAtStart = _providersMutationEpoch;
  try {
    const data = await api('/api/settings/providers');
    if (_providersMutationEpoch !== epochAtStart) return;
    if (data?.providers) {
      _providersStatusLoaded = true;
      _providersMeta = {
        ..._providersMeta,
        ...data.providers,
      };
      renderKeyRowStatus('1min', _providersMeta['1min']);
      renderKeyRowStatus('1forall', _providersMeta['1forall']);

      const saved = safeStorageGet(STORAGE_KEYS.ACTIVE_PROVIDER);
      const hasValidSaved = saved === '1min' || saved === '1forall';
      if (!hasValidSaved) {
        // Auto-select whichever provider is configured if default isn't
        const preferred = _providersMeta[data.defaultProvider]?.configured
          ? data.defaultProvider
          : _providersMeta['1forall']?.configured && !_providersMeta['1min']?.configured
            ? '1forall'
            : data.defaultProvider || '1min';
        setActiveProvider(preferred, { notify: true });
      } else {
        applyProviderCapabilitiesToUi(saved);
      }
    }
  } catch (err) {
    console.warn('Failed to fetch provider settings status:', err);
    if (_providersMutationEpoch !== epochAtStart) return;
    if (retry) {
      const timer = setTimeout(() => {
        refreshProvidersStatus({ retry: false }).catch(() => {});
      }, 1500);
      timer?.unref?.();
      return;
    }
    if (!_providersStatusLoaded) {
      toast.warning(t('provider_status_failed', { error: err?.message || String(err) }), {
        duration: 8000,
      });
    }
  }
}

function getNumberInRange(value, min, max, defaultValue) {
  const num = parseInt(value, 10);
  if (isNaN(num)) return defaultValue;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function initCodeGeneratorSettings() {
  const wsInput = document.getElementById('codeWebSearch');
  const nosInput = document.getElementById('codeNumOfSite');
  const mwInput = document.getElementById('codeMaxWord');

  if (!wsInput || !nosInput || !mwInput) return;

  const savedWebSearch = safeStorageGet(STORAGE_KEYS.WEB_SEARCH);
  if (savedWebSearch !== null) wsInput.checked = savedWebSearch === 'true';

  const savedNumOfSite = safeStorageGet(STORAGE_KEYS.NUM_OF_SITE);
  if (savedNumOfSite !== null) nosInput.value = getNumberInRange(savedNumOfSite, 1, 10, 3);

  const savedMaxWord = safeStorageGet(STORAGE_KEYS.MAX_WORD);
  if (savedMaxWord !== null) mwInput.value = getNumberInRange(savedMaxWord, 100, 10000, 1000);

  wsInput.addEventListener('change', () => {
    safeStorageSet(STORAGE_KEYS.WEB_SEARCH, wsInput.checked);
  });

  nosInput.addEventListener('change', () => {
    nosInput.value = getNumberInRange(nosInput.value, 1, 10, 3);
    safeStorageSet(STORAGE_KEYS.NUM_OF_SITE, nosInput.value);
  });

  mwInput.addEventListener('change', () => {
    mwInput.value = getNumberInRange(mwInput.value, 100, 10000, 1000);
    safeStorageSet(STORAGE_KEYS.MAX_WORD, mwInput.value);
  });
}

function initChatSettings() {
  const wsInput = document.getElementById('webSearch');
  const nosInput = document.getElementById('chatNumOfSite');
  const mwInput = document.getElementById('chatMaxWord');
  const settingsBox = document.getElementById('chatWebSearchSettings');

  if (!wsInput || !nosInput || !mwInput || !settingsBox) return;

  const updateVisibility = () => {
    settingsBox.classList.toggle('is-shown', wsInput.checked);
  };

  const savedWebSearch = safeStorageGet(STORAGE_KEYS.CHAT_WEB_SEARCH);
  if (savedWebSearch !== null) wsInput.checked = savedWebSearch === 'true';

  const savedNumOfSite = safeStorageGet(STORAGE_KEYS.CHAT_NUM_OF_SITE);
  if (savedNumOfSite !== null) nosInput.value = getNumberInRange(savedNumOfSite, 1, 10, 3);

  const savedMaxWord = safeStorageGet(STORAGE_KEYS.CHAT_MAX_WORD);
  if (savedMaxWord !== null) mwInput.value = getNumberInRange(savedMaxWord, 100, 10000, 1000);

  updateVisibility();

  wsInput.addEventListener('change', () => {
    safeStorageSet(STORAGE_KEYS.CHAT_WEB_SEARCH, wsInput.checked);
    updateVisibility();
  });

  nosInput.addEventListener('change', () => {
    nosInput.value = getNumberInRange(nosInput.value, 1, 10, 3);
    safeStorageSet(STORAGE_KEYS.CHAT_NUM_OF_SITE, nosInput.value);
  });

  mwInput.addEventListener('change', () => {
    mwInput.value = getNumberInRange(mwInput.value, 100, 10000, 1000);
    safeStorageSet(STORAGE_KEYS.CHAT_MAX_WORD, mwInput.value);
  });
}

function initPerformanceModeSettings() {
  const perfToggle = document.getElementById('perfModeToggle');
  const mobilePerfToggle = document.getElementById('mobilePerfModeToggle');

  const updatePerfMode = (isEnabled) => {
    document.documentElement.classList.toggle('perf-mode', isEnabled);
  };

  const savedPerfMode = safeStorageGet('monaco_client_perf_mode');
  let isEnabled = false;
  if (savedPerfMode !== null) {
    isEnabled = savedPerfMode === 'true';
  } else {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      isEnabled = true;
    }
  }

  if (perfToggle) perfToggle.checked = isEnabled;
  if (mobilePerfToggle) mobilePerfToggle.checked = isEnabled;
  updatePerfMode(isEnabled);

  const handleChange = (checked) => {
    safeStorageSet('monaco_client_perf_mode', checked);
    if (perfToggle) perfToggle.checked = checked;
    if (mobilePerfToggle) mobilePerfToggle.checked = checked;
    updatePerfMode(checked);
  };

  perfToggle?.addEventListener('change', () => handleChange(perfToggle.checked));
  mobilePerfToggle?.addEventListener('change', () => handleChange(mobilePerfToggle.checked));
}

function initClearLocalData() {
  const clearBtn = document.getElementById('clearLocalDataBtn');
  if (!clearBtn) return;

  clearBtn.addEventListener('click', async () => {
    const toastApi = window.toast || toast;
    const confirmed = await toastApi?.confirm?.(t('confirm_clear_data'), {
      confirmText: t('btn_delete_reload'),
      cancelText: t('btn_cancel'),
      type: 'warning',
    });

    if (!confirmed) return;

    try {
      const res = await api('/api/agent/sessions/all', { method: 'DELETE' });
      if (res?.skippedRunning > 0) {
        toastApi?.warning?.(
          t(
            'clear_data_skipped_running',
            { count: res.skippedRunning },
            `${res.skippedRunning} running agent session(s) could not be deleted. Stop them first.`,
          ),
        );
        return;
      }
    } catch (err) {
      console.error('Failed to delete server sessions', err);
      toastApi?.error?.(t('failed_clear_data') || 'セッションの削除に失敗しました');
      return;
    }

    for (const key of LOCAL_STORAGE_KEYS) {
      safeStorageRemove(key);
    }
    window.location.reload();
  });
}

function initProviderAndApiKeySettings() {
  const topSelect = document.getElementById('activeProviderSelect');
  const settingsSelect = document.getElementById('defaultProviderSelect');
  const initialProvider = getActiveProvider();

  if (topSelect) {
    topSelect.value = initialProvider;
    topSelect.addEventListener('change', () => {
      setActiveProvider(topSelect.value);
    });
  }
  if (settingsSelect) {
    settingsSelect.value = initialProvider;
    settingsSelect.addEventListener('change', () => {
      setActiveProvider(settingsSelect.value);
    });
  }

  const bindKeyActions = (providerId, inputId, saveBtnId, deleteBtnId) => {
    const input = document.getElementById(inputId);
    const saveBtn = document.getElementById(saveBtnId);
    const deleteBtn = document.getElementById(deleteBtnId);
    const verifyCheck = document.getElementById('verifyApiKeyOnSave');

    // Serialize save/delete for this provider row as one group: disabling only
    // the clicked button let the other mutation race it and land last-wins
    // regardless of the user's final action.
    let keyActionInFlight = false;
    const setKeyActionGroupDisabled = (disabled) => {
      if (saveBtn) saveBtn.disabled = disabled;
      if (deleteBtn) deleteBtn.disabled = disabled;
      if (input) input.disabled = disabled;
    };

    saveBtn?.addEventListener('click', async () => {
      if (keyActionInFlight) return;
      const apiKey = input?.value?.trim() || '';
      if (!apiKey) {
        toast?.warning?.(t('key_input_required'));
        return;
      }
      keyActionInFlight = true;
      setKeyActionGroupDisabled(true);
      try {
        const verify = verifyCheck ? Boolean(verifyCheck.checked) : true;
        const res = await api('/api/settings/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: providerId, apiKey, verify }),
        });
        _providersMutationEpoch++;
        if (input) input.value = '';
        if (res?.provider) {
          _providersMeta[providerId] = {
            ..._providersMeta[providerId],
            ...res.provider,
          };
          renderKeyRowStatus(providerId, _providersMeta[providerId]);
          applyProviderCapabilitiesToUi(getActiveProvider());
          if (getActiveProvider() === providerId) {
            const chatBanner = document.getElementById('chatApiKeyBanner');
            chatBanner?.classList?.toggle('u-hidden', Boolean(_providersMeta[providerId]?.configured));
          }
        }
        const providerLabel = providerId === '1forall' ? '1forall.ai' : '1min.ai';
        if (res?.verification?.skipped) {
          toast?.info?.(t('key_saved_unverified', { provider: providerLabel }));
        } else if (res?.verification && res.verification.verified === false) {
          toast?.warning?.(t('key_saved_verification_warning', { provider: providerLabel }));
        } else {
          toast?.success?.(t('key_saved_success', { provider: providerLabel }));
        }
        window.dispatchEvent(
          new CustomEvent('models-refresh-requested', { detail: { provider: providerId } }),
        );
      } catch (err) {
        toast?.error?.(t('key_save_failed', { error: err.message }));
      } finally {
        keyActionInFlight = false;
        setKeyActionGroupDisabled(false);
        renderKeyRowStatus(providerId, _providersMeta[providerId]);
      }
    });

    deleteBtn?.addEventListener('click', async () => {
      if (keyActionInFlight) return;
      keyActionInFlight = true;
      setKeyActionGroupDisabled(true);
      try {
        const res = await api(`/api/settings/keys/${providerId}`, { method: 'DELETE' });
        _providersMutationEpoch++;
        if (res?.provider) {
          _providersMeta[providerId] = {
            ..._providersMeta[providerId],
            ...res.provider,
          };
          renderKeyRowStatus(providerId, _providersMeta[providerId]);
          applyProviderCapabilitiesToUi(getActiveProvider());
          if (getActiveProvider() === providerId) {
            const chatBanner = document.getElementById('chatApiKeyBanner');
            chatBanner?.classList?.toggle('u-hidden', Boolean(_providersMeta[providerId]?.configured));
          }
        }
        toast?.success?.(
          t('key_deleted_success', { provider: providerId === '1forall' ? '1forall.ai' : '1min.ai' }),
        );
        window.dispatchEvent(
          new CustomEvent('models-refresh-requested', { detail: { provider: providerId } }),
        );
      } catch (err) {
        toast?.error?.(t('key_delete_failed', { error: err.message }));
      } finally {
        keyActionInFlight = false;
        setKeyActionGroupDisabled(false);
        renderKeyRowStatus(providerId, _providersMeta[providerId]);
      }
    });
  };

  bindKeyActions('1min', 'oneMinApiKeyInput', 'saveOneMinKeyBtn', 'deleteOneMinKeyBtn');
  bindKeyActions('1forall', 'oneForAllApiKeyInput', 'saveOneForAllKeyBtn', 'deleteOneForAllKeyBtn');

  applyProviderCapabilitiesToUi(initialProvider);
  refreshProvidersStatus();

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('language-changed', () => {
      renderKeyRowStatus('1min', _providersMeta['1min']);
      renderKeyRowStatus('1forall', _providersMeta['1forall']);
      applyProviderCapabilitiesToUi(getActiveProvider());
    });
  }
}

let _settingsInitDone = false;

function initAndroidPlatformInfo() {
  if (typeof document === 'undefined' || !isAndroidNativeApp()) return;
  const hint = document.getElementById('sidebarApiKeyHint');
  if (hint) {
    hint.removeAttribute('data-i18n-html');
    hint.setAttribute('data-i18n', 'android_api_key_hint');
    hint.textContent = t('android_api_key_hint');
  }
  const info = getAndroidAppInfo();
  if (!info) return;
  const verEl = document.getElementById('androidAppVersionVal');
  const devEl = document.getElementById('androidAppDeviceVal');
  const bffEl = document.getElementById('androidAppBffVal');
  if (verEl) {
    verEl.textContent = info.versionName
      ? `v${info.versionName}${info.versionCode ? ` (${info.versionCode})` : ''}`
      : '-';
  }
  if (devEl) {
    devEl.textContent = info.deviceModel
      ? `${info.deviceModel} (API ${info.sdkInt || '-'})`
      : `API ${info.sdkInt || '-'}`;
  }
  if (bffEl) {
    bffEl.textContent = `127.0.0.1:${info.bffPort || 38517} (${info.nodeState || 'READY'})`;
  }
}

export function bootstrapSettings() {
  if (_settingsInitDone) return;
  _settingsInitDone = true;
  initCodeGeneratorSettings();
  initChatSettings();
  initPerformanceModeSettings();
  initClearLocalData();
  initProviderAndApiKeySettings();
  initAndroidPlatformInfo();
}
