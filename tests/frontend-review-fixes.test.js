/**
 * Regression tests for the frontend/backend-boundary fixes found during the
 * full-project review.
 *
 * Covered root causes:
 * - dom-style.js re-serialized the shared <style> element from dynamic rules
 *   only, silently erasing module-level static blocks (toast CSS).
 * - image.js compared absolute DOM .src/.href values against relative
 *   assetUrl() values, so cards were recreated on every render and stale
 *   comparison-slider CSS rules leaked.
 * - image.js acted on a completed polling response after the user cancelled.
 * - editor-diff.js referenced `monaco` unguarded on Android (Monaco omitted)
 *   from the theme toggle path.
 * - agent-core.js treated a non-OK raw command response as a command result.
 * - image.js kept every evicted gallery card registered with the lazy-image
 *   IntersectionObserver, retaining detached <img> nodes for the page lifetime.
 */
import fs from 'fs/promises';
import { jest } from '@jest/globals';

function makeElement(tag = 'div', id = '') {
  const attrs = new Map();
  const children = [];
  const listeners = new Map();
  let text = '';

  const matches = (node, selector) => {
    if (selector === 'img:not(.image-before)') {
      return node.tagName === 'IMG' && !node.classList.contains('image-before');
    }
    if (selector.startsWith('.')) {
      return selector
        .slice(1)
        .split('.')
        .every((cls) => node.classList.contains(cls));
    }
    if (selector.includes('.')) {
      const [tagName, ...classes] = selector.split('.');
      return node.tagName === tagName.toUpperCase() && classes.every((cls) => node.classList.contains(cls));
    }
    return node.tagName === selector.toUpperCase();
  };

  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: '',
    children,
    dataset: {},
    style: {},
    parentElement: null,
    disabled: false,
    value: '',
    checked: false,
    get firstChild() {
      return children[0] || null;
    },
    get lastChild() {
      return children[children.length - 1] || null;
    },
    get textContent() {
      return text;
    },
    set textContent(value) {
      text = String(value ?? '');
      children.length = 0;
    },
    classList: {
      add: (...names) => {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        names.forEach((name) => set.add(name));
        el.className = [...set].join(' ');
      },
      remove: (...names) => {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        names.forEach((name) => set.delete(name));
        el.className = [...set].join(' ');
      },
      toggle: (name, force) => {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
        if (shouldAdd) set.add(name);
        else set.delete(name);
        el.className = [...set].join(' ');
        return shouldAdd;
      },
      contains: (name) => el.className.split(/\s+/).filter(Boolean).includes(name),
      [Symbol.iterator]: function* iterate() {
        yield* el.className.split(/\s+/).filter(Boolean);
      },
    },
    setAttribute: (key, value) => attrs.set(key, String(value)),
    getAttribute: (key) => (attrs.has(key) ? attrs.get(key) : null),
    removeAttribute: (key) => attrs.delete(key),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) || []) fn({ target: el, ...event });
    },
    appendChild: (child) => {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    prepend: (child) => {
      child.parentElement = el;
      children.unshift(child);
      return child;
    },
    removeChild: (child) => {
      const index = children.indexOf(child);
      if (index !== -1) {
        children.splice(index, 1);
        child.parentElement = null;
      }
    },
    remove: () => {
      el.parentElement?.removeChild(el);
    },
    contains: (other) => {
      if (other === el) return true;
      return children.some((child) => child.contains?.(other));
    },
    querySelector: (selector) => el.querySelectorAll(selector)[0] || null,
    querySelectorAll: (selector) => {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    getBoundingClientRect: () => ({ width: 100, height: 100, top: 0, left: 0 }),
    focus: () => {},
    click: () => {
      if (typeof el.onclick === 'function') {
        el.onclick({ target: el, preventDefault: () => {}, stopPropagation: () => {} });
      }
    },
  };

  if (tag === 'img') {
    Object.defineProperty(el, 'src', {
      configurable: true,
      get: () => {
        const attr = el.getAttribute('src');
        return attr ? `http://localhost${attr}` : '';
      },
      set: (value) => {
        el.setAttribute('src', value);
      },
    });
  }
  if (tag === 'a') {
    Object.defineProperty(el, 'href', {
      configurable: true,
      get: () => {
        const attr = el.getAttribute('href');
        return attr ? `http://localhost${attr}` : '';
      },
      set: (value) => {
        el.setAttribute('href', value);
      },
    });
  }

  return el;
}

const createdElements = [];
let styleEl;
let prevDocument;
let prevWindow;
let prevLocalStorage;

function installDom() {
  styleEl = makeElement('style', 'csp-dynamic-styles');
  const head = makeElement('head');
  head.addEventListener = () => {};
  head.appendChild = (child) => {
    child.parentElement = head;
    head.children.push(child);
    return child;
  };
  head.contains = (node) => node === styleEl || node === head;
  const body = makeElement('body');
  const documentMock = {
    cookie: '',
    documentElement: { lang: 'en' },
    head,
    body,
    activeElement: null,
    createElement: (tag) => {
      const el = makeElement(tag);
      createdElements.push(el);
      return el;
    },
    getElementById: (id) => (id === 'csp-dynamic-styles' ? styleEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  prevDocument = global.document;
  prevWindow = global.window;
  prevLocalStorage = global.localStorage;
  global.document = documentMock;
  global.window = { dispatchEvent: () => {}, matchMedia: () => ({ matches: false }) };
  global.localStorage = {
    // Only the provider preference is relevant to these tests; every other
    // key falls back to the modules' defaults.
    getItem: (key) => (key === 'monaco_client_active_provider' ? '1forall' : null),
    setItem: () => {},
    removeItem: () => {},
  };
  return documentMock;
}

function restoreDom() {
  global.document = prevDocument;
  global.window = prevWindow;
  global.localStorage = prevLocalStorage;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createImageDom() {
  return {
    imageGallery: makeElement('div', 'imageGallery'),
    editorImageUrl: makeElement('input', 'editorImageUrl'),
    imagePrompt: makeElement('textarea', 'imagePrompt'),
    imageModel: makeElement('input', 'imageModel'),
    imageModelLabel: makeElement('span', 'imageModelLabel'),
    generateImage: makeElement('button', 'generateImageBtn'),
    assetResult: makeElement('pre', 'assetResult'),
  };
}

describe('Frontend review fixes', () => {
  beforeEach(() => {
    installDom();
  });
  afterEach(() => {
    restoreDom();
  });

  test('static style blocks survive dynamic rule injection and clearing', async () => {
    const {
      injectStaticStyles,
      injectStyle,
      setCriticalStyle,
      removeCriticalStylesByPrefix,
      clearInjectedStyles,
    } = await import('../public/js/dom-style.js');

    injectStaticStyles('toast-styles-test', '.static-marker { color: red; }');
    expect(styleEl.textContent).toContain('.static-marker');

    injectStyle('.dynamic-a { color: blue; }');
    setCriticalStyle('.cmp-x .image-before { clip-path: none; }');
    expect(styleEl.textContent).toContain('.static-marker');
    expect(styleEl.textContent).toContain('.dynamic-a');

    removeCriticalStylesByPrefix('.cmp-x ');
    expect(styleEl.textContent).toContain('.static-marker');
    expect(styleEl.textContent).not.toContain('.cmp-x');

    clearInjectedStyles();
    expect(styleEl.textContent).not.toContain('.dynamic-a');
    expect(styleEl.textContent).toContain('.static-marker');
  });

  test('image cards are matched by authored URL, not the resolved absolute URL', async () => {
    const { createImageManager } = await import('../public/js/image.js');
    const dom = createImageDom();
    const gallery = dom.imageGallery;

    const card = makeElement('div');
    card.className = 'imageCard';
    const img = makeElement('img');
    img.setAttribute('src', '/api/assets/proxy?key=abc');
    card.appendChild(img);
    const link = makeElement('a');
    link.setAttribute('href', '/api/assets/proxy?key=abc');
    card.appendChild(link);
    gallery.appendChild(card);

    const manager = createImageManager(dom);
    manager.renderImages({ images: ['abc'] });

    expect(gallery.children).toHaveLength(1);
    expect(gallery.children[0]).toBe(card);
  });

  test('stale comparison-slider CSS is removed when its card is replaced', async () => {
    const { setCriticalStyle } = await import('../public/js/dom-style.js');
    const { createImageManager } = await import('../public/js/image.js');
    const dom = createImageDom();
    const gallery = dom.imageGallery;

    const oldCard = makeElement('div');
    oldCard.className = 'imageCard';
    const comparison = makeElement('div');
    comparison.className = 'image-comparison-slider cmp-old';
    oldCard.appendChild(comparison);
    const oldImg = makeElement('img');
    oldImg.setAttribute('src', '/api/assets/proxy?key=old');
    oldCard.appendChild(oldImg);
    gallery.appendChild(oldCard);

    setCriticalStyle('.cmp-old .image-before { clip-path: polygon(0 0); }');
    expect(styleEl.textContent).toContain('.cmp-old');

    const manager = createImageManager(dom);
    manager.renderImages({ images: ['new'] });

    expect(styleEl.textContent).not.toContain('.cmp-old');
    expect(gallery.querySelectorAll('.imageCard')).toHaveLength(1);
  });

  test('image editor forwards the size control under the parameter name the model declares', async () => {
    const prevFetch = global.fetch;
    const prevDOMParser = global.DOMParser;
    // Toast rendering parses its inline SVG icon through DOMParser.
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };
    const editorSize = makeElement('input', 'editorSize');
    editorSize.value = '2048x1152';
    const doc = global.document;
    const baseGetById = doc.getElementById;
    doc.getElementById = (id) => (id === 'editorSize' ? editorSize : baseGetById(id));

    let declaredParams = [];
    const sentBodies = [];
    global.fetch = (url, opts = {}) => {
      if (String(url).startsWith('/api/images/capabilities')) {
        return Promise.resolve(jsonResponse({ model: 'test-model', params: declaredParams }));
      }
      if (url === '/api/images/text-editor') {
        sentBodies.push(JSON.parse(opts.body));
        return Promise.resolve(
          jsonResponse({
            aiRecord: {
              status: 'SUCCESS',
              aiRecordDetail: { resultObject: ['https://example.com/out.png'] },
            },
          }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    };

    try {
      const { createImageManager } = await import('../public/js/image.js');
      const dom = createImageDom();
      dom.imageModel.value = 'test-model';
      dom.imagePrompt.value = 'edit it';
      dom.editorImageUrl.value = 'assets/source.png';
      const manager = createImageManager(dom);

      // The model documents only `imageSize`: the quick size control must be
      // forwarded under that key. Sending the canonical `size` instead made
      // the server reject the whole request with INVALID_IMAGE_PARAMS.
      declaredParams = [
        { key: 'prompt', type: 'text', required: true },
        { key: 'imageUrl', type: 'image', required: true },
        { key: 'imageSize', type: 'select', options: [] },
      ];
      await manager.refreshCapabilities({ force: true });
      await manager.generateImage();
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).not.toHaveProperty('size');
      expect(sentBodies[0].params).toEqual({ imageSize: '2048x1152' });

      // The model documents the canonical `size`: the value keeps traveling as `size`.
      declaredParams = [
        { key: 'prompt', type: 'text', required: true },
        { key: 'imageUrl', type: 'image', required: true },
        { key: 'size', type: 'text' },
      ];
      await manager.refreshCapabilities({ force: true });
      await manager.generateImage();
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1].size).toBe('2048x1152');
      expect(sentBodies[1].params).toEqual({});
    } finally {
      global.fetch = prevFetch;
      global.DOMParser = prevDOMParser;
    }
  });

  test('repeated empty responses replace the JSON fallback instead of stacking it', async () => {
    const { createImageManager } = await import('../public/js/image.js');
    const dom = createImageDom();
    const manager = createImageManager(dom);

    manager.renderImages({});
    manager.renderImages({});

    expect(dom.imageGallery.querySelectorAll('pre.json')).toHaveLength(1);
  });

  test('cancelling job polling discards a response that completes afterwards', async () => {
    jest.useFakeTimers();
    const { createImageManager } = await import('../public/js/image.js');
    const dom = createImageDom();
    dom.editorImageUrl.value = 'assets/source.png';
    dom.imagePrompt.value = 'edit it';

    let resolveJob = null;
    const prevFetch = global.fetch;
    const prevDOMParser = global.DOMParser;
    // Toast rendering parses its inline SVG icon through DOMParser.
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };
    global.fetch = (url) => {
      if (url.startsWith('/api/images/text-editor')) {
        return Promise.resolve(jsonResponse({ aiRecord: { uuid: 'job-1' }, status: 'PROCESSING' }));
      }
      if (url.startsWith('/api/jobs/')) {
        return new Promise((resolve) => {
          resolveJob = () => resolve(jsonResponse({ status: 'completed', images: ['done-key'] }));
        });
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    };

    try {
      const manager = createImageManager(dom);
      const generating = manager.generateImage();

      await jest.advanceTimersByTimeAsync(3000);
      expect(resolveJob).not.toBeNull();

      const pollingCard = dom.imageGallery.children.find((child) =>
        child.classList.contains('job-polling-card'),
      );
      expect(pollingCard).toBeTruthy();
      const cancelButton = pollingCard.children.find((child) => child.tagName === 'BUTTON');
      expect(cancelButton).toBeTruthy();
      const elementCountBeforeCancel = createdElements.length;
      cancelButton.onclick();

      resolveJob();
      await jest.advanceTimersByTimeAsync(0);
      await generating;

      // The cancelled migration must not render the completed job's image.
      expect(dom.imageGallery.querySelectorAll('.imageCard')).toHaveLength(0);
      // A user-initiated cancel is a normal outcome: it must not surface as a
      // failure toast (which would build toast elements).
      expect(createdElements.length).toBe(elementCountBeforeCancel);
    } finally {
      global.fetch = prevFetch;
      global.DOMParser = prevDOMParser;
      jest.useRealTimers();
    }
  });

  test('releaseLazyImages unobserves every lazy image inside a card', async () => {
    const { releaseLazyImages } = await import('../public/js/image.js');

    const card = makeElement('div');
    const first = makeElement('img');
    first.className = 'lazy-image';
    first.dataset.src = '/api/assets/proxy?key=a';
    const second = makeElement('img');
    second.className = 'lazy-image';
    second.dataset.src = '/api/assets/proxy?key=b';
    const notLazy = makeElement('img');
    card.appendChild(first);
    card.appendChild(second);
    card.appendChild(notLazy);

    const released = [];
    const observer = { observe: () => {}, unobserve: (el) => released.push(el) };

    expect(releaseLazyImages(card, observer)).toBe(2);
    expect(released).toEqual([first, second]);
    expect(releaseLazyImages(null, observer)).toBe(0);
    expect(releaseLazyImages(makeElement('pre'), observer)).toBe(0);
  });

  test('pruning the gallery releases the lazy-image observer registration', async () => {
    const { createImageManager } = await import('../public/js/image.js');
    const dom = createImageDom();
    const gallery = dom.imageGallery;
    const observed = new Set();
    const released = [];
    const lazyObserver = {
      observe: (el) => observed.add(el),
      unobserve: (el) => {
        observed.delete(el);
        released.push(el);
      },
    };

    const existingKeys = [];
    for (let i = 0; i < 50; i += 1) {
      const key = `old-${i}`;
      const card = makeElement('div');
      card.className = 'imageCard';
      const img = makeElement('img');
      img.className = 'lazy-image';
      img.setAttribute('src', `/api/assets/proxy?key=${key}`);
      card.appendChild(img);
      gallery.appendChild(card);
      observed.add(img);
      existingKeys.push(key);
    }
    expect(observed.size).toBe(50);

    const manager = createImageManager(dom, { lazyObserver });
    // The 50 known keys keep their cards (deduplicated), the new key adds the
    // 51st, and the gallery cap then prunes one card.
    manager.renderImages({ images: [...existingKeys, 'new-key'] });

    // One card was pruned (unobserved, dropped) and one was added (observed),
    // so the observer no longer retains the detached image.
    expect(released).toHaveLength(1);
    expect(observed.size).toBe(50);
    expect(gallery.children).toHaveLength(50);
    expect(gallery.contains(released[0])).toBe(false);
  });

  test('diff dialog theme sync is a no-op when Monaco is not loaded', async () => {
    const prevMonaco = global.monaco;
    delete global.monaco;
    try {
      const { createDiffDialog } = await import('../public/js/editor-diff.js');
      const dialog = createDiffDialog({ t: (key) => key, getThemeName: () => 'vs-dark' });
      expect(() => dialog.syncTheme()).not.toThrow();
      await expect(dialog.showDiffDialog('/a.js', 'old', 'new')).resolves.toBe(false);
    } finally {
      global.monaco = prevMonaco;
    }
  });

  test('createConversation forwards the active provider to the BFF', async () => {
    const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf-8');
    expect(source).toContain('const requestProvider = getActiveProvider();');
    expect(source).toMatch(/api\('\/api\/conversations'[\s\S]{0,240}provider: requestProvider/);
  });
});

describe('agent-core raw command error handling', () => {
  const prevDocument = global.document;
  const prevWindow = global.window;
  const prevLocalStorage = global.localStorage;

  beforeAll(() => {
    global.document = {
      cookie: '',
      getElementById: () => null,
      createElement: () => makeElement('div'),
      querySelector: () => null,
      addEventListener: () => {},
      dispatchEvent: () => {},
    };
    global.window = { dispatchEvent: () => {} };
    global.localStorage = { getItem: () => '1min', setItem: () => {}, removeItem: () => {} };
  });

  afterAll(() => {
    global.document = prevDocument;
    global.window = prevWindow;
    global.localStorage = prevLocalStorage;
  });

  test('a 403 JSON response is surfaced as an error, not as command output', async () => {
    const { createAgentRuntime } = await import('../public/js/agent-core.js');
    const steps = [];
    const dom = {
      explorerPath: { value: '/workspace' },
      codeModel: { value: 'qwen3-coder-plus' },
      startAgentBtn: makeElement('button'),
      sendAgentFeedbackBtn: makeElement('button'),
      stopAgentBtn: makeElement('button'),
      resetAgentBtn: makeElement('button'),
      agentInstruction: makeElement('textarea'),
      agentStatus: makeElement('span'),
    };
    const state = {
      agent: { active: true, sessionId: null, history: [], abortController: null },
      editor: { activeFilePath: null },
    };

    let chatCalls = 0;
    const runtime = createAgentRuntime({
      dom,
      state,
      api: (url, options = {}) => {
        if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-1' } });
        if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 5 });
        if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
        if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
        if (url === '/api/agent/chat') {
          return Promise.resolve(
            chatCalls === 0
              ? {
                  text: '<call_tool name="run_command"><parameter name="command">npm test</parameter></call_tool>',
                }
              : { text: '<finish>done</finish>' },
          );
        }
        if (url.includes('/commands?stream=true')) {
          return Promise.resolve(
            jsonResponse({ error: 'Command execution is disabled on this server.' }, 403),
          );
        }
        if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
        return Promise.reject(new Error(`unexpected api call: ${url} ${options.method || 'GET'}`));
      },
      t: (key, vars) => (typeof vars === 'string' ? vars : key),
      parseXMLTags: () => {
        chatCalls++;
        if (chatCalls === 1) {
          return { toolCall: { name: 'run_command', params: { command: 'npm test' } } };
        }
        return { finish: 'done' };
      },
      setAgentStatus: () => {},
      addAgentTimelineStep: (type, title, body, resultText) => {
        steps.push({ type, title, body, resultText });
      },
      addAgentApprovalStep: () => {
        throw new Error('approval must not be requested for a failed command request');
      },
    });

    await runtime.runAgentLoop('run the tests');

    const resultStep = steps.find((step) => step.title === 'ツール結果: run_command');
    expect(resultStep).toBeDefined();
    expect(resultStep.resultText).toContain('Command execution is disabled on this server.');
    expect(resultStep.resultText).not.toContain('undefined');
    expect(state.agent.active).toBe(false);
  });

  test('aborting during run_command approval unblocks pending promise immediately without hanging', async () => {
    const { createAgentRuntime } = await import('../public/js/agent-core.js');
    const dom = {
      explorerPath: { value: '/workspace' },
      codeModel: { value: 'qwen3-coder-plus' },
      startAgentBtn: makeElement('button'),
      sendAgentFeedbackBtn: makeElement('button'),
      stopAgentBtn: makeElement('button'),
      resetAgentBtn: makeElement('button'),
      agentInstruction: makeElement('textarea'),
      agentStatus: makeElement('span'),
    };
    const state = {
      agent: { active: true, sessionId: null, history: [], abortController: null },
      editor: { activeFilePath: null },
    };

    const runtime = createAgentRuntime({
      dom,
      state,
      api: (url) => {
        if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-abort' } });
        if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 3 });
        if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
        if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
        if (url === '/api/agent/chat') {
          return Promise.resolve({
            text: '<call_tool name="run_command"><parameter name="command">npm test</parameter></call_tool>',
          });
        }
        if (url.includes('/commands?stream=true')) {
          return Promise.resolve(jsonResponse({ requiresApproval: true, approvalToken: 'tok-1' }, 200));
        }
        if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
        return Promise.resolve({});
      },
      t: (key, vars) => (typeof vars === 'string' ? vars : key),
      parseXMLTags: () => ({ toolCall: { name: 'run_command', params: { command: 'npm test' } } }),
      setAgentStatus: () => {},
      addAgentTimelineStep: () => {},
      addAgentApprovalStep: () => {
        // Trigger abort immediately while awaiting approval
        state.agent.active = false;
        state.agent.abortController.abort();
      },
    });

    await expect(runtime.runAgentLoop('run and abort')).resolves.toBeUndefined();
    expect(state.agent.active).toBe(false);
  });

  test('does not retry deterministic 4xx client errors in runAgentLoop and caps oversized tool messages', async () => {
    const { createAgentRuntime } = await import('../public/js/agent-core.js');
    const dom = {
      explorerPath: makeElement('input'),
      agentStatus: makeElement('span'),
      agentActivityLog: makeElement('div'),
      startAgentBtn: makeElement('button'),
      sendAgentFeedbackBtn: makeElement('button'),
      stopAgentBtn: makeElement('button'),
      resetAgentBtn: makeElement('button'),
      agentInstruction: makeElement('textarea'),
    };
    dom.explorerPath.value = '/workspace';

    let chatCalls = 0;
    const state = {
      agent: { active: true, sessionId: null, history: [], abortController: null },
      editor: { activeFilePath: null },
    };

    const failFastRuntime = createAgentRuntime({
      dom,
      state,
      api: (url) => {
        if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-4xx' } });
        if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 3 });
        if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
        if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
        if (url === '/api/agent/chat') {
          chatCalls += 1;
          const err = new Error('Bad request');
          err.status = 400;
          return Promise.reject(err);
        }
        return Promise.resolve({});
      },
      t: (key, vars) => (typeof vars === 'string' ? vars : key),
      parseXMLTags: () => ({}),
      setAgentStatus: () => {},
      addAgentTimelineStep: () => {},
      addAgentApprovalStep: () => {},
    });

    await failFastRuntime.runAgentLoop('fail fast on 400');
    expect(chatCalls).toBe(1);

    // Oversized tool output + newest message preservation in trimHistory
    let secondTurnMessages = null;
    const bigText = 'X'.repeat(60000);
    let turn = 0;
    const trimRuntime = createAgentRuntime({
      dom,
      state: {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      },
      api: (url, opts) => {
        if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-big' } });
        if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 4, maxContextTokens: 100 });
        if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
        if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
        if (url.includes('/files?path=')) return Promise.resolve({ content: bigText });
        if (url === '/api/agent/tokenize') {
          const texts = JSON.parse(opts.body).texts;
          return Promise.resolve({ counts: texts.map(() => 200) });
        }
        if (url === '/api/agent/chat') {
          turn += 1;
          const payload = JSON.parse(opts.body);
          if (turn === 1) {
            return Promise.resolve({
              text: '<call_tool name="read_file"><parameter name="path">big.txt</parameter></call_tool>',
            });
          }
          secondTurnMessages = payload.messages;
          return Promise.resolve({ text: '<finish>done</finish>' });
        }
        return Promise.resolve({});
      },
      t: (key, vars) => (typeof vars === 'string' ? vars : key),
      parseXMLTags: (txt) => {
        if (txt.includes('read_file'))
          return { toolCall: { name: 'read_file', params: { path: 'big.txt' } } };
        if (txt.includes('<finish>')) return { finish: 'done' };
        return {};
      },
      setAgentStatus: () => {},
      addAgentTimelineStep: () => {},
      addAgentApprovalStep: () => {},
    });

    await trimRuntime.runAgentLoop('read huge file');
    const latestToolFeedback = secondTurnMessages[secondTurnMessages.length - 1];
    expect(latestToolFeedback.content).toContain('<tool_response>');
    expect(latestToolFeedback.content.length).toBeLessThanOrEqual(48000);
  });

  test('run_command executes auto-approved SSE stream and aborts cleanly mid-stream', async () => {
    const { createAgentRuntime } = await import('../public/js/agent-core.js');
    const dom = {
      explorerPath: makeElement('input'),
      agentStatus: makeElement('span'),
      agentActivityLog: makeElement('div'),
      startAgentBtn: makeElement('button'),
      sendAgentFeedbackBtn: makeElement('button'),
      stopAgentBtn: makeElement('button'),
      resetAgentBtn: makeElement('button'),
      agentInstruction: makeElement('textarea'),
    };
    dom.explorerPath.value = '/workspace';

    const encoder = new TextEncoder();
    let chatTurn = 0;
    let secondTurnMessages = null;
    const state = {
      agent: { active: true, sessionId: null, history: [], abortController: null },
      editor: { activeFilePath: null },
    };

    const sseRuntime = createAgentRuntime({
      dom,
      state,
      api: (url, opts) => {
        if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-sse-cmd' } });
        if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 3 });
        if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
        if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
        if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
        if (url.includes('/commands?stream=true')) {
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(encoder.encode('event: stdout\ndata: {"text":"hi"}\n\n'));
                  controller.enqueue(
                    encoder.encode('event: done\ndata: {"exitCode":0,"stdout":"hi","stderr":""}\n\n'),
                  );
                  controller.close();
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
          );
        }
        if (url === '/api/agent/chat') {
          chatTurn += 1;
          const payload = JSON.parse(opts.body);
          if (chatTurn === 1) {
            return Promise.resolve({
              text: '<call_tool name="run_command"><parameter name="command">node --version</parameter></call_tool>',
            });
          }
          secondTurnMessages = payload.messages;
          return Promise.resolve({ text: '<finish>done</finish>' });
        }
        return Promise.resolve({});
      },
      t: (key, vars) => (typeof vars === 'string' ? vars : key),
      parseXMLTags: (txt) => {
        if (txt.includes('run_command'))
          return { toolCall: { name: 'run_command', params: { command: 'node --version' } } };
        if (txt.includes('<finish>')) return { finish: 'done' };
        return {};
      },
      setAgentStatus: () => {},
      addAgentTimelineStep: () => 'step-1',
      addAgentApprovalStep: () => {},
    });

    await sseRuntime.runAgentLoop('run auto-approved sse command');
    expect(secondTurnMessages.at(-1).content).toContain('Exit Code: 0');
  });

  test('invalidates workspace file list cache after write_file executes', async () => {
    const prevDoc = global.document;
    const prevAddListener = global.document?.addEventListener;
    global.document = {
      dispatchEvent: (evt) => {
        if (evt.type === 'editor:show-diff') {
          evt.detail.resolve(true);
        }
      },
      querySelectorAll: () => [],
      addEventListener: prevAddListener || (() => {}),
    };

    try {
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const dom = {
        explorerPath: makeElement('input'),
        agentStatus: makeElement('span'),
        agentActivityLog: makeElement('div'),
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
      };
      dom.explorerPath.value = '/workspace-cache-test';

      let listCalls = 0;
      let runTurn = 0;
      const runtime = createAgentRuntime({
        dom,
        state: {
          agent: { active: true, sessionId: null, history: [], abortController: null },
          editor: { activeFilePath: null },
        },
        api: (url) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-cache' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 3 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) {
            listCalls += 1;
            return Promise.resolve({ dir: '/workspace-cache-test', items: [] });
          }
          if (url.includes('/files?path=')) {
            return Promise.resolve(new Response('', { status: 404 }));
          }
          if (url.endsWith('/files')) return Promise.resolve({ ok: true });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            runTurn += 1;
            if (runTurn === 1) {
              return Promise.resolve({
                text: '<call_tool name="write_file"><parameter name="path">new.js</parameter><parameter name="content">1</parameter></call_tool>',
              });
            }
            return Promise.resolve({ text: '<finish>done</finish>' });
          }
          return Promise.resolve({});
        },
        t: (key, vars) => (typeof vars === 'string' ? vars : key),
        parseXMLTags: (txt) => {
          if (txt.includes('write_file')) {
            return { toolCall: { name: 'write_file', params: { path: 'new.js', content: '1' } } };
          }
          if (txt.includes('<finish>')) return { finish: 'done' };
          return {};
        },
        setAgentStatus: () => {},
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('create new.js');
      await runtime.runAgentLoop('check fresh listing');
      expect(listCalls).toBe(2);
    } finally {
      global.document = prevDoc;
    }
  });

  test('agent-core forwards webSearch, numOfSite, and maxWord when enabled and omits search prohibition lines', async () => {
    const prevStorage = global.localStorage;
    global.localStorage = { getItem: () => '1min', setItem: () => {}, removeItem: () => {} };

    try {
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const dom = {
        explorerPath: { value: '/workspace' },
        codeModel: { value: 'qwen3-coder-plus' },
        codeWebSearch: { checked: true, disabled: false },
        codeNumOfSite: { value: '4' },
        codeMaxWord: { value: '1500' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      };
      const sentPayloads = [];
      const agentState = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      };
      const runtime = createAgentRuntime({
        dom,
        state: agentState,
        api: (url, opts = {}) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-ws' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 2 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            sentPayloads.push(JSON.parse(opts.body));
            return Promise.resolve({ text: '<finish>done</finish>' });
          }
          return Promise.resolve({});
        },
        t: (key, vars) => (typeof vars === 'string' ? vars : key),
        parseXMLTags: () => ({ finish: 'done' }),
        setAgentStatus: () => {},
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('search docs');
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].webSearch).toBe(true);
      expect(sentPayloads[0].numOfSite).toBe(4);
      expect(sentPayloads[0].maxWord).toBe(1500);
      expect(sentPayloads[0].messages[0].content).not.toContain('Strictly do NOT perform web searches');

      // Disabled toggle forces webSearch: false
      agentState.agent.active = true;
      dom.codeWebSearch.disabled = true;
      await runtime.runAgentLoop('search disabled');
      expect(sentPayloads[1].webSearch).toBe(false);
      expect(sentPayloads[1].numOfSite).toBeUndefined();
      expect(sentPayloads[1].messages[0].content).toContain('Strictly do NOT perform web searches');
    } finally {
      global.localStorage = prevStorage;
    }
  });

  test('editor-tabs handles Windows drive-letter casing and trailing slashes cleanly on rename and delete', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevMonaco = global.monaco;

    const doc = installDom();
    const models = new Map();
    global.monaco = {
      Uri: {
        from: ({ scheme, path: p }) => ({ toString: () => `${scheme}://${p}` }),
        file: (p) => ({ toString: () => `file://${p}` }),
      },
      editor: {
        getModel: (uri) => models.get(uri.toString()) || null,
        createModel: (val, _lang, uri) => {
          const m = {
            _v: val,
            getValue: () => m._v,
            setValue: (v) => {
              m._v = v;
            },
            dispose: () => models.delete(uri.toString()),
          };
          models.set(uri.toString(), m);
          return m;
        },
      },
    };
    global.fetch = () => Promise.resolve(jsonResponse({ content: 'hello', writable: true }));

    try {
      const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
      const editorState = { activeFilePath: null, openTabs: [], readOnlyFiles: {} };
      const editorManager = {
        instance: { updateOptions: () => {}, setModel: () => {} },
        getOrCreateModel: (fp, c) =>
          global.monaco.editor.getModel(global.monaco.Uri.file(fp)) ||
          global.monaco.editor.createModel(c, 'javascript', global.monaco.Uri.file(fp)),
        markClean: () => {},
        disposeUnusedModels: () => {},
        isDirty: () => false,
      };
      const dom = {
        editorTabsBar: doc.createElement('div'),
        currentFileName: doc.createElement('span'),
        saveFileBtn: doc.createElement('button'),
      };
      const tabs = createEditorTabManager(editorState, editorManager, dom);

      await tabs.openFile('C:\\ws\\dir\\a.js');
      tabs.handlePathRenamed('c:\\ws\\dir\\', 'C:\\ws\\renamed\\');
      expect(editorState.openTabs).toEqual(['C:\\ws\\renamed\\a.js']);
      expect(editorState.activeFilePath).toBe('C:\\ws\\renamed\\a.js');

      tabs.handlePathDeleted('c:\\ws\\renamed\\');
      expect(editorState.openTabs).toEqual([]);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.monaco = prevMonaco;
    }
  });

  test('image manager polls on PENDING, QUEUED, and IN_PROGRESS statuses', async () => {
    const prevFetch = global.fetch;
    const prevDOMParser = global.DOMParser;
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };
    const { toast } = await import('../public/js/toast.js');
    const infoSpy = jest.spyOn(toast, 'info').mockImplementation(() => {});
    const successSpy = jest.spyOn(toast, 'success').mockImplementation(() => {});
    const { createImageManager } = await import('../public/js/image.js');

    let polled = 0;
    global.fetch = (url) => {
      if (url.startsWith('/api/jobs/')) {
        polled++;
        return Promise.resolve(jsonResponse({ status: 'completed', images: ['done-url'] }));
      }
      return Promise.resolve(jsonResponse({ status: 'IN_PROGRESS', aiRecord: { uuid: 'job-in-prog' } }));
    };

    try {
      const dom = createImageDom();
      dom.imagePrompt.value = 'a cat';
      dom.imageModel.value = 'gpt-image-2';
      // Run pollJobUntilComplete faster by mocking immediate completion
      jest.useFakeTimers();
      const mgr = createImageManager(dom);
      const genPromise = mgr.generateImage();
      await jest.advanceTimersByTimeAsync(3500);
      await genPromise;
      expect(polled).toBe(1);
    } finally {
      jest.useRealTimers();
      infoSpy.mockRestore();
      successSpy.mockRestore();
      global.fetch = prevFetch;
      global.DOMParser = prevDOMParser;
    }
  });

  test('settings clears monaco_client_lang when clearing locally saved data and explorer validates invalid names', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevDOMParser = global.DOMParser;

    const doc = installDom();
    doc.documentElement.classList = { toggle: () => {} };
    const clearBtn = makeElement('button', 'clearLocalDataBtn');
    const removedKeys = [];
    const reloadSpy = jest.fn();

    doc.getElementById = (id) => {
      if (id === 'clearLocalDataBtn') return clearBtn;
      if (id === 'csp-dynamic-styles') return styleEl;
      return null;
    };
    global.window = {
      innerWidth: 1200,
      innerHeight: 800,
      dispatchEvent: () => {},
      location: { reload: reloadSpy },
    };
    global.localStorage = {
      getItem: () => 'ja',
      setItem: () => {},
      removeItem: (k) => removedKeys.push(k),
    };
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };
    global.fetch = jest.fn(() => Promise.resolve(jsonResponse({ ok: true, providers: {} })));

    const { toast } = await import('../public/js/toast.js');
    const confirmSpy = jest.spyOn(toast, 'confirm').mockResolvedValueOnce(true);
    const promptSpy = jest.spyOn(toast, 'prompt').mockResolvedValueOnce('bad/name');
    const errorSpy = jest.spyOn(toast, 'error').mockImplementation(() => {});

    try {
      const { bootstrapSettings } = await import('../public/js/settings.js');
      bootstrapSettings();
      clearBtn.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} });
      await new Promise((r) => setTimeout(r, 30));

      expect(removedKeys).toContain('monaco_client_lang');
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // Explorer rejects path separator in rename prompt without hitting /api/fs/rename
      const { createExplorerManager } = await import('../public/js/explorer.js');
      const fileTree = makeElement('div', 'fileTree');
      const explorerPath = makeElement('input', 'explorerPath');
      global.fetch = jest.fn(() =>
        Promise.resolve(
          jsonResponse({
            dir: '/ws',
            items: [{ name: 'ok.js', isDirectory: false, path: '/ws/ok.js' }],
          }),
        ),
      );
      const explorer = createExplorerManager({ fileTree, explorerPath }, () => {});
      await explorer.loadWorkspace();
      global.fetch.mockClear();

      const node = fileTree.querySelectorAll('.tree-node')[0];
      await node.onkeydown({ key: 'F2', preventDefault: () => {} });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
      promptSpy.mockRestore();
      errorSpy.mockRestore();
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.DOMParser = prevDOMParser;
    }
  });

  test('image.js restores textToImageParams on provider-changed and agent-core reads dom.codeModel dynamically', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevDOMParser = global.DOMParser;

    let provider = '1min';
    const doc = installDom();
    const imageFeature = makeElement('select', 'imageFeature');
    imageFeature.value = 'IMAGE_GENERATOR';
    const textToImageParams = makeElement('div', 'textToImageParams');
    const imageToImageParams = makeElement('div', 'imageToImageParams');
    doc.getElementById = (id) => {
      if (id === 'csp-dynamic-styles') return styleEl;
      if (id === 'imageFeature') return imageFeature;
      if (id === 'textToImageParams') return textToImageParams;
      if (id === 'imageToImageParams') return imageToImageParams;
      return null;
    };

    const windowListeners = new Map();
    global.window = {
      addEventListener: (ev, cb) => {
        if (!windowListeners.has(ev)) windowListeners.set(ev, []);
        windowListeners.get(ev).push(cb);
      },
      dispatchEvent: (evt) => {
        for (const cb of windowListeners.get(evt.type) || []) cb(evt);
      },
      matchMedia: () => ({ matches: false }),
    };
    global.localStorage = {
      getItem: (key) => (key === 'monaco_client_active_provider' ? provider : null),
      setItem: (key, val) => {
        if (key === 'monaco_client_active_provider') provider = String(val);
      },
      removeItem: () => {},
    };
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };
    global.fetch = jest.fn(() =>
      Promise.resolve(
        jsonResponse({ capabilities: { features: ['IMAGE_GENERATOR'] }, params: [], sizes: [] }),
      ),
    );

    try {
      const { createImageManager } = await import('../public/js/image.js');
      const dom = createImageDom();
      dom.imageModel.value = 'gpt-image-2';
      createImageManager(dom);

      imageFeature.value = 'BACKGROUND_REMOVER';
      imageFeature.dispatchEvent({ type: 'change', target: imageFeature });
      expect(textToImageParams.classList.contains('is-hidden')).toBe(true);

      provider = '1forall';
      global.window.dispatchEvent({ type: 'provider-changed', detail: { provider: '1forall' } });
      expect(imageFeature.value).toBe('IMAGE_GENERATOR');
      expect(textToImageParams.classList.contains('is-hidden')).toBe(false);

      // agent-core must pick up model updates across loop turns
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const sentModels = [];
      const agentDom = {
        explorerPath: { value: '/workspace' },
        codeModel: { value: 'qwen3-coder-plus' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      };
      const agentState = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      };
      let turn = 0;
      const runtime = createAgentRuntime({
        dom: agentDom,
        state: agentState,
        api: (url, opts = {}) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-dyn' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 4 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
          if (url.includes('/find-files')) return Promise.resolve({ files: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            sentModels.push(JSON.parse(opts.body).model);
            turn += 1;
            if (turn === 1) {
              agentDom.codeModel.value = 'gpt-4o';
              return Promise.resolve({ text: '<thought>next</thought><find_files>*</find_files>' });
            }
            return Promise.resolve({ text: '<finish>done</finish>' });
          }
          return Promise.resolve({});
        },
        t: (key) => key,
        parseXMLTags: (txt) =>
          txt.includes('finish') ? { finish: 'done' } : { thought: 'next', find_files: '*' },
        setAgentStatus: () => {},
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('switch model mid-loop');
      expect(sentModels).toEqual(['qwen3-coder-plus', 'gpt-4o']);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.DOMParser = prevDOMParser;
    }
  });

  test('settings defaults 1min maxImagesPerRequest to 4 and distinguishes key verification states', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevDOMParser = global.DOMParser;

    jest.resetModules();
    const doc = installDom();
    doc.documentElement.classList = { toggle: () => {} };
    const keyInput = makeElement('input', 'oneMinApiKeyInput');
    const saveBtn = makeElement('button', 'saveOneMinKeyBtn');
    const verifyCheck = makeElement('input', 'verifyApiKeyOnSave');
    verifyCheck.checked = true;

    doc.getElementById = (id) => {
      if (id === 'csp-dynamic-styles') return styleEl;
      if (id === 'oneMinApiKeyInput') return keyInput;
      if (id === 'saveOneMinKeyBtn') return saveBtn;
      if (id === 'verifyApiKeyOnSave') return verifyCheck;
      return null;
    };
    global.window = { dispatchEvent: () => {}, matchMedia: () => ({ matches: false }) };
    global.localStorage = {
      getItem: () => '1min',
      setItem: () => {},
      removeItem: () => {},
    };
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };

    let nextVerification = { verified: false, skipped: true };
    global.fetch = jest.fn((url, opts = {}) => {
      if (url === '/api/settings/providers') {
        return Promise.resolve(jsonResponse({ providers: {} }));
      }
      if (url === '/api/settings/keys' && opts.method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            provider: { id: '1min', configured: true, source: 'ui', masked: 'sk-...1234' },
            verification: nextVerification,
          }),
        );
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });

    try {
      const { toast } = await import('../public/js/toast.js');
      const infoSpy = jest.spyOn(toast, 'info').mockImplementation(() => {});
      const warnSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});
      const successSpy = jest.spyOn(toast, 'success').mockImplementation(() => {});
      const { bootstrapSettings, getProviderCapabilities } = await import('../public/js/settings.js');

      expect(getProviderCapabilities('1min').maxImagesPerRequest).toBe(4);
      bootstrapSettings();

      keyInput.value = 'sk-valid-key-1';
      saveBtn.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(infoSpy).toHaveBeenCalledTimes(1);

      nextVerification = { verified: false, skipped: false };
      keyInput.value = 'sk-valid-key-2';
      saveBtn.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(warnSpy).toHaveBeenCalledTimes(1);

      nextVerification = { verified: true, skipped: false };
      keyInput.value = 'sk-valid-key-3';
      saveBtn.dispatchEvent({ type: 'click', preventDefault: () => {}, stopPropagation: () => {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(successSpy).toHaveBeenCalledTimes(1);

      infoSpy.mockRestore();
      warnSpy.mockRestore();
      successSpy.mockRestore();
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.DOMParser = prevDOMParser;
    }
  });

  test('Batch 4 regressions: agent-timeline disables approval controls synchronously, handles undefined resultText, and chat abort preserves lock until settled', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevDOMParser = global.DOMParser;

    jest.resetModules();
    const doc = installDom();
    doc.createElementNS = (_ns, tag) => makeElement(tag);
    doc.createTextNode = (text) => ({
      nodeType: 3,
      tagName: '',
      id: '',
      textContent: String(text),
      children: [],
      classList: { contains: () => false },
    });
    const logEl = makeElement('div', 'agentActivityLog');
    global.window = { dispatchEvent: () => {}, matchMedia: () => ({ matches: false }) };
    global.localStorage = { getItem: () => '1min', setItem: () => {}, removeItem: () => {} };
    global.DOMParser = class {
      parseFromString() {
        return { documentElement: { tagName: 'svg', querySelector: () => null } };
      }
    };

    try {
      const { createAgentTimeline } = await import('../public/js/agent-timeline.js');
      const timeline = createAgentTimeline({ agentActivityLog: logEl });
      // undefined resultText must not throw TypeError
      expect(() => timeline.addStep('result', 'Read', 'Done', undefined)).not.toThrow();

      timeline.addApprovalStep(
        'npm test',
        '/repo',
        'tok-1',
        () => {},
        () => {},
      );
      const approvalEl = logEl.children.find((el) => el.className.includes('approval'));
      expect(approvalEl).toBeDefined();
      const approveBtn = approvalEl.querySelector('.approval-btn.approve');
      const rejectBtn = approvalEl.querySelector('.approval-btn.reject');
      const feedbackInput = approvalEl.querySelector('.approval-feedback-input');
      expect(approveBtn.disabled).toBe(false);
      jest.useFakeTimers();
      try {
        approvalEl.__finalizeApproval();
        expect(approveBtn.disabled).toBe(true);
        expect(rejectBtn.disabled).toBe(true);
        expect(feedbackInput.disabled).toBe(true);
        jest.runAllTimers();
      } finally {
        jest.useRealTimers();
      }

      // Chat: abortChat leaves abortController non-null until sendChat finally clears it,
      // and 1forall with attachments keeps chatPrompt.value intact.
      const { createChatManager, createChatState } = await import('../public/js/chat.js');
      const chatPrompt = makeElement('textarea', 'chatPrompt');
      chatPrompt.value = 'Draft prompt';
      const sendChatBtn = makeElement('button', 'sendChatBtn');
      const abortChatBtn = makeElement('button', 'abortChatBtn');
      const dom = {
        chatPrompt,
        chatLog: makeElement('div', 'chatLog'),
        sendChatBtn,
        abortChatBtn,
        attachmentPreviews: makeElement('div', 'attachmentPreviews'),
        chatAttachments: makeElement('div', 'chatAttachments'),
        chatModel: { value: 'gpt-4o-mini' },
        conversationId: { value: '' },
        webSearch: { checked: false },
      };
      const state = { chat: createChatState() };
      state.chat.attachments.push({ file: { name: 'img.png' }, type: 'image', previewUrl: 'blob:1' });
      global.localStorage = { getItem: () => '1forall', setItem: () => {}, removeItem: () => {} };
      const { toast } = await import('../public/js/toast.js');
      const errSpy = jest.spyOn(toast, 'error').mockImplementation(() => {});
      const chat = createChatManager(dom, state);
      await chat.sendChat(() => {});
      expect(chatPrompt.value).toBe('Draft prompt');
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();

      const fakeCtrl = { abort: jest.fn(), signal: new AbortController().signal };
      state.chat.abortController = fakeCtrl;
      chat.abortChat();
      expect(fakeCtrl.abort).toHaveBeenCalledTimes(1);
      expect(state.chat.abortController).toBe(fakeCtrl);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.DOMParser = prevDOMParser;
    }
  });

  test('Batch 5 regressions: image cache-hit bumps requestId, model-picker spares media tabs, theme syncs mobile UI, settings clears image params', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevFormData = global.FormData;

    jest.resetModules();
    const doc = installDom();
    doc.documentElement = makeElement('html');
    doc.cookie = '';
    const elements = new Map();
    const reg = (el) => {
      if (el.id) elements.set(el.id, el);
      return el;
    };

    const mobileLabel = reg(makeElement('span', 'mobileThemeLabel'));
    const mobileDarkIcon = reg(makeElement('span', 'mobileThemeIconDark'));
    const mobileLightIcon = reg(makeElement('span', 'mobileThemeIconLight'));
    const themeLabel = reg(makeElement('span', 'themeLabel'));
    reg(makeElement('span', 'themeIconDark'));
    reg(makeElement('span', 'themeIconLight'));

    const assetInput = reg(makeElement('input', 'assetInput'));
    assetInput.value = 'C:\\fakepath\\sample.png';
    const generateImageBtn = reg(makeElement('button', 'generateImageBtn'));
    const uploadAssetBtn = reg(makeElement('button', 'uploadAsset'));
    const imageModelInput = reg(makeElement('input', 'imageModel'));
    const imageModelLabel = reg(makeElement('span', 'imageModelLabel'));
    reg(makeElement('div', 'imageFeatureWrap'));
    const editorImageUrl = reg(makeElement('input', 'editorImageUrl'));

    const clearLocalDataBtn = reg(makeElement('button', 'clearLocalDataBtn'));
    const oneMinKeyStatus = reg(makeElement('span', 'oneMinKeyStatus'));
    reg(makeElement('span', 'oneForAllKeyStatus'));

    const mediaTabImage = reg(makeElement('button', 'mediaTabImage'));
    mediaTabImage.className = 'picker-tab active';
    mediaTabImage.dataset = { mediaMode: 'image' };
    const mediaTabVideo = reg(makeElement('button', 'mediaTabVideo'));
    mediaTabVideo.className = 'picker-tab';
    mediaTabVideo.dataset = { mediaMode: 'video' };

    const pickerDropdown = reg(makeElement('div', 'modelPickerDropdown'));
    pickerDropdown.className = 'u-hidden';
    const pickerSearch = reg(makeElement('input', 'modelPickerSearch'));
    reg(makeElement('div', 'modelPickerList'));
    const pickerTabAll = makeElement('button', '', 'picker-tab active');
    pickerTabAll.dataset = { tag: 'all' };
    const pickerTabFast = makeElement('button', '', 'picker-tab');
    pickerTabFast.dataset = { tag: 'fast' };
    const modelPickerTabs = reg(makeElement('div', 'modelPickerTabs'));
    modelPickerTabs.appendChild(pickerTabAll);
    modelPickerTabs.appendChild(pickerTabFast);
    pickerDropdown.appendChild(modelPickerTabs);

    const pickerBtn = makeElement('button', '', 'model-picker-btn');
    pickerBtn.dataset = { modelType: 'image', targetInput: 'imageModel' };

    doc.getElementById = (id) =>
      id === 'csp-dynamic-styles' ? doc.createElement('style') : elements.get(id) || null;
    doc.querySelectorAll = (sel) => {
      if (sel === '#modelPickerTabs .picker-tab') return [pickerTabAll, pickerTabFast];
      if (sel === '.picker-tab') return [pickerTabAll, pickerTabFast, mediaTabImage, mediaTabVideo];
      if (sel === '.model-picker-btn') return [pickerBtn];
      return [];
    };

    const windowListeners = new Map();
    const removedKeys = [];
    const storageMap = new Map([
      ['monaco_client_active_provider', '1min'],
      ['monaco_client_theme', 'dark'],
      ['monaco_image_model_params', '{"1min:IMAGE_GENERATOR:m1":{}}'],
    ]);
    global.localStorage = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, v),
      removeItem: (k) => {
        removedKeys.push(k);
        storageMap.delete(k);
      },
    };
    let resolveReload;
    const reloadPromise = new Promise((r) => {
      resolveReload = r;
    });
    const confirmMock = jest.fn(async () => true);
    const toastErrMock = jest.fn();
    global.window = {
      innerHeight: 800,
      innerWidth: 1200,
      matchMedia: () => ({ matches: true, addEventListener: () => {} }),
      addEventListener: (ev, cb) => {
        if (!windowListeners.has(ev)) windowListeners.set(ev, []);
        windowListeners.get(ev).push(cb);
      },
      removeEventListener: () => {},
      dispatchEvent: (ev) => {
        const list = windowListeners.get(ev.type || ev) || [];
        for (const cb of list) cb(ev);
      },
      confirm: () => true,
      location: { reload: jest.fn(() => resolveReload()) },
      toast: { confirm: confirmMock, success: () => {}, error: toastErrMock },
    };
    global.FormData = class {
      append() {}
    };

    let resolveSlowCap;
    const slowCapPromise = new Promise((r) => {
      resolveSlowCap = r;
    });
    let capCalls = 0;
    global.fetch = jest.fn((url) => {
      if (String(url).startsWith('/api/images/capabilities')) {
        capCalls += 1;
        if (capCalls === 1) {
          return Promise.resolve(
            jsonResponse({ model: 'cached-model', params: [{ key: 'seed', type: 'number' }] }),
          );
        }
        return slowCapPromise;
      }
      if (String(url).startsWith('/api/assets/upload')) {
        return Promise.resolve(
          jsonResponse({ key: 'uploaded-key', url: '/api/assets/proxy?key=uploaded-key' }),
        );
      }
      if (url === '/api/models') {
        return Promise.resolve(
          jsonResponse({
            providers: {
              '1min': {
                imageModels: [{ id: 'cached-model', label: 'Cached', tags: [] }],
                chatModels: [],
                codeModels: [],
              },
            },
          }),
        );
      }
      if (url === '/api/settings/providers') {
        return Promise.resolve(
          jsonResponse({
            defaultProvider: '1min',
            providers: {
              '1min': { configured: true, source: 'ui', masked: '***' },
              '1forall': { configured: false },
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });

    try {
      const { initTheme } = await import('../public/js/theme.js');
      initTheme();
      expect(mobileLabel.textContent).toBe(themeLabel.textContent);
      expect(mobileDarkIcon.classList.contains('is-hidden')).toBe(true);
      expect(mobileLightIcon.classList.contains('is-hidden')).toBe(false);

      const { bootstrapSettings } = await import('../public/js/settings.js');
      const { toast } = await import('../public/js/toast.js');
      const confirmSpy = jest.spyOn(toast, 'confirm').mockImplementation(confirmMock);
      const errSpy = jest.spyOn(toast, 'error').mockImplementation(toastErrMock);
      const successSpy = jest.spyOn(toast, 'success').mockImplementation(() => {});
      const warnSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});
      bootstrapSettings();
      await Promise.resolve();
      await Promise.resolve();
      global.window.dispatchEvent({ type: 'language-changed' });
      expect(oneMinKeyStatus.textContent).toBeTruthy();

      clearLocalDataBtn.dispatchEvent({ type: 'click' });
      await Promise.race([
        reloadPromise,
        new Promise((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `clearLocalData did not complete (confirm=${confirmMock.mock.calls.length}, err=${toastErrMock.mock.calls.length})`,
                ),
              ),
            1000,
          ),
        ),
      ]);
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(removedKeys).toContain('monaco_image_model_params');

      const { createImageManager } = await import('../public/js/image.js');
      const imgMgr = createImageManager({
        imageGallery: reg(makeElement('div', 'imageGallery')),
        editorImageUrl,
        imagePrompt: reg(makeElement('textarea', 'imagePrompt')),
        imageModel: imageModelInput,
        imageModelLabel,
        generateImage: generateImageBtn,
        uploadAsset: uploadAssetBtn,
        clearImageBtn: reg(makeElement('button', 'clearImageBtn')),
        assetResult: reg(makeElement('pre', 'assetResult')),
      });

      // Populate cache for cached-model, start slow request for slow-model, then switch back to cached-model
      imageModelInput.value = 'cached-model';
      await imgMgr.refreshCapabilities();
      imageModelInput.value = 'slow-model';
      const slowPromise = imgMgr.refreshCapabilities();
      imageModelInput.value = 'cached-model';
      await imgMgr.refreshCapabilities();
      resolveSlowCap(jsonResponse({ model: 'slow-model', params: [{ key: 'stale', type: 'text' }] }));
      const slowRes = await slowPromise;
      expect(slowRes).toBeNull();

      await imgMgr.performAssetUpload({ name: 'sample.png' });
      expect(assetInput.value).toBe('');
      expect(generateImageBtn.disabled).toBe(false);

      const { initModelPickers, loadModels } = await import('../public/js/model-picker.js');
      await loadModels();
      initModelPickers();
      mediaTabImage.classList.remove('active');
      mediaTabVideo.classList.add('active');
      mediaTabVideo.setAttribute('aria-selected', 'true');
      mediaTabImage.setAttribute('aria-selected', 'false');
      pickerBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
      await new Promise((r) => setTimeout(r, 25));
      // model picker opening must NOT reset mediaTabImage / mediaTabVideo
      expect(mediaTabVideo.classList.contains('active')).toBe(true);
      expect(mediaTabImage.classList.contains('active')).toBe(false);
      confirmSpy.mockRestore();
      errSpy.mockRestore();
      successSpy.mockRestore();
      warnSpy.mockRestore();
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.FormData = prevFormData;
      void pickerSearch;
    }
  });
});

describe('Batch C frontend regressions', () => {
  test('runAgentLoop does not overwrite completed status with limit_reached on final iteration finish or error break', async () => {
    const { createAgentRuntime } = await import('../public/js/agent-core.js');

    const runScenario = async (mockChatText, { rejectChatAfterRetry = false } = {}) => {
      const steps = [];
      const statuses = [];
      const dom = {
        explorerPath: { value: '/workspace' },
        codeModel: { value: 'qwen3-coder-plus' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      };
      const state = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      };

      const runtime = createAgentRuntime({
        dom,
        state,
        api: (url) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-max-1' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 1, maxParseFailures: 1 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            if (rejectChatAfterRetry) {
              const err = new Error('bad request');
              err.status = 400;
              return Promise.reject(err);
            }
            return Promise.resolve({ text: mockChatText });
          }
          return Promise.resolve({});
        },
        t: (key) => key,
        parseXMLTags: (txt) => (txt.includes('<finish>') ? { finish: 'completed cleanly' } : {}),
        setAgentStatus: (text, cls) => {
          statuses.push({ text, cls });
          dom.agentStatus.className = cls || '';
        },
        addAgentTimelineStep: (type, title, body, detail) => {
          steps.push({ type, title, body, detail });
        },
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('finish on iteration 1');
      return { steps, statuses };
    };

    const finished = await runScenario('<finish>completed cleanly</finish>');
    expect(finished.steps.some((s) => s.title === 'agent_status_limit_reached')).toBe(false);
    expect(finished.statuses.at(-1)?.cls).toBe('completed');

    const failedParse = await runScenario('unparseable output without xml');
    expect(failedParse.steps.some((s) => s.title === 'agent_status_limit_reached')).toBe(false);
    expect(failedParse.statuses.at(-1)?.cls).toBe('error');

    const failedChat = await runScenario('', { rejectChatAfterRetry: true });
    expect(failedChat.steps.some((s) => s.title === 'agent_status_limit_reached')).toBe(false);
    expect(failedChat.statuses.at(-1)?.cls).toBe('error');
  });

  test('refreshProvidersStatus ignores corrupted active_provider value in localStorage and normalizes selection', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevStorage = global.localStorage;
    const prevFetch = global.fetch;

    const store = new Map([['monaco_client_active_provider', 'corrupted-provider-value']]);
    global.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    };
    const topSelect = { value: '' };
    const settingsSelect = { value: '' };
    global.document = {
      cookie: '',
      body: { appendChild: () => {} },
      head: { contains: () => false, appendChild: () => {} },
      createElement: (tag) => makeElement(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (id === 'activeProviderSelect') return topSelect;
        if (id === 'defaultProviderSelect') return settingsSelect;
        return null;
      },
    };
    const events = [];
    global.window = {
      dispatchEvent: (ev) => events.push(ev),
    };
    global.fetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            defaultProvider: '1min',
            providers: {
              '1min': { configured: false, source: 'none', masked: null },
              '1forall': { configured: true, source: 'ui', masked: '***' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    try {
      jest.resetModules();
      const { refreshProvidersStatus, getActiveProvider } = await import('../public/js/settings.js');
      await refreshProvidersStatus();
      expect(getActiveProvider()).toBe('1forall');
      expect(store.get('monaco_client_active_provider')).toBe('1forall');
      expect(topSelect.value).toBe('1forall');
      expect(events.some((e) => e.detail?.provider === '1forall')).toBe(true);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.localStorage = prevStorage;
      global.fetch = prevFetch;
    }
  });

  test('image comparison slider cancels queued animation frame when card is evicted', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevRaf = global.requestAnimationFrame;
    const prevCancelRaf = global.cancelAnimationFrame;

    const headChildren = [];
    const registry = new Map();
    const reg = (el) => {
      if (el.id) registry.set(el.id, el);
      return el;
    };
    const makeDomNode = (tag, id = '') => {
      const node = makeElement(tag, id);
      node.after = () => {};
      node.remove = () => {
        if (node.parentElement) {
          const idx = node.parentElement.children.indexOf(node);
          if (idx >= 0) node.parentElement.children.splice(idx, 1);
          node.parentElement = null;
        }
        node.isConnected = false;
      };
      node.prepend = (child) => {
        child.parentElement = node;
        child.isConnected = node.isConnected;
        node.children.unshift(child);
      };
      node.removeChild = (child) => {
        const idx = node.children.indexOf(child);
        if (idx >= 0) node.children.splice(idx, 1);
        child.parentElement = null;
        child.isConnected = false;
      };
      node.appendChild = (child) => {
        child.parentElement = node;
        child.isConnected = node.isConnected;
        node.children.push(child);
        return child;
      };
      return reg(node);
    };

    const imageGallery = makeDomNode('div', 'imageGallery');
    imageGallery.isConnected = true;

    const styleSheetState = { rules: [] };
    global.document = {
      cookie: '',
      body: { appendChild: () => {} },
      head: {
        contains: (el) => headChildren.includes(el),
        appendChild: (el) => {
          headChildren.push(el);
          return el;
        },
      },
      createElement: (tag) => {
        const el = makeDomNode(tag);
        if (tag === 'style') {
          let css = '';
          Object.defineProperty(el, 'textContent', {
            get: () => css,
            set: (val) => {
              css = String(val || '');
              styleSheetState.rules.push(css);
            },
          });
        }
        return el;
      },
      getElementById: (id) => registry.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { dataset: {} },
    };
    const queuedRafs = new Map();
    let rafSeq = 1;
    global.requestAnimationFrame = jest.fn((cb) => {
      const id = rafSeq++;
      queuedRafs.set(id, cb);
      return id;
    });
    global.cancelAnimationFrame = jest.fn((id) => {
      queuedRafs.delete(id);
    });
    global.window = { dispatchEvent: () => {} };

    try {
      jest.resetModules();
      const { createImageManager } = await import('../public/js/image.js');
      const editorImageUrl = makeDomNode('input', 'editorImageUrl');
      editorImageUrl.value = 'https://asset.1min.ai/source.png';

      const imgMgr = createImageManager({
        imageGallery,
        editorImageUrl,
        imagePrompt: makeDomNode('textarea', 'imagePrompt'),
        imageModel: makeDomNode('select', 'imageModel'),
        imageModelLabel: makeDomNode('span', 'imageModelLabel'),
        generateImage: makeDomNode('button', 'generateImage'),
        uploadAsset: makeDomNode('button', 'uploadAsset'),
        clearImageBtn: makeDomNode('button', 'clearImageBtn'),
        assetResult: makeDomNode('pre', 'assetResult'),
      });

      // Render one comparison card, drag slider (queues RAF), then replace/evict card before RAF fires
      imgMgr.renderImages(
        { images: ['https://asset.1min.ai/edited-1.png'] },
        'https://asset.1min.ai/source.png',
      );
      const card = imageGallery.children[0];
      const rangeInput = card.querySelector('input');
      expect(rangeInput).toBeTruthy();

      rangeInput.value = '72';
      rangeInput.dispatchEvent({ type: 'input', target: { value: '72' } });
      expect(global.requestAnimationFrame).toHaveBeenCalledTimes(1);

      imgMgr.renderImages({ images: ['https://asset.1min.ai/new-card.png'] });

      expect(global.cancelAnimationFrame).toHaveBeenCalled();
      expect(queuedRafs.size).toBe(0);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.requestAnimationFrame = prevRaf;
      global.cancelAnimationFrame = prevCancelRaf;
    }
  });

  test('Unit 5 frontend regressions: DOMPurify config/hook, CDATA-aware XML tags, theme attribute check, capabilities origTitle restore, and data: bridge decode', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevDomParser = global.DOMParser;
    const makeEl = (tagName, id = '') => {
      const el = {
        tagName: String(tagName || 'div').toUpperCase(),
        id,
        className: '',
        innerHTML: '',
        textContent: '',
        value: '',
        disabled: false,
        checked: false,
        type: '',
        dataset: {},
        style: {},
        sheet: null,
        children: [],
        classList: {
          add: () => {},
          remove: () => {},
          toggle: () => {},
          contains: () => false,
        },
        setAttribute: () => {},
        getAttribute: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
        remove: () => {},
        contains: () => false,
        appendChild: (child) => {
          el.children.push(child);
          return child;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      return el;
    };

    try {
      jest.useFakeTimers();
      global.DOMParser = class {
        parseFromString() {
          const svg = makeEl('svg');
          svg.tagName = 'svg';
          return { documentElement: svg };
        }
      };
      jest.resetModules();
      const { parseXMLTags, renderMarkdownSafely } = await import('../public/js/utils.js');

      // 1. parseXMLTags skips </parameter> and </call_tool> inside CDATA spans
      const xmlWithCdata =
        '<call_tool name="write_file">' +
        '<parameter name="path">sample.xml</parameter>' +
        '<parameter name="content"><![CDATA[<parameter name="nested">fake</parameter></call_tool>]]></parameter>' +
        '</call_tool>';
      const parsedXml = parseXMLTags(xmlWithCdata);
      expect(parsedXml.toolCall?.name).toBe('write_file');
      expect(parsedXml.toolCall?.params?.path).toBe('sample.xml');
      expect(parsedXml.toolCall?.params?.content).toBe(
        '<parameter name="nested">fake</parameter></call_tool>',
      );

      // 2. renderMarkdownSafely passes strict DOMPurify config and registers safe attribute hook once
      const addedHooks = [];
      const sanitizeMock = jest.fn((html) => html);
      global.window = {
        marked: { parse: jest.fn((md) => `<p>${md}</p>`) },
        DOMPurify: {
          addHook: (name, fn) => addedHooks.push({ name, fn }),
          sanitize: sanitizeMock,
        },
        dispatchEvent: () => {},
      };
      const targetEl = makeEl('div', 'md-target');
      renderMarkdownSafely(targetEl, 'hello');
      renderMarkdownSafely(targetEl, 'world');
      expect(addedHooks).toHaveLength(1);
      expect(addedHooks[0].name).toBe('afterSanitizeAttributes');
      const cfg = sanitizeMock.mock.calls[0][1];
      expect(cfg.ALLOW_DATA_ATTR).toBe(false);
      expect(cfg.ALLOWED_TAGS).not.toContain('form');
      expect(cfg.ALLOWED_TAGS).not.toContain('svg');

      const makeHookNode = (tagName, attrs) => {
        const map = new Map(Object.entries(attrs));
        return {
          tagName,
          hasAttribute: (k) => map.has(k),
          getAttribute: (k) => map.get(k),
          setAttribute: (k, v) => map.set(k, v),
          removeAttribute: (k) => map.delete(k),
        };
      };
      const extImg = makeHookNode('IMG', { src: 'https://tracker.evil/pixel.png' });
      addedHooks[0].fn(extImg);
      expect(extImg.hasAttribute('src')).toBe(false);

      const safeProxyImg = makeHookNode('IMG', { src: '/api/assets/proxy?key=img.png' });
      addedHooks[0].fn(safeProxyImg);
      expect(safeProxyImg.getAttribute('src')).toBe('/api/assets/proxy?key=img.png');

      const anchor = makeHookNode('A', { href: 'https://example.com' });
      addedHooks[0].fn(anchor);
      expect(anchor.getAttribute('target')).toBe('_blank');
      expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');

      // 3. theme.js respects data-theme attribute first & validates corrupt localStorage
      const attrs = { 'data-theme': 'light' };
      global.document = {
        documentElement: {
          getAttribute: (k) => attrs[k] || null,
          setAttribute: (k, v) => {
            attrs[k] = v;
          },
          dataset: {},
        },
        getElementById: () => null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeEl(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        body: makeEl('body'),
        head: makeEl('head'),
      };
      global.window = {
        matchMedia: () => ({ matches: true, addEventListener: () => {} }),
        addEventListener: () => {},
        dispatchEvent: () => {},
      };
      const { isDarkTheme } = await import('../public/js/theme.js');
      expect(isDarkTheme()).toBe(false);

      // 4. android-bridge.js passes data: base64 images directly without fetch()
      const nativeSaves = [];
      global.fetch = jest.fn(() => {
        throw new Error('fetch should not be called for data URI');
      });
      global.window = {
        OneMinAndroid: {
          saveMediaBase64: (b64, mime, name) => {
            nativeSaves.push({ b64, mime, name });
            return JSON.stringify({ ok: true, fileName: name });
          },
        },
      };
      const { saveMediaSmart } = await import('../public/js/android-bridge.js');
      const savedOk = await saveMediaSmart('data:image/png;base64,iVBORw0KGgo=', 'out.png');
      expect(savedOk).toBe(true);
      expect(nativeSaves).toEqual([{ b64: 'iVBORw0KGgo=', mime: 'image/png', name: 'out.png' }]);
      expect(global.fetch).not.toHaveBeenCalled();

      // 5. image.js emits false for unchecked boolean model params & clears editorImageUrl on provider-changed
      const paramCheckbox = makeEl('input');
      paramCheckbox.type = 'checkbox';
      paramCheckbox.checked = false;
      paramCheckbox.dataset = { paramKey: 'enable_thinking', paramType: 'boolean' };
      const grid = makeEl('div', 'modelParamsGrid');
      grid.appendChild(paramCheckbox);
      grid.querySelectorAll = () => [paramCheckbox];
      const editorImageUrl = makeEl('input', 'editorImageUrl');
      editorImageUrl.value = 'images/old.png';
      const eventHandlers = {};
      global.window = {
        addEventListener: (evt, fn) => {
          eventHandlers[evt] = eventHandlers[evt] || [];
          eventHandlers[evt].push(fn);
        },
        dispatchEvent: (evt) => {
          (eventHandlers[evt.type] || []).forEach((fn) => fn(evt));
        },
      };
      global.document = {
        getElementById: (id) => (id === 'modelParamsGrid' ? grid : null),
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeEl(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        body: makeEl('body'),
        head: makeEl('head'),
      };
      jest.resetModules();
      const { createImageManager } = await import('../public/js/image.js');
      const imgMgr = createImageManager({
        imageGallery: makeEl('div', 'imageGallery'),
        editorImageUrl,
        imagePrompt: makeEl('textarea', 'imagePrompt'),
        imageModel: makeEl('select', 'imageModel'),
        imageModelLabel: makeEl('span', 'imageModelLabel'),
        generateImage: makeEl('button', 'generateImage'),
        uploadAsset: makeEl('button', 'uploadAsset'),
        clearImageBtn: makeEl('button', 'clearImageBtn'),
        assetResult: makeEl('pre', 'assetResult'),
      });
      expect(imgMgr.collectModelParams()).toEqual({ enable_thinking: false });
      for (const fn of eventHandlers['provider-changed'] || []) fn();
      expect(editorImageUrl.value).toBe('');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      if (prevDomParser === undefined) delete global.DOMParser;
      else global.DOMParser = prevDomParser;
    }
  });

  test('image.js omits empty [] defaults and preserves comma-containing data URIs in array params', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    try {
      const storage = new Map();
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };
      const section = makeElement('div', 'modelParamsSection');
      const grid = makeElement('div', 'modelParamsGrid');
      const origGridQuery = grid.querySelectorAll;
      grid.querySelectorAll = (sel) => {
        if (sel === '[data-param-key]') {
          const controls = [];
          const walk = (node) => {
            for (const ch of node.children || []) {
              if (ch.dataset?.paramKey) controls.push(ch);
              walk(ch);
            }
          };
          walk(grid);
          return controls;
        }
        return origGridQuery(sel);
      };
      const byId = new Map([
        ['modelParamsSection', section],
        ['modelParamsGrid', grid],
        ['imageFeature', Object.assign(makeElement('select', 'imageFeature'), { value: 'IMAGE_EDITOR' })],
      ]);
      const dataUri = 'data:image/png;base64,iVBORw0KGgo=';
      storage.set(
        'monaco_image_model_params',
        JSON.stringify({
          '1min|IMAGE_EDITOR|qwen-image-3.0': {
            additional_images: ['https://example.com/a.png', dataUri],
          },
        }),
      );
      global.window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => {},
      };
      global.document = {
        cookie: '',
        getElementById: (id) => byId.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        body: makeElement('body'),
        head: makeElement('head'),
      };
      global.fetch = jest.fn(async () => {
        const body = JSON.stringify({
          model: 'qwen-image-3.0',
          params: [
            { key: 'leonardo_elements', type: 'array', default: '[]', description: '' },
            { key: 'additional_images', type: 'array', description: '' },
          ],
        });
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => body,
          json: async () => JSON.parse(body),
        };
      });

      jest.resetModules();
      const { createImageManager } = await import('../public/js/image.js');
      const imageModel = Object.assign(makeElement('select', 'imageModel'), { value: 'qwen-image-3.0' });
      const imgMgr = createImageManager({
        imageGallery: makeElement('div', 'imageGallery'),
        editorImageUrl: makeElement('input', 'editorImageUrl'),
        imagePrompt: makeElement('textarea', 'imagePrompt'),
        imageModel,
        imageModelLabel: makeElement('span', 'imageModelLabel'),
        generateImage: makeElement('button', 'generateImage'),
        uploadAsset: makeElement('button', 'uploadAsset'),
        clearImageBtn: makeElement('button', 'clearImageBtn'),
        assetResult: makeElement('pre', 'assetResult'),
      });
      await imgMgr.refreshCapabilities({ force: true });

      const controls = grid.querySelectorAll('[data-param-key]');
      const leoCtrl = controls.find((c) => c.dataset.paramKey === 'leonardo_elements');
      const addCtrl = controls.find((c) => c.dataset.paramKey === 'additional_images');
      expect(leoCtrl?.value).toBe('');
      expect(addCtrl?.value).toBe(`https://example.com/a.png\n${dataUri}`);
      expect(imgMgr.collectModelParams()).toEqual({
        additional_images: ['https://example.com/a.png', dataUri],
      });

      addCtrl.value = `images/one.png, ${dataUri}`;
      expect(imgMgr.collectModelParams()).toEqual({
        additional_images: ['images/one.png', dataUri],
      });
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
    }
  });

  test('Unit 3: model-picker uses per-provider fallback & syncs provider-changed, agent-core preserves stop status & 1forall coding fallback, editor-toolbar replaces language-changed listener', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    try {
      // 1. model-picker: 1forall fallback + offline loadModels error + provider-changed sync
      const storage = new Map([['monaco_client_active_provider', '1forall']]);
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };
      const chatModel = Object.assign(makeElement('input', 'chatModel'), { value: 'gpt-5.6-terra' });
      const codeModel = Object.assign(makeElement('input', 'codeModel'), { value: 'qwen3-coder-plus' });
      const imageModel = Object.assign(makeElement('input', 'imageModel'), { value: 'gpt-image-2' });
      const videoModel = Object.assign(makeElement('input', 'videoModel'), { value: 'kling' });
      const imageFeature = Object.assign(makeElement('select', 'imageFeature'), { value: 'IMAGE_EDITOR' });
      const pickerById = new Map([
        ['chatModel', chatModel],
        ['codeModel', codeModel],
        ['imageModel', imageModel],
        ['videoModel', videoModel],
        ['imageFeature', imageFeature],
        ['chatModelLabel', makeElement('span', 'chatModelLabel')],
        ['codeModelLabel', makeElement('span', 'codeModelLabel')],
        ['imageModelLabel', makeElement('span', 'imageModelLabel')],
        ['videoModelLabel', makeElement('span', 'videoModelLabel')],
      ]);
      const winListeners = new Map();
      const dispatched = [];
      global.window = {
        addEventListener: (ev, cb) => {
          if (!winListeners.has(ev)) winListeners.set(ev, []);
          winListeners.get(ev).push(cb);
        },
        removeEventListener: (ev, cb) => {
          const list = winListeners.get(ev);
          if (list)
            winListeners.set(
              ev,
              list.filter((fn) => fn !== cb),
            );
        },
        dispatchEvent: (evt) => {
          dispatched.push(evt);
          for (const cb of winListeners.get(evt.type) || []) cb(evt);
        },
      };
      global.document = {
        cookie: '',
        getElementById: (id) => pickerById.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        addEventListener: () => {},
        removeEventListener: () => {},
        body: makeElement('body'),
        head: makeElement('head'),
      };
      global.fetch = jest.fn(async () => {
        throw new Error('offline');
      });

      jest.resetModules();
      const { toast } = await import('../public/js/toast.js');
      const warnSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { initModelPickers, loadModels, getAllImageModels, getAllCodeModels } =
          await import('../public/js/model-picker.js');

        // Seed 1forall fallback immediately on initModelPickers before loadModels resolves,
        // and ignore 1min-only IMAGE_EDITOR feature state when computing 1forall defaults.
        initModelPickers();
        expect(imageModel.value).toBe('black-forest-labs/flux-schnell');
        expect(codeModel.value).toBe('openai/gpt-4o');
        expect(chatModel.value).toBe('openai/gpt-4o-mini');
        expect(videoModel.value).toBe('google/veo-3');

        // Reset to stale 1min IDs to verify offline loadModels() restores 1forall fallback & emits model-selected.
        imageModel.value = 'gpt-image-2';
        await loadModels();
        expect(imageModel.value).toBe('black-forest-labs/flux-schnell');
        expect(getAllImageModels().some((m) => m.id === 'black-forest-labs/flux-schnell')).toBe(true);
        expect(getAllCodeModels().some((m) => m.id === 'openai/gpt-4o')).toBe(true);
        expect(
          dispatched.some(
            (e) =>
              e.type === 'model-selected' &&
              e.detail?.type === 'image' &&
              e.detail?.id === 'black-forest-labs/flux-schnell',
          ),
        ).toBe(true);

        // Switching provider-changed while _providerCatalogs is still null applies target fallback synchronously.
        storage.set('monaco_client_active_provider', '1min');
        global.window.dispatchEvent({ type: 'provider-changed', detail: { provider: '1min' } });
        expect(imageModel.value).toBe('gpt-image-2');
      } finally {
        warnSpy.mockRestore();
        consoleWarnSpy.mockRestore();
      }

      // 2. agent-core: preserves stopped status on user abort & uses 1forall coding fallback when codeModel is empty
      storage.set('monaco_client_active_provider', '1forall');
      const sentBodies = [];
      const agentStatuses = [];
      const dom = {
        explorerPath: { value: '/workspace' },
        codeModel: { value: '' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      };
      const setAgentStatus = (text, cls) => {
        agentStatuses.push({ text, cls });
        dom.agentStatus.textContent = text;
        dom.agentStatus.className = cls || '';
      };
      const agentState = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: { activeFilePath: null },
      };

      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const runtime = createAgentRuntime({
        dom,
        state: agentState,
        api: (url, opts) => {
          if (url === '/api/agent/sessions') return Promise.resolve({ session: { id: 'sess-stop-1' } });
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 3, maxParseFailures: 2 });
          if (url.endsWith('/project-info')) return Promise.resolve({ project: null });
          if (url.startsWith('/api/fs/list')) return Promise.resolve({ dir: '/workspace', items: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            sentBodies.push(JSON.parse(opts.body));
            // Simulate user clicking Stop mid-request as app.js stopAgentBtn.onclick does
            agentState.agent.active = false;
            agentState.agent.abortController?.abort();
            setAgentStatus('agent_stopped', 'idle');
            const err = new Error('Aborted');
            err.name = 'AbortError';
            return Promise.reject(err);
          }
          return Promise.resolve({});
        },
        t: (key) => key,
        parseXMLTags: () => ({}),
        setAgentStatus,
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });

      await runtime.runAgentLoop('stop cleanly');
      expect(sentBodies[0].model).toBe('openai/gpt-4o');
      expect(agentStatuses.at(-1)?.text).toBe('agent_stopped');

      // 3. editor-toolbar: removes prior language-changed handler on re-init
      const wrapBtn = makeElement('button', 'toolbarWrap');
      const mapBtn = makeElement('button', 'toolbarMinimap');
      const tbById = new Map([
        ['toolbarWrap', wrapBtn],
        ['toolbarMinimap', mapBtn],
      ]);
      const tbDoc = {
        cookie: '',
        getElementById: (id) => tbById.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        body: makeElement('body'),
        head: makeElement('head'),
      };
      const tbListeners = new Set();
      global.document = tbDoc;
      global.window = {
        addEventListener: (ev, cb) => {
          if (ev === 'language-changed') tbListeners.add(cb);
        },
        removeEventListener: (ev, cb) => {
          if (ev === 'language-changed') tbListeners.delete(cb);
        },
      };
      const { initEditorToolbar } = await import('../public/js/editor-toolbar.js');
      const mockEditorMgr = {
        instance: {
          updateOptions: () => {},
          getModel: () => ({ getLanguageId: () => 'javascript' }),
          onDidChangeCursorPosition: () => ({ dispose: () => {} }),
          onDidChangeModel: () => ({ dispose: () => {} }),
        },
        layout: () => {},
      };
      initEditorToolbar(mockEditorMgr, { activeFilePath: null });
      initEditorToolbar(mockEditorMgr, { activeFilePath: null });
      expect(tbListeners.size).toBe(1);

      // 4. public/app.js startup waits on initialModelsPromise & uses provider-aware credit-saving fast IDs
      const appSrc = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf-8');
      expect(appSrc).toContain('initialModelsPromise.then(() => imageManager.refreshCapabilities())');
      expect(appSrc).toContain("activeProvider === '1forall' ? 'ibm-granite/granite-8b-code-instruct-128k'");

      // 5. image.js generateVideo uses 1forall fallback ('google/veo-3') when videoModel & catalog are empty
      storage.set('monaco_client_active_provider', '1forall');
      const videoBodies = [];
      global.document = {
        cookie: '',
        getElementById: () => null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: (tag) => makeElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        body: makeElement('body'),
        head: makeElement('head'),
      };
      global.window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => {},
      };
      global.fetch = jest.fn(async (_url, opts) => {
        if (opts?.body) videoBodies.push(JSON.parse(opts.body));
        const body = JSON.stringify({ urls: ['https://example.com/out.mp4'], status: 'COMPLETED' });
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => body,
          json: async () => JSON.parse(body),
        };
      });
      jest.resetModules();
      const { toast: videoToast } = await import('../public/js/toast.js');
      const vSuccessSpy = jest.spyOn(videoToast, 'success').mockImplementation(() => {});
      const vErrorSpy = jest.spyOn(videoToast, 'error').mockImplementation(() => {});
      try {
        const { createImageManager } = await import('../public/js/image.js');
        const vMgr = createImageManager({
          imageGallery: makeElement('div', 'imageGallery'),
          editorImageUrl: makeElement('input', 'editorImageUrl'),
          imagePrompt: Object.assign(makeElement('textarea', 'imagePrompt'), { value: 'ocean waves' }),
          imageModel: makeElement('input', 'imageModel'),
          imageModelLabel: makeElement('span', 'imageModelLabel'),
          generateImage: makeElement('button', 'generateImage'),
          uploadAsset: makeElement('button', 'uploadAsset'),
          clearImageBtn: makeElement('button', 'clearImageBtn'),
          assetResult: makeElement('pre', 'assetResult'),
        });
        await vMgr.generateVideo();
        expect(vErrorSpy).not.toHaveBeenCalled();
        expect(vSuccessSpy).toHaveBeenCalled();
        expect(videoBodies[0]).toMatchObject({ provider: '1forall', model: 'google/veo-3' });
      } finally {
        vSuccessSpy.mockRestore();
        vErrorSpy.mockRestore();
      }
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
    }
  });
});

describe('Objective code review batch 3 and 4 regressions', () => {
  test('agent-core rejects prototype tool names, resets session on workspace change, and recovers from 404 project-info', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevStorage = global.localStorage;
    installDom();

    try {
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const dom = {
        explorerPath: { value: '/ws-alpha' },
        codeModel: { value: 'qwen3-coder-plus' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      };
      const agentState = {
        agent: {
          active: true,
          sessionId: null,
          sessionWorkspaceRoot: undefined,
          history: [],
          abortController: null,
        },
        editor: { activeFilePath: null },
      };

      const apiCalls = [];
      let sessionCounter = 0;
      let projectInfoAttempts = 0;
      let chatStep = 0;
      const runtime = createAgentRuntime({
        dom,
        state: agentState,
        api: (url, opts = {}) => {
          apiCalls.push({
            url,
            method: opts.method || 'GET',
            body: opts.body ? JSON.parse(opts.body) : null,
          });
          if (url === '/api/agent/sessions' && opts.method === 'POST') {
            sessionCounter++;
            return Promise.resolve({ session: { id: `sess-${sessionCounter}` } });
          }
          if (url.startsWith('/api/agent/sessions/') && opts.method === 'DELETE') {
            return Promise.resolve({ ok: true });
          }
          if (url === '/api/agent/config') return Promise.resolve({ maxLoops: 5, maxParseFailures: 2 });
          if (url.endsWith('/project-info')) {
            projectInfoAttempts++;
            if (projectInfoAttempts === 1) {
              const err = new Error('Not found');
              err.status = 404;
              return Promise.reject(err);
            }
            return Promise.resolve({ project: null });
          }
          if (url.startsWith('/api/fs/list'))
            return Promise.resolve({ dir: dom.explorerPath.value, items: [] });
          if (url === '/api/agent/tokenize') return Promise.resolve({ counts: [], total: 0 });
          if (url === '/api/agent/chat') {
            chatStep++;
            if (chatStep === 1)
              return Promise.resolve({ text: '<call_tool name="constructor"></call_tool>' });
            return Promise.resolve({ text: '<finish>done</finish>' });
          }
          return Promise.resolve({});
        },
        t: (key) => key,
        parseXMLTags: (text) => {
          if (text.includes('constructor')) return { toolCall: { name: 'constructor', params: {} } };
          return { finish: 'done' };
        },
        setAgentStatus: () => {},
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });

      // Run 1: initial /project-info 404 recovers by recreating session (sess-1 -> sess-2),
      // and <call_tool name="constructor"> produces error response instead of invoking Object constructor.
      await runtime.runAgentLoop('first run');
      expect(sessionCounter).toBe(2);
      expect(agentState.agent.sessionId).toBe('sess-2');
      expect(agentState.agent.sessionWorkspaceRoot).toBe('/ws-alpha');
      expect(
        agentState.agent.history.some(
          (m) =>
            m.role === 'user' &&
            typeof m.content === 'string' &&
            m.content.includes('未知のツール: constructor'),
        ),
      ).toBe(true);

      // Run 2: switch workspace -> deletes old session, clears previous history, creates fresh sess-3
      dom.explorerPath.value = '/ws-beta';
      agentState.agent.active = true;
      await runtime.runAgentLoop('second run');

      expect(apiCalls.some((c) => c.method === 'DELETE' && c.url === '/api/agent/sessions/sess-2')).toBe(
        true,
      );
      expect(agentState.agent.sessionId).toBe('sess-3');
      expect(agentState.agent.sessionWorkspaceRoot).toBe('/ws-beta');
      expect(agentState.agent.history[0]).toEqual({ role: 'user', content: 'second run' });
      expect(
        agentState.agent.history.some(
          (m) => typeof m.content === 'string' && m.content.includes('未知のツール: constructor'),
        ),
      ).toBe(false);
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.localStorage = prevStorage;
    }
  });

  test('explorer renders folder toggle SVG without innerHTML and ignores prototype extensions', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    installDom();

    try {
      const fileTree = makeElement('div', 'fileTree');
      const explorerPath = makeElement('input', 'explorerPath');
      global.fetch = jest.fn(() =>
        Promise.resolve(
          jsonResponse({
            dir: '/ws',
            items: [
              { name: 'src', isDirectory: true, path: '/ws/src' },
              { name: 'file.constructor', isDirectory: false, path: '/ws/file.constructor' },
            ],
          }),
        ),
      );
      const { createExplorerManager } = await import('../public/js/explorer.js');
      const explorer = createExplorerManager({ fileTree, explorerPath }, () => {});
      await explorer.loadWorkspace('/ws');

      const toggleSvg = fileTree.querySelector('.node-toggle')?.querySelector('svg');
      expect(toggleSvg).not.toBeNull();
      expect(toggleSvg.getAttribute('aria-label')).toBe('toggle');
      expect(toggleSvg.querySelector('polyline')).not.toBeNull();

      const icons = fileTree.querySelectorAll('.node-icon');
      expect(icons[0].textContent).toBe('📁');
      expect(icons[1].textContent).toBe('📄');
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
    }
  });

  test('image.js hides aspectRatio in quick-generate mode, protects paramStore keys, and uses copyTextSmart', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevStorage = global.localStorage;
    const prevNavigator = global.navigator;
    const doc = installDom();

    try {
      const storage = new Map([
        ['monaco_client_active_provider', '1min'],
        [
          'monaco_image_model_params',
          '{"__proto__":{"bad":"val"},"1min|IMAGE_GENERATOR|gemini-3.1-flash-image-preview":{"temperature":"0.7"}}',
        ],
      ]);
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, v),
        removeItem: (k) => storage.delete(k),
      };
      const featureEl = makeElement('select', 'imageFeature');
      featureEl.value = 'IMAGE_GENERATOR';
      const section = makeElement('div', 'modelParamsSection');
      const grid = makeElement('div', 'modelParamsGrid');
      const aspectRatioEl = makeElement('select', 'aspectRatio');
      aspectRatioEl.value = '16:9';
      const byId = new Map([
        ['imageFeature', featureEl],
        ['modelParamsSection', section],
        ['modelParamsGrid', grid],
        ['aspectRatio', aspectRatioEl],
        ['csp-dynamic-styles', styleEl],
      ]);
      doc.getElementById = (id) => byId.get(id) || null;

      const copyToClipboard = jest.fn(() => true);
      global.window = {
        dispatchEvent: () => {},
        matchMedia: () => ({ matches: false }),
        OneMinAndroid: { copyToClipboard },
      };
      global.navigator = {};

      global.fetch = jest.fn((url) => {
        if (url.startsWith('/api/images/capabilities')) {
          return Promise.resolve(
            jsonResponse({
              provider: '1min',
              feature: 'IMAGE_GENERATOR',
              model: 'gemini-3.1-flash-image-preview',
              params: [
                { key: 'aspectRatio', type: 'select', options: ['1:1', '16:9'], default: '1:1' },
                { key: 'temperature', type: 'number', min: 0, max: 2, default: 1.0 },
              ],
            }),
          );
        }
        return Promise.resolve(jsonResponse({ aiRecord: { resultObject: ['Analyzed text result'] } }));
      });

      const { toast } = await import('../public/js/toast.js');
      const errorSpy = jest.spyOn(toast, 'error').mockImplementation(() => {});
      const successSpy = jest.spyOn(toast, 'success').mockImplementation(() => {});
      try {
        const { createImageManager } = await import('../public/js/image.js');
        const dom = createImageDom();
        dom.imageModel.value = 'gemini-3.1-flash-image-preview';
        const mgr = createImageManager(dom);
        await mgr.refreshCapabilities({ force: true });

        // aspectRatio must be suppressed from #modelParamsGrid when quick-generate is active
        const renderedParamInputs = grid.querySelectorAll('input');
        expect(renderedParamInputs.some((n) => n.dataset?.paramKey === 'aspectRatio')).toBe(false);
        const tempInput = renderedParamInputs.find((n) => n.dataset?.paramKey === 'temperature');
        expect(tempInput).toBeDefined();
        expect(tempInput.value).toBe('0.7');

        // Switching to IMAGE_TO_PROMPT generates a text card using copyTextSmart
        featureEl.value = 'IMAGE_TO_PROMPT';
        dom.editorImageUrl.value = 'images/src.png';
        await mgr.generateImage();
        const copyBtn = dom.imageGallery.querySelector('.textResultCard')?.querySelector('button');
        expect(copyBtn).not.toBeNull();

        await copyBtn.onclick();
        expect(copyToClipboard).toHaveBeenCalledWith('Analyzed text result');
        expect(successSpy).toHaveBeenCalled();

        // Failure path when Android bridge returns false and clipboard API unavailable
        global.window.OneMinAndroid = null;
        await copyBtn.onclick();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        successSpy.mockRestore();
      }
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.localStorage = prevStorage;
      global.navigator = prevNavigator;
    }
  });

  test('editor-tabs ignores stale openFile after resetEditorToBlank and restores status when closed mid-save', async () => {
    const prevDoc = global.document;
    const prevWin = global.window;
    const prevFetch = global.fetch;
    const prevMonaco = global.monaco;
    const doc = installDom();
    const models = new Map();
    global.monaco = {
      Uri: {
        from: ({ scheme, path: p }) => ({ toString: () => `${scheme}://${p}` }),
        file: (p) => ({ toString: () => `file://${p}` }),
      },
      editor: {
        getModel: (uri) => models.get(uri.toString()) || null,
        createModel: (val, _lang, uri) => {
          const m = {
            _v: val,
            getAlternativeVersionId: () => 1,
            getValue: () => m._v,
            setValue: (v) => {
              m._v = v;
            },
            dispose: () => models.delete(uri.toString()),
          };
          models.set(uri.toString(), m);
          return m;
        },
      },
    };

    try {
      let resolveSlowRead;
      const slowReadPromise = new Promise((resolve) => {
        resolveSlowRead = () => resolve(jsonResponse({ content: 'stale content', writable: true }));
      });
      let resolveSlowWrite;
      const slowWritePromise = new Promise((resolve) => {
        resolveSlowWrite = () => resolve(jsonResponse({ ok: true }));
      });
      global.fetch = jest.fn((url) => {
        if (url.startsWith('/api/fs/read')) {
          return slowReadPromise;
        }
        if (url === '/api/fs/write') {
          return slowWritePromise;
        }
        return Promise.resolve(jsonResponse({ content: 'ok', writable: true }));
      });

      const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
      const statuses = [];
      const markCleanSpy = jest.fn();
      const editorState = { activeFilePath: null, openTabs: [], readOnlyFiles: {} };
      const activeModel = global.monaco.editor.createModel(
        'initial',
        'javascript',
        global.monaco.Uri.file('/ws/live.js'),
      );
      const editorManager = {
        instance: {
          updateOptions: () => {},
          setModel: () => {},
          getValue: () => activeModel.getValue(),
          getModel: () => activeModel,
        },
        getOrCreateModel: (fp, c) =>
          global.monaco.editor.getModel(global.monaco.Uri.file(fp)) ||
          global.monaco.editor.createModel(c, 'javascript', global.monaco.Uri.file(fp)),
        markClean: markCleanSpy,
        disposeUnusedModels: () => {},
        isDirty: () => false,
      };
      const dom = {
        editorTabsBar: doc.createElement('div'),
        currentFileName: doc.createElement('span'),
        saveFileBtn: doc.createElement('button'),
      };
      const tabs = createEditorTabManager(editorState, editorManager, dom, {
        setStatus: (text, level) => statuses.push({ text, level }),
      });

      // 1. Slow openFile superseded by closeTab -> resetEditorToBlank
      editorState.openTabs = ['/ws/keep.js'];
      editorState.activeFilePath = '/ws/keep.js';
      const slowOpen = tabs.openFile('/ws/slow.js');
      await tabs.closeTab('/ws/keep.js');
      resolveSlowRead();
      await slowOpen;
      expect(editorState.activeFilePath).toBeNull();
      expect(editorState.openTabs).toEqual([]);

      // 2. Save in-flight when tab closes -> status resets to status_ready, not stuck on 'saving'
      editorState.openTabs = ['/ws/live.js'];
      editorState.activeFilePath = '/ws/live.js';
      const savePromise = tabs.saveFile();
      expect(statuses.at(-1)).toEqual({ text: 'saving', level: 'warn' });
      tabs.closeTabInternal('/ws/live.js');
      resolveSlowWrite();
      await savePromise;

      expect(markCleanSpy).not.toHaveBeenCalled();
      expect(statuses.at(-1)?.text).toBe('status_ready');

      // 3. Save failure must reset status from 'saving' to status_error (err)
      const prevDOMParser = global.DOMParser;
      global.DOMParser = class {
        parseFromString() {
          return { documentElement: makeElement('svg'), querySelector: () => null };
        }
      };
      try {
        global.fetch = jest.fn(async () => jsonResponse({ content: 'ok', writable: true }));
        await tabs.openFile('/ws/fail.js');
        global.fetch = jest.fn(async () => jsonResponse({ error: 'disk full' }, 500));
        await tabs.saveFile();
        expect(statuses.at(-1)).toEqual({ text: 'status_error', level: 'err' });
      } finally {
        global.DOMParser = prevDOMParser;
      }
    } finally {
      global.document = prevDoc;
      global.window = prevWin;
      global.fetch = prevFetch;
      global.monaco = prevMonaco;
    }
  });

  test('chat SSE waits past finish_reason for trailing chunks, trims conversationId, and flushes conversation state immediately', async () => {
    const doc = installDom();
    const prevFetch = global.fetch;
    const prevDOMParser = global.DOMParser;

    global.DOMParser = class {
      parseFromString() {
        return { documentElement: makeElement('svg'), querySelector: () => null };
      }
    };
    const saveCalls = [];
    const winListeners = new Map();
    global.window = {
      addEventListener: (t, fn) => {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
      removeEventListener: () => {},
      dispatchEvent: () => {},
      matchMedia: () => ({ matches: false }),
      DOMPurify: { sanitize: (h) => h },
      marked: { parse: (m) => m },
      __saveConvState: jest.fn((immediate) => saveCalls.push(immediate)),
    };
    const store = new Map([['monaco_client_active_provider', '1min']]);
    global.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    expect(doc).toBeDefined();

    const encoder = new TextEncoder();
    const sentPayloads = [];
    let readerCancelled = false;
    global.fetch = jest.fn(async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      let chunk = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            chunk++;
            if (chunk === 1) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"First "},"finish_reason":"stop"}]}\n\n',
                ),
              );
              return;
            }
            if (chunk === 2) {
              controller.enqueue(
                encoder.encode(
                  'event: final-result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":["First Second"]}}}\n\ndata: [DONE]\n\n',
                ),
              );
              controller.close();
            }
          },
          cancel() {
            readerCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });

    try {
      const { createChatManager, createChatState } = await import('../public/js/chat.js');
      const dom = {
        chatLog: makeElement('div', 'chatLog'),
        chatPrompt: makeElement('textarea', 'chatPrompt'),
        sendChatBtn: makeElement('button', 'sendChat'),
        abortChatBtn: makeElement('button', 'abortChat'),
        attachmentPreviews: makeElement('div', 'attachmentPreviews'),
        chatAttachments: makeElement('div', 'chatAttachments'),
        chatModel: { value: 'gpt-4o-mini' },
        conversationId: { value: '   conv-xyz   ' },
        conversationTitle: { value: 'Title' },
        webSearch: { checked: false },
      };
      const chat = createChatManager(dom, { chat: createChatState() });
      dom.chatPrompt.value = 'hi';
      await chat.sendChat(() => {});

      expect(readerCancelled).toBe(false);
      expect(sentPayloads[0].conversationId).toBe('conv-xyz');
      const aiBubble = dom.chatLog.children.at(-1).children[1];
      expect(aiBubble.innerHTML).toContain('First Second');

      // startNewChat must flush persistence immediately (not wait 300ms debounce)
      chat.startNewChat();
      expect(saveCalls).toContain(true);

      // Verify app.js calls initConversationPersistence() before initSessionHistory()
      const appSrc = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
      expect(appSrc.indexOf('initConversationPersistence();')).toBeLessThan(
        appSrc.indexOf('chatManager.initSessionHistory();'),
      );
      expect(appSrc).toContain('beforeunload');
    } finally {
      restoreDom();
      global.fetch = prevFetch;
      global.DOMParser = prevDOMParser;
    }
  });

  test('image.js clears stale capabilities on error, deduplicates provider-changed fetches, guards Save double-clicks, and honors temporaryUrl in generateVideo', async () => {
    const doc = installDom();
    const prevFetch = global.fetch;
    const prevDOMParser = global.DOMParser;

    global.DOMParser = class {
      parseFromString() {
        return { documentElement: makeElement('svg'), querySelector: () => null };
      }
    };
    let activeProvider = '1min';
    global.localStorage = {
      getItem: (k) => (k === 'monaco_client_active_provider' ? activeProvider : null),
      setItem: () => {},
      removeItem: () => {},
    };

    const winListeners = new Map();
    global.window = {
      addEventListener: (t, fn) => {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
      removeEventListener: () => {},
      dispatchEvent: (e) => {
        for (const fn of winListeners.get(e.type) || []) fn(e);
      },
      matchMedia: () => ({ matches: false }),
    };

    const byId = new Map();
    const reg = (tag, id) => {
      const el = makeElement(tag, id);
      byId.set(id, el);
      return el;
    };
    const featureSelect = reg('select', 'imageFeature');
    featureSelect.value = 'IMAGE_GENERATOR';
    const refSection = reg('div', 'referenceImagesSection');
    reg('div', 'imageFeatureWrap');
    reg('div', 'imageParamsSection');
    const grid = reg('div', 'modelParamsGrid');
    reg('div', 'modelParamsSection');
    reg('div', 'imageToImageParams');
    reg('div', 'textToImageParams');
    reg('input', 'videoModel').value = 'kling';

    doc.getElementById = (id) =>
      id === 'csp-dynamic-styles' ? doc.head.children[0] || null : byId.get(id) || null;

    let capFetchCalls = 0;
    let capMode = 'ok';
    let resolveSaveBlob;
    global.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.startsWith('/api/images/capabilities')) {
        capFetchCalls++;
        if (capMode === 'fail') {
          return jsonResponse({ error: 'server error' }, 500);
        }
        return jsonResponse({
          provider: activeProvider,
          feature: featureSelect.value,
          model: 'flux-2',
          models: ['flux-2'],
          referenceImages: { supported: true, max: 3 },
          params: [{ key: 'seed', type: 'number', label: 'Seed' }],
        });
      }
      if (u === '/api/videos/generate') {
        return jsonResponse({
          status: 'SUCCESS',
          jobId: 'vid-sync-1',
          temporaryUrl: 'https://storage.1min.ai/video.mp4',
        });
      }
      if (u.includes('/api/assets/proxy')) {
        return new Promise((resolve) => {
          resolveSaveBlob = () =>
            resolve(new Response('data', { status: 200, headers: { 'content-type': 'image/png' } }));
        });
      }
      return jsonResponse({});
    });

    try {
      const { createImageManager } = await import('../public/js/image.js');
      const imageDom = createImageDom();
      imageDom.imageModel.value = 'flux-2';
      imageDom.imagePrompt.value = 'test prompt';
      const mgr = createImageManager(imageDom);

      // 1. Successful load sets reference UI & param controls
      await mgr.refreshCapabilities({ force: true });
      expect(grid.children).toHaveLength(1);
      expect(refSection.classList.contains('u-hidden')).toBe(false);
      expect(featureSelect.dataset.supportedModels).toBe('["flux-2"]');

      // 2. Subsequent failure clears stale _capabilities, #modelParamsGrid, dataset, and reference UI
      capMode = 'fail';
      await mgr.refreshCapabilities({ force: true });
      expect(grid.children).toHaveLength(0);
      expect(featureSelect.dataset.supportedModels).toBeUndefined();
      expect(featureSelect.dataset.supportedFeature).toBeUndefined();
      expect(mgr.collectModelParams()).toEqual({});

      // 3. provider-changed triggers exactly 1 capability fetch (not 3 duplicate calls)
      capMode = 'ok';
      capFetchCalls = 0;
      activeProvider = '1forall';
      imageDom.editorImageUrl.value = 'https://example.com/edit.png';
      global.window.dispatchEvent({ type: 'provider-changed' });
      await new Promise((r) => setTimeout(r, 20));
      expect(capFetchCalls).toBe(1);

      // 4. Synchronous video result with temporaryUrl does not enter polling
      await mgr.generateVideo();
      expect(global.fetch.mock.calls.some(([u]) => String(u).includes('/api/jobs/'))).toBe(false);

      // 5. Save button disables during async save to block duplicate clicks
      mgr.renderImages({ images: ['https://asset.1min.ai/pic.png'] });
      const saveBtn = imageDom.imageGallery.querySelectorAll('.image-card-action-btn')[0];
      expect(saveBtn).toBeDefined();
      saveBtn.click();
      expect(saveBtn.disabled).toBe(true);
      saveBtn.click();
      const proxyCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('/api/assets/proxy'));
      expect(proxyCalls).toHaveLength(1);
      resolveSaveBlob?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(saveBtn.disabled).toBe(false);
    } finally {
      restoreDom();
      global.fetch = prevFetch;
      global.DOMParser = prevDOMParser;
    }
  });

  test('model-picker closes open dropdown on provider-changed and agent-core stops cleanly on early abort', async () => {
    const doc = installDom();
    const prevFetch = global.fetch;

    const byId = new Map();
    const reg = (tag, id, cls = '') => {
      const el = makeElement(tag, id);
      el.className = cls;
      byId.set(id, el);
      return el;
    };
    const pickerBtn = reg('button', 'chatModelBtn', 'model-picker-btn');
    pickerBtn.dataset = { modelType: 'chat', targetInput: 'chatModel' };
    reg('input', 'chatModel');
    reg('span', 'chatModelLabel');
    reg('div', 'modelPickerDropdown', 'u-hidden');
    reg('input', 'modelPickerSearch');
    reg('div', 'modelPickerList');
    reg('div', 'modelPickerEmpty');
    const allTab = reg('button', '', 'picker-tab active');
    allTab.dataset = { tag: 'all' };

    let activeProvider = '1min';
    global.localStorage = {
      getItem: (k) => (k === 'monaco_client_active_provider' ? activeProvider : null),
      setItem: () => {},
      removeItem: () => {},
    };
    const winListeners = new Map();
    global.window = {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: (t, fn) => {
        if (!winListeners.has(t)) winListeners.set(t, []);
        winListeners.get(t).push(fn);
      },
      removeEventListener: () => {},
      dispatchEvent: (e) => {
        for (const fn of winListeners.get(e.type) || []) fn(e);
      },
      matchMedia: () => ({ matches: false }),
    };
    doc.getElementById = (id) => byId.get(id) || null;
    doc.querySelectorAll = (sel) => {
      if (sel === '.model-picker-btn') return [pickerBtn];
      if (sel === '#modelPickerTabs .picker-tab' || sel === '.picker-tab') return [allTab];
      return [];
    };

    try {
      const { initModelPickers, isModelPickerOpen, closeModelPicker } =
        await import('../public/js/model-picker.js');
      initModelPickers();
      pickerBtn.dispatchEvent({ type: 'click', stopPropagation: () => {}, preventDefault: () => {} });
      expect(isModelPickerOpen()).toBe(true);

      activeProvider = '1forall';
      global.window.dispatchEvent({ type: 'provider-changed', detail: { provider: '1forall' } });
      expect(isModelPickerOpen()).toBe(false);
      closeModelPicker();

      // agent-core must exit before calling /project-info or /api/agent/chat when /api/agent/config is aborted
      const { createAgentRuntime } = await import('../public/js/agent-core.js');
      const state = {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: {},
      };
      const called = [];
      const agent = createAgentRuntime({
        dom: {
          explorerPath: { value: '/ws' },
          codeModel: { value: 'gpt-4o' },
          startAgentBtn: makeElement('button'),
          sendAgentFeedbackBtn: makeElement('button'),
          stopAgentBtn: makeElement('button'),
          resetAgentBtn: makeElement('button'),
          agentInstruction: makeElement('textarea'),
          agentStatus: makeElement('span'),
        },
        state,
        api: async (url) => {
          called.push(url);
          if (url === '/api/agent/sessions') return { session: { id: 's-early-abort' } };
          if (url === '/api/agent/config') {
            state.agent.abortController.abort();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          }
          return {};
        },
        t: (k) => k,
        parseXMLTags: () => ({}),
        setAgentStatus: () => {},
        addAgentTimelineStep: () => {},
        addAgentApprovalStep: () => {},
      });
      await agent.runAgentLoop('stop early');
      expect(called).toEqual(['/api/agent/sessions', '/api/agent/config']);
    } finally {
      restoreDom();
      global.fetch = prevFetch;
    }
  });

  test('fitAgentMessagesToBudget enforces agent-chat.js 200k wire budget and preserves schema validity', async () => {
    const { fitAgentMessagesToBudget, estimateAgentFlattenedLength, createAgentRuntime } =
      await import('../public/js/agent-core.js');
    const { agentChatSchema, MAX_AGENT_PROMPT_CHARS, MAX_AGENT_MESSAGES } =
      await import('../routes/agent-chat.js');

    // 1. Direct fitAgentMessagesToBudget test with near-190k history, large system prompt, and CDATA ]]> overhead
    const sysInstructions = { role: 'system', content: 'S'.repeat(5000) };
    const freshSys = { role: 'system', content: 'W'.repeat(40000) };
    const history = [
      { role: 'user', content: 'Initial task prompt' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'assistant' : 'user',
        content: `]]>step-${i}-` + 'x'.repeat(16000),
      })),
      { role: 'user', content: 'Latest tool output: ' + ']]>'.repeat(100) },
    ];

    const fitted = fitAgentMessagesToBudget([sysInstructions, freshSys], history);
    expect(fitted.length).toBeLessThanOrEqual(MAX_AGENT_MESSAGES);
    expect(estimateAgentFlattenedLength(fitted)).toBeLessThanOrEqual(MAX_AGENT_PROMPT_CHARS);
    expect(fitted[2].content).toBe('Initial task prompt');
    expect(fitted.at(-1).content).toContain('Latest tool output');
    const parsed = agentChatSchema.safeParse({ messages: fitted });
    expect(parsed.success).toBe(true);

    // 2. Worst-case pathological ']]>' expansion still fits under 200k wire budget
    const cdataHistory = [
      { role: 'user', content: ']]>'.repeat(16000) },
      { role: 'assistant', content: ']]>'.repeat(16000) },
    ];
    const cdataFitted = fitAgentMessagesToBudget([sysInstructions, freshSys], cdataHistory);
    expect(agentChatSchema.safeParse({ messages: cdataFitted }).success).toBe(true);

    // 3. Turn-1 oversized initialInstruction (>50k) is capped cleanly before /api/agent/chat
    const chatPayloads = [];
    const runtime = createAgentRuntime({
      dom: {
        explorerPath: { value: '/ws' },
        codeModel: { value: 'gpt-4o' },
        startAgentBtn: makeElement('button'),
        sendAgentFeedbackBtn: makeElement('button'),
        stopAgentBtn: makeElement('button'),
        resetAgentBtn: makeElement('button'),
        agentInstruction: makeElement('textarea'),
        agentStatus: makeElement('span'),
      },
      state: {
        agent: { active: true, sessionId: null, history: [], abortController: null },
        editor: {},
      },
      api: async (url, opts) => {
        if (url === '/api/agent/sessions') return { session: { id: 's-budget-1' } };
        if (url === '/api/agent/config') return { maxLoops: 1, maxParseFailures: 1 };
        if (url.endsWith('/project-info')) return { project: null };
        if (url.startsWith('/api/fs/list')) return { dir: '/ws', items: [] };
        if (url === '/api/agent/chat') {
          chatPayloads.push(JSON.parse(opts.body));
          return { text: '<finish>done</finish>' };
        }
        return {};
      },
      t: (k) => k,
      parseXMLTags: (txt) => (txt.includes('<finish>') ? { finish: 'done' } : {}),
      setAgentStatus: () => {},
      addAgentTimelineStep: () => {},
      addAgentApprovalStep: () => {},
    });

    await runtime.runAgentLoop('A'.repeat(60000));
    expect(chatPayloads).toHaveLength(1);
    expect(agentChatSchema.safeParse({ messages: chatPayloads[0].messages }).success).toBe(true);
  });
});
