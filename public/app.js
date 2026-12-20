/**
 * Main application logic for 1min.ai Monaco Client
 * Depends on: js/api.js, js/dom-style.js, js/model-picker.js, js/toast.js, js/utils.js
 */

import {
  loadModels,
  initModelPickers,
  getAllChatModels,
  getAllCodeModels,
  getAllImageModels,
  setCreditSavingMode,
  isModelPickerOpen,
  closeModelPicker,
} from './js/model-picker.js';
import { initAndroidIntegration, triggerHaptic } from './js/android-bridge.js';
import { api } from './js/api.js';
import { parseXMLTags } from './js/utils.js';
import { initTheme, toggleTheme as toggleThemeFn } from './js/theme.js';
import { applyProviderCapabilitiesToUi, bootstrapSettings, getActiveProvider } from './js/settings.js';
import { createChatManager, createChatState } from './js/chat.js';
import { createImageManager, createImageState } from './js/image.js';
import { createEditorManager, createEditorState } from './js/editor.js';
import { createInlineChatManager } from './js/inline-chat.js';
import { createEditorTabManager } from './js/editor-tabs.js';
import { createDiffDialog } from './js/editor-diff.js';
import { createAgentRuntime } from './js/agent-core.js';
import { createExplorerManager } from './js/explorer.js';
import { initEditorToolbar } from './js/editor-toolbar.js';
import { t, initI18n, setLanguage } from './js/i18n.js';
import { toast } from './js/toast.js';
import { createAgentTimeline } from './js/agent-timeline.js';

// Helper to get element by ID
const $ = (id) => document.getElementById(id);
const IS_ANDROID = document.documentElement.dataset.platform === 'android';

// Initialize i18n first — but never let a stalled translation fetch gate the
// whole workbench: race a short budget, then let initI18n finish and apply
// translations in the background when it resolves.
let i18nBootTimerId = null;
await Promise.race([
  initI18n().catch(() => {}),
  new Promise((resolve) => {
    i18nBootTimerId = setTimeout(resolve, 1500);
  }),
]).finally(() => {
  if (i18nBootTimerId !== null) {
    clearTimeout(i18nBootTimerId);
    i18nBootTimerId = null;
  }
});

function getNavTitle(navBtn) {
  return navBtn?.querySelector?.('.nav-label-full')?.textContent?.trim() || navBtn?.textContent?.trim() || '';
}

const langSelector = $('langSelector');
if (langSelector) {
  langSelector.addEventListener('change', async () => {
    await setLanguage(langSelector.value);
    const activeNav = document.querySelector('.nav.active');
    if (activeNav && $('viewTitle')) {
      $('viewTitle').textContent = getNavTitle(activeNav);
    }
  });
}

// Initialize Model Pickers with fallback catalogs immediately, then hydrate from backend
initModelPickers();
const initialModelsPromise = loadModels().then(() => {
  applyCreditSavingMode();
});

// ============================================================
// ============================================================
// DOM Elements Cache
// ============================================================
const dom = {
  chatLog: $('chatLog'),
  chatPrompt: $('chatPrompt'),
  sendChatBtn: $('sendChat'),
  abortChatBtn: $('abortChat'),
  chatModel: $('chatModel'),
  chatModelLabel: $('chatModelLabel'),
  conversationId: $('conversationId'),
  conversationTitle: $('conversationTitle'),
  webSearch: $('webSearch'),
  chatNumOfSite: $('chatNumOfSite'),
  chatMaxWord: $('chatMaxWord'),
  withMemories: $('withMemories'),
  isMixed: $('isMixed'),
  brandVoiceId: $('brandVoiceId'),
  chatAttachments: $('chatAttachments'),
  attachmentPreviews: $('attachmentPreviews'),
  chatImageInput: $('chatImageInput'),
  attachImageBtn: $('attachImageBtn'),

  imagePrompt: $('imagePrompt'),
  imageModel: $('imageModel'),
  imageModelLabel: $('imageModelLabel'),
  imageGallery: $('imageGallery'),
  assetResult: $('assetResult'),
  editorImageUrl: $('editorImageUrl'),
  editorImagePreview: $('editorImagePreview'),
  clearImageBtn: $('clearImageBtn'),
  generateImage: $('generateImage'),
  uploadAsset: $('uploadAsset'),

  explorerPath: $('explorerPath'),
  fileTree: $('fileTree'),
  currentFileName: $('currentFileName'),
  saveFileBtn: $('saveFileBtn'),
  editorTabsBar: $('editorTabsBar'),
  rootSelector: $('rootSelector'),

  agentInstruction: $('agentInstruction'),
  agentStatus: $('agentStatus'),
  agentActivityLog: $('agentActivityLog'),
  startAgentBtn: $('startAgentBtn'),
  stopAgentBtn: $('stopAgentBtn'),
  resetAgentBtn: $('resetAgentBtn'),
  agentFeedbackInput: $('agentFeedbackInput'),
  sendAgentFeedbackBtn: $('sendAgentFeedbackBtn'),
  codeModel: $('codeModel'),
  codeWebSearch: $('codeWebSearch'),
  codeNumOfSite: $('codeNumOfSite'),
  codeMaxWord: $('codeMaxWord'),
};

// ============================================================
// Application State
// ============================================================
const state = {
  chat: null,
  image: null,
  editor: null,
  agent: {
    active: false,
    sessionId: null,
    history: [],
    pendingFeedback: [],
    chatId: null,
    resolver: null,
  },
  theme: {
    current: 'dark',
  },
  creditSaving: false,
};

// Theme toggle handler
function toggleTheme() {
  toggleThemeFn();
  editorManager.updateTheme();
  diffDialog.syncTheme();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('theme-changed', () => {
    editorManager.updateTheme();
    diffDialog.syncTheme();
  });
}

// Initialize theme and settings on DOM ready
if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      initTheme();
      $('themeToggle')?.addEventListener('click', toggleTheme);
      $('mobileThemeToggle')?.addEventListener('click', toggleTheme);
      $('topbarThemeToggle')?.addEventListener('click', toggleTheme);
      bootstrapSettings();
    },
    { once: true },
  );
} else {
  initTheme();
  $('themeToggle')?.addEventListener('click', toggleTheme);
  $('mobileThemeToggle')?.addEventListener('click', toggleTheme);
  $('topbarThemeToggle')?.addEventListener('click', toggleTheme);
  bootstrapSettings();
}

// navigation
const navBtns = document.querySelectorAll('.nav');
const views = document.querySelectorAll('.view');

const ALLOWED_VIEWS = new Set(['chat', 'image', 'coding', 'settings']);

const COMPACT_DRAWER_BREAKPOINT_PX = 1200;
const COMPACT_DRAWER_MEDIA_QUERY = `(max-width: ${COMPACT_DRAWER_BREAKPOINT_PX}px)`;

function isCompactDrawerViewport() {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(COMPACT_DRAWER_MEDIA_QUERY).matches;
  }
  return window.innerWidth <= COMPACT_DRAWER_BREAKPOINT_PX;
}

function syncChatDrawerInert() {
  const sideCard = $('chatSideCard');
  if (!sideCard) return;
  if (!isCompactDrawerViewport() || sideCard.classList.contains('is-open')) {
    sideCard.inert = false;
  } else {
    sideCard.inert = true;
  }
}

function closeChatDrawer() {
  const sideCard = $('chatSideCard');
  sideCard?.classList.remove('is-open');
  syncChatDrawerInert();
  $('chatDrawerBackdrop')?.classList.add('u-hidden');
  $('chatDrawerOpenBtn')?.setAttribute('aria-expanded', 'false');
}

function openChatDrawer() {
  const sideCard = $('chatSideCard');
  sideCard?.classList.add('is-open');
  syncChatDrawerInert();
  $('chatDrawerBackdrop')?.classList.remove('u-hidden');
  $('chatDrawerOpenBtn')?.setAttribute('aria-expanded', 'true');
}

syncChatDrawerInert();

if (typeof window !== 'undefined') {
  if (typeof window.matchMedia === 'function') {
    const drawerMq = window.matchMedia(COMPACT_DRAWER_MEDIA_QUERY);
    drawerMq?.addEventListener?.('change', syncChatDrawerInert);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', syncChatDrawerInert);
  }
}

function switchView(viewName) {
  if (!ALLOWED_VIEWS.has(viewName)) return;
  if (viewName === 'coding' && IS_ANDROID) return;
  const targetView = $(viewName);
  const targetNav = document.querySelector(`.nav[data-view="${viewName}"]`);
  if (!targetView || !targetNav) return;
  closeChatDrawer();
  navBtns.forEach((x) => {
    x.classList.remove('active');
    x.removeAttribute('aria-current');
  });
  views.forEach((x) => x.classList.remove('active'));
  targetNav.classList.add('active');
  targetNav.setAttribute('aria-current', 'page');
  targetView.classList.add('active');
  if ($('viewTitle')) {
    $('viewTitle').textContent = getNavTitle(targetNav);
  }
  triggerHaptic('light');
  if (viewName === 'coding' && !IS_ANDROID) setTimeout(() => editorManager.layout(), 100);
}

for (const btn of navBtns) {
  btn.addEventListener('click', () => {
    switchView(btn.dataset.view);
  });
}

async function runHealthCheck(triggerBtn) {
  const btn = triggerBtn || $('healthBtn');
  const originalText = btn ? btn.textContent : '';
  if (btn) {
    btn.textContent = 'Checking...';
    btn.disabled = true;
  }
  try {
    const data = await api('/api/health');
    const activeProvider = getActiveProvider();
    const providerModels = data.providers?.[activeProvider]?.models || data.models;
    const details = [
      `Status: ${data.ok ? 'OK 🟢' : 'Error 🔴'}`,
      `Version: ${data.version || 'N/A'}`,
      `Uptime: ${data.uptime !== undefined && data.uptime !== null && Number.isFinite(Number(data.uptime)) ? Math.round(Number(data.uptime)) + 's' : 'N/A'}`,
      `Models (${activeProvider}): ${providerModels?.ok ? 'Synced 🟢' : 'Error 🔴'}`,
    ].join('\n');
    toast.success(`${t('health_status_title')}:\n${details}`, { duration: 8000 });
  } catch (e) {
    toast.error(t('health_check_failed_detail', { error: e.message }));
  } finally {
    if (btn) {
      // Restore through the i18n key when the button is translated: a language
      // switch during the request re-translates the label, and writing the
      // captured pre-switch text back would leave it permanently stale.
      const i18nKey = btn.getAttribute?.('data-i18n');
      btn.textContent = i18nKey ? t(i18nKey) : originalText;
      btn.disabled = false;
    }
  }
}

$('healthBtn').onclick = () => runHealthCheck($('healthBtn'));
$('settingsHealthBtn')?.addEventListener('click', () => runHealthCheck($('settingsHealthBtn')));
$('androidDiagnosticsHealthBtn')?.addEventListener('click', () =>
  runHealthCheck($('androidDiagnosticsHealthBtn')),
);

// Initialize managers
const chatState = createChatState();
const imageState = createImageState();
const editorState = createEditorState();

// Restore conversation form fields (withMemories, isMixed, brandVoiceId, etc.)
// BEFORE initSessionHistory() so an active restored session overrides conversationId/title
// instead of being clobbered by stale monaco_client_conversation state.
function initConversationPersistence() {
  const CONV_STORAGE_KEY = 'monaco_client_conversation';

  const convFields = [
    { id: 'conversationId', type: 'value' },
    { id: 'conversationTitle', type: 'value' },
    { id: 'withMemories', type: 'checkbox' },
    { id: 'isMixed', type: 'checkbox' },
    { id: 'brandVoiceId', type: 'value' },
  ];

  // Restore saved state
  try {
    const saved = localStorage.getItem(CONV_STORAGE_KEY);
    if (saved) {
      const data = JSON.parse(saved);
      for (const { id, type } of convFields) {
        const el = document.getElementById(id);
        if (!el || data[id] === undefined) continue;
        // Only accept the types writeNow produces; a corrupted object value
        // would otherwise land in the input as "[object Object]".
        if (type === 'checkbox') el.checked = data[id] === true;
        else if (typeof data[id] === 'string') el.value = data[id];
      }
    }
  } catch {
    // Corrupted or missing data — ignore
  }

  let saveTimer = null;
  const writeNow = () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const data = {};
    for (const { id, type } of convFields) {
      const el = document.getElementById(id);
      if (!el) continue;
      data[id] = type === 'checkbox' ? el.checked : el.value;
    }
    try {
      localStorage.setItem(CONV_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Storage full — silently ignore
    }
  };

  const save = (immediateOrOpts = false) => {
    const immediate = immediateOrOpts === true || Boolean(immediateOrOpts && immediateOrOpts.immediate);
    if (immediate) {
      writeNow();
      return;
    }
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(writeNow, 300);
  };

  for (const { id, type } of convFields) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener(type === 'checkbox' ? 'change' : 'input', () => save(type === 'checkbox'));
  }

  const flushPending = () => {
    if (saveTimer !== null) writeNow();
  };
  window.addEventListener?.('pagehide', flushPending);
  window.addEventListener?.('beforeunload', flushPending);

  window.__saveConvState = save;
}

const chatManager = createChatManager(dom, { chat: chatState });
chatManager.initCharCounter();
initConversationPersistence();
chatManager.initSessionHistory();
const imageManager = createImageManager(dom);
const editorManager = createEditorManager(editorState);

// Create tab and inline-chat managers
const tabManager = createEditorTabManager(editorState, editorManager, dom, { setStatus });
const inlineChatManager = createInlineChatManager(editorState, editorManager, dom);
const explorerManager = createExplorerManager(
  dom,
  (filePath) => {
    tabManager.openFile(filePath);
    if (!IS_ANDROID && window.innerWidth <= 768) {
      setMobileIdePane('editor');
    }
  },
  {
    onDeletePath: (deletedPath) => tabManager.handlePathDeleted(deletedPath),
    onRenamePath: (oldPath, newPath) => tabManager.handlePathRenamed(oldPath, newPath),
    confirmRenameOverwrite: (oldPath, newPath) => tabManager.confirmRenameOverwrite(oldPath, newPath),
  },
);

window.addEventListener('beforeunload', (e) => {
  if (editorManager.isAnyDirty && editorManager.isAnyDirty()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Listen to editor.js keyboard shortcut CustomEvents to avoid global scope pollution.
document.addEventListener('editor-save', () => {
  tabManager.saveFile();
});
document.addEventListener('editor-toggle-inline-chat', () => {
  inlineChatManager.toggleInlineChat();
});

// Merge state for compatibility
state.chat = chatState;
state.image = imageState;
state.editor = editorState;

function translateUiKey(key, params = {}) {
  return t(key, params);
}

const getMonacoThemeName = () => {
  if (typeof editorManager?.getTheme === 'function') {
    return editorManager.getTheme();
  }
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'vs' : 'vs-dark';
};

const diffDialog = createDiffDialog({
  t: translateUiKey,
  getThemeName: getMonacoThemeName,
});

const agentTimeline = createAgentTimeline(dom);

const agentRuntime = createAgentRuntime({
  dom,
  state,
  api,
  t: translateUiKey,
  parseXMLTags,
  setAgentStatus,
  addAgentTimelineStep: agentTimeline.addStep,
  addAgentApprovalStep: agentTimeline.addApprovalStep,
});

// Use chat manager for sending and aborting
$('abortChat').onclick = () => chatManager.abortChat();
dom.sendChatBtn.onclick = () => chatManager.sendChat(setStatus);

// Ctrl+Enter to send chat, Escape to abort
dom.chatPrompt.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    chatManager.sendChat(setStatus);
  } else if (e.key === 'Escape' && state.chat.abortController) {
    e.preventDefault();
    chatManager.abortChat();
  }
});

// Attach image button
if (dom.attachImageBtn) {
  dom.attachImageBtn.onclick = () => dom.chatImageInput.click();
}

const MAX_CHAT_ATTACHMENTS = 10;
// Mirrors the server asset-upload ceiling (MAX_FILE_SIZE default 25MB):
// larger files would only fail at upload time after preview cost was paid.
const MAX_CHAT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function appendFilesToChatAttachments(files) {
  if (!Array.isArray(files) || files.length === 0) return 0;
  const seen = new Set(
    state.chat.attachments.map((a) => `${a.file?.name}|${a.file?.size}|${a.file?.lastModified}`),
  );
  let limitSkipped = 0;
  let added = 0;
  for (const file of files) {
    const dedupeKey = `${file.name}|${file.size}|${file.lastModified}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    if (state.chat.attachments.length >= MAX_CHAT_ATTACHMENTS) {
      limitSkipped++;
      continue;
    }
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      toast.warning(t('chat_attachment_too_large', { file: file.name }));
      continue;
    }
    seen.add(dedupeKey);
    const isImage = file.type?.startsWith?.('image/');
    const previewUrl = isImage ? URL.createObjectURL(file) : null;
    state.chat.attachments.push({
      file,
      previewUrl,
      assetKey: null,
      assetUrl: null,
      uploading: false,
      type: isImage ? 'image' : 'file',
    });
    added++;
  }
  if (limitSkipped > 0) {
    toast.warning(t('chat_attachments_limit', { max: MAX_CHAT_ATTACHMENTS, count: limitSkipped }));
  }
  chatManager.updateAttachmentPreview();
  return added;
}

// File input change
if (dom.chatImageInput) {
  dom.chatImageInput.onchange = async (e) => {
    const files = Array.from(e.target.files);
    if (files.length === 0) return;
    appendFilesToChatAttachments(files);
    e.target.value = '';
  };
}

// Mobile Chat & Studio & IDE UX controls
function syncQuickWebSearchBtn() {
  const quickBtn = $('quickWebSearchBtn');
  const ws = $('webSearch');
  if (!quickBtn || !ws) return;
  quickBtn.classList.toggle('is-active', Boolean(ws.checked));
  quickBtn.setAttribute('aria-pressed', String(Boolean(ws.checked)));
  quickBtn.disabled = Boolean(ws.disabled);
}

$('quickWebSearchBtn')?.addEventListener('click', () => {
  const ws = $('webSearch');
  if (!ws || ws.disabled) return;
  ws.checked = !ws.checked;
  ws.dispatchEvent(new Event('change'));
  syncQuickWebSearchBtn();
  triggerHaptic('light');
});

$('webSearch')?.addEventListener('change', syncQuickWebSearchBtn);
window.addEventListener('provider-changed', () => setTimeout(syncQuickWebSearchBtn, 0));
syncQuickWebSearchBtn();

$('newChatBtn')?.addEventListener('click', () => {
  chatManager.startNewChat();
  dom.chatPrompt?.focus();
});

$('newChatSideBtn')?.addEventListener('click', () => {
  chatManager.startNewChat();
  closeChatDrawer();
  dom.chatPrompt?.focus();
});

$('chatDrawerOpenBtn')?.addEventListener('click', openChatDrawer);
$('chatDrawerCloseBtn')?.addEventListener('click', closeChatDrawer);
$('chatDrawerBackdrop')?.addEventListener('click', closeChatDrawer);
window.addEventListener('chat-session-selected', () => {
  closeChatDrawer();
});

$('chatGoToSettingsBtn')?.addEventListener('click', () => {
  switchView('settings');
});

document.querySelectorAll('.chat-starter-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (!dom.chatPrompt) return;
    const text = chip.textContent?.trim() || '';
    dom.chatPrompt.value = text;
    dom.chatPrompt.dispatchEvent(new Event('input'));
    dom.chatPrompt.focus();
  });
});

document.querySelectorAll('#studioMobilePaneTabs [data-studio-pane]').forEach((tab) => {
  tab.addEventListener('click', () => {
    imageManager.setStudioMobilePane(tab.dataset.studioPane);
  });
});

function setMobileIdePane(pane) {
  const codingSection = $('coding');
  if (!codingSection) return;
  const normalized = pane === 'files' || pane === 'agent' ? pane : 'editor';
  codingSection.dataset.mobileIdePane = normalized;
  document.querySelectorAll('#mobileIdeTabs [data-ide-pane]').forEach((tab) => {
    const active = tab.dataset.idePane === normalized;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  if (normalized === 'editor' && !IS_ANDROID) {
    setTimeout(() => editorManager.layout(), 80);
  }
}

document.querySelectorAll('#mobileIdeTabs [data-ide-pane]').forEach((tab) => {
  tab.addEventListener('click', () => {
    setMobileIdePane(tab.dataset.idePane);
  });
});

initAndroidIntegration({
  onAction: (action) => {
    if (!action) return;
    if (action.newChat) {
      chatManager.startNewChat();
    }
    if (action.view) {
      switchView(action.view);
    } else if (action.shareText || (action.files && action.files.length > 0)) {
      switchView('chat');
    }
    if (action.shareText && dom.chatPrompt) {
      const prefix = action.shareSubject ? `${action.shareSubject}\n` : '';
      const existing = dom.chatPrompt.value.trim();
      const incoming = `${prefix}${action.shareText}`.trim();
      dom.chatPrompt.value = existing ? `${existing}\n\n${incoming}` : incoming;
      dom.chatPrompt.dispatchEvent(new Event('input'));
      toast.info(t('android_shared_received'));
    }
    if (action.files && action.files.length > 0) {
      const attachedCount = appendFilesToChatAttachments(action.files);
      if (attachedCount > 0) {
        toast.info(t('android_shared_files_attached', { count: attachedCount }));
      }
    }
  },
  onBackRequest: () => {
    const lightbox = $('mediaLightboxModal');
    if (lightbox && !lightbox.classList.contains('u-hidden')) {
      imageManager.closeMediaLightbox();
      return true;
    }
    if (isModelPickerOpen()) {
      closeModelPicker();
      return true;
    }
    if ($('chatSideCard')?.classList.contains('is-open')) {
      closeChatDrawer();
      return true;
    }
    const folderModal = $('folderPickerModal');
    if (folderModal && !folderModal.classList.contains('u-hidden')) {
      closeFolderPicker();
      return true;
    }
    const diffModal = $('diffModal');
    if (diffModal && !diffModal.classList.contains('u-hidden')) {
      $('diffCancel')?.click();
      return true;
    }
    const activeView = document.querySelector('.view.active')?.id;
    if (activeView && activeView !== 'chat') {
      switchView('chat');
      return true;
    }
    return false;
  },
});

// Check health on startup
async function checkHealth() {
  try {
    const data = await api('/api/health');
    const activeProvider = getActiveProvider();
    const modelsStatus = data?.providers?.[activeProvider]?.models || data?.models;
    if (!data?.ok) {
      toast.error(t('health_check_failed', { error: '' }), {
        duration: 10000,
      });
      setStatus(t('health_check_failed', { error: '' }), 'err');
    } else if (modelsStatus && !modelsStatus.ok) {
      console.warn('Model sync failure:', modelsStatus.error);
      toast.warning(t('model_sync_failed', { error: modelsStatus.error }), {
        duration: 8000,
      });
    }
  } catch (e) {
    console.error('Health check failed:', e);
  }
}
checkHealth();

let _createConversationSeq = 0;

$('createConversation').onclick = async () => {
  const btn = $('createConversation');
  if (btn?.disabled) return;
  const reqSeq = ++_createConversationSeq;
  const requestProvider = getActiveProvider();
  const originSessionId = state.chat.currentSessionId;
  const title = dom.conversationTitle?.value?.trim() || 'New AI Conversation';
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: requestProvider,
        title,
        model: dom.chatModel.value,
      }),
    });
    if (
      reqSeq !== _createConversationSeq ||
      getActiveProvider() !== requestProvider ||
      state.chat.currentSessionId !== originSessionId
    ) {
      return;
    }
    const id = String(
      data?.conversation?.uuid || data?.uuid || data?.aiRecord?.conversationId || data?.conversationId || '',
    ).trim();
    if (!id) {
      throw new Error(t('conversation_create_missing_id', 'Server returned an empty conversation ID'));
    }
    dom.conversationId.value = id;
    // Persist the id on the session too: the composer field alone is lost when
    // this session is reloaded (loadSession restores the session's own copy).
    chatManager.setActiveSessionConversationId(id);
    window.__saveConvState?.(true);
    toast.success(t('conversation_created'), { duration: 5000 });
  } catch (e) {
    if (reqSeq !== _createConversationSeq || getActiveProvider() !== requestProvider) return;
    toast.error(t('conversation_create_failed', { error: e.message }));
  } finally {
    if (btn && reqSeq === _createConversationSeq) btn.disabled = false;
  }
};

// Image operations delegated to imageManager

dom.generateImage.onclick = () => imageManager.generateImage();

// Render the model-specific parameter controls for the initial model after model selection syncs.
if (typeof imageManager.refreshCapabilities === 'function') {
  initialModelsPromise.then(() => imageManager.refreshCapabilities());
}

let _assetUploadInFlight = false;
let _assetUploadAppEpoch = 0;
let _assetUploadBtnOriginalText = null;
window.addEventListener?.('provider-changed', () => {
  ++_assetUploadAppEpoch;
  _assetUploadInFlight = false;
  if (dom.uploadAsset) {
    dom.uploadAsset.disabled = false;
    const i18nKey = dom.uploadAsset.getAttribute?.('data-i18n');
    if (i18nKey) {
      dom.uploadAsset.textContent = t(i18nKey);
    } else if (_assetUploadBtnOriginalText !== null) {
      dom.uploadAsset.textContent = _assetUploadBtnOriginalText;
    }
  }
});
async function handleAssetUpload(file) {
  if (!file) {
    toast.warning(t('select_image_file'));
    return;
  }
  if (_assetUploadInFlight) return;
  _assetUploadInFlight = true;
  const uploadEpoch = _assetUploadAppEpoch;
  const btn = dom.uploadAsset;
  const originalText = btn?.textContent;
  _assetUploadBtnOriginalText = originalText ?? null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('uploading');
  }
  try {
    await imageManager.performAssetUpload(file, setStatus);
  } finally {
    if (uploadEpoch === _assetUploadAppEpoch) {
      _assetUploadInFlight = false;
      _assetUploadBtnOriginalText = null;
      if (btn) {
        btn.disabled = false;
        const i18nKey = btn.getAttribute?.('data-i18n');
        btn.textContent = i18nKey ? t(i18nKey) : originalText;
      }
    }
  }
}

dom.uploadAsset.onclick = () => handleAssetUpload($('assetInput').files[0]);

$('assetInput').onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) {
    handleAssetUpload(file);
  }
};

let _editorImageUrlDebounceTimer = null;
dom.editorImageUrl.oninput = () => {
  if (_editorImageUrlDebounceTimer !== null) {
    clearTimeout(_editorImageUrlDebounceTimer);
    _editorImageUrlDebounceTimer = null;
  }
  if (!dom.editorImageUrl.value.trim()) {
    imageManager.updateEditorImagePreview('');
    return;
  }
  _editorImageUrlDebounceTimer = setTimeout(() => {
    _editorImageUrlDebounceTimer = null;
    imageManager.updateEditorImagePreview();
  }, 250);
};

dom.clearImageBtn.onclick = () => imageManager.clearImage();

// Editor tab management (delegated to tabManager)
const openFile = (filePath, options) => tabManager.openFile(filePath, options);
const saveFile = () => tabManager.saveFile();

// Initialize Monaco Editor (skipped in Android mode where public/vs is omitted)
if (!IS_ANDROID && typeof require === 'function') {
  require.config({ paths: { vs: '/vs' } });
  require(['vs/editor/editor.main'], () => {
    editorManager.init();
    // Initialize editor toolbar after Monaco is ready
    initEditorToolbar(editorManager, editorState);
  }, (err) => {
    // #22: Monaco AMD loader failure — show user-visible error
    const msg = err?.message || err || 'Failed to load Monaco Editor from local assets or server';
    toast.error(t('monaco_load_failed', { error: msg }));
    console.error('Monaco AMD load error:', err);

    const container = document.getElementById('editor');
    if (container) {
      container.textContent = '';

      const errorView = document.createElement('div');
      errorView.className = 'editor-load-error';

      const title = document.createElement('h3');
      title.className = 'editor-load-error__title';
      title.textContent = 'エディタの読み込みに失敗しました / Editor Load Failed';

      const message = document.createElement('p');
      message.className = 'editor-load-error__message';
      message.textContent = String(msg);

      const checklist = document.createElement('div');
      checklist.className = 'editor-load-error__checklist';

      const checklistTitle = document.createElement('strong');
      checklistTitle.className = 'editor-load-error__checklist-title';
      checklistTitle.textContent = '🔧 推奨されるチェックリスト / Troubleshooting Checklist:';

      const checklistItems = document.createElement('ul');
      checklistItems.className = 'editor-load-error__list';

      const checklistTexts = [
        'ローカルの BFF サーバーが正常に起動しているか（npm start 等）',
        'ブラウザのネットワーク接続およびセキュリティ設定（Adblockやプロキシなど）に問題がないか',
        'public/vs ディレクトリが存在し、Monaco Editorアセットが正しく配置されているか',
      ];
      for (const text of checklistTexts) {
        const item = document.createElement('li');
        item.textContent = text;
        checklistItems.appendChild(item);
      }

      checklist.appendChild(checklistTitle);
      checklist.appendChild(checklistItems);

      const reloadButton = document.createElement('button');
      reloadButton.type = 'button';
      reloadButton.className = 'editor-load-error__reload';
      reloadButton.textContent = '再読み込み / Reload';
      reloadButton.addEventListener('click', () => window.location.reload());

      errorView.appendChild(title);
      errorView.appendChild(message);
      errorView.appendChild(checklist);
      errorView.appendChild(reloadButton);
      container.appendChild(errorView);
    }
  });
}

// toggleInlineChat and closeInlineChat are set on window above via inlineChatManager

function loadWorkspace(dirPath = null) {
  return explorerManager.loadWorkspace(dirPath);
}

// openFile and saveFile are delegated to tabManager (see editor tab aliases above)

$('explorerRefresh').onclick = () => {
  const pathVal = dom.explorerPath.value.trim();
  loadWorkspace(pathVal || null);
};

dom.explorerPath.onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    const pathVal = dom.explorerPath.value.trim();
    loadWorkspace(pathVal || null);
  }
};

dom.saveFileBtn.onclick = () => {
  saveFile();
};

// ============================================================
// AI Coding Agent Orchestration
// ============================================================
const AGENT_STATUS_I18N_KEYS = [
  'agent_status_idle',
  'agent_stopped',
  'agent_status_initializing',
  'agent_status_thinking',
  'agent_status_executing',
  'agent_status_awaiting',
  'agent_status_limit_reached',
  'status_done',
  'status_error',
];

const AGENT_STATUS_DEFAULT_KEYS = {
  idle: 'agent_status_idle',
  thinking: 'agent_status_thinking',
  executing: 'agent_status_executing',
  awaiting_approval: 'agent_status_awaiting',
  completed: 'status_done',
  error: 'status_error',
};

function setAgentStatus(statusText, statusClass) {
  const badge = dom.agentStatus;
  if (!badge) return;
  const matchedKey =
    AGENT_STATUS_I18N_KEYS.find((key) => t(key) === statusText) ||
    (Object.hasOwn(AGENT_STATUS_DEFAULT_KEYS, statusClass) ? AGENT_STATUS_DEFAULT_KEYS[statusClass] : null);
  if (matchedKey) {
    badge.setAttribute?.('data-i18n', matchedKey);
  } else {
    badge.removeAttribute?.('data-i18n');
  }
  badge.textContent = statusText;
  badge.className = `agent-status-badge ${statusClass}`;
}

const STATUS_I18N_KEYS = ['status_ready', 'status_communicating', 'status_done', 'status_error'];

function setStatus(text, cls) {
  const el = $('status');
  if (!el) return;
  const matchedKey = STATUS_I18N_KEYS.find((key) => t(key) === text);
  if (matchedKey) {
    el.setAttribute?.('data-i18n', matchedKey);
  } else {
    el.removeAttribute?.('data-i18n');
  }
  el.textContent = text;
  el.className = cls ? `status ${cls}` : 'status';
}

// Pure helper functions (escapeHtml, renderMarkdownSafely, formatMarkdownLike,
// stripMarkdownCodeBlock, unescapeXmlText, parseXMLTags) and SVG_NS
// are imported from js/utils.js.

// Agent timeline rendering is delegated to the agentTimeline module.
// The agentTimeline instance is created above (after dom is available).

let _agentUiRunId = 0;

dom.startAgentBtn.onclick = async () => {
  if (state.agent.active) return;
  const instruction = dom.agentInstruction.value.trim();
  if (!instruction) {
    toast.warning(t('agent_instruction_required'));
    return;
  }

  const uiRunId = ++_agentUiRunId;

  // Clear input so user can type feedback immediately
  dom.agentInstruction.value = '';
  dom.agentInstruction.placeholder = t('agent_instruction_placeholder');
  dom.agentInstruction.style.height = '';
  dom.agentInstruction.dispatchEvent(new Event('input'));

  state.agent.active = true;
  dom.startAgentBtn.classList.add('is-hidden');
  dom.sendAgentFeedbackBtn.classList.add('is-shown');
  dom.stopAgentBtn.classList.add('is-shown');
  dom.resetAgentBtn.classList.add('is-hidden');

  try {
    await agentRuntime.runAgentLoop(instruction);
  } catch (err) {
    if (uiRunId === _agentUiRunId && !(err?.name === 'AbortError' && !state.agent.active)) {
      console.error('Agent loop crashed:', err);
      setAgentStatus(t('status_error'), 'error');
      agentTimeline.addStep('error', t('agent_crash_title'), t('agent_crash_desc', { error: err.message }));
    }
  } finally {
    if (uiRunId === _agentUiRunId) {
      state.agent.active = false;
      dom.startAgentBtn.classList.remove('is-hidden');
      dom.sendAgentFeedbackBtn.classList.remove('is-shown');
      dom.stopAgentBtn.classList.remove('is-shown');
      dom.resetAgentBtn.classList.remove('is-hidden');
      dom.agentInstruction.placeholder = t('agent_instruction_placeholder');
    }
  }
};

dom.stopAgentBtn.onclick = () => {
  if (!state.agent.active) return;
  state.agent.active = false;
  if (state.agent.abortController) {
    state.agent.abortController.abort();
    state.agent.abortController = null;
  }
  if (state.agent.resolver) {
    state.agent.resolver({ abort: true });
  }
  // M-2: pending approvals become orphans once we stop the agent — clean them up.
  document.querySelectorAll('.agent-step.approval').forEach((el) => el.__finalizeApproval?.());
  setAgentStatus(t('agent_stopped'), 'idle');
  agentTimeline.addStep('thought', t('agent_stopped'), t('agent_stopped_by_user'));
};

dom.resetAgentBtn.onclick = async () => {
  const accepted = await toast.confirm(t('agent_reset_confirm'), {
    type: 'warning',
  });
  if (accepted) {
    ++_agentUiRunId;
    agentRuntime.invalidateActiveRun?.();
    const previousSessionId = state.agent.sessionId;
    state.agent.active = false;
    if (state.agent.abortController) {
      state.agent.abortController.abort();
      state.agent.abortController = null;
    }
    if (state.agent.resolver) {
      state.agent.resolver({ abort: true });
    }
    // M-2: Clean up any pending approval cards so they don't outlive the
    // session (they would otherwise become "orphan" cards that fail if the
    // user clicks approve after reset).
    document.querySelectorAll('.agent-step.approval').forEach((el) => {
      el.__finalizeApproval?.();
      el.__cancelApprovalTimers?.();
    });
    state.agent.sessionId = null;
    state.agent.sessionWorkspaceRoot = undefined;
    state.agent.history = [];
    state.agent.pendingFeedback = [];
    if (previousSessionId) {
      api(`/api/agent/sessions/${encodeURIComponent(previousSessionId)}`, { method: 'DELETE' }).catch(
        () => {},
      );
    }
    const log = dom.agentActivityLog;
    if (log) {
      log.textContent = '';
      const placeholder = document.createElement('div');
      placeholder.className = 'timeline-placeholder timeline-placeholder-inline';
      placeholder.textContent = t('agent_placeholder');
      log.appendChild(placeholder);
    }
    setAgentStatus(t('agent_status_idle'), 'idle');
    dom.agentInstruction.placeholder = t('agent_instruction_placeholder');
    dom.startAgentBtn.classList.remove('is-hidden');
    dom.sendAgentFeedbackBtn.classList.remove('is-shown');
    dom.stopAgentBtn.classList.remove('is-shown');
    dom.resetAgentBtn.classList.remove('is-hidden');
    toast.success(t('agent_reset_success'));
  }
};

dom.sendAgentFeedbackBtn.onclick = () => {
  const feedback = dom.agentInstruction.value.trim();
  if (!feedback) return;
  dom.agentInstruction.value = '';
  dom.agentInstruction.style.height = '';
  dom.agentInstruction.dispatchEvent(new Event('input'));

  agentTimeline.addStep('user', t('agent_feedback_label'), feedback);

  if (state.agent.resolver) {
    state.agent.resolver({ approved: false, reason: `ユーザー指示: ${feedback}` });
    agentRuntime.cleanupPendingApprovals();
  } else {
    if (!Array.isArray(state.agent.pendingFeedback)) {
      state.agent.pendingFeedback = [];
    }
    state.agent.pendingFeedback.push(feedback);
  }
};

dom.agentInstruction.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (state.agent.active) {
      dom.sendAgentFeedbackBtn.click();
    } else {
      dom.startAgentBtn.click();
    }
  } else if (e.key === 'Escape' && state.agent.active) {
    e.preventDefault();
    dom.stopAgentBtn.click();
  }
});

async function initWorkspace() {
  const rootSelector = $('rootSelector');
  const openFolderBtn = $('openFolderBtn');

  const bindBrowseControls = (fallbackRoot = '') => {
    if (rootSelector) {
      rootSelector.onchange = async () => {
        if (rootSelector.value === '__browse__') {
          const prevRoot = rootSelector.dataset.lastRoot || fallbackRoot;
          openFolderPicker(prevRoot);
          rootSelector.value = prevRoot;
          return;
        }

        rootSelector.dataset.lastRoot = rootSelector.value;
        $('explorerPath').value = rootSelector.value;
        await loadWorkspace(rootSelector.value);
      };
    }

    if (openFolderBtn) {
      openFolderBtn.onclick = () => {
        if (rootSelector && [...rootSelector.options].some((opt) => opt.value === '__browse__')) {
          rootSelector.value = '__browse__';
          rootSelector.onchange?.();
        } else {
          openFolderPicker($('explorerPath')?.value || fallbackRoot);
        }
      };
    }
  };

  // Bind browse/openFolder immediately so the picker still works even if /api/fs/config fails.
  bindBrowseControls('');

  try {
    const config = await api('/api/fs/config');

    // Populate root selector
    if (rootSelector) {
      rootSelector.textContent = '';

      // Add default root
      const defaultOpt = document.createElement('option');
      defaultOpt.value = config.root;
      defaultOpt.textContent = `📁 ${config.root}`;
      rootSelector.appendChild(defaultOpt);

      const normalizeRootOption = (p) => {
        const unified = String(p || '').replace(/\\/g, '/');
        const trimmed = unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
        return /^[a-z]:/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
      };
      const defaultRootNorm = normalizeRootOption(config.root);

      // Add allowed roots if different from default
      if (config.allowedRoots && config.allowedRoots.length > 1) {
        for (const root of config.allowedRoots) {
          if (normalizeRootOption(root) !== defaultRootNorm) {
            const opt = document.createElement('option');
            opt.value = root;
            opt.textContent = `📁 ${root}`;
            rootSelector.appendChild(opt);
          }
        }
      }

      // Add "Browse..." option
      const browseOpt = document.createElement('option');
      browseOpt.value = '__browse__';
      browseOpt.setAttribute('data-i18n', 'folder_browse_option');
      browseOpt.textContent = t('folder_browse_option');
      rootSelector.appendChild(browseOpt);

      const initialSelectedRoot = config.defaultRoot || config.root;
      const initialSelectedNorm = normalizeRootOption(initialSelectedRoot);
      const matchedOpt =
        initialSelectedRoot &&
        [...rootSelector.options].find((opt) => normalizeRootOption(opt.value) === initialSelectedNorm);
      if (matchedOpt) {
        rootSelector.value = matchedOpt.value;
      }
      rootSelector.dataset.lastRoot = rootSelector.value || config.root;
    }

    bindBrowseControls(config.root);

    const initialRoot = config.defaultRoot || config.root;
    if (rootSelector && initialRoot && !rootSelector.value) {
      const normalizedTarget = String(initialRoot).replace(/\\/g, '/');
      const targetKey = /^[a-z]:/i.test(normalizedTarget) ? normalizedTarget.toLowerCase() : normalizedTarget;
      const matched = [...rootSelector.options].find((opt) => {
        const val = String(opt.value || '').replace(/\\/g, '/');
        return (/^[a-z]:/i.test(val) ? val.toLowerCase() : val) === targetKey;
      });
      if (matched) rootSelector.value = matched.value;
    }

    loadWorkspace(initialRoot);
  } catch (e) {
    console.error('Failed to load initial config', e);
    loadWorkspace();
  }
}

let openFolderPicker = () => {};
let closeFolderPicker = () => {};

function initFolderPicker() {
  const modal = $('folderPickerModal');
  const pathInput = $('folderPickerPath');
  const currentPath = $('folderPickerCurrentPath');
  const drives = $('folderPickerDrives');
  const body = $('folderPickerBody');
  const upButton = $('folderPickerUp');
  const openButton = $('folderPickerOpen');
  const cancelButton = $('folderPickerCancel');
  const errorBox = $('folderPickerError');

  if (
    !modal ||
    !pathInput ||
    !currentPath ||
    !drives ||
    !body ||
    !upButton ||
    !openButton ||
    !cancelButton ||
    !errorBox
  ) {
    return;
  }

  let folderPickerCurrentPath = '';

  const hideError = () => {
    errorBox.classList.remove('is-shown');
    errorBox.textContent = '';
  };

  const setLoading = () => {
    body.textContent = '';
    const loadingDiv = document.createElement('div');
    loadingDiv.className = 'folder-picker-loading';
    loadingDiv.textContent = t('folder_loading');
    body.appendChild(loadingDiv);
  };

  const renderDrives = async () => {
    try {
      const data = await api('/api/fs/drives');
      drives.textContent = '';
      data.drives.forEach((drive) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'folder-picker-drive';
        button.textContent = drive.name;
        button.title = drive.path;
        button.onclick = () => {
          renderFolderPickerList(drive.path);
        };
        drives.appendChild(button);
      });
      updateDriveSelection();
    } catch {
      drives.textContent = '';
    }
  };

  const updateDriveSelection = () => {
    const buttons = [...drives.querySelectorAll('.folder-picker-drive')];
    const normalizePath = (p) => {
      const unified = String(p || '').replace(/\\/g, '/');
      const trimmed = unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
      return /^[a-z]:/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
    };
    const currentNorm = normalizePath(folderPickerCurrentPath);
    let bestBtn = null;
    let bestLen = -1;

    for (const button of buttons) {
      const driveNorm = normalizePath(button.title);
      if (!driveNorm) continue;
      const isMatch =
        currentNorm === driveNorm ||
        (driveNorm === '/' && currentNorm.startsWith('/')) ||
        (driveNorm.endsWith(':/') && currentNorm.startsWith(driveNorm)) ||
        currentNorm.startsWith(driveNorm + '/');
      if (isMatch && driveNorm.length > bestLen) {
        bestLen = driveNorm.length;
        bestBtn = button;
      }
    }

    for (const button of buttons) {
      button.classList.toggle('active', button === bestBtn);
    }
  };

  let folderPickerReqSeq = 0;
  let folderPickerFocusTimerId = null;

  const renderFolderPickerList = async (dir) => {
    const reqSeq = ++folderPickerReqSeq;
    folderPickerCurrentPath = dir;
    currentPath.textContent = dir;
    pathInput.value = dir;
    hideError();
    setLoading();
    updateDriveSelection();

    try {
      const data = await api(`/api/fs/list?dir=${encodeURIComponent(dir)}`);
      if (reqSeq !== folderPickerReqSeq) return;
      body.textContent = '';

      const directories = data.items.filter((item) => item.isDirectory);
      if (directories.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'folder-picker-empty';
        emptyDiv.textContent = t('folder_empty');
        body.appendChild(emptyDiv);
        return;
      }

      directories.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'folder-picker-item';
        row.tabIndex = 0;
        row.dataset.path = item.path;
        const iconSpan = document.createElement('span');
        iconSpan.className = 'folder-picker-item-icon';
        iconSpan.textContent = '\uD83D\uDCC1';
        row.appendChild(iconSpan);
        const nameSpan = document.createElement('span');
        nameSpan.className = 'folder-picker-item-name';
        nameSpan.textContent = item.name;
        row.appendChild(nameSpan);
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', item.name);
        row.onclick = () => {
          pathInput.value = item.path;
          body
            .querySelectorAll('.folder-picker-item.selected')
            .forEach((el) => el.classList.remove('selected'));
          row.classList.add('selected');
          row.focus();
        };
        row.ondblclick = () => renderFolderPickerList(item.path);
        row.onkeydown = (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            renderFolderPickerList(item.path);
          } else if (e.key === ' ') {
            e.preventDefault();
            row.click();
          }
        };
        body.appendChild(row);
      });
    } catch (err) {
      if (reqSeq !== folderPickerReqSeq) return;
      body.textContent = '';
      const error = document.createElement('div');
      error.className = 'folder-picker-error-text';
      error.textContent = t('folder_load_failed', { error: err?.message || t('unknown_error') });
      body.appendChild(error);
    }
  };

  openFolderPicker = (initialPath = '') => {
    const initial = initialPath || $('explorerPath').value || '';
    folderPickerCurrentPath = initial;
    hideError();
    modal.classList.remove('u-hidden');
    modal.classList.remove('is-hidden');
    renderDrives();
    renderFolderPickerList(initial);
    if (folderPickerFocusTimerId !== null) {
      clearTimeout(folderPickerFocusTimerId);
    }
    folderPickerFocusTimerId = setTimeout(() => {
      folderPickerFocusTimerId = null;
      pathInput.focus();
    }, 0);

    modal._previousFocus = document.activeElement;
    modal.addEventListener('keydown', trapFocus);
  };

  closeFolderPicker = () => {
    folderPickerReqSeq++;
    openButton.disabled = false;
    if (folderPickerFocusTimerId !== null) {
      clearTimeout(folderPickerFocusTimerId);
      folderPickerFocusTimerId = null;
    }
    modal.classList.add('u-hidden');
    modal.classList.add('is-hidden');
    hideError();
    modal.removeEventListener('keydown', trapFocus);
    if (
      modal._previousFocus &&
      modal._previousFocus.isConnected !== false &&
      typeof modal._previousFocus.focus === 'function'
    ) {
      modal._previousFocus.focus();
    }
  };

  function trapFocus(e) {
    if (e.key === 'Escape') {
      closeFolderPicker();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = modal.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  upButton.onclick = () => {
    const trimmed = (folderPickerCurrentPath || '').trim();
    if (!trimmed || trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
      return;
    }

    const normalized = trimmed.replace(/[\\/]+$/, '');
    const lastSlash = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
    if (lastSlash < 0) {
      return;
    }

    let parentPath;
    if (lastSlash === 0) {
      parentPath = '/';
    } else {
      parentPath = normalized.substring(0, lastSlash);
      if (/^[A-Za-z]:$/.test(parentPath)) {
        parentPath += '\\';
      }
    }
    if (parentPath && parentPath !== folderPickerCurrentPath) {
      renderFolderPickerList(parentPath);
    }
  };

  openButton.onclick = async () => {
    if (openButton.disabled) return;
    const path = pathInput.value.trim();
    if (!path) {
      errorBox.textContent = 'フォルダの絶対パスを入力してください。';
      errorBox.classList.add('is-shown');
      return;
    }

    const reqSeq = ++folderPickerReqSeq;
    openButton.disabled = true;
    try {
      const res = await api('/api/fs/workspace/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: path }),
      });
      if (reqSeq !== folderPickerReqSeq) return;

      const rootSelector = $('rootSelector');
      if (rootSelector) {
        let exists = false;
        for (let i = 0; i < rootSelector.options.length; i++) {
          if (rootSelector.options[i].value === res.dir) {
            exists = true;
            rootSelector.selectedIndex = i;
            break;
          }
        }

        if (!exists) {
          const newOpt = document.createElement('option');
          newOpt.value = res.dir;
          newOpt.textContent = `📁 ${res.dir}`;
          rootSelector.insertBefore(newOpt, rootSelector.lastElementChild);
          rootSelector.value = res.dir;
        }
        rootSelector.dataset.lastRoot = res.dir;
      }

      $('explorerPath').value = res.dir;
      await loadWorkspace(res.dir);
      if (reqSeq !== folderPickerReqSeq) return;
      closeFolderPicker();
    } catch (err) {
      if (reqSeq !== folderPickerReqSeq) return;
      errorBox.textContent = `フォルダ選択失敗: ${err.message}`;
      errorBox.classList.add('is-shown');
    } finally {
      if (reqSeq === folderPickerReqSeq) {
        openButton.disabled = false;
      }
    }
  };

  cancelButton.onclick = closeFolderPicker;

  pathInput.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      renderFolderPickerList(pathInput.value.trim());
    } else if (event.key === 'Escape') {
      closeFolderPicker();
    }
  };

  body.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      const selected = body.querySelector('.folder-picker-item.selected');
      if (selected) {
        renderFolderPickerList(selected.dataset.path);
      }
    } else if (event.key === 'Escape') {
      closeFolderPicker();
    }
  };

  modal.onclick = (event) => {
    if (event.target === modal) {
      closeFolderPicker();
    }
  };
}

function selectModelForPicker(inputId, modelObj) {
  const hiddenInput = document.getElementById(inputId);
  const previousValue = hiddenInput?.value;
  if (hiddenInput) hiddenInput.value = modelObj.id;
  const btn = document.querySelector(`button[data-target-input="${inputId}"]`);
  const labelSpan = btn?.querySelector('span:first-of-type');
  if (labelSpan) labelSpan.textContent = modelObj.label;
  if (inputId === 'imageModel' && previousValue !== modelObj.id) {
    window.dispatchEvent(
      new CustomEvent('model-selected', {
        detail: { type: 'image', id: modelObj.id, label: modelObj.label },
      }),
    );
  }
}

const STORAGE_KEY_CREDIT_SAVING = 'monaco_client_credit_saving';

function initCreditSavingMode() {
  const toggle = $('creditSavingToggle');
  const mobileToggle = $('mobileCreditSavingToggle');

  let saved = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY_CREDIT_SAVING);
  } catch {
    // Ignore storage access errors (sandboxed/disabled storage)
  }
  state.creditSaving = saved === 'true';

  if (toggle) toggle.checked = state.creditSaving;
  if (mobileToggle) mobileToggle.checked = state.creditSaving;

  const handleChange = (e) => {
    state.creditSaving = e.target.checked;
    try {
      localStorage.setItem(STORAGE_KEY_CREDIT_SAVING, String(state.creditSaving));
    } catch {
      // Ignore storage quota/security errors
    }
    if (toggle) toggle.checked = state.creditSaving;
    if (mobileToggle) mobileToggle.checked = state.creditSaving;
    applyCreditSavingMode();
    syncQuickWebSearchBtn();
  };

  if (toggle) toggle.onchange = handleChange;
  if (mobileToggle) mobileToggle.onchange = handleChange;

  window.addEventListener('provider-changed', () => applyCreditSavingMode());

  applyCreditSavingMode();
}

function applyCreditSavingMode() {
  // Keep the model picker's fast-only filter in sync with the toggle.
  setCreditSavingMode(state.creditSaving);

  const webSearch = $('webSearch');
  const codeWebSearch = $('codeWebSearch');
  const numOutputs = $('numOutputs');
  const editorN = $('editorN');
  const editorQuality = $('editorQuality');

  if (state.creditSaving) {
    if (webSearch) {
      webSearch.checked = false;
      webSearch.disabled = true;
      const chatSettings = $('chatWebSearchSettings');
      if (chatSettings) chatSettings.classList.remove('is-shown');
    }
    if (codeWebSearch) {
      codeWebSearch.checked = false;
      codeWebSearch.disabled = true;
    }

    if (numOutputs) {
      numOutputs.value = 1;
      numOutputs.disabled = true;
    }
    if (editorN) {
      editorN.value = 1;
      editorN.disabled = true;
    }
    if (editorQuality) {
      if (editorQuality.value === 'high') {
        editorQuality.value = 'medium';
      }
      for (let i = 0; i < editorQuality.options.length; i++) {
        if (editorQuality.options[i].value === 'high') {
          editorQuality.options[i].disabled = true;
        }
      }
    }

    const activeProvider = getActiveProvider();
    const chatModels = getAllChatModels();
    if (chatModels.length > 0) {
      const currentChat = $('chatModel')?.value;
      const currentModelObj = chatModels.find((m) => m.id === currentChat);
      if (
        currentChat &&
        (!currentModelObj || !currentModelObj.tags || !currentModelObj.tags.includes('fast'))
      ) {
        const preferredChatId = activeProvider === '1forall' ? 'openai/gpt-4o-mini' : 'gpt-4o-mini';
        const fallback =
          chatModels.find((m) => m.id === preferredChatId) ||
          chatModels.find((m) => m.tags && m.tags.includes('fast'));
        if (fallback) selectModelForPicker('chatModel', fallback);
      }
    }

    const codeModels = getAllCodeModels();
    if (codeModels.length > 0) {
      const currentCode = $('codeModel')?.value;
      const currentModelObj = codeModels.find((m) => m.id === currentCode);
      if (
        currentCode &&
        (!currentModelObj || !currentModelObj.tags || !currentModelObj.tags.includes('fast'))
      ) {
        const preferredCodeId =
          activeProvider === '1forall' ? 'ibm-granite/granite-8b-code-instruct-128k' : 'qwen3-coder-flash';
        const fallback =
          codeModels.find((m) => m.id === preferredCodeId) ||
          codeModels.find((m) => m.tags && m.tags.includes('fast'));
        if (fallback) selectModelForPicker('codeModel', fallback);
      }
    }

    const imgModels = getAllImageModels();
    if (imgModels.length > 0) {
      const currentImage = $('imageModel')?.value;
      const currentModelObj = imgModels.find((m) => m.id === currentImage);
      if (
        currentImage &&
        (!currentModelObj || !currentModelObj.tags || !currentModelObj.tags.includes('fast'))
      ) {
        const preferredImageId =
          activeProvider === '1forall' ? 'black-forest-labs/flux-schnell' : 'gpt-image-1-mini';
        const fallback =
          imgModels.find((m) => m.id === preferredImageId) ||
          imgModels.find((m) => m.tags && m.tags.includes('fast'));
        if (fallback) selectModelForPicker('imageModel', fallback);
      }
    }
  } else {
    if (numOutputs) numOutputs.disabled = false;
    if (editorN) editorN.disabled = false;
    if (editorQuality) {
      for (let i = 0; i < editorQuality.options.length; i++) {
        editorQuality.options[i].disabled = false;
      }
    }
    applyProviderCapabilitiesToUi(getActiveProvider());
  }
  syncQuickWebSearchBtn();
}

function initAgentInstructionControl() {
  const textarea = dom.agentInstruction;
  const startBtn = dom.startAgentBtn;
  const feedbackBtn = dom.sendAgentFeedbackBtn;
  if (!textarea) return;

  const adjustHeight = () => {
    textarea.style.height = 'auto';
    const minHeight = 60;
    const maxHeight = 160;
    const scrollHeight = textarea.scrollHeight;
    const newHeight = Math.min(Math.max(scrollHeight, minHeight), maxHeight);
    textarea.style.height = `${newHeight}px`;
    textarea.style.overflowY = scrollHeight > maxHeight ? 'auto' : 'hidden';
  };

  const updateButtons = () => {
    const text = textarea.value.trim();
    const disabled = !text;
    if (startBtn) startBtn.disabled = disabled;
    if (feedbackBtn) feedbackBtn.disabled = disabled;
  };

  textarea.addEventListener('input', () => {
    adjustHeight();
    updateButtons();
  });

  adjustHeight();
  updateButtons();
}

if (!IS_ANDROID) {
  initWorkspace();
  initFolderPicker();
  initAgentInstructionControl();
}
initCreditSavingMode();

// Listen to custom events from agent-core.js to decoupled editor UI
document.addEventListener('editor:open-file', (e) => {
  if (e.detail?.path) {
    openFile(e.detail.path, { reload: Boolean(e.detail?.reload) });
  }
});

document.addEventListener('editor:show-diff', async (e) => {
  if (e.detail) {
    const { path, oldContent, newContent, signal, resolve } = e.detail;
    try {
      const approved = await diffDialog.showDiffDialog(path, oldContent, newContent, { signal });
      if (resolve) resolve(approved);
    } catch {
      if (resolve) resolve(false);
    }
  }
});

// UI-3: Sidebar resize via drag handle (mouse + touch)
(function initSidebarResize() {
  const handle = document.querySelector('.sidebar-resize-handle');
  if (!handle) return;
  const sidebar = handle.closest('.sidebar');
  if (!sidebar) return;
  const root = document.documentElement;

  let isDragging = false;
  let cachedMinW = 200;
  let cachedMaxW = 320;
  let resizeRafId = null;
  let pendingClientX = null;

  function getResizeMetrics() {
    const style = getComputedStyle(root);
    const minW = parseInt(style.getPropertyValue('--sidebar-min-width'), 10) || 200;
    const maxW = parseInt(style.getPropertyValue('--sidebar-max-width'), 10) || 320;
    const current = parseInt(style.getPropertyValue('--sidebar-width'), 10) || 280;
    return { minW, maxW, current };
  }

  function refreshCachedBounds() {
    const { minW, maxW } = getResizeMetrics();
    cachedMinW = minW;
    cachedMaxW = maxW;
  }

  function syncResizeAria(width = getResizeMetrics().current, bounds = null) {
    const { minW, maxW } = bounds || getResizeMetrics();
    handle.setAttribute('aria-valuemin', String(minW));
    handle.setAttribute('aria-valuemax', String(maxW));
    handle.setAttribute('aria-valuenow', String(width));
  }

  function applyWidth(clientX) {
    let w = clientX;
    if (w < cachedMinW) w = cachedMinW;
    if (w > cachedMaxW) w = cachedMaxW;
    root.style.setProperty('--sidebar-width', w + 'px');
    syncResizeAria(w, { minW: cachedMinW, maxW: cachedMaxW });
  }

  function scheduleApplyWidth(clientX) {
    pendingClientX = clientX;
    if (resizeRafId !== null) return;
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = null;
      if (pendingClientX !== null) {
        const nextX = pendingClientX;
        pendingClientX = null;
        applyWidth(nextX);
      }
    });
  }

  const endDragging = () => {
    if (!isDragging) return;
    if (resizeRafId !== null) {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = null;
    }
    if (pendingClientX !== null) {
      const finalX = pendingClientX;
      pendingClientX = null;
      applyWidth(finalX);
    }
    isDragging = false;
    syncResizeAria(undefined, { minW: cachedMinW, maxW: cachedMaxW });
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };

  // Mouse events
  handle.addEventListener('mousedown', (e) => {
    refreshCachedBounds();
    isDragging = true;
    syncResizeAria(undefined, { minW: cachedMinW, maxW: cachedMaxW });
    e.preventDefault();
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    scheduleApplyWidth(e.clientX);
  });

  document.addEventListener('mouseup', endDragging);

  // Touch events
  handle.addEventListener(
    'touchstart',
    () => {
      refreshCachedBounds();
      isDragging = true;
      syncResizeAria(undefined, { minW: cachedMinW, maxW: cachedMaxW });
      document.body.style.userSelect = 'none';
    },
    { passive: true },
  );

  document.addEventListener(
    'touchmove',
    (e) => {
      if (!isDragging) return;
      const touch = e.touches[0];
      if (touch) scheduleApplyWidth(touch.clientX);
    },
    { passive: true },
  );

  document.addEventListener('touchend', endDragging);
  document.addEventListener('touchcancel', endDragging);
  window.addEventListener('blur', endDragging);

  // Keyboard support
  handle.addEventListener('keydown', (e) => {
    const { minW, maxW, current } = getResizeMetrics();
    const step = e.shiftKey ? 20 : 5;
    let nextWidth;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nextWidth = Math.max(minW, current - step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      nextWidth = Math.min(maxW, current + step);
    } else if (e.key === 'Home') {
      e.preventDefault();
      nextWidth = minW;
    } else if (e.key === 'End') {
      e.preventDefault();
      nextWidth = maxW;
    } else {
      return;
    }
    root.style.setProperty('--sidebar-width', nextWidth + 'px');
    syncResizeAria(nextWidth);
  });

  syncResizeAria();
})();
