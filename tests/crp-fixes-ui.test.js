/**
 * Lightweight DOM-stubbed regression tests for CRP-19 and CRP-20.
 */

import { jest } from '@jest/globals';

function makeStubElement(tag = 'div') {
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    children: [],
    style: {},
    textContent: '',
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains: () => false,
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

const prevDocument = globalThis.document;
const prevWindow = globalThis.window;
globalThis.document = {
  body: makeStubElement('body'),
  head: makeStubElement('head'),
  activeElement: null,
  createElement: (tag) => makeStubElement(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
};

const { createEditorTabManager } = await import('../public/js/editor-tabs.js');
const { saveMediaSmart } = await import('../public/js/android-bridge.js');
const { toast } = await import('../public/js/toast.js');

describe('CRP UI remediation regression tests', () => {
  afterAll(() => {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('CRP-19: confirmRenameOverwrite detects directory rename collision with dirty destination tab', async () => {
    const editorState = {
      openTabs: ['/dirA/file.js', '/dirB/file.js'],
      activeFilePath: '/dirA/file.js',
      readOnlyFiles: {},
    };
    const editorManager = { isDirty: (p) => p === '/dirB/file.js' };
    const manager = createEditorTabManager(editorState, editorManager, {}, {});
    const confirmSpy = jest.spyOn(toast, 'confirm').mockResolvedValue(false);
    await expect(manager.confirmRenameOverwrite('/dirA', '/dirB')).resolves.toBe(false);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });

  test('CRP-20: android-bridge rejects oversized blobs before Base64 conversion', async () => {
    const prevBridge = globalThis.window.OneMinAndroid;
    const prevFetch = globalThis.fetch;
    globalThis.window.OneMinAndroid = {
      saveMediaBase64: jest.fn(() => JSON.stringify({ ok: true })),
    };
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      headers: { get: () => 'image/png' },
      blob: async () => ({ size: 51 * 1024 * 1024, type: 'image/png' }),
    }));
    const errSpy = jest.spyOn(toast, 'error').mockImplementation(() => {});
    try {
      const ok = await saveMediaSmart('http://127.0.0.1:38517/api/media/large.png', 'large.png');
      expect(ok).toBe(false);
      expect(globalThis.window.OneMinAndroid.saveMediaBase64).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.window.OneMinAndroid = prevBridge;
      globalThis.fetch = prevFetch;
    }
  });
});
