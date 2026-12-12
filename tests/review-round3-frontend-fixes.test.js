/**
 * Regression tests for the cross-cutting review round 3 frontend fixes.
 *
 * - language-detect: file paths map to registered Monaco language ids.
 * - editor: a newly created model gets the language detected from its path.
 * - image: a second generate click during the awaited capability refresh is
 *   ignored instead of starting a second paid generation.
 * - chat: the persisted-session budget is measured in UTF-16 bytes, so a
 *   non-ASCII history cannot silently exceed the localStorage quota.
 * - api: the caller-signal listener is removed after a request settles even
 *   when the runtime provides AbortSignal.any().
 */
import { jest } from '@jest/globals';
import { detectLanguageFromPath } from '../public/js/language-detect.js';

function createElement(tag = 'div') {
  const children = [];
  const classes = new Set();
  let text = '';
  const el = {
    tagName: String(tag).toUpperCase(),
    children,
    dataset: {},
    style: {},
    value: '',
    checked: false,
    disabled: false,
    title: '',
    id: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    isConnected: true,
    _parent: null,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      contains: (name) => classes.has(name),
    },
    appendChild(child) {
      children.push(child);
      child._parent = el;
      return child;
    },
    prepend(child) {
      children.unshift(child);
      child._parent = el;
      return child;
    },
    removeChild(child) {
      const index = children.indexOf(child);
      if (index >= 0) children.splice(index, 1);
      return child;
    },
    insertBefore(child, ref) {
      const index = children.indexOf(ref);
      if (index < 0) children.push(child);
      else children.splice(index, 0, child);
      return child;
    },
    remove() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    addEventListener() {},
    removeEventListener() {},
    setAttribute(name, value) {
      el[name] = String(value);
    },
    getAttribute(name) {
      return el[name] === undefined ? null : el[name];
    },
    removeAttribute(name) {
      delete el[name];
    },
    focus() {},
    contains: () => false,
    after() {},
    get firstChild() {
      return children[0] || null;
    },
    get lastChild() {
      return children[children.length - 1] || null;
    },
    get childElementCount() {
      return children.length;
    },
    get nextElementSibling() {
      return null;
    },
    get parentElement() {
      return el._parent;
    },
  };
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: (value) => {
      text = value === undefined || value === null ? '' : String(value);
      children.length = 0;
    },
  });
  Object.defineProperty(el, 'className', {
    get: () => [...classes].join(' '),
    set: (value) => {
      classes.clear();
      for (const name of String(value || '').split(/\s+/)) {
        if (name) classes.add(name);
      }
    },
  });
  return el;
}

const elementsById = new Map();
const documentMock = {
  readyState: 'complete',
  cookie: '',
  documentElement: createElement('html'),
  head: createElement('head'),
  body: createElement('body'),
  activeElement: null,
  getElementById: (id) => elementsById.get(id) || null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => createElement(tag),
  createElementNS: (_ns, tag) => createElement(tag),
  addEventListener() {},
  removeEventListener() {},
};

const windowMock = {
  innerWidth: 1200,
  innerHeight: 800,
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

function createStorage() {
  const store = new Map();
  return {
    store,
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
}

const prevDoc = globalThis.document;
const prevWindow = globalThis.window;
const prevStorage = globalThis.localStorage;
const prevDOMParser = globalThis.DOMParser;
const prevMonaco = globalThis.monaco;

globalThis.document = documentMock;
globalThis.window = windowMock;
globalThis.localStorage = createStorage();
globalThis.DOMParser = class {
  parseFromString() {
    return { documentElement: { tagName: 'svg', querySelector: () => null } };
  }
};

afterAll(() => {
  globalThis.document = prevDoc;
  globalThis.window = prevWindow;
  globalThis.localStorage = prevStorage;
  globalThis.DOMParser = prevDOMParser;
  globalThis.monaco = prevMonaco;
});

describe('language detection from file paths', () => {
  const languages = [
    { id: 'javascript', extensions: ['.js', '.cjs', '.mjs'], filenames: [] },
    { id: 'typescript', extensions: ['.ts', '.tsx'], filenames: [] },
    { id: 'json', extensions: ['.json'], filenames: ['.eslintrc'] },
    { id: 'dockerfile', extensions: [], filenames: ['Dockerfile'] },
  ];

  test('matches extensions case-insensitively on both separator styles', () => {
    expect(detectLanguageFromPath('/repo/src/a.js', languages)).toBe('javascript');
    expect(detectLanguageFromPath('C:\\repo\\A.TSX', languages)).toBe('typescript');
    expect(detectLanguageFromPath('/repo/data.json', languages)).toBe('json');
  });

  test('prefers exact filenames over extensions', () => {
    expect(detectLanguageFromPath('/repo/Dockerfile', languages)).toBe('dockerfile');
    expect(detectLanguageFromPath('/repo/.eslintrc', languages)).toBe('json');
  });

  test('returns undefined for unknown or missing input', () => {
    expect(detectLanguageFromPath('/repo/a.unknown', languages)).toBeUndefined();
    expect(detectLanguageFromPath('/repo/noext', languages)).toBeUndefined();
    expect(detectLanguageFromPath('', languages)).toBeUndefined();
    expect(detectLanguageFromPath('/repo/a.js', null)).toBeUndefined();
  });
});

describe('editor model language', () => {
  test('createModel receives the language detected from the file path', async () => {
    const createModel = jest.fn((value, language, uri) => ({
      value,
      language,
      uri,
      getValue: () => value,
      getAlternativeVersionId: () => 1,
      dispose() {},
    }));
    globalThis.monaco = {
      Uri: { file: (p) => ({ path: p, toString: () => `file://${p}` }) },
      editor: { getModel: () => null, createModel },
      languages: {
        getLanguages: () => [
          { id: 'javascript', extensions: ['.js'], filenames: [] },
          { id: 'dockerfile', extensions: [], filenames: ['Dockerfile'] },
        ],
      },
    };

    const { createEditorManager, createEditorState } = await import('../public/js/editor.js');
    const manager = createEditorManager(createEditorState());

    manager.getOrCreateModel('/repo/src/a.js', 'const a = 1;');
    expect(createModel).toHaveBeenCalledWith('const a = 1;', 'javascript', expect.anything());

    manager.getOrCreateModel('/repo/Dockerfile', 'FROM node:22');
    expect(createModel).toHaveBeenLastCalledWith('FROM node:22', 'dockerfile', expect.anything());

    manager.getOrCreateModel('/repo/a.unknown', 'x');
    expect(createModel).toHaveBeenLastCalledWith('x', undefined, expect.anything());
  });
});

describe('image generation single-flight', () => {
  test('a second click during the capability refresh does not start a second generation', async () => {
    const { loadModels } = await import('../public/js/model-picker.js');
    const { createImageManager } = await import('../public/js/image.js');

    const imageModel = createElement('input');
    imageModel.value = 'gen-model';
    const imageModelLabel = createElement('span');
    elementsById.set('imageModel', imageModel);
    elementsById.set('imageModelLabel', imageModelLabel);

    const editorImageUrl = createElement('input');
    editorImageUrl.value = 'source.png';
    const dom = {
      imagePrompt: Object.assign(createElement('textarea'), { value: 'a prompt' }),
      imageModel,
      imageModelLabel,
      editorImageUrl,
      imageGallery: createElement('div'),
      generateImage: createElement('button'),
      assetResult: createElement('pre'),
    };

    let resolveCapabilities;
    const capabilitiesPromise = new Promise((resolve) => {
      resolveCapabilities = resolve;
    });
    let textEditorCalls = 0;
    const jsonResponse = (data) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (url) => {
      const target = String(url);
      if (target.startsWith('/api/models')) {
        return Promise.resolve(
          jsonResponse({
            providers: {
              '1min': {
                chatModels: [],
                codeModels: [],
                videoModels: [],
                imageModels: [
                  { id: 'gen-model', label: 'Gen', provider: 'OpenAI', tags: ['flagship'] },
                  { id: 'edit-model', label: 'Edit', provider: 'OpenAI', tags: ['editor'] },
                ],
              },
            },
          }),
        );
      }
      if (target.startsWith('/api/images/capabilities')) {
        return capabilitiesPromise;
      }
      if (target.startsWith('/api/images/text-editor')) {
        textEditorCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'test failure' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${target}`));
    };

    try {
      await loadModels();
      imageModel.value = 'gen-model';
      const manager = createImageManager(dom);

      // The pending editor URL switches the model to an editor model, which
      // awaits a capability refresh before the request is built.
      const first = manager.generateImage();
      const second = manager.generateImage();
      await second;

      resolveCapabilities(jsonResponse({ model: 'edit-model', params: [] }));
      await first;

      expect(textEditorCalls).toBe(1);
    } finally {
      globalThis.fetch = prevFetch;
      elementsById.clear();
    }
  });
});

describe('chat session persistence budget', () => {
  test('evicts sessions until the stored payload fits a UTF-16 localStorage quota', async () => {
    const QUOTA_UTF16_BYTES = 5 * 1024 * 1024;
    const store = new Map();
    const storage = {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => {
        const text = String(value);
        let used = 0;
        for (const [storedKey, storedValue] of store) {
          if (storedKey !== key) used += (storedKey.length + storedValue.length) * 2;
        }
        if (used + (key.length + text.length) * 2 > QUOTA_UTF16_BYTES) {
          const error = new Error('QuotaExceededError');
          error.name = 'QuotaExceededError';
          throw error;
        }
        store.set(key, text);
      },
      removeItem: (key) => store.delete(key),
    };

    const bigContent = 'あ'.repeat(2000);
    const sessions = [];
    for (let i = 0; i < 25; i++) {
      const messages = [];
      for (let j = 0; j < 60; j++) {
        messages.push({ role: j % 2 ? 'assistant' : 'user', content: bigContent });
      }
      sessions.push({ id: `s${i}`, title: `session ${i}`, messages, updatedAt: Date.now() - i });
    }
    store.set('monaco_client_chat_sessions', JSON.stringify(sessions));

    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = storage;
    const listEl = createElement('div');
    elementsById.set('chatHistoryList', listEl);
    try {
      const { toast } = await import('../public/js/toast.js');
      const warningSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});

      const { createChatManager, createChatState } = await import('../public/js/chat.js');
      const dom = {
        chatLog: createElement('div'),
        chatPrompt: createElement('textarea'),
        sendChatBtn: createElement('button'),
        abortChatBtn: createElement('button'),
        chatModel: createElement('input'),
        conversationId: createElement('input'),
        conversationTitle: createElement('input'),
      };
      const manager = createChatManager(dom, { chat: createChatState() });
      manager.initSessionHistory();
      manager.startNewChat();

      const stored = store.get('monaco_client_chat_sessions');
      expect(typeof stored).toBe('string');
      expect(stored.length * 2).toBeLessThanOrEqual(QUOTA_UTF16_BYTES);
      expect(store.get('monaco_client_active_session')).toBeTruthy();
      expect(warningSpy).toHaveBeenCalled();
      warningSpy.mockRestore();
    } finally {
      globalThis.localStorage = prevStorage;
      elementsById.delete('chatHistoryList');
    }
  });
});

describe('image extraction from provider responses', () => {
  test('uses temporaryUrl only when no richer result field is present', async () => {
    const { extractImages } = await import('../public/js/api.js');

    expect(
      extractImages({
        aiRecord: { temporaryUrl: 'https://cdn.example.com/temp.png', aiRecordDetail: { resultObject: [] } },
      }),
    ).toEqual(['https://cdn.example.com/temp.png']);
    expect(extractImages({ temporaryUrl: 'https://cdn.example.com/plain.png' })).toEqual([
      'https://cdn.example.com/plain.png',
    ]);
    // A full multi-image result list still wins over the single representative URL.
    expect(
      extractImages({
        aiRecord: {
          temporaryUrl: 'https://cdn.example.com/temp.png',
          aiRecordDetail: { resultObject: ['a.png', 'b.png'] },
        },
      }),
    ).toEqual(['a.png', 'b.png']);
  });
});

describe('frontend request signal hygiene', () => {
  test('removes the caller listener after a successful request when AbortSignal.any exists', async () => {
    expect(typeof AbortSignal.any).toBe('function');
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    try {
      const { api } = await import('../public/js/api.js');
      const controller = new AbortController();
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      let active = 0;
      let added = 0;
      controller.signal.addEventListener = (type, listener, options) => {
        if (type === 'abort') {
          active++;
          added++;
        }
        return origAdd(type, listener, options);
      };
      controller.signal.removeEventListener = (type, listener, options) => {
        if (type === 'abort') active = Math.max(0, active - 1);
        return origRemove(type, listener, options);
      };

      await api('/api/health', { signal: controller.signal });
      expect(added).toBe(1);
      expect(active).toBe(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
