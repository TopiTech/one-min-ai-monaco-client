/**
 * Theme management module
 * Handles dark/light mode switching with localStorage persistence
 */

import { t } from './i18n.js';

const STORAGE_KEY_THEME = 'monaco_client_theme';

let _themeToggleTimer = null;

function safeThemeStorageGet() {
  try {
    const val = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY_THEME) : null;
    return val === 'dark' || val === 'light' ? val : null;
  } catch {
    return null;
  }
}

function safeThemeStorageSet(value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY_THEME, value);
  } catch {
    // Ignore storage quota/security errors
  }
}

let _themeMediaListenerBound = false;
let _themeLangListenerBound = false;

export function initTheme() {
  const saved = safeThemeStorageGet();
  const mediaQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  if (saved === 'dark' || saved === 'light') {
    document.documentElement.setAttribute('data-theme', saved);
  } else {
    // Always set data-theme based on system preference for CSS to work correctly
    const prefersDark = Boolean(mediaQuery?.matches);
    document.documentElement.setAttribute('data-theme', prefersDark ? 'dark' : 'light');
  }
  updateThemeUI();

  // A11Y-4: Listen to OS prefers-color-scheme changes when no saved preference
  if (!saved && mediaQuery && !_themeMediaListenerBound) {
    _themeMediaListenerBound = true;
    mediaQuery.addEventListener?.('change', (e) => {
      // Only auto-switch if user has never explicitly set a theme
      if (!safeThemeStorageGet()) {
        const isDark = Boolean(e.matches);
        document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
        updateThemeUI();
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('theme-changed', { detail: { isDark } }));
        }
      }
    });
  }

  if (
    !_themeLangListenerBound &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    _themeLangListenerBound = true;
    window.addEventListener('language-changed', updateThemeUI);
  }
}

export function toggleTheme() {
  if (_themeToggleTimer) return;
  _themeToggleTimer = setTimeout(() => {
    _themeToggleTimer = null;
  }, 200);

  const current = document.documentElement.getAttribute('data-theme');
  let next;
  if (current === 'light') {
    next = 'dark';
  } else if (current === 'dark') {
    next = 'light';
  } else {
    const prefersDark = Boolean(
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches,
    );
    next = prefersDark ? 'light' : 'dark';
  }

  document.documentElement.setAttribute('data-theme', next);
  safeThemeStorageSet(next);
  updateThemeUI();

  return next;
}

export function updateThemeUI() {
  const theme = document.documentElement.getAttribute('data-theme');
  const prefersDark = Boolean(
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches,
  );
  const isDark = theme === 'dark' || (!theme && prefersDark);

  const iconDark = document.getElementById('themeIconDark');
  const iconLight = document.getElementById('themeIconLight');
  const label = document.getElementById('themeLabel');
  const mobileIconDark = document.getElementById('mobileThemeIconDark');
  const mobileIconLight = document.getElementById('mobileThemeIconLight');
  const mobileLabel = document.getElementById('mobileThemeLabel');
  const topbarIconDark = document.getElementById('topbarThemeIconDark');
  const topbarIconLight = document.getElementById('topbarThemeIconLight');

  if (iconDark) iconDark.classList.toggle('is-hidden', isDark);
  if (iconLight) iconLight.classList.toggle('is-hidden', !isDark);
  if (mobileIconDark) mobileIconDark.classList.toggle('is-hidden', isDark);
  if (mobileIconLight) mobileIconLight.classList.toggle('is-hidden', !isDark);
  if (topbarIconDark) topbarIconDark.classList.toggle('is-hidden', isDark);
  if (topbarIconLight) topbarIconLight.classList.toggle('is-hidden', !isDark);

  const key = isDark ? 'theme_light' : 'theme_dark';
  if (label) {
    label.setAttribute?.('data-i18n', key);
    label.textContent = t(key);
  }
  if (mobileLabel) {
    mobileLabel.setAttribute?.('data-i18n', key);
    mobileLabel.textContent = t(key);
  }

  if (typeof window !== 'undefined') {
    try {
      window.OneMinAndroid?.setSystemTheme?.(isDark);
    } catch {
      // Ignore native bridge sync error
    }
  }

  return isDark;
}

export function getSavedTheme() {
  return safeThemeStorageGet();
}

export function isDarkTheme() {
  const attr = document.documentElement?.getAttribute?.('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  const saved = getSavedTheme();
  if (saved === 'dark') return true;
  if (saved === 'light') return false;
  return Boolean(
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches,
  );
}
