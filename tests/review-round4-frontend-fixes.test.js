/**
 * Regression tests for the round-4 full-project review (browser modules).
 *
 * Covered root causes:
 * - a mid-stream failure replaced the already-received answer and never
 *   persisted the partial
 * - attachments were dropped from the composer after a failed send
 * - a multi-line `data:` SSE payload (one event split over several lines) was
 *   parsed line-by-line and dropped
 * - the localized "empty response" placeholder was persisted as the answer
 * - `initSessionHistory()` clobbered a freshly created conversationId
 * - `parseXMLTags` rescanned to end-of-input per unclosed `<thought` (quadratic)
 * - in-page `#anchor` links were forced to open a new tab
 * - `api()` dropped its timeout as soon as a streamed response's headers arrived
 */
import { jest } from '@jest/globals';

function makeElement(tag = 'div', id = '') {
  const attrs = new Map();
  const children = [];
  const listeners = new Map();
  let text = '';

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
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 100,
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
    get innerHTML() {
      return text;
    },
    set innerHTML(value) {
      text = String(value ?? '');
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
    },
    setAttribute: (key, value) => attrs.set(key, String(value)),
    getAttribute: (key) => (attrs.has(key) ? attrs.get(key) : null),
    removeAttribute: (key) => attrs.delete(key),
    hasAttribute: (key) => attrs.has(key),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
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
    remove: () => el.parentElement?.removeChild(el),
    querySelector: () => null,
    querySelectorAll: (selector) => {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === '[data-param-key]' && child.dataset?.paramKey) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    getBoundingClientRect: () => ({ width: 100, height: 100, top: 0, left: 0 }),
    focus: () => {},
    click: () => el.onclick?.({ target: el, preventDefault: () => {}, stopPropagation: () => {} }),
  };
  return el;
}

function installDom() {
  const prevDocument = global.document;
  const prevWindow = global.window;
  const prevLocalStorage = global.localStorage;
  const store = new Map();
  const documentMock = {
    cookie: '',
    documentElement: { lang: 'en' },
    body: makeElement('body'),
    head: makeElement('head'),
    activeElement: null,
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
    createTextNode: (value) => ({ nodeType: 3, textContent: String(value) }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  global.document = documentMock;
  global.window = {
    dispatchEvent: () => {},
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    DOMPurify: { sanitize: (html) => html },
    marked: { parse: (md) => md },
  };
  global.DOMParser = class {
    parseFromString() {
      return { documentElement: makeElement('svg'), querySelector: () => null };
    }
  };
  global.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  return {
    store,
    restore: () => {
      global.document = prevDocument;
      global.window = prevWindow;
      global.localStorage = prevLocalStorage;
    },
  };
}

function streamOf(chunks, { failWith = null } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (failWith) {
        controller.error(failWith);
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    },
  });
}

function chatDom() {
  return {
    chatLog: makeElement('div', 'chatLog'),
    chatPrompt: makeElement('textarea', 'chatPrompt'),
    sendChatBtn: makeElement('button', 'sendChat'),
    abortChatBtn: makeElement('button', 'abortChat'),
    attachmentPreviews: makeElement('div', 'attachmentPreviews'),
    chatAttachments: makeElement('div', 'chatAttachments'),
    chatModel: { value: 'gpt-4o-mini' },
    conversationId: { value: '' },
    conversationTitle: { value: 'T' },
    webSearch: { checked: false },
  };
}

async function loadChat() {
  return import('../public/js/chat.js');
}

describe('round-4 frontend regressions', () => {
  let domEnv;
  let prevFetch;

  beforeEach(() => {
    domEnv = installDom();
    prevFetch = global.fetch;
    // Node has no requestAnimationFrame: the chat helpers take their
    // synchronous fallback, so streamed text is applied deterministically.
    global.window.__saveConvState = jest.fn();
  });

  afterEach(() => {
    domEnv.restore();
    global.fetch = prevFetch;
    jest.restoreAllMocks();
  });

  const lastAiText = (dom) => {
    const aiBubble = dom.chatLog.children.at(-1);
    return aiBubble?.children?.[1]?.textContent ?? '';
  };

  test('a mid-stream failure keeps and persists the partial answer instead of replacing it', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(async () => {
      let chunk = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            chunk++;
            if (chunk === 1) {
              controller.enqueue(new TextEncoder().encode('data: {"content":"Partial "}\n\n'));
              return;
            }
            if (chunk === 2) {
              controller.enqueue(new TextEncoder().encode('data: {"content":"answer"}\n\n'));
              return;
            }
            controller.error(new Error('socket hang up'));
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });

    const dom = chatDom();
    const chat = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hello';
    await chat.sendChat(() => {});

    expect(lastAiText(dom)).toContain('Partial answer');
    expect(lastAiText(dom)).toContain('socket hang up');

    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    const messages = stored[0].messages;
    expect(messages.at(-1)).toMatchObject({ role: 'ai', content: 'Partial answer' });
  });

  test('a failed send keeps uploaded attachments so a retry does not lose them', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(
      async () => new Response(streamOf([], { failWith: new Error('boom') }), { status: 200 }),
    );

    const dom = chatDom();
    const state = createChatState();
    state.attachments.push({
      name: 'spec.pdf',
      type: 'file',
      file: { name: 'spec.pdf', type: 'application/pdf', size: 12 },
      assetKey: 'files/spec.pdf',
      previewUrl: '',
      uploading: false,
    });
    const manager = createChatManager(dom, { chat: state });
    dom.chatPrompt.value = 'use the file';
    await manager.sendChat(() => {});

    expect(state.attachments).toHaveLength(1);
    expect(state.attachments[0].assetKey).toBe('files/spec.pdf');
  });

  test('an empty stream response body disposes the raw timeout timer instead of leaking a 305s timer', async () => {
    const { createChatManager, createChatState } = await loadChat();
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
    try {
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        body: null,
        text: async () => '',
      }));

      const dom = chatDom();
      const chat = createChatManager(dom, { chat: createChatState() });
      dom.chatPrompt.value = 'hello';
      await chat.sendChat(() => {});

      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(lastAiText(dom)).toContain('Stream response body is empty');
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  test('multi-line data frames are joined and parsed as one event', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(
      async () =>
        new Response(
          streamOf([
            'event: content\ndata: {"content":\ndata: "Hello "\n\n',
            'event: final-result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":["Hello world"]}}}\n\ndata: [DONE]\n\n',
          ]),
          { status: 200 },
        ),
    );

    const dom = chatDom();
    const chat = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hi';
    await chat.sendChat(() => {});

    expect(lastAiText(dom)).toContain('Hello world');
    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    expect(stored[0].messages.at(-1).content).toBe('Hello world');
  });

  test('an empty response is displayed but never persisted as the answer', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(async () => new Response(streamOf(['data: [DONE]\n\n']), { status: 200 }));

    const dom = chatDom();
    const chat = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hi';
    await chat.sendChat(() => {});

    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    expect(stored[0].messages.some((m) => m.role === 'ai')).toBe(false);
  });

  test('initSessionHistory restores the session record, not the shared composer state', async () => {
    const { createChatManager, createChatState } = await loadChat();
    domEnv.store.set('monaco_client_active_session', 'chat-1');
    domEnv.store.set(
      'monaco_client_chat_sessions',
      JSON.stringify([
        {
          id: 'chat-1',
          title: 'Old',
          conversationId: 'conv-stored',
          provider: '1min',
          model: 'gpt-4o-mini',
          updatedAt: Date.now(),
          messages: [{ role: 'user', content: 'earlier' }],
        },
      ]),
    );

    const dom = chatDom();
    // Another tab switched conversations and left this value in the shared key.
    dom.conversationId.value = 'conv-other-tab';
    const manager = createChatManager(dom, { chat: createChatState() });
    manager.initSessionHistory();

    expect(dom.conversationId.value).toBe('conv-stored');
    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    expect(stored[0].conversationId).toBe('conv-stored');
  });

  test('setActiveSessionConversationId records the id on the active session', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(async () => new Response(streamOf(['data: [DONE]\n\n']), { status: 200 }));
    const dom = chatDom();
    const manager = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hi';
    await manager.sendChat(() => {});

    manager.setActiveSessionConversationId('conv-42');
    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    expect(stored[0].conversationId).toBe('conv-42');
  });

  test('an adopted result event is not duplicated by later content deltas', async () => {
    const { createChatManager, createChatState } = await loadChat();
    global.fetch = jest.fn(
      async () =>
        new Response(
          streamOf([
            'data: {"content":"Hello"}\n\n',
            'event: result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":["Hello world"]}}}\n\n',
            'data: {"content":" world"}\n\n',
            'event: final-result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":["Hello world"]}}}\n\ndata: [DONE]\n\n',
          ]),
          { status: 200 },
        ),
    );

    const dom = chatDom();
    const chat = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hi';
    await chat.sendChat(() => {});

    const stored = JSON.parse(domEnv.store.get('monaco_client_chat_sessions'));
    expect(stored[0].messages.at(-1).content).toBe('Hello world');
  });

  test('out-of-range web-search numbers are clamped in the chat request payload', async () => {
    const { createChatManager, createChatState } = await loadChat();
    const sent = [];
    global.fetch = jest.fn(async (_url, opts) => {
      sent.push(JSON.parse(opts.body));
      return new Response(streamOf(['data: [DONE]\n\n']), { status: 200 });
    });

    const dom = chatDom();
    dom.webSearch.checked = true;
    dom.chatNumOfSite = { value: '99' };
    dom.chatMaxWord = { value: '5' };
    const chat = createChatManager(dom, { chat: createChatState() });
    dom.chatPrompt.value = 'hi';
    await chat.sendChat(() => {});

    expect(sent[0].numOfSite).toBe(10);
    expect(sent[0].maxWord).toBe(100);
  });

  test('readIntInRange clamps, rejects non-integers, and omits empty input', async () => {
    const { readIntInRange } = await import('../public/js/utils.js');
    expect(readIntInRange({ value: '5' }, 1, 4)).toBe(4);
    expect(readIntInRange({ value: '0' }, 1, 4)).toBe(1);
    expect(readIntInRange({ value: '2.5' }, 1, 4)).toBeUndefined();
    expect(readIntInRange({ value: '' }, 1, 4)).toBeUndefined();
    expect(readIntInRange({ value: 'abc' }, 0, 100)).toBeUndefined();
    expect(readIntInRange({ value: '0' }, 0, 100)).toBe(0);
  });

  test('parseXMLTags handles a runaway unclosed <thought stream in linear time', async () => {
    const { parseXMLTags } = await import('../public/js/utils.js');
    const pathological = '<thought '.repeat(20000);
    const startedAt = Date.now();
    const parsed = parseXMLTags(pathological);
    const elapsed = Date.now() - startedAt;

    expect(parsed.thought ?? undefined).toBeUndefined();
    expect(elapsed).toBeLessThan(2000);
    expect(parseXMLTags('<call_tool name="read_file"/>').toolCall).toMatchObject({ name: 'read_file' });
  });

  test('markdown links to in-page anchors are not forced to open a new tab', async () => {
    const { renderMarkdownSafely } = await import('../public/js/utils.js');
    let hook = null;
    global.window.DOMPurify = {
      sanitize: (html) => html,
      addHook: (name, fn) => {
        if (name === 'afterSanitizeAttributes') hook = fn;
      },
    };
    const el = makeElement('div');
    renderMarkdownSafely(el, '[a](#section)');
    expect(typeof hook).toBe('function');

    const anchor = makeElement('a');
    anchor.setAttribute('href', '#section');
    hook(anchor);
    expect(anchor.getAttribute('target')).toBeNull();
    expect(anchor.getAttribute('rel')).toBeNull();

    const external = makeElement('a');
    external.setAttribute('href', 'https://example.com');
    hook(external);
    expect(external.getAttribute('target')).toBe('_blank');
    expect(external.getAttribute('rel')).toBe('noopener noreferrer');
  });

  test('closing a tab without Monaco loaded does not throw and still repaints', async () => {
    const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
    delete global.monaco;
    const editorState = {
      openTabs: ['/a.js'],
      activeFilePath: '/a.js',
      readOnlyFiles: {},
      originalVersions: {},
    };
    const editorManager = {
      instance: { updateOptions: () => {}, setModel: () => {}, getModel: () => null },
      isDirty: () => false,
    };
    const dom = {
      currentFileName: makeElement('span'),
      saveFileBtn: makeElement('button'),
      editorTabsBar: null,
    };
    const manager = createEditorTabManager(editorState, editorManager, dom, {});
    expect(() => manager.closeTabInternal('/a.js')).not.toThrow();
    expect(editorState.openTabs).toEqual([]);
    expect(editorState.activeFilePath).toBeNull();

    editorState.openTabs = ['/a.js', '/b.js'];
    editorState.activeFilePath = '/b.js';
    expect(() => manager.closeTabInternal('/a.js')).not.toThrow();
    expect(editorState.openTabs).toEqual(['/b.js']);
  });

  test('renaming onto a dirty open tab asks first and can abort the rename', async () => {
    const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
    const { toast } = await import('../public/js/toast.js');
    const editorState = { openTabs: ['/dest.js'], activeFilePath: '/dest.js', readOnlyFiles: {} };
    const editorManager = { isDirty: (p) => p === '/dest.js' };
    const manager = createEditorTabManager(editorState, editorManager, {}, {});

    const confirmSpy = jest.spyOn(toast, 'confirm').mockResolvedValue(false);
    await expect(manager.confirmRenameOverwrite('/src.js', '/dest.js')).resolves.toBe(false);
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    confirmSpy.mockResolvedValue(true);
    await expect(manager.confirmRenameOverwrite('/src.js', '/dest.js')).resolves.toBe(true);

    // A destination that is not open (or is clean) needs no confirmation.
    await expect(manager.confirmRenameOverwrite('/src.js', '/other.js')).resolves.toBe(true);
    editorManager.isDirty = () => false;
    await expect(manager.confirmRenameOverwrite('/src.js', '/dest.js')).resolves.toBe(true);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
  });

  test('the video UI blocks an unsupported sora aspect before sending a request', async () => {
    const { createImageManager } = await import('../public/js/image.js');
    const { toast } = await import('../public/js/toast.js');
    const controls = new Map([
      ['videoModel', { value: 'sora-2' }],
      ['videoAspectRatio', { value: '1:1' }],
    ]);
    global.document.getElementById = (id) => controls.get(id) || null;

    const warningSpy = jest.spyOn(toast, 'warning').mockImplementation(() => {});
    global.fetch = jest.fn();
    const dom = {
      imagePrompt: makeElement('textarea'),
      imageGallery: makeElement('div'),
      assetResult: makeElement('pre'),
      generateImage: makeElement('button'),
    };
    dom.imagePrompt.value = 'a cat';
    const manager = createImageManager(dom);
    await manager.generateVideo();

    expect(warningSpy).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('stale model parameters are not collected after a model switch', async () => {
    const { createImageManager } = await import('../public/js/image.js');
    const grid = makeElement('div');
    const control = makeElement('input');
    control.dataset.paramKey = 'quality';
    control.dataset.paramType = 'text';
    control.value = 'high';
    grid.appendChild(control);
    global.document.getElementById = (id) => (id === 'modelParamsGrid' ? grid : null);

    const manager = createImageManager({ imageModel: { value: 'new-model' } });
    grid.dataset.renderedKey = '1min|IMAGE_GENERATOR|old-model';
    expect(manager.collectModelParams()).toEqual({});

    grid.dataset.renderedKey = '1min|IMAGE_GENERATOR|new-model';
    expect(manager.collectModelParams()).toEqual({ quality: 'high' });
  });

  test('search metadata objects are not treated as an answer', async () => {
    const { findTextCandidate } = await import('../public/js/one-min-response.js');
    expect(
      findTextCandidate({ aiRecord: { output: { type: 'web_search', sources: [{ url: 'https://x' }] } } }),
    ).toBeUndefined();
    expect(findTextCandidate({ aiRecord: { output: { content: 'real answer' } } })).toBe('real answer');
  });

  test('api() keeps the request timeout armed until a streamed body settles', async () => {
    jest.useFakeTimers();
    try {
      const { api } = await import('../public/js/api.js');
      global.document.cookie = '';
      global.fetch = jest.fn(async () => new Response(streamOf(['data: x\n\n']), { status: 200 }));

      const res = await api('/api/chat/stream', { method: 'POST', raw: true, timeout: 5000 });
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      await res.text();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
