/**
 * Lightweight i18n module for 1min.ai Monaco Client
 *
 * Usage:
 *   import { t, initI18n, setLanguage, getLanguage } from './i18n.js';
 *   await initI18n();          // loads saved language (default: 'ja')
 *   t('key')                   // returns translated string
 *   t('key', { count: 5 })    // interpolates {count} placeholders
 */

const I18N_STORAGE_KEY = 'monaco_client_lang';
const SUPPORTED_LANGS = ['ja', 'en'];
const DEFAULT_LANG = 'ja';

let _currentLang = DEFAULT_LANG;
let _translations = {};
/** @type {Promise<void>|null} */
let _loadingPromise = null;
let _langRequestId = 0;

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/security errors
  }
}

/**
 * Get nested value from object by dot-separated key.
 * e.g. deepGet({ a: { b: 'val' } }, 'a.b') => 'val'
 */
function deepGet(obj, keyPath) {
  return keyPath
    .split('.')
    .reduce((acc, k) => (acc && typeof acc === 'object' && Object.hasOwn(acc, k) ? acc[k] : undefined), obj);
}

const TRANSLATION_FETCH_TIMEOUT_MS = 2500;

async function fetchTranslationJson(lang) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRANSLATION_FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(`./i18n/${lang}.json`, { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load translation JSON for the given language without letting stale requests overwrite newer ones.
 */
async function loadTranslations(lang, reqId) {
  try {
    const data = await fetchTranslationJson(lang);
    if (reqId === _langRequestId) {
      _translations = data;
      _currentLang = lang;
      safeStorageSet(I18N_STORAGE_KEY, lang);
    }
    return true;
  } catch (err) {
    console.error(`[i18n] Failed to load translations for "${lang}":`, err);
    if (reqId !== _langRequestId) return false;
    // If non-default language fails and we have no loaded translations yet, try default language
    if (lang !== DEFAULT_LANG && Object.keys(_translations).length === 0) {
      try {
        const fallbackData = await fetchTranslationJson(DEFAULT_LANG);
        if (reqId === _langRequestId) {
          _translations = fallbackData;
          _currentLang = DEFAULT_LANG;
          safeStorageSet(I18N_STORAGE_KEY, DEFAULT_LANG);
        }
        return true;
      } catch {
        // Leave existing translations intact
      }
    }
    return false;
  }
}

/**
 * Apply translations to all elements with `data-i18n` attribute.
 * Supports:
 *   data-i18n="key"           → sets textContent
 *   data-i18n-html="key"      → sets innerHTML (for rich content)
 *   data-i18n-placeholder="key" → sets placeholder
 *   data-i18n-title="key"     → sets title
 *   data-i18n-aria="key"      → sets aria-label
 */
function applyTranslations() {
  document.documentElement.lang = _currentLang;

  // Standard text content
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    const val = t(key);
    if (typeof val === 'string' && val !== key) el.textContent = val;
  });

  // Inner HTML (for elements with code tags, etc.)
  document.querySelectorAll('[data-i18n-html]').forEach((el) => {
    const key = el.getAttribute('data-i18n-html');
    const val = t(key);
    if (typeof val === 'string' && val !== key) {
      if (typeof window !== 'undefined' && window.DOMPurify?.sanitize) {
        el.innerHTML = window.DOMPurify.sanitize(val, {
          ALLOWED_TAGS: ['code', 'strong', 'em', 'br', 'kbd', 'span'],
          ALLOWED_ATTR: ['class'],
        });
      } else {
        el.textContent = val;
      }
    }
  });

  // Placeholder
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    const val = t(key);
    if (typeof val === 'string' && val !== key) el.placeholder = val;
  });

  // Title
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    const val = t(key);
    if (typeof val === 'string' && val !== key) el.title = val;
  });

  // Alt text
  document.querySelectorAll('[data-i18n-alt]').forEach((el) => {
    const key = el.getAttribute('data-i18n-alt');
    const val = t(key);
    if (typeof val === 'string' && val !== key) el.setAttribute('alt', val);
  });

  // aria-label
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const key = el.getAttribute('data-i18n-aria');
    const val = t(key);
    if (typeof val === 'string' && val !== key) el.setAttribute('aria-label', val);
  });

  // Update language selector if present
  const langSelector = document.getElementById('langSelector');
  if (langSelector) {
    langSelector.value = _currentLang;
  }
}

/**
 * Translate a key. If translation is missing, returns the fallback (if provided) or the key itself.
 * Supports simple {placeholder} interpolation.
 *
 * @param {string} key
 * @param {Record<string, string|number>|string} [params] Optional params object or fallback string
 * @param {string} [fallback] Optional fallback string if params is an object
 * @returns {string}
 */
export function t(key, params, fallback) {
  let actualParams = params;
  let actualFallback = fallback;
  if (typeof params === 'string' && fallback === undefined) {
    actualFallback = params;
    actualParams = undefined;
  }

  if (typeof key !== 'string') {
    return actualFallback !== undefined ? String(actualFallback) : '';
  }

  let val = deepGet(_translations, key);
  if (val === undefined) {
    val = actualFallback !== undefined ? actualFallback : key;
  }
  if (actualParams && typeof val === 'string' && typeof actualParams === 'object') {
    val = val.replace(/\{([^{}]+)\}/g, (match, k) =>
      Object.hasOwn(actualParams, k) ? String(actualParams[k]) : match,
    );
  }
  return val;
}

/**
 * Initialize i18n system. Loads saved language and applies translations.
 * Call this once at application startup.
 */
export async function initI18n() {
  const saved = safeStorageGet(I18N_STORAGE_KEY);
  const initialLang = SUPPORTED_LANGS.includes(saved) ? saved : DEFAULT_LANG;
  const reqId = ++_langRequestId;
  _currentLang = initialLang;

  _loadingPromise = loadTranslations(initialLang, reqId);
  await _loadingPromise;
  if (reqId !== _langRequestId) return;

  // Apply once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyTranslations, { once: true });
  } else {
    applyTranslations();
  }
}

/**
 * Switch language at runtime.
 * @param {string} lang - Language code ('ja' or 'en')
 */
export async function setLanguage(lang) {
  if (!SUPPORTED_LANGS.includes(lang)) {
    console.warn(`[i18n] Unsupported language: "${lang}"`);
    return;
  }
  const reqId = ++_langRequestId;
  const loaded = await loadTranslations(lang, reqId);
  if (!loaded || reqId !== _langRequestId) return;
  applyTranslations();

  // Dispatch custom event so other modules can react
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('language-changed', { detail: { lang: _currentLang } }));
  }
}

/**
 * Get the current language code.
 * @returns {string}
 */
export function getLanguage() {
  return _currentLang;
}

/**
 * Get list of supported languages.
 * @returns {string[]}
 */
export function getSupportedLanguages() {
  return [...SUPPORTED_LANGS];
}
