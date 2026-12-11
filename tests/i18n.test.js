import { jest } from '@jest/globals';
import fs from 'fs/promises';

function createMockElement(attributes = {}) {
  const el = {
    attributes,
    getAttribute: (name) => attributes[name] || null,
    setAttribute: jest.fn((name, value) => {
      attributes[name] = value;
    }),
    textContent: '',
    innerHTML: '',
    placeholder: '',
    title: '',
    value: '',
  };
  return el;
}

async function loadI18nModule({
  readyState = 'complete',
  savedLang = null,
  translationsJa = { status_done: '完了', nested: { val: 'ネスト' } },
  translationsEn = { status_done: 'Done', greeting: 'Hello {name}!' },
  fetchFail = false,
  fetchJaFail = false,
  fetchEnFail = false,
} = {}) {
  jest.resetModules();

  let store = {};
  if (savedLang !== null) {
    store['monaco_client_lang'] = savedLang;
  }
  global.localStorage = {
    getItem: jest.fn((key) => store[key] || null),
    setItem: jest.fn((key, value) => {
      store[key] = value;
    }),
  };

  const elements = {
    '[data-i18n]': [],
    '[data-i18n-html]': [],
    '[data-i18n-placeholder]': [],
    '[data-i18n-title]': [],
    '[data-i18n-aria]': [],
  };

  const documentElement = { lang: '' };
  const langSelector = createMockElement();

  global.document = {
    readyState,
    documentElement,
    addEventListener: jest.fn(),
    querySelectorAll: jest.fn((selector) => elements[selector] || []),
    getElementById: jest.fn((id) => (id === 'langSelector' ? langSelector : null)),
  };

  global.window = {
    dispatchEvent: jest.fn(),
    DOMPurify: {
      sanitize: jest.fn((value) => `[sanitized]${value}`),
    },
  };
  global.CustomEvent = class CustomEvent {
    constructor(name, init) {
      this.type = name;
      this.detail = init?.detail;
    }
  };

  global.fetch = jest.fn((url) => {
    if (fetchFail) {
      return Promise.reject(new Error('Fetch error'));
    }
    if (url.includes('ja.json')) {
      if (fetchJaFail) {
        return Promise.resolve({
          ok: false,
          status: 500,
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(translationsJa),
      });
    }
    if (url.includes('en.json')) {
      if (fetchEnFail) {
        return Promise.resolve({
          ok: false,
          status: 500,
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(translationsEn),
      });
    }
    return Promise.resolve({ ok: false, status: 404 });
  });

  const module = await import('../public/js/i18n.js');
  return { ...module, elements, documentElement, langSelector };
}

describe('i18n utility module', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete global.fetch;
    delete global.document;
    delete global.window;
    delete global.localStorage;
    delete global.CustomEvent;
  });

  test('t() returns values, support deep nested dot notation and fallback', async () => {
    const { t, initI18n } = await loadI18nModule();
    await initI18n();

    expect(t('status_done')).toBe('完了');
    expect(t('nested.val')).toBe('ネスト');
    expect(t('missing.key')).toBe('missing.key');
  });

  test('t() interpolates parameters correctly', async () => {
    const { t, initI18n, setLanguage } = await loadI18nModule();
    await initI18n();
    await setLanguage('en');

    expect(t('greeting', { name: 'Bob' })).toBe('Hello Bob!');
    expect(t('greeting')).toBe('Hello {name}!');
    // Replacement strings containing $& or $$ must remain literal
    expect(t('greeting', { name: '$& $$ $1' })).toBe('Hello $& $$ $1!');
  });

  test('out-of-order setLanguage fetches do not let older response override latest language', async () => {
    const { t, initI18n, setLanguage, getLanguage } = await loadI18nModule({
      translationsJa: { greeting: 'こんにちは' },
      translationsEn: { greeting: 'Hello' },
    });
    await initI18n();

    let resolveSlowEn;
    let resolveFastJa;
    global.fetch = jest.fn((url) => {
      if (url.includes('en.json')) {
        return new Promise((resolve) => {
          resolveSlowEn = () => resolve({ ok: true, json: async () => ({ greeting: 'Slow EN' }) });
        });
      }
      return new Promise((resolve) => {
        resolveFastJa = () => resolve({ ok: true, json: async () => ({ greeting: 'Fast JA' }) });
      });
    });

    const pEn = setLanguage('en');
    const pJa = setLanguage('ja');
    resolveFastJa();
    await pJa;
    resolveSlowEn();
    await pEn;

    expect(getLanguage()).toBe('ja');
    expect(t('greeting')).toBe('Fast JA');
  });

  test('initI18n uses ja as default or reads saved lang', async () => {
    const { initI18n, getLanguage } = await loadI18nModule();
    await initI18n();
    expect(getLanguage()).toBe('ja');
    expect(global.fetch).toHaveBeenCalledWith(
      './i18n/ja.json',
      expect.objectContaining({ signal: expect.anything() }),
    );

    const { initI18n: initEn, getLanguage: getLangEn } = await loadI18nModule({ savedLang: 'en' });
    await initEn();
    expect(getLangEn()).toBe('en');
    expect(global.fetch).toHaveBeenCalledWith(
      './i18n/en.json',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  test('initI18n waits for DOMContentLoaded if DOM is loading', async () => {
    const { initI18n } = await loadI18nModule({ readyState: 'loading' });
    await initI18n();

    expect(global.document.addEventListener).toHaveBeenCalledWith('DOMContentLoaded', expect.any(Function), {
      once: true,
    });
  });

  test('setLanguage switches language, updates localStorage and dispatches window event', async () => {
    const { initI18n, setLanguage, getLanguage, langSelector } = await loadI18nModule();
    await initI18n();

    // Ignore unsupported language
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await setLanguage('fr');
    expect(consoleWarnSpy).toHaveBeenCalledWith('[i18n] Unsupported language: "fr"');
    expect(getLanguage()).toBe('ja');

    // Switch to en
    await setLanguage('en');
    expect(getLanguage()).toBe('en');
    expect(global.localStorage.setItem).toHaveBeenCalledWith('monaco_client_lang', 'en');
    expect(global.window.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'language-changed',
        detail: { lang: 'en' },
      }),
    );
    expect(langSelector.value).toBe('en');
  });

  test('getSupportedLanguages returns list copy', async () => {
    const { getSupportedLanguages } = await loadI18nModule();
    const list = getSupportedLanguages();
    expect(list).toEqual(['ja', 'en']);
    list.push('fr');
    expect(getSupportedLanguages()).toEqual(['ja', 'en']); // verify copy
  });

  test('applyTranslations maps data-i18n attributes onto elements', async () => {
    const { initI18n, elements, documentElement } = await loadI18nModule();

    const elText = createMockElement({ 'data-i18n': 'status_done' });
    const elHtml = createMockElement({ 'data-i18n-html': 'nested.val' });
    const elPlaceholder = createMockElement({ 'data-i18n-placeholder': 'status_done' });
    const elTitle = createMockElement({ 'data-i18n-title': 'status_done' });
    const elAria = createMockElement({ 'data-i18n-aria': 'status_done' });

    elements['[data-i18n]'].push(elText);
    elements['[data-i18n-html]'].push(elHtml);
    elements['[data-i18n-placeholder]'].push(elPlaceholder);
    elements['[data-i18n-title]'].push(elTitle);
    elements['[data-i18n-aria]'].push(elAria);

    await initI18n();

    expect(elText.textContent).toBe('完了');
    expect(global.window.DOMPurify.sanitize).toHaveBeenCalledWith('ネスト', {
      ALLOWED_TAGS: ['code', 'strong', 'em', 'br', 'kbd', 'span'],
      ALLOWED_ATTR: ['class'],
    });
    expect(elHtml.innerHTML).toBe('[sanitized]ネスト');
    expect(elPlaceholder.placeholder).toBe('完了');
    expect(elTitle.title).toBe('完了');
    expect(elAria.setAttribute).toHaveBeenCalledWith('aria-label', '完了');
    expect(documentElement.lang).toBe('ja');
  });

  test('falls back gracefully on translation load failure', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    // 1. English fails -> falls back to Japanese (which succeeds)
    const { initI18n: initEnFail, getLanguage: getLangEnFail } = await loadI18nModule({
      savedLang: 'en',
      fetchEnFail: true,
    });
    await initEnFail();
    expect(getLangEnFail()).toBe('ja');

    // 2. Both English and Japanese fail -> default to empty translations
    const { initI18n: initBothFail, getLanguage: getLangBothFail } = await loadI18nModule({
      savedLang: 'en',
      fetchFail: true,
    });
    await initBothFail();
    expect(getLangBothFail()).toBe('en');

    // 3. Default language (ja) fails
    const { initI18n: initJaFail, getLanguage: getLangJaFail } = await loadI18nModule({
      savedLang: 'ja',
      fetchJaFail: true,
    });
    await initJaFail();
    expect(getLangJaFail()).toBe('ja');

    consoleErrorSpy.mockRestore();
  });

  test('data-i18n-html falls back to textContent when DOMPurify is unavailable', async () => {
    const { initI18n, elements } = await loadI18nModule();
    delete global.window.DOMPurify;

    const elHtml = createMockElement({ 'data-i18n-html': 'nested.val' });
    elements['[data-i18n-html]'].push(elHtml);

    await initI18n();

    expect(elHtml.textContent).toBe('ネスト');
    expect(elHtml.innerHTML).toBe('');
  });

  test('t() supports optional fallback string for missing keys', async () => {
    const { t, initI18n } = await loadI18nModule();
    await initI18n();

    // Fallback string as second argument
    expect(t('missing_sample_key', 'Fallback string')).toBe('Fallback string');
    // Fallback string with parameter interpolation
    expect(t('missing_sample_key_param', { count: 42 }, 'Count is {count}')).toBe('Count is 42');
    // Existing keys use translated value even when fallback is provided
    expect(t('status_done', 'Fallback string')).toBe('完了');
    // Missing key without fallback returns key name
    expect(t('missing_sample_key')).toBe('missing_sample_key');
  });

  test('public i18n catalogues ja.json and en.json maintain exact key parity', async () => {
    const [jaContent, enContent] = await Promise.all([
      fs.readFile(new URL('../public/i18n/ja.json', import.meta.url), 'utf-8'),
      fs.readFile(new URL('../public/i18n/en.json', import.meta.url), 'utf-8'),
    ]);

    const jaObj = JSON.parse(jaContent);
    const enObj = JSON.parse(enContent);

    const jaKeys = Object.keys(jaObj).sort();
    const enKeys = Object.keys(enObj).sort();

    const missingInEn = jaKeys.filter((k) => !(k in enObj));
    const missingInJa = enKeys.filter((k) => !(k in jaObj));

    expect(missingInEn).toEqual([]);
    expect(missingInJa).toEqual([]);
    expect(jaKeys.length).toBe(enKeys.length);

    // Verify each key has a non-empty string value
    for (const key of jaKeys) {
      expect(typeof jaObj[key]).toBe('string');
      expect(jaObj[key].trim().length).toBeGreaterThan(0);
      expect(typeof enObj[key]).toBe('string');
      expect(enObj[key].trim().length).toBeGreaterThan(0);
    }
  });

  test('every data-i18n attribute in index.html and static t() key in public/js resolves in both catalogues', async () => {
    const [jaContent, enContent, html, appSrc, jsNames] = await Promise.all([
      fs.readFile(new URL('../public/i18n/ja.json', import.meta.url), 'utf-8'),
      fs.readFile(new URL('../public/i18n/en.json', import.meta.url), 'utf-8'),
      fs.readFile(new URL('../public/index.html', import.meta.url), 'utf-8'),
      fs.readFile(new URL('../public/app.js', import.meta.url), 'utf-8'),
      fs.readdir(new URL('../public/js', import.meta.url)),
    ]);
    const jaObj = JSON.parse(jaContent);
    const enObj = JSON.parse(enContent);

    const attrRe = /data-i18n(?:-(?:html|placeholder|title|aria))?="([^"]+)"/g;
    let m;
    while ((m = attrRe.exec(html)) !== null) {
      expect(jaObj[m[1]]).toBeDefined();
      expect(enObj[m[1]]).toBeDefined();
    }

    const jsContents = await Promise.all(
      jsNames
        .filter((f) => f.endsWith('.js'))
        .map((f) => fs.readFile(new URL(`../public/js/${f}`, import.meta.url), 'utf-8')),
    );
    const tRe = /(?:^|[^\w.])t\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    for (const src of [appSrc, ...jsContents]) {
      while ((m = tRe.exec(src)) !== null) {
        if (m[1] === 'key') continue;
        expect(jaObj[m[1]]).toBeDefined();
        expect(enObj[m[1]]).toBeDefined();
      }
    }
  });
});
