/**
 * Chat functionality module
 * Handles chat messaging, streaming, and attachments
 */

import { api, assetUrl } from './api.js';
import { disposeRawResponse, readIntInRange, renderMarkdownSafely } from './utils.js';
import { t } from './i18n.js';
import { findTextCandidate } from './one-min-response.js';
import { toast } from './toast.js';
import { getActiveProvider, getProviderCapabilities } from './settings.js';
import { copyTextSmart, shareTextSmart, triggerHaptic } from './android-bridge.js';

const MAX_MESSAGES = 200;
const CHAT_SESSIONS_STORAGE_KEY = 'monaco_client_chat_sessions';
const CHAT_ACTIVE_SESSION_KEY = 'monaco_client_active_session';
const MAX_STORED_SESSIONS = 25;
const MAX_STORED_SESSION_MESSAGES = 60;
const MAX_STREAM_MS = 5 * 60 * 1000;
const UPLOAD_CONCURRENCY = 3;
const MAX_STREAM_RETRIES = 2;
const RETRYABLE_STREAM_STATUSES = new Set([429]);
const STREAM_RENDER_INTERVAL_MS = 125;

function wait(ms, signal) {
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function readErrorMessage(response) {
  const fallback = `HTTP ${response.status}`;
  const text = await response.text().catch(() => '');
  if (!text) return fallback;
  try {
    const data = JSON.parse(text);
    const errText =
      (typeof data?.error === 'string' ? data.error : data?.error?.message) ||
      (typeof data?.message === 'string' ? data.message : '') ||
      (typeof data?.details === 'string' ? data.details : '');
    return errText || fallback;
  } catch {
    return text.slice(0, 500) || fallback;
  }
}

export function createChatState() {
  return {
    attachments: [],
    abortController: null,
    history: [],
    currentSessionId: null,
  };
}

export function createChatManager(dom, state) {
  const MAX_CHAT_LENGTH = 50000;
  let _sessions = [];
  let _activeSessionId = null;
  let _sessionSwitchEpoch = 0;
  let _lastSetStatus = null;
  let _ariaLiveTimerId = null;

  // Stored sessions are untrusted input (manual edits, older schemas,
  // another same-origin app): a single `null` entry used to throw during
  // initSessionHistory/renderHistoryList and brick every subsequent page
  // load. Keep only well-formed sessions/messages with coerced fields.
  function sanitizeStoredSessions(parsed) {
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const clean = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) continue;
      seen.add(entry.id);
      const messages = [];
      if (Array.isArray(entry.messages)) {
        for (const m of entry.messages) {
          if (!m || typeof m !== 'object' || typeof m.content !== 'string') continue;
          messages.push({
            role: m.role === 'assistant' || m.role === 'system' ? m.role : 'user',
            content: m.content,
          });
        }
      }
      clean.push({
        id: entry.id,
        title: typeof entry.title === 'string' ? entry.title : '',
        conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : '',
        provider: typeof entry.provider === 'string' ? entry.provider : '',
        model: typeof entry.model === 'string' ? entry.model : '',
        updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
        messages: messages.slice(-MAX_STORED_SESSION_MESSAGES),
      });
      if (clean.length >= MAX_STORED_SESSIONS) break;
    }
    return clean;
  }

  function readStoredSessions() {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(CHAT_SESSIONS_STORAGE_KEY);
      if (!raw) return [];
      return sanitizeStoredSessions(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  let _storageTrimWarned = false;

  function writeStoredSessions() {
    try {
      if (typeof localStorage === 'undefined') return;
      // Byte-budget the persisted copy (in-memory sessions stay intact):
      // truncate stored message bodies, then evict oldest sessions until
      // the payload fits comfortably under typical localStorage quotas
      // instead of failing setItem forever and silently freezing history.
      // Quotas are accounted in UTF-16 bytes (2 per code unit in every
      // mainstream browser), so a character count would let Japanese or
      // emoji-heavy chats exceed the real 5MB limit and lose persistence.
      const MAX_STORED_UTF16_BYTES = 4_000_000;
      const MAX_STORED_MESSAGE_CHARS = 16384;
      const storedByteLength = (value) => value.length * 2;
      let toStore = _sessions.slice(0, MAX_STORED_SESSIONS).map((s) => ({
        ...s,
        messages: (Array.isArray(s.messages) ? s.messages : []).map((m) => ({
          role: m.role,
          content:
            typeof m.content === 'string' && m.content.length > MAX_STORED_MESSAGE_CHARS
              ? m.content.slice(0, MAX_STORED_MESSAGE_CHARS)
              : m.content,
        })),
      }));
      let serialized = JSON.stringify(toStore);
      let trimmed = false;
      while (storedByteLength(serialized) > MAX_STORED_UTF16_BYTES && toStore.length > 0) {
        toStore = toStore.slice(0, -1);
        trimmed = true;
        serialized = JSON.stringify(toStore);
      }
      localStorage.setItem(CHAT_SESSIONS_STORAGE_KEY, serialized);
      if (trimmed && !_storageTrimWarned) {
        _storageTrimWarned = true;
        toast.warning(t('chat_storage_trimmed'));
      }
      if (_activeSessionId) {
        localStorage.setItem(CHAT_ACTIVE_SESSION_KEY, _activeSessionId);
      } else {
        localStorage.removeItem(CHAT_ACTIVE_SESSION_KEY);
      }
    } catch {
      // Storage full or disabled — best-effort persistence
    }
  }

  function ensureActiveSession() {
    if (!_activeSessionId) {
      _activeSessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      state.chat.currentSessionId = _activeSessionId;
    }
    let session = _sessions.find((s) => s.id === _activeSessionId);
    if (!session) {
      session = {
        id: _activeSessionId,
        title: dom.conversationTitle?.value?.trim() || t('chat_history_untitled'),
        conversationId: dom.conversationId?.value?.trim() || '',
        provider: getActiveProvider(),
        model: dom.chatModel?.value || '',
        updatedAt: Date.now(),
        messages: [],
      };
      _sessions.unshift(session);
      if (_sessions.length > MAX_STORED_SESSIONS) {
        _sessions.length = MAX_STORED_SESSIONS;
      }
    }
    return session;
  }

  function deriveSessionTitle(messages, fallback) {
    const firstUser = messages.find((m) => m.role === 'user' && m.content);
    if (firstUser) {
      const compact = firstUser.content.replace(/\s+/g, ' ').trim();
      if (compact) return compact.length > 36 ? compact.slice(0, 36) + '...' : compact;
    }
    return fallback || t('chat_history_untitled');
  }

  function recordMessageToSession(role, content, targetSessionId = null) {
    if (!content || typeof localStorage === 'undefined') return;
    if (_sessions.length === 0) _sessions = readStoredSessions();
    const session = targetSessionId ? _sessions.find((s) => s.id === targetSessionId) : ensureActiveSession();
    if (!session) return;
    session.messages.push({ role, content: String(content) });
    if (session.messages.length > MAX_STORED_SESSION_MESSAGES) {
      session.messages.splice(0, session.messages.length - MAX_STORED_SESSION_MESSAGES);
    }
    if (!targetSessionId || session.id === _activeSessionId) {
      session.conversationId = dom.conversationId?.value?.trim() || session.conversationId || '';
      session.provider = getActiveProvider();
      session.model = dom.chatModel?.value || session.model || '';
      const customTitle = dom.conversationTitle?.value?.trim();
      const isDefaultTitle = !customTitle || customTitle === 'My AI Conversation';
      session.title = isDefaultTitle ? deriveSessionTitle(session.messages, customTitle) : customTitle;
    }
    session.updatedAt = Date.now();
    _sessions.sort((a, b) => (b?.updatedAt || 0) - (a?.updatedAt || 0));
    writeStoredSessions();
    renderHistoryList();
  }

  function renderHistoryList() {
    if (typeof document === 'undefined') return;
    const list = document.getElementById('chatHistoryList');
    if (!list) return;
    list.textContent = '';

    const visible = _sessions.filter((s) => s && Array.isArray(s.messages) && s.messages.length > 0);
    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-history-empty';
      empty.textContent = t('chat_history_empty');
      list.appendChild(empty);
      return;
    }

    for (const session of visible) {
      const row = document.createElement('div');
      row.className = `chat-history-item${session.id === _activeSessionId ? ' is-active' : ''}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'chat-history-select';
      selectBtn.onclick = () => {
        loadSession(session.id);
        window.dispatchEvent(new CustomEvent('chat-session-selected', { detail: { id: session.id } }));
      };

      const titleSpan = document.createElement('span');
      titleSpan.className = 'chat-history-title';
      titleSpan.textContent = session.title || t('chat_history_untitled');
      selectBtn.appendChild(titleSpan);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'chat-history-del';
      delBtn.setAttribute('aria-label', t('chat_history_delete'));
      delBtn.title = t('chat_history_delete');
      delBtn.textContent = '×';
      delBtn.onclick = (e) => {
        e.stopPropagation();
        deleteSession(session.id);
      };

      row.appendChild(selectBtn);
      row.appendChild(delBtn);
      list.appendChild(row);
    }
  }

  function syncEmptyState() {
    if (typeof document === 'undefined') return;
    const emptyEl = document.getElementById('chatEmptyState');
    if (!emptyEl || !dom.chatLog) return;
    const hasMessages = (dom.chatLog.children?.length || 0) > 0;
    emptyEl.classList?.toggle('u-hidden', hasMessages);
  }

  function syncScrollBottomBtn() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('chatScrollBottomBtn');
    const log = dom.chatLog;
    if (!btn || !log) return;
    const hasOverflow = log.scrollHeight - log.clientHeight > 60;
    const nearBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 100;
    btn.classList?.toggle('u-hidden', !hasOverflow || nearBottom);
  }

  function enhanceCodeBlocks(container) {
    if (
      typeof document === 'undefined' ||
      typeof document.createElement !== 'function' ||
      typeof container?.querySelectorAll !== 'function'
    ) {
      return;
    }
    const pres = container.querySelectorAll('pre');
    if (!pres || pres.length === 0) return;
    for (const pre of pres) {
      if (pre.parentElement?.classList?.contains?.('code-block-wrap')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'code-block-wrap';
      pre.parentNode?.insertBefore?.(wrap, pre);
      wrap.appendChild(pre);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.textContent = t('btn_copy');
      let copyTimerId = null;
      copyBtn.onclick = async () => {
        const codeText = pre.querySelector?.('code')?.textContent || pre.textContent || '';
        const copied = await copyTextSmart(codeText).catch(() => false);
        if (copied) {
          copyBtn.textContent = t('btn_copied');
          if (copyTimerId !== null) clearTimeout(copyTimerId);
          copyTimerId = setTimeout(() => {
            copyTimerId = null;
            copyBtn.textContent = t('btn_copy');
          }, 1500);
        }
      };
      wrap.appendChild(copyBtn);
    }
  }

  function appendMessageActions(msgDiv, getText) {
    if (
      !msgDiv ||
      typeof document === 'undefined' ||
      typeof document.createElement !== 'function' ||
      msgDiv.querySelector?.('.msg-actions')
    ) {
      return;
    }
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'msg-action-btn';
    copyBtn.textContent = t('btn_copy');
    let copyTimerId = null;
    copyBtn.onclick = async () => {
      const copied = await copyTextSmart(getText()).catch(() => false);
      if (copied) {
        copyBtn.textContent = t('btn_copied');
        if (copyTimerId !== null) clearTimeout(copyTimerId);
        copyTimerId = setTimeout(() => {
          copyTimerId = null;
          copyBtn.textContent = t('btn_copy');
        }, 1500);
      }
    };
    actions.appendChild(copyBtn);

    const canShare = Boolean(
      typeof window !== 'undefined' && (window.OneMinAndroid?.shareText || navigator?.share),
    );
    if (canShare) {
      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'msg-action-btn';
      shareBtn.textContent = t('btn_share');
      shareBtn.onclick = () => {
        shareTextSmart('1min AI Client', getText()).catch(() => {});
      };
      actions.appendChild(shareBtn);
    }

    msgDiv.appendChild(actions);
  }

  function updateSendButton() {
    const prompt = dom.chatPrompt ? dom.chatPrompt.value.trim() : '';
    const hasAttachments = state.chat && state.chat.attachments && state.chat.attachments.length > 0;
    if (dom.sendChatBtn) {
      dom.sendChatBtn.disabled = !prompt && !hasAttachments;
    }
  }

  function initCharCounter() {
    const textarea = dom.chatPrompt;
    const counter = document.getElementById('chatCharCounter');
    if (!textarea) return;

    const adjustHeight = () => {
      textarea.style.height = 'auto';
      const viewportH = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
      const isShort = viewportH > 0 && viewportH <= 520;
      const isCompact = isShort || (typeof window !== 'undefined' && window.innerWidth <= 768);
      const minHeight = isShort ? 36 : isCompact ? 48 : 90;
      const maxHeight = isShort ? 96 : isCompact ? 150 : 240;
      const scrollHeight = textarea.scrollHeight;
      const newHeight = Math.min(Math.max(scrollHeight, minHeight), maxHeight);
      textarea.style.height = `${newHeight}px`;
      textarea.style.overflowY = scrollHeight > maxHeight ? 'auto' : 'hidden';
    };

    const update = () => {
      const len = textarea.value.length;
      if (counter) {
        counter.textContent = `${len.toLocaleString()} / ${MAX_CHAT_LENGTH.toLocaleString()}`;
        counter.classList.toggle('warn', len > MAX_CHAT_LENGTH * 0.9);
        counter.classList.toggle('danger', len > MAX_CHAT_LENGTH * 0.95);
      }
      adjustHeight();
      updateSendButton();
    };

    textarea.addEventListener('input', update);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', adjustHeight);
    }
    if (dom.chatLog && typeof dom.chatLog.addEventListener === 'function') {
      // Scroll events fire in bursts; each sync reads scrollHeight/clientHeight
      // (forced layout) over a DOM that can hold hundreds of messages. Coalesce
      // to one update per frame.
      let scrollSyncRafId = null;
      const scheduleScrollSync = () => {
        if (typeof requestAnimationFrame !== 'function') {
          syncScrollBottomBtn();
          return;
        }
        if (scrollSyncRafId !== null) return;
        scrollSyncRafId = requestAnimationFrame(() => {
          scrollSyncRafId = null;
          syncScrollBottomBtn();
        });
      };
      dom.chatLog.addEventListener('scroll', scheduleScrollSync, { passive: true });
    }
    const scrollBottomBtn =
      typeof document !== 'undefined' ? document.getElementById('chatScrollBottomBtn') : null;
    scrollBottomBtn?.addEventListener?.('click', () => {
      if (dom.chatLog) {
        dom.chatLog.scrollTop = dom.chatLog.scrollHeight;
        syncScrollBottomBtn();
      }
    });
    update(); // initial state
  }

  function pruneChatLog() {
    const log = dom.chatLog;
    if (!log) return;

    // F-6: Preserve scroll position when pruning from the top so users
    // who scrolled up to read history don't get yanked back to the
    // top on every prune.
    const isAtBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 80;
    let previousScrollHeight = 0;
    if (!isAtBottom) {
      previousScrollHeight = log.scrollHeight;
    }

    while (log.children.length > MAX_MESSAGES) {
      const oldest = log.firstChild;
      if (oldest?._blobUrls && typeof URL?.revokeObjectURL === 'function') {
        for (const u of oldest._blobUrls) {
          URL.revokeObjectURL(u);
        }
      }
      log.removeChild(oldest);
    }

    if (!isAtBottom) {
      // Compensate for the height lost by removing children at the top:
      // scrollTop stays anchored to the same visible content.
      const heightDelta = previousScrollHeight - log.scrollHeight;
      log.scrollTop = Math.max(0, log.scrollTop - heightDelta);
    }
  }

  function addMsg(role, content, images = [], { persist = true } = {}) {
    const div = document.createElement('div');
    div.className = `msg ${role === 'user' ? 'user' : 'ai'}`;

    const roleSpan = document.createElement('span');
    roleSpan.className = 'role';
    roleSpan.textContent = role;
    div.appendChild(roleSpan);

    if (images && images.length > 0) {
      const imagesDiv = document.createElement('div');
      imagesDiv.className = 'msg-images';
      const blobUrls = [];
      for (const img of images) {
        const imgEl = document.createElement('img');
        imgEl.className = 'msg-image';
        imgEl.alt = 'attached';
        const srcUrl = img.url || img.assetUrl || img;
        if (typeof srcUrl === 'string' && srcUrl.startsWith('blob:') && !img?.ownedByComposer) {
          blobUrls.push(srcUrl);
        }
        imgEl.src = srcUrl;
        imgEl.onerror = function () {
          this.classList.add('is-error-hidden');
          const errorSpan = document.createElement('span');
          errorSpan.className = 'img-error-placeholder';
          errorSpan.textContent = t('chat_image_load_failed');
          this.after(errorSpan);
        };
        imagesDiv.appendChild(imgEl);
      }
      if (blobUrls.length > 0) {
        div._blobUrls = blobUrls;
      }
      div.appendChild(imagesDiv);
    }

    const contentDiv = document.createElement('div');
    contentDiv.className = 'msg-content';
    if (role === 'ai') {
      renderMarkdownSafely(contentDiv, content);
      enhanceCodeBlocks(contentDiv);
    } else {
      contentDiv.textContent = content;
    }
    div.appendChild(contentDiv);
    if (content) {
      appendMessageActions(div, () => content);
    }

    // F-6: Measure near-bottom BEFORE appending so adding a tall message does
    // not flip the check to false and suppress auto-scroll.
    const isNearBottom = dom.chatLog.scrollTop + dom.chatLog.clientHeight >= dom.chatLog.scrollHeight - 120;
    dom.chatLog.appendChild(div);
    syncEmptyState();
    if (isNearBottom) {
      dom.chatLog.scrollTop = dom.chatLog.scrollHeight;
    }
    syncScrollBottomBtn();

    pruneChatLog();
    if (persist) {
      recordMessageToSession(role, content);
    }
  }

  function updateAttachmentPreview() {
    const container = dom.attachmentPreviews;
    const attachmentsArea = dom.chatAttachments;
    const attachments = state.chat.attachments;

    if (dom.attachImageBtn) {
      dom.attachImageBtn.disabled =
        Boolean(state.chat.abortController) || !getProviderCapabilities().chatAttachments;
    }

    if (!container || !attachmentsArea) return;

    if (attachments.length === 0) {
      attachmentsArea.classList.add('u-hidden');
      container.textContent = '';
      updateSendButton();
      return;
    }

    attachmentsArea.classList.remove('u-hidden');
    container.textContent = '';

    attachments.forEach((att, index) => {
      const thumb = document.createElement('div');
      thumb.className = 'attachment-thumb';

      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'remove-attachment';
      removeButton.dataset.index = index;
      removeButton.disabled = Boolean(state.chat.abortController);
      removeButton.setAttribute('aria-label', t('remove_attachment') || 'Remove attachment');
      removeButton.textContent = '\u00d7';

      if (att.type === 'image' && att.previewUrl) {
        const img = document.createElement('img');
        img.src = att.previewUrl;
        img.alt = 'preview';
        img.onerror = function () {
          this.classList.add('is-error-hidden');
          const errorSpan = document.createElement('span');
          errorSpan.className = 'img-error-placeholder';
          errorSpan.textContent = t('chat_image_error');
          this.after(errorSpan);
        };
        thumb.appendChild(img);
      } else {
        const nameParts = String(att.file?.name || '').split('.');
        const ext = nameParts.length > 1 ? nameParts.pop().slice(0, 6).toUpperCase() : 'FILE';
        const icon = document.createElement('div');
        icon.className = 'attachment-file-icon';
        icon.textContent = ext;
        thumb.appendChild(icon);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'attachment-file-name';
        nameSpan.textContent = att.file.name.length > 20 ? att.file.name.slice(0, 17) + '...' : att.file.name;
        nameSpan.title = att.file.name;
        thumb.appendChild(nameSpan);
      }

      thumb.appendChild(removeButton);
      if (att.uploading) {
        const spinner = document.createElement('div');
        spinner.className = 'upload-spinner';
        thumb.appendChild(spinner);
      }

      container.appendChild(thumb);
    });

    container.querySelectorAll('.remove-attachment').forEach((btn) => {
      btn.onclick = () => {
        if (state.chat.abortController) return;
        const idx = parseInt(btn.dataset.index, 10);
        const attachments = state.chat.attachments;
        if (attachments[idx]?.previewUrl) URL.revokeObjectURL(attachments[idx].previewUrl);
        attachments.splice(idx, 1);
        updateAttachmentPreview();
      };
    });

    updateSendButton();
  }

  async function uploadAttachments(signal, provider = getActiveProvider()) {
    const attachments = state.chat.attachments;
    const pending = attachments.filter((att) => !att.assetKey);

    if (pending.length === 0) {
      return attachments.map((att) => ({
        type: att.type || 'image',
        assetKey: att.assetKey,
        url: att.assetUrl,
      }));
    }

    for (const att of pending) {
      att.uploading = true;
    }
    updateAttachmentPreview();

    const queue = pending.map((att, i) => ({ att, originalIndex: i }));
    const results = new Array(pending.length);

    const worker = async () => {
      while (queue.length > 0) {
        if (signal?.aborted) break;
        const item = queue.shift();
        if (!item) break;
        const { att, originalIndex } = item;
        dom.chatLog.setAttribute('aria-busy', 'true');

        try {
          const fd = new FormData();
          fd.append('asset', att.file);
          const data = await api(`/api/assets/upload?provider=${encodeURIComponent(provider)}`, {
            method: 'POST',
            body: fd,
            signal,
          });
          const key = data?.key || data?.asset?.key || data?.fileContent?.path || data?.asset?.location || '';
          if (!key) {
            throw new Error(t('chat_upload_missing_key') || 'Upload succeeded without an asset key');
          }
          const url = data?.url || assetUrl(key);
          att.assetKey = key;
          att.assetUrl = url;
          att.uploading = false;
          results[originalIndex] = {
            status: 'fulfilled',
            value: { type: att.type || 'image', assetKey: key, url },
          };
        } catch (err) {
          att.uploading = false;
          results[originalIndex] = { status: 'rejected', reason: err };
          // A cancelled upload is not a failure: keep the console quiet and
          // let sendChat() surface the AbortError to its caller instead of a
          // misleading "some attachments failed" toast.
          if (err?.name !== 'AbortError' && !signal?.aborted) {
            toast.error(
              t('chat_upload_failed', { name: att.file.name, error: err.message || t('chat_unknown_error') }),
            );
          }
        }
        updateAttachmentPreview();
      }
    };

    const workers = Array(Math.min(UPLOAD_CONCURRENCY, queue.length))
      .fill(null)
      .map(() => worker());

    await Promise.all(workers);

    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const failed = results.filter((r) => r && r.status === 'rejected');
    if (failed.length > 0) {
      throw new Error(t('chat_upload_failed_some') || 'Some attachments failed to upload.');
    }

    return attachments
      .filter((att) => att.assetKey)
      .map((att) => ({ type: att.type || 'image', assetKey: att.assetKey, url: att.assetUrl }));
  }

  async function sendChat(setStatus) {
    if (typeof setStatus === 'function') {
      _lastSetStatus = setStatus;
    }
    if (state.chat.abortController) return;
    const prompt = dom.chatPrompt.value.trim();
    const attachments = state.chat.attachments;
    if (!prompt && attachments.length === 0) return;
    if (prompt.length > MAX_CHAT_LENGTH) {
      toast.error(
        t(
          'chat_message_too_long',
          { max: MAX_CHAT_LENGTH },
          `Message exceeds maximum length (${MAX_CHAT_LENGTH} characters)`,
        ),
      );
      return;
    }

    const provider = getActiveProvider();
    if (provider === '1forall' && attachments.length > 0) {
      toast.error(t('provider_feature_unsupported', { provider: '1forall.ai' }));
      return;
    }

    const sendBtn = dom.sendChatBtn;
    const abortBtn = dom.abortChatBtn;
    sendBtn.disabled = true;
    sendBtn.classList.add('u-hidden');
    abortBtn.classList.add('is-shown');
    if (dom.attachImageBtn) dom.attachImageBtn.disabled = true;

    const abortController = new AbortController();
    state.chat.abortController = abortController;
    const originSessionEpoch = _sessionSwitchEpoch;
    updateAttachmentPreview();

    const imagePreviews = attachments
      .filter((att) => att.previewUrl)
      .map((att) => {
        if (att.file && typeof URL?.createObjectURL === 'function') {
          try {
            return { url: URL.createObjectURL(att.file) };
          } catch {
            // Fall back to existing previewUrl for mock attachment objects
          }
        }
        return { url: att.previewUrl, ownedByComposer: true };
      });
    addMsg('user', prompt || t('chat_image_only'), imagePreviews);
    const originSessionId = _activeSessionId || state.chat.currentSessionId || null;
    dom.chatPrompt.value = '';
    dom.chatPrompt.style.height = '';
    if (typeof dom.chatPrompt.dispatchEvent === 'function') {
      dom.chatPrompt.dispatchEvent(new Event('input'));
    }

    const aiMsgDiv = document.createElement('div');
    aiMsgDiv.className = 'msg ai streaming';
    const aiRoleSpan = document.createElement('span');
    aiRoleSpan.className = 'role';
    aiRoleSpan.textContent = 'ai';
    aiMsgDiv.appendChild(aiRoleSpan);
    const aiContentDiv = document.createElement('div');
    aiContentDiv.className = 'msg-content';
    const streamingIndicator = document.createElement('span');
    streamingIndicator.className = 'streaming-indicator';
    aiContentDiv.appendChild(streamingIndicator);
    aiMsgDiv.appendChild(aiContentDiv);
    dom.chatLog.appendChild(aiMsgDiv);
    syncEmptyState();
    dom.chatLog.setAttribute('aria-busy', 'true');
    // F-6: Only auto-scroll if the user was already near the bottom when they
    // sent the message. This prevents yanking users who had scrolled up to
    // read history back down to the bottom.
    const wasNearBottom = dom.chatLog.scrollTop + dom.chatLog.clientHeight >= dom.chatLog.scrollHeight - 120;
    if (wasNearBottom) {
      dom.chatLog.scrollTop = dom.chatLog.scrollHeight;
    }

    setStatus(t('chat_receiving'), 'warn');
    let fullText = '';
    let followStreamScroll = wasNearBottom;
    let exitedWithError = false;
    // True only when a real answer was stored in the session. Drives attachment
    // cleanup, so a failed/empty turn keeps the uploaded files for a retry.
    let responsePersisted = false;

    try {
      let requestPayload;
      if (provider === '1forall') {
        const MAX_ENTRY_CHARS = 50_000;
        const MAX_TOTAL_CHARS = 200_000;
        const rawHistory = Array.isArray(state.chat.history) ? state.chat.history : [];
        const userEntry = {
          role: 'user',
          content: String(prompt || '').slice(0, MAX_ENTRY_CHARS),
        };
        let remainingBudget = Math.max(0, MAX_TOTAL_CHARS - userEntry.content.length);
        const boundedHistory = [];
        for (let i = rawHistory.length - 1; i >= 0 && remainingBudget > 0; i--) {
          const item = rawHistory[i];
          if (!item) continue;
          const content = String(item.content || '').slice(0, MAX_ENTRY_CHARS);
          if (content.length > remainingBudget) {
            boundedHistory.unshift({
              role: item.role || 'user',
              content: content.slice(content.length - remainingBudget),
            });
            remainingBudget = 0;
          } else {
            boundedHistory.unshift({ role: item.role || 'user', content });
            remainingBudget -= content.length;
          }
        }
        requestPayload = {
          provider: '1forall',
          prompt,
          messages: [...boundedHistory, userEntry],
          model: dom.chatModel.value,
        };
      } else {
        const uploadedAttachments = await uploadAttachments(abortController.signal, provider);

        const apiAttachments = {};
        const imageKeys = uploadedAttachments
          .filter((a) => a.type === 'image' && a.assetKey)
          .map((a) => a.assetKey);
        const fileKeys = uploadedAttachments
          .filter((a) => a.type === 'file' && a.assetKey)
          .map((a) => a.assetKey);
        if (imageKeys.length > 0) apiAttachments.images = imageKeys;
        if (fileKeys.length > 0) apiAttachments.files = fileKeys;

        const useWebSearch = Boolean(dom.webSearch?.checked);
        const numOfSiteVal = readIntInRange(dom.chatNumOfSite, 1, 10);
        const maxWordVal = readIntInRange(dom.chatMaxWord, 100, 10000);
        requestPayload = {
          provider: '1min',
          prompt,
          model: dom.chatModel.value,
          conversationId: dom.conversationId?.value?.trim() || undefined,
          webSearch: useWebSearch,
          ...(useWebSearch && numOfSiteVal !== undefined ? { numOfSite: numOfSiteVal } : {}),
          ...(useWebSearch && maxWordVal !== undefined ? { maxWord: maxWordVal } : {}),
          withMemories: dom.withMemories?.checked || false,
          isMixed: dom.isMixed?.checked || false,
          brandVoiceId: dom.brandVoiceId?.value?.trim() || undefined,
          attachments: Object.keys(apiAttachments).length > 0 ? apiAttachments : undefined,
        };
      }

      const requestBody = JSON.stringify(requestPayload);

      for (let attempt = 0; attempt <= MAX_STREAM_RETRIES; attempt++) {
        let reader = null;
        let streamTimeoutId = null;
        let cancelPendingRender = () => {};
        let readerFinished = false;

        try {
          if (attempt > 0) {
            const retryMessage = `${t('chat_stream_retry', { attempt: attempt + 1, total: MAX_STREAM_RETRIES + 1 })}`;
            aiContentDiv.textContent = retryMessage;
            setStatus(retryMessage, 'warn');
            await wait(Math.min(1000 * Math.pow(2, attempt - 1), 4000), abortController.signal);
          }

          const response = await api('/api/chat/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: requestBody,
            signal: abortController.signal,
            raw: true,
            // Slightly longer than this function's own watchdog (MAX_STREAM_MS,
            // started after headers) so a stall is reported as a stream timeout
            // rather than as an api-level AbortError. The api timer stays as a
            // backstop for a server that never finishes the body.
            timeout: MAX_STREAM_MS + 5000,
          });

          if (!response.ok) {
            const serverMessage = await readErrorMessage(response);
            let error;
            if (response.status === 422) {
              error = new Error(`${t('chat_invalid_request')}: ${serverMessage}`);
            } else if (response.status >= 500) {
              error = new Error(`${t('chat_server_error')}: ${serverMessage}`);
            } else {
              error = new Error(serverMessage);
            }
            error.status = response.status;
            throw error;
          }

          if (!response.body) {
            await disposeRawResponse(response);
            throw new Error(t('chat_stream_empty_body', 'Stream response body is empty'));
          }
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let streamDone = false;
          let streamError = null;
          // Set once an authoritative `result` payload has been adopted: the
          // remaining `content` deltas would duplicate its tail.
          let resultAdopted = false;

          streamTimeoutId = setTimeout(() => {
            if (!streamDone) {
              streamDone = true;
              streamError = new Error(t('chat_stream_timeout'));
              streamError.status = 408;
              streamError.nonRetryable = true;
              reader?.cancel().catch(() => {});
            }
          }, MAX_STREAM_MS);

          let renderScheduled = false;
          let renderDisposed = false;
          let renderRafId = null;
          let renderTimerId = null;
          let lastRenderAt = 0;

          cancelPendingRender = () => {
            renderDisposed = true;
            renderScheduled = false;
            if (renderRafId !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(renderRafId);
              renderRafId = null;
            }
            if (renderTimerId !== null) {
              clearTimeout(renderTimerId);
              renderTimerId = null;
            }
          };

          const scheduleRender = () => {
            if (renderScheduled || renderDisposed) return;
            renderScheduled = true;
            const run = () => {
              renderRafId = null;
              renderTimerId = null;
              renderScheduled = false;
              if (renderDisposed) return;
              if (fullText) {
                aiContentDiv.textContent = fullText;
                lastRenderAt = Date.now();
                if (followStreamScroll) {
                  dom.chatLog.scrollTop = dom.chatLog.scrollHeight;
                }
              }
            };
            const delay = Math.max(0, STREAM_RENDER_INTERVAL_MS - (Date.now() - lastRenderAt));
            if (typeof requestAnimationFrame === 'function' && delay === 0) {
              renderRafId = requestAnimationFrame(run);
            } else {
              renderTimerId = setTimeout(run, delay || STREAM_RENDER_INTERVAL_MS);
            }
          };

          // SSE may split one event's payload across several `data:` lines.
          // Parsing each line independently dropped those frames entirely
          // (pretty-printed JSON fails per-line JSON.parse). Accumulate until
          // the blank line that terminates the event, then dispatch once.
          let sseEventName = 'content';
          let sseDataLines = [];

          const handleSsePayload = (eventName, dataStr) => {
            if (!dataStr) return;

            if (dataStr === '[DONE]') {
              streamDone = true;
              return;
            }

            try {
              const data = JSON.parse(dataStr);
              const extractSseFailure = (payload) => {
                if (!payload || typeof payload !== 'object') return null;
                const rawStatus = payload?.aiRecord?.status ?? payload?.status;
                const status = rawStatus ? String(rawStatus).toUpperCase() : '';
                const isFailed = ['FAILED', 'FAILURE', 'CANCELLED', 'CANCELED', 'ERROR', 'TIMEOUT'].includes(
                  status,
                );
                if (!isFailed && !payload?.error) return null;
                const ro = payload?.aiRecord?.aiRecordDetail?.resultObject;
                const detailMsg =
                  ro && typeof ro === 'object' && !Array.isArray(ro) ? ro.message || ro.error : null;
                return (
                  payload?.aiRecord?.aiRecordDetail?.errorMessage ||
                  detailMsg ||
                  payload?.aiRecord?.errorMessage ||
                  (typeof payload?.error === 'string' ? payload.error : payload?.error?.message) ||
                  (isFailed ? `Stream failed with status: ${status}` : 'Stream error')
                );
              };

              if (eventName === 'error') {
                const errMsg =
                  typeof data?.error === 'string'
                    ? data.error
                    : data?.error?.message || data?.message || 'Stream error';
                streamError = new Error(errMsg);
                streamError.nonRetryable = true;
                streamDone = true;
                return;
              }

              if (eventName === 'done') {
                return;
              }

              if (eventName === 'result') {
                const failureMsg = extractSseFailure(data);
                if (failureMsg) {
                  streamError = new Error(failureMsg);
                  streamError.nonRetryable = true;
                  streamDone = true;
                  return;
                }
                // The `result` event can arrive before, during, or after
                // incremental `content` chunks. If we've already accumulated
                // text from content events, only adopt the result if it
                // would extend what we have — otherwise leave fullText
                // untouched to avoid duplicate rendering.
                const text = findTextCandidate(data?.aiRecord || data);
                if (text && text.length > fullText.length) {
                  fullText = text;
                  aiContentDiv.textContent = fullText;
                  resultAdopted = true;
                }
                return;
              }

              // SSE-2: `final-result` is the server-normalized definitive
              // result from 1min.ai. The server buffers the upstream
              // `event: result` and sends it as `event: final-result`
              // after all content deltas.
              if (eventName === 'final-result') {
                const failureMsg = extractSseFailure(data);
                if (failureMsg) {
                  streamError = new Error(failureMsg);
                  streamError.nonRetryable = true;
                  streamDone = true;
                  return;
                }
                const text = findTextCandidate(data?.aiRecord || data);
                // Only adopt text that extends what was streamed: a metadata
                // object stringified by findTextCandidate must not replace a
                // complete answer (the `result` branch above has the same guard).
                if (text && text.length >= fullText.length) {
                  fullText = text;
                  aiContentDiv.textContent = fullText;
                }
                streamDone = true;
                return;
              }

              const content =
                data?.content ||
                data?.choices?.[0]?.delta?.content ||
                data?.choices?.[0]?.message?.content ||
                data?.message?.content ||
                data?.delta?.content ||
                data?.text ||
                findTextCandidate(data?.aiRecord || data);
              if (content) {
                if (resultAdopted) return;
                followStreamScroll =
                  followStreamScroll &&
                  dom.chatLog.scrollTop + dom.chatLog.clientHeight >= dom.chatLog.scrollHeight - 120;
                fullText += content;
                scheduleRender();
              }
            } catch {
              // Ignore non-JSON SSE chunks
            }
          };

          const dispatchSseEvent = () => {
            const dataStr = sseDataLines.join('\n').trim();
            const eventName = sseEventName;
            sseDataLines = [];
            sseEventName = 'content';
            handleSsePayload(eventName, dataStr);
          };

          const processSseLine = (line) => {
            if (!line.trim()) {
              dispatchSseEvent();
              return;
            }

            if (line.startsWith('event:')) {
              sseEventName = line.slice(6).trim() || 'content';
              return;
            }

            if (!line.startsWith('data:')) return;
            sseDataLines.push(line.slice(5).replace(/^\s/, ''));
          };

          while (!streamDone) {
            const { done, value } = await reader.read();
            if (done) {
              readerFinished = true;
              const tail = decoder.decode();
              if (tail) buffer += tail;
              if (buffer.trim()) {
                for (const line of buffer.split(/\r?\n/)) {
                  processSseLine(line);
                  if (streamDone) break;
                }
              }
              // A final event may end without its blank line at EOF.
              if (!streamDone && sseDataLines.length > 0) dispatchSseEvent();
              break;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              processSseLine(line);
              if (streamDone) break;
            }
          }

          cancelPendingRender();
          if (streamError) throw streamError;
          break;
        } catch (e) {
          cancelPendingRender();
          const shouldRetry =
            e?.name !== 'AbortError' &&
            e?.name !== 'TimeoutError' &&
            e?.code !== 'REQUEST_TIMEOUT' &&
            !e?.nonRetryable &&
            e?.retryable !== false &&
            !fullText &&
            attempt < MAX_STREAM_RETRIES &&
            Boolean(e?.status) &&
            RETRYABLE_STREAM_STATUSES.has(Number(e.status));

          if (shouldRetry) {
            continue;
          }
          throw e;
        } finally {
          cancelPendingRender();
          if (streamTimeoutId) {
            clearTimeout(streamTimeoutId);
          }
          if (reader) {
            if (!readerFinished) {
              try {
                await reader.cancel();
              } catch {
                // ignore
              }
            }
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        }
      }

      const sessionChangedBeforeFinalize = _sessionSwitchEpoch !== originSessionEpoch;
      if (sessionChangedBeforeFinalize) {
        if (fullText && originSessionId) {
          recordMessageToSession('ai', fullText, originSessionId);
        }
        return;
      }

      if (!fullText) {
        // Show a localized placeholder, but never persist it as if it were the
        // model's answer: it would become the session title and be replayed to
        // the provider as assistant history on the next turn.
        renderMarkdownSafely(aiContentDiv, t('chat_empty_response'));
      } else if (Array.isArray(state.chat.history)) {
        state.chat.history.push({ role: 'user', content: prompt }, { role: 'assistant', content: fullText });
        if (state.chat.history.length > 40) {
          state.chat.history.splice(0, state.chat.history.length - 40);
        }
      }

      if (fullText) {
        renderMarkdownSafely(aiContentDiv, fullText);
        recordMessageToSession('ai', fullText, originSessionId);
        responsePersisted = true;
      }
      enhanceCodeBlocks(aiContentDiv);
      aiMsgDiv.classList.remove('streaming');
      appendMessageActions(aiMsgDiv, () => fullText);
      triggerHaptic('light');
      pruneChatLog();
      syncScrollBottomBtn();
    } catch (e) {
      aiMsgDiv.classList.remove('streaming');
      if (_sessionSwitchEpoch !== originSessionEpoch) {
        if (fullText && originSessionId) {
          recordMessageToSession('ai', fullText, originSessionId);
        }
        return;
      }
      exitedWithError = true;
      if (e.name === 'AbortError') {
        // Persist what the user already received before appending the cancel
        // marker; the session-switch path does the same, and without this the
        // partial answer vanished on reload while the user turn remained.
        const savedPartialText = fullText;
        if (savedPartialText) {
          if (Array.isArray(state.chat.history)) {
            state.chat.history.push(
              { role: 'user', content: prompt },
              { role: 'assistant', content: savedPartialText },
            );
            if (state.chat.history.length > 40) {
              state.chat.history.splice(0, state.chat.history.length - 40);
            }
          }
          recordMessageToSession('ai', savedPartialText, originSessionId);
          responsePersisted = true;
        }
        fullText += '\n\n*(' + t('chat_cancelled') + ')*';
        renderMarkdownSafely(aiContentDiv, fullText);
        if (savedPartialText) {
          enhanceCodeBlocks(aiContentDiv);
          appendMessageActions(aiMsgDiv, () => savedPartialText);
        }
        setStatus(t('chat_cancelled'), 'warn');
      } else {
        const message = e?.message || t('chat_unknown_error');
        console.error('Chat Stream Error:', e);
        if (fullText) {
          // A mid-stream failure after content arrived used to replace the
          // already-received text with the error, discarding it from the DOM
          // and from history. Keep the partial answer and append the reason.
          const savedPartialText = fullText;
          renderMarkdownSafely(aiContentDiv, `${savedPartialText}\n\n> ${t('status_error')}: ${message}`);
          if (Array.isArray(state.chat.history)) {
            state.chat.history.push(
              { role: 'user', content: prompt },
              { role: 'assistant', content: savedPartialText },
            );
            if (state.chat.history.length > 40) {
              state.chat.history.splice(0, state.chat.history.length - 40);
            }
          }
          recordMessageToSession('ai', savedPartialText, originSessionId);
          responsePersisted = true;
          enhanceCodeBlocks(aiContentDiv);
          appendMessageActions(aiMsgDiv, () => savedPartialText);
        } else {
          aiContentDiv.textContent = `${t('status_error')}: ${message}`;
        }
        toast.error(t('chat_error', { error: message }));
        setStatus(t('status_error'), 'err');
        if (dom.chatLog) {
          dom.chatLog.setAttribute('aria-live', 'assertive');
          if (_ariaLiveTimerId !== null) clearTimeout(_ariaLiveTimerId);
          _ariaLiveTimerId = setTimeout(() => {
            _ariaLiveTimerId = null;
            dom.chatLog?.setAttribute?.('aria-live', 'polite');
          }, 3000);
          _ariaLiveTimerId?.unref?.();
        }
      }
    } finally {
      aiMsgDiv.classList.remove('streaming');
      const sessionChanged = _sessionSwitchEpoch !== originSessionEpoch;
      const ownsActiveRequest = state.chat.abortController === abortController;
      if (!sessionChanged || ownsActiveRequest) {
        dom.chatLog.setAttribute('aria-busy', 'false');
      }
      if (ownsActiveRequest) {
        state.chat.abortController = null;
        sendBtn.disabled = false;
        sendBtn.classList.remove('u-hidden');
        abortBtn.classList.remove('is-shown');
        if (dom.attachImageBtn) dom.attachImageBtn.disabled = false;
      }
      if ((!exitedWithError && !sessionChanged) || (sessionChanged && ownsActiveRequest)) {
        setStatus(t('status_ready'));
      }

      if (!sessionChanged) {
        const remaining = [];
        state.chat.attachments.forEach((att) => {
          // Only a stored answer proves the uploads were consumed by a
          // successful turn. Any error (including one after partial content)
          // keeps the files so a retry does not silently lose them.
          if (responsePersisted && att.assetKey) {
            if (att.previewUrl && typeof URL?.revokeObjectURL === 'function') {
              URL.revokeObjectURL(att.previewUrl);
            }
          } else {
            att.uploading = false;
            remaining.push(att);
          }
        });
        state.chat.attachments.length = 0;
        state.chat.attachments.push(...remaining);
        updateAttachmentPreview();
        updateSendButton();
      } else if (ownsActiveRequest) {
        state.chat.attachments.forEach((att) => {
          att.uploading = false;
        });
        updateAttachmentPreview();
        updateSendButton();
      }
    }
  }

  function abortChat() {
    if (state.chat.abortController) {
      state.chat.abortController.abort();
    }
  }

  function clearLogDom() {
    if (_ariaLiveTimerId !== null) {
      clearTimeout(_ariaLiveTimerId);
      _ariaLiveTimerId = null;
    }
    if (!dom.chatLog) return;
    while (dom.chatLog.firstChild) {
      const child = dom.chatLog.firstChild;
      if (child?._blobUrls && typeof URL?.revokeObjectURL === 'function') {
        for (const u of child._blobUrls) URL.revokeObjectURL(u);
      }
      dom.chatLog.removeChild(child);
    }
    syncEmptyState();
    syncScrollBottomBtn();
  }

  function resetComposerAfterSessionSwitch() {
    if (!state.chat.abortController) return;
    abortChat();
    state.chat.abortController = null;
    if (dom.sendChatBtn) {
      dom.sendChatBtn.disabled = false;
      dom.sendChatBtn.classList.remove('u-hidden');
    }
    if (dom.abortChatBtn) dom.abortChatBtn.classList.remove('is-shown');
    if (dom.attachImageBtn) dom.attachImageBtn.disabled = false;
    if (dom.chatLog) dom.chatLog.setAttribute('aria-busy', 'false');
    state.chat.attachments.forEach((att) => {
      att.uploading = false;
    });
    updateAttachmentPreview();
    updateSendButton();
    if (typeof _lastSetStatus === 'function') {
      _lastSetStatus(t('status_ready'));
    }
  }

  function startNewChat() {
    _sessionSwitchEpoch++;
    resetComposerAfterSessionSwitch();
    clearLogDom();
    state.chat.history = [];
    if (dom.conversationId) dom.conversationId.value = '';
    if (dom.conversationTitle) dom.conversationTitle.value = 'My AI Conversation';
    window.__saveConvState?.(true);
    _activeSessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    state.chat.currentSessionId = _activeSessionId;
    writeStoredSessions();
    renderHistoryList();
    triggerHaptic('light');
  }

  function loadSession(sessionId) {
    if (_sessions.length === 0) _sessions = readStoredSessions();
    const session = _sessions.find((s) => s.id === sessionId);
    if (!session) return;
    _sessionSwitchEpoch++;
    resetComposerAfterSessionSwitch();
    _activeSessionId = session.id;
    state.chat.currentSessionId = session.id;
    clearLogDom();
    if (dom.conversationId) dom.conversationId.value = session.conversationId || '';
    if (dom.conversationTitle) dom.conversationTitle.value = session.title || '';
    window.__saveConvState?.(true);
    state.chat.history = [];
    for (const msg of session.messages || []) {
      addMsg(msg.role, msg.content, [], { persist: false });
      state.chat.history.push({
        role: msg.role === 'user' || msg.role === 'system' ? msg.role : 'assistant',
        content: msg.content,
      });
    }
    if (state.chat.history.length > 40) {
      state.chat.history.splice(0, state.chat.history.length - 40);
    }
    writeStoredSessions();
    renderHistoryList();
  }

  /**
   * Records a server-side conversation id on the active session.
   *
   * The composer field is not the source of truth across reloads: creating a
   * conversation updated only the DOM, so restoring the session later replaced
   * the id with the session's older (empty) copy and subsequent turns opened a
   * brand-new server conversation.
   *
   * @param {unknown} conversationId
   */
  function setActiveSessionConversationId(conversationId) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return;
    if (_sessions.length === 0) _sessions = readStoredSessions();
    const session = _activeSessionId ? _sessions.find((s) => s.id === _activeSessionId) : null;
    if (!session) return;
    if (session.conversationId === id) return;
    session.conversationId = id;
    session.updatedAt = Date.now();
    _sessions.sort((a, b) => (b?.updatedAt || 0) - (a?.updatedAt || 0));
    writeStoredSessions();
  }

  function deleteSession(sessionId) {
    _sessions = _sessions.filter((s) => s.id !== sessionId);
    if (_activeSessionId === sessionId) {
      _activeSessionId = null;
      writeStoredSessions();
      startNewChat();
      return;
    }
    writeStoredSessions();
    renderHistoryList();
  }

  /**
   * Loads the agent session history.
   *
   * The session record is the source of truth for `conversationId`; creating a
   * conversation writes it into the session (`setActiveSessionConversationId`).
   * The shared composer state is deliberately NOT applied here: it is written by
   * every tab/profile, so adopting it could overwrite this session's id with
   * another tab's conversation.
   */
  function initSessionHistory() {
    _sessions = readStoredSessions();
    try {
      const savedActive =
        typeof localStorage !== 'undefined' ? localStorage.getItem(CHAT_ACTIVE_SESSION_KEY) : null;
      if (savedActive && _sessions.some((s) => s.id === savedActive && s.messages?.length > 0)) {
        loadSession(savedActive);
      } else {
        renderHistoryList();
        syncEmptyState();
      }
    } catch {
      renderHistoryList();
      syncEmptyState();
    }
  }

  return {
    addMsg,
    updateAttachmentPreview,
    sendChat,
    abortChat,
    pruneChatLog,
    initCharCounter,
    startNewChat,
    loadSession,
    deleteSession,
    setActiveSessionConversationId,
    initSessionHistory,
    syncEmptyState,
  };
}
