/**
 * Android Native Bridge & Mobile Viewport Integration
 * Provides safe fallbacks on desktop/mobile web browsers while unlocking
 * native Android Share, MediaStore Save, Haptics, System Bars sync, Back
 * navigation, and incoming ACTION_SEND payloads inside the Capacitor WebView.
 */

import { t } from './i18n.js';
import { toast } from './toast.js';

function getNativeBridge() {
  if (typeof window === 'undefined') return null;
  return window.OneMinAndroid || null;
}

export function isAndroidNativeApp() {
  return Boolean(getNativeBridge()) || document.documentElement?.dataset?.platform === 'android';
}

export function getAndroidAppInfo() {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.getAppInfo !== 'function') return null;
  try {
    return JSON.parse(bridge.getAppInfo() || '{}');
  } catch {
    return null;
  }
}

export function triggerHaptic(type = 'light') {
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.hapticFeedback === 'function') {
    try {
      bridge.hapticFeedback(type);
    } catch {
      // Ignore native bridge error
    }
  }
}

export function syncAndroidSystemTheme(isDark) {
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.setSystemTheme === 'function') {
    try {
      bridge.setSystemTheme(Boolean(isDark));
    } catch {
      // Ignore
    }
  }
}

export async function copyTextSmart(text) {
  if (!text) return false;
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.copyToClipboard === 'function') {
    try {
      if (bridge.copyToClipboard(String(text))) {
        triggerHaptic('light');
        return true;
      }
    } catch {
      // Fall through to browser clipboard
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(String(text));
    return true;
  }
  return false;
}

export async function shareTextSmart(title, text) {
  if (!text) return false;
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.shareText === 'function') {
    try {
      triggerHaptic('light');
      return Boolean(bridge.shareText(String(title || ''), String(text)));
    } catch {
      // Fall through
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title: title || '1min AI Client', text: String(text) });
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') return false;
    }
  }
  const copied = await copyTextSmart(text);
  if (copied) {
    toast.success(t('copied_to_clipboard', 'クリップボードにコピーしました'));
  }
  return copied;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed reading media blob'));
    reader.readAsDataURL(blob);
  });
}

function extensionFromMime(mimeType) {
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'audio/mpeg': 'mp3',
    'application/pdf': 'pdf',
  };
  return map[String(mimeType || '').toLowerCase()] || 'bin';
}

function inferFilename(url, mimeType, fallbackPrefix = '1min-ai') {
  try {
    const u = new URL(url, window.location.origin);
    const candidate = u.searchParams.get('key') || u.searchParams.get('url') || u.pathname;
    const base = candidate.split('/').pop()?.split('?')[0] || '';
    if (base && /\.[a-z0-9]{2,5}$/i.test(base)) {
      return base;
    }
  } catch {
    // Ignore
  }
  return `${fallbackPrefix}-${Date.now()}.${extensionFromMime(mimeType)}`;
}

async function fetchMediaBlob(url) {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const mimeType = blob.type || response.headers.get('content-type') || 'application/octet-stream';
  return { blob, mimeType: mimeType.split(';')[0].trim() };
}

export async function saveMediaSmart(url, suggestedName = '') {
  if (!url) return false;
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.saveMediaBase64 === 'function') {
    try {
      const { blob, mimeType } = await fetchMediaBlob(url);
      const base64 = await blobToBase64(blob);
      const fileName = suggestedName || inferFilename(url, mimeType);
      const rawRes = bridge.saveMediaBase64(base64, mimeType, fileName);
      const parsed = JSON.parse(rawRes || '{}');
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Native save failed');
      }
      triggerHaptic('confirm');
      toast.success(t('media_saved_success', { path: parsed.location || parsed.fileName }));
      return true;
    } catch (err) {
      toast.error(t('media_save_failed', { error: err?.message || String(err) }));
      return false;
    }
  }

  // Web / Desktop browser fallback: blob download
  try {
    const { blob, mimeType } = await fetchMediaBlob(url);
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = suggestedName || inferFilename(url, mimeType);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    return true;
  } catch (err) {
    toast.error(t('media_save_failed', { error: err?.message || String(err) }));
    return false;
  }
}

export async function shareMediaSmart(url, suggestedName = '') {
  if (!url) return false;
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.shareMediaBase64 === 'function') {
    try {
      const { blob, mimeType } = await fetchMediaBlob(url);
      const base64 = await blobToBase64(blob);
      const fileName = suggestedName || inferFilename(url, mimeType);
      const rawRes = bridge.shareMediaBase64(base64, mimeType, fileName);
      const parsed = JSON.parse(rawRes || '{}');
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Native share failed');
      }
      triggerHaptic('light');
      return true;
    } catch (err) {
      toast.error(t('media_share_failed', { error: err?.message || String(err) }));
      return false;
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      const { blob, mimeType } = await fetchMediaBlob(url);
      const fileName = suggestedName || inferFilename(url, mimeType);
      const file = new File([blob], fileName, { type: mimeType });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ title: fileName, files: [file] });
        return true;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return false;
    }
  }

  return saveMediaSmart(url, suggestedName);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function readStagedShareFile(fileMeta) {
  const bridge = getNativeBridge();
  if (!bridge || typeof bridge.readSharedFileChunk !== 'function') return null;
  const chunkSize = 256 * 1024;
  const parts = [];
  let offset = 0;
  try {
    while (offset < (fileMeta.size || 0) || offset === 0) {
      const b64 = bridge.readSharedFileChunk(fileMeta.id, offset, chunkSize);
      if (!b64) break;
      const bytes = base64ToUint8Array(b64);
      if (bytes.length === 0) break;
      parts.push(bytes);
      offset += bytes.length;
      if (bytes.length < chunkSize) break;
    }
    if (parts.length === 0) return null;
    return new File(parts, fileMeta.name || 'shared-file', {
      type: fileMeta.mimeType || 'application/octet-stream',
    });
  } finally {
    try {
      bridge.releaseSharedFile?.(fileMeta.id);
    } catch {
      // Ignore cleanup error
    }
  }
}

export function initAndroidIntegration({ onAction, onBackRequest } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const root = document.documentElement;
  const applyInsets = (top, bottom, left, right, imeOpen) => {
    root.style.setProperty('--android-inset-top', `${Math.max(0, Number(top) || 0)}px`);
    root.style.setProperty('--android-inset-bottom', `${Math.max(0, Number(bottom) || 0)}px`);
    root.style.setProperty('--android-inset-left', `${Math.max(0, Number(left) || 0)}px`);
    root.style.setProperty('--android-inset-right', `${Math.max(0, Number(right) || 0)}px`);
    root.classList.toggle('ime-open', Boolean(imeOpen));
  };

  window.__updateAndroidInsets = applyInsets;

  // Hydrate initial insets from native getAppInfo() if already populated
  const info = getAndroidAppInfo();
  if (info && info.platform === 'android') {
    applyInsets(info.insetsTop, info.insetsBottom, info.insetsLeft, info.insetsRight, info.imeOpen);
  }

  // Mobile web fallback: detect virtual keyboard via visualViewport shrink on small screens
  if (!getNativeBridge() && window.visualViewport) {
    let baseHeight = window.innerHeight;
    const syncViewportIme = () => {
      if (window.innerWidth > 1024) {
        root.classList.remove('ime-open');
        return;
      }
      baseHeight = Math.max(baseHeight, window.innerHeight);
      const activeTag = document.activeElement?.tagName;
      const isTextFocused = activeTag === 'TEXTAREA' || activeTag === 'INPUT';
      const heightDiff = baseHeight - window.visualViewport.height;
      root.classList.toggle('ime-open', isTextFocused && heightDiff > 140);
    };
    window.visualViewport.addEventListener('resize', syncViewportIme);
    document.addEventListener('focusout', () => {
      setTimeout(syncViewportIme, 80);
    });
  }

  // Back button handler invoked by MainActivity
  window.__handleAndroidBack = () => {
    if (typeof onBackRequest === 'function') {
      return Boolean(onBackRequest());
    }
    return false;
  };

  const drainPendingAction = () => {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.consumePendingAction !== 'function') return;
    let raw;
    try {
      raw = bridge.consumePendingAction();
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const action = JSON.parse(raw);
      const files = [];
      if (Array.isArray(action.shareFiles)) {
        for (const meta of action.shareFiles) {
          const file = readStagedShareFile(meta);
          if (file) files.push(file);
        }
      }
      if (typeof onAction === 'function') {
        onAction({ ...action, files });
      }
    } catch (err) {
      console.warn('Failed processing Android pending action:', err);
    }
  };

  window.__onAndroidActionAvailable = drainPendingAction;
  drainPendingAction();
}
