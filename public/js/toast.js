/**
 * Toast notification system
 * Replaces native alert() with styled notifications
 */

import { t } from './i18n.js';
import { injectStaticStyles } from './dom-style.js';

const toastContainer = document.createElement('div');
toastContainer.id = 'toast-container';
document.body.appendChild(toastContainer);

const TOAST_CSS = `
  #toast-container {
    position: fixed;
    top: 20px;
    right: 20px;
    z-index: 10000;
    display: flex;
    flex-direction: column;
    gap: 10px;
    pointer-events: none;
  }

  .toast {
    min-width: 280px;
    max-width: 420px;
    padding: 12px 16px;
    border-radius: var(--radius-lg, 10px);
    background: var(--surface-elevated, rgba(18, 24, 36, 0.92));
    backdrop-filter: var(--glass-blur-float, blur(28px) saturate(150%));
    -webkit-backdrop-filter: var(--glass-blur-float, blur(28px) saturate(150%));
    border: 1px solid var(--glass-border-strong, rgba(255, 255, 255, 0.16));
    box-shadow: var(--glass-shadow-float, 0 24px 60px -12px rgba(0, 0, 0, 0.65)),
      inset 0 1px 0 var(--glass-specular, rgba(255, 255, 255, 0.08));
    color: var(--text, #edf2f7);
    font-size: 0.85rem;
    font-weight: 500;
    line-height: 1.5;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    pointer-events: auto;
    animation: toast-in 0.25s cubic-bezier(0.22, 1, 0.36, 1);
    cursor: default;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }

  .toast:hover {
    border-color: var(--glass-border-hover, rgba(255, 255, 255, 0.2));
  }

  .toast.removing {
    animation: toast-out 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }

  .toast-icon {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    margin-top: 2px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .toast-content {
    flex: 1;
    word-break: break-word;
  }

  .toast-close {
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-subtle, rgba(255, 255, 255, 0.04));
    border: 1px solid transparent;
    border-radius: var(--radius-sm, 6px);
    color: var(--text-muted, #94a3b8);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
    padding: 0;
  }

  .toast-close:hover {
    background: var(--surface-subtle-hover, rgba(255, 255, 255, 0.08));
    color: var(--text, #edf2f7);
  }

  /* Toast types */
  .toast-success {
    border-left: 3px solid var(--ok, #22c55e);
  }
  .toast-success .toast-icon { color: var(--ok, #22c55e); }

  .toast-error {
    border-left: 3px solid var(--danger, #ef4444);
  }
  .toast-error .toast-icon { color: var(--danger, #ef4444); }

  .toast-warning {
    border-left: 3px solid var(--warn, #f59e0b);
  }
  .toast-warning .toast-icon { color: var(--warn, #f59e0b); }

  .toast-info {
    border-left: 3px solid var(--accent, #4f8cff);
  }
  .toast-info .toast-icon { color: var(--accent, #4f8cff); }

  @keyframes toast-in {
    from {
      opacity: 0;
      transform: translateX(100%) scale(0.9);
    }
    to {
      opacity: 1;
      transform: translateX(0) scale(1);
    }
  }

  @keyframes toast-out {
    from {
      opacity: 1;
      transform: translateX(0) scale(1);
    }
    to {
      opacity: 0;
      transform: translateX(100%) scale(0.9);
    }
  }

  @media (max-width: 768px) {
    #toast-container {
      top: calc(12px + var(--safe-area-inset-top, 0px));
      right: 12px;
      left: 12px;
    }

    .toast {
      min-width: auto;
      max-width: none;
    }
  }

  @media (max-width: 480px) {
    #toast-container {
      top: auto;
      bottom: calc(var(--bottom-nav-height, 64px) + 12px + var(--safe-area-inset-bottom, 0px));
      right: 10px;
      left: 10px;
    }

    html.ime-open #toast-container {
      bottom: 12px;
    }
  }
`;

// Inject the stylesheet via dom-style so it picks up the per-request CSP
// nonce and we get a single source of truth for dynamic CSS in the app.
injectStaticStyles('toast-styles', TOAST_CSS);

// Prompt/confirm dialogs each listen on `document` for Enter/Escape. Without an
// ownership stack, two dialogs opened in quick succession (e.g. pressing F2
// twice in the explorer) both resolve on a single Enter, issuing two renames.
/** @type {object[]} */
const openDialogs = [];
const registerDialog = (token) => {
  openDialogs.push(token);
};
const unregisterDialog = (token) => {
  const index = openDialogs.indexOf(token);
  if (index !== -1) openDialogs.splice(index, 1);
};
const isTopDialog = (token) => openDialogs[openDialogs.length - 1] === token;

const ICONS = {
  success: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
  error: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`,
  warning: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`,
  info: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`,
};

/**
 * Safely parse an SVG string using DOMParser and return the SVGElement.
 * Using DOMParser instead of innerHTML avoids the pattern of directly
 * injecting HTML strings, reducing the risk of XSS if icon strings
 * were ever made dynamic in the future.
 */
function parseSvgIcon(svgString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svgEl = doc.documentElement;
  // DOMParser returns an <parsererror> element on failure — check for it.
  if (svgEl.tagName === 'parsererror' || svgEl.querySelector('parsererror')) {
    return null;
  }
  return svgEl;
}

/**
 * Show a toast notification
 * @param {string} message - The message to display
 * @param {Object} options - Configuration options
 * @param {string} options.type - Toast type: 'success', 'error', 'warning', 'info'
 * @param {number} options.duration - Duration in ms (0 = no auto-dismiss)
 * @param {boolean} options.dismissible - Whether to show close button
 */
function showToast(message, options = {}) {
  const { type = 'info', duration = 5000, dismissible = true } = options;

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.setAttribute('role', 'alert');
  if (type === 'error') {
    toast.setAttribute('aria-live', 'assertive');
  }

  const icon = document.createElement('div');
  icon.className = 'toast-icon';
  // SEC: Use DOMParser instead of innerHTML to avoid the innerHTML pattern.
  const svgEl = parseSvgIcon(ICONS[type] || ICONS.info);
  if (svgEl) icon.appendChild(svgEl);

  const content = document.createElement('div');
  content.className = 'toast-content';
  content.textContent = message;

  toast.appendChild(icon);
  toast.appendChild(content);

  if (dismissible) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', t('toast_close'));
    const closeSvg = parseSvgIcon(
      `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
    );
    if (closeSvg) closeBtn.appendChild(closeSvg);
    closeBtn.onclick = () => {
      if (dismissTimeout) clearTimeout(dismissTimeout);
      removeToast(toast);
    };
    toast.appendChild(closeBtn);
  }

  toastContainer.appendChild(toast);

  // Auto-dismiss
  let dismissTimeout;
  if (duration > 0) {
    dismissTimeout = setTimeout(() => removeToast(toast), duration);
  }

  // Pause on hover
  toast.addEventListener('mouseenter', () => {
    if (dismissTimeout) {
      clearTimeout(dismissTimeout);
      dismissTimeout = null;
    }
  });

  toast.addEventListener('mouseleave', () => {
    if (dismissTimeout) clearTimeout(dismissTimeout);
    if (duration > 0 && !toast.classList.contains('removing')) {
      dismissTimeout = setTimeout(() => removeToast(toast), duration);
    }
  });

  return toast;
}

function removeToast(toast) {
  if (!toast || toast.classList.contains('removing')) return;

  toast.classList.add('removing');
  let removed = false;
  let fallbackTimer;
  const remove = () => {
    if (removed) return;
    removed = true;
    clearTimeout(fallbackTimer);
    toast.removeEventListener('animationend', remove);
    toast.remove();
  };
  toast.addEventListener('animationend', remove, { once: true });
  // Reduced-motion styles, test environments, and interrupted animations may
  // never dispatch animationend. Do not leave dismissed toasts in the DOM.
  fallbackTimer = setTimeout(remove, 500);
}

/**
 * Show success toast
 */
function toastSuccess(message, options = {}) {
  return showToast(message, { ...options, type: 'success' });
}

/**
 * Show error toast
 */
function toastError(message, options = {}) {
  return showToast(message, {
    ...options,
    type: 'error',
    duration: options.duration !== undefined ? options.duration : 0,
  });
}

/**
 * Show warning toast
 */
function toastWarning(message, options = {}) {
  return showToast(message, { ...options, type: 'warning' });
}

/**
 * Show info toast
 */
function toastInfo(message, options = {}) {
  return showToast(message, { ...options, type: 'info' });
}

let _toastDialogSeq = 0;

function restoreFocusIfConnected(el) {
  if (el && el.isConnected !== false && typeof el.focus === 'function') {
    try {
      el.focus();
    } catch {
      // Ignore focus restoration errors
    }
  }
}

/**
 * Prompt dialog replacement (returns Promise resolving to string or null)
 */
function toastPrompt(message, defaultValue = '', options = {}) {
  return new Promise((resolve) => {
    const { confirmText = t('toast_confirm'), cancelText = t('btn_cancel'), type = 'info', signal } = options;
    if (signal?.aborted) {
      resolve(null);
      return;
    }

    const previouslyFocused = document.activeElement;
    const msgId = `toast-dialog-msg-${++_toastDialogSeq}`;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type} toast--prompt`;
    toast.setAttribute?.('role', 'dialog');
    toast.setAttribute?.('aria-modal', 'true');
    toast.setAttribute?.('aria-labelledby', msgId);

    const content = document.createElement('div');
    content.className = 'toast-content';

    const msgEl = document.createElement('div');
    msgEl.className = 'toast-prompt-message';
    msgEl.id = msgId;
    msgEl.textContent = message;

    const inputEl = document.createElement('input');
    inputEl.type = 'text';
    inputEl.value = defaultValue;
    inputEl.className = 'toast-input';

    content.appendChild(msgEl);
    content.appendChild(inputEl);

    const actions = document.createElement('div');
    actions.className = 'toast-actions';

    let settled = false;
    let onKey;
    const onAbort = () => finish(null);
    const dialogToken = {};
    const finish = (value) => {
      if (settled) return;
      settled = true;
      unregisterDialog(dialogToken);
      if (onKey) document.removeEventListener('keydown', onKey);
      signal?.removeEventListener?.('abort', onAbort);
      removeToast(toast);
      restoreFocusIfConnected(previouslyFocused);
      resolve(value);
    };

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'toast-btn toast-btn--cancel';
    cancelBtn.textContent = cancelText;
    cancelBtn.onclick = () => finish(null);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'toast-btn toast-btn--confirm';
    confirmBtn.textContent = confirmText;
    confirmBtn.onclick = () => finish(inputEl.value);

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);

    toast.appendChild(content);
    toast.appendChild(actions);

    toastContainer.appendChild(toast);
    registerDialog(dialogToken);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    inputEl.focus();
    inputEl.select();

    onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopDialog(dialogToken)) return;
      if (e.key === 'Tab') {
        const focusable = [inputEl, cancelBtn, confirmBtn];
        const idx = focusable.indexOf(document.activeElement);
        e.preventDefault?.();
        if (e.shiftKey) {
          focusable[idx <= 0 ? focusable.length - 1 : idx - 1].focus?.();
        } else {
          focusable[idx === -1 || idx === focusable.length - 1 ? 0 : idx + 1].focus?.();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        finish(null);
      } else if (
        e.key === 'Enter' &&
        (document.activeElement === inputEl || toast.contains(document.activeElement))
      ) {
        e.preventDefault();
        finish(inputEl.value);
      }
    };
    document.addEventListener('keydown', onKey);
  });
}

/**
 * Confirm dialog replacement (returns Promise)
 */
function toastConfirm(message, options = {}) {
  return new Promise((resolve) => {
    const {
      confirmText = t('toast_confirm'),
      cancelText = t('btn_cancel'),
      type = 'warning',
      signal,
    } = options;
    if (signal?.aborted) {
      resolve(false);
      return;
    }

    const previouslyFocused = document.activeElement;
    const msgId = `toast-dialog-msg-${++_toastDialogSeq}`;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type} toast--confirm`;
    toast.setAttribute?.('role', 'dialog');
    toast.setAttribute?.('aria-modal', 'true');
    toast.setAttribute?.('aria-labelledby', msgId);

    const content = document.createElement('div');
    content.className = 'toast-content';
    content.id = msgId;
    content.textContent = message;

    const actions = document.createElement('div');
    actions.className = 'toast-actions';

    let settled = false;
    let onKey;
    const onAbort = () => finish(false);
    const dialogToken = {};
    const finish = (value) => {
      if (settled) return;
      settled = true;
      unregisterDialog(dialogToken);
      if (onKey) document.removeEventListener('keydown', onKey);
      signal?.removeEventListener?.('abort', onAbort);
      removeToast(toast);
      restoreFocusIfConnected(previouslyFocused);
      resolve(value);
    };

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'toast-btn toast-btn--cancel';
    cancelBtn.textContent = cancelText;
    cancelBtn.onclick = () => finish(false);

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'toast-btn toast-btn--confirm';
    confirmBtn.textContent = confirmText;
    confirmBtn.onclick = () => finish(true);

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);

    toast.appendChild(content);
    toast.appendChild(actions);

    toastContainer.appendChild(toast);
    registerDialog(dialogToken);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    cancelBtn.focus?.();

    // Escape key to cancel and Tab trap inside dialog (only the newest dialog reacts)
    onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopDialog(dialogToken)) return;
      if (e.key === 'Tab') {
        const focusable = [cancelBtn, confirmBtn];
        const idx = focusable.indexOf(document.activeElement);
        e.preventDefault?.();
        if (e.shiftKey) {
          focusable[idx <= 0 ? focusable.length - 1 : idx - 1].focus?.();
        } else {
          focusable[idx === -1 || idx === focusable.length - 1 ? 0 : idx + 1].focus?.();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        finish(false);
      }
    };
    document.addEventListener('keydown', onKey);
  });
}

// Export for use in other modules
export const toast = {
  show: showToast,
  success: toastSuccess,
  error: toastError,
  warning: toastWarning,
  info: toastInfo,
  confirm: toastConfirm,
  prompt: toastPrompt,
};
window.toast = toast;
