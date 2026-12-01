/**
 * Regression tests for re-opening a file that is already open in the editor.
 *
 * Root cause covered here: openFile() only short-circuited to the existing tab
 * when that tab was dirty. For a clean open tab it re-fetched the file and
 * called model.setValue(), which silently reset the undo stack and the cursor
 * position of the tab the user had just clicked.
 */
import { jest } from '@jest/globals';

jest.unstable_mockModule('../public/js/api.js', () => ({
  api: jest.fn(),
  assetUrl: (value) => value,
}));

jest.unstable_mockModule('../public/js/toast.js', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
    confirm: jest.fn(async () => true),
  },
}));

function createFakeElement() {
  const classes = new Set();
  const element = {
    className: '',
    textContent: '',
    title: '',
    value: '',
    disabled: false,
    type: '',
    dataset: {},
    children: [],
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    appendChild(child) {
      element.children.push(child);
      return child;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    focus() {},
  };
  return element;
}

let apiMock;
let toastMock;
let createEditorTabManager;
let monacoModel;
const previousDocument = global.document;
const previousMonaco = global.monaco;

beforeAll(async () => {
  global.document = {
    createElement: () => createFakeElement(),
    querySelectorAll: () => [],
  };
  monacoModel = {
    uri: { toString: () => 'file:///repo/a.js' },
    getAlternativeVersionId: () => 1,
    dispose: jest.fn(),
  };
  global.monaco = {
    Uri: { file: (value) => ({ path: value, toString: () => `file://${value}` }) },
    editor: { getModel: () => monacoModel },
  };

  ({ createEditorTabManager } = await import('../public/js/editor-tabs.js'));
  ({ api: apiMock } = await import('../public/js/api.js'));
  ({ toast: toastMock } = await import('../public/js/toast.js'));
});

afterAll(() => {
  if (previousDocument === undefined) delete global.document;
  else global.document = previousDocument;
  if (previousMonaco === undefined) delete global.monaco;
  else global.monaco = previousMonaco;
});

function createManager(overrides = {}) {
  const editorState = {
    activeFilePath: '/repo/b.js',
    openTabs: ['/repo/a.js', '/repo/b.js'],
    readOnlyFiles: {},
    originalVersions: {},
    ...overrides.editorState,
  };
  const instance = {
    setModel: jest.fn(),
    updateOptions: jest.fn(),
    getValue: () => '',
    ...overrides.instance,
  };
  const editorManager = {
    instance,
    isDirty: () => false,
    markClean: jest.fn(),
    getOrCreateModel: jest.fn(() => monacoModel),
    disposeUnusedModels: jest.fn(),
    ...overrides.editorManager,
  };
  const dom = {
    currentFileName: createFakeElement(),
    saveFileBtn: createFakeElement(),
    editorTabsBar: createFakeElement(),
  };
  const manager = createEditorTabManager(editorState, editorManager, dom, {});
  return { manager, editorState, instance, editorManager, dom };
}

describe('openFile on an already open tab', () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  test('switches to the existing model without re-reading the file', async () => {
    const { manager, editorState, instance, editorManager } = createManager();

    await manager.openFile('/repo/a.js');

    expect(apiMock).not.toHaveBeenCalled();
    expect(editorManager.getOrCreateModel).not.toHaveBeenCalled();
    expect(instance.setModel).toHaveBeenCalledWith(monacoModel);
    expect(editorState.activeFilePath).toBe('/repo/a.js');
    expect(editorManager.markClean).not.toHaveBeenCalled();
  });

  test('keeps a dirty open tab untouched as well', async () => {
    const { manager, editorState, instance } = createManager({
      editorManager: { isDirty: () => true },
    });

    await manager.openFile('/repo/a.js');

    expect(apiMock).not.toHaveBeenCalled();
    expect(instance.setModel).toHaveBeenCalledWith(monacoModel);
    expect(editorState.activeFilePath).toBe('/repo/a.js');
  });

  test('still reads a file that is not open yet', async () => {
    apiMock.mockResolvedValue({ path: '/repo/c.js', content: 'const c = 1;\n', writable: true });
    const { manager, editorState } = createManager();

    await manager.openFile('/repo/c.js');

    expect(apiMock).toHaveBeenCalledWith('/api/fs/read?path=%2Frepo%2Fc.js');
    expect(editorState.openTabs).toContain('/repo/c.js');
    expect(editorState.activeFilePath).toBe('/repo/c.js');
  });

  test('openFile suppresses error toast for a stale superseded read failure', async () => {
    toastMock.error.mockClear();
    let rejectFirstRead;
    apiMock
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirstRead = reject;
          }),
      )
      .mockResolvedValueOnce({ content: 'second file', writable: true });

    const { manager, editorState } = createManager();

    const firstPromise = manager.openFile('/repo/slow-fail.js');
    const secondPromise = manager.openFile('/repo/fast-ok.js');
    await secondPromise;

    rejectFirstRead(new Error('network timeout on stale request'));
    await firstPromise;

    expect(editorState.activeFilePath).toBe('/repo/fast-ok.js');
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  test('handlePathDeleted removes all affected tabs together without opening another deleted sibling tab', () => {
    apiMock.mockClear();
    toastMock.error.mockClear();
    monacoModel.dispose.mockClear();

    const { manager, editorState, instance } = createManager({
      editorState: {
        activeFilePath: '/repo/dir/a.js',
        openTabs: ['/repo/dir/a.js', '/repo/dir/nested/b.js', '/repo/keep.js'],
        readOnlyFiles: { '/repo/dir/a.js': false, '/repo/dir/nested/b.js': true },
        originalVersions: { '/repo/dir/a.js': 1, '/repo/dir/nested/b.js': 2 },
      },
    });

    manager.handlePathDeleted('/repo/dir');

    expect(editorState.openTabs).toEqual(['/repo/keep.js']);
    expect(editorState.readOnlyFiles).toEqual({});
    expect(editorState.originalVersions).toEqual({});
    // Must switch directly to the surviving tab (/repo/keep.js), never trying to load /repo/dir/nested/b.js
    expect(apiMock).not.toHaveBeenCalledWith(expect.stringContaining('%2Frepo%2Fdir%2F'));
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(instance.setModel).toHaveBeenCalled();
    expect(editorState.activeFilePath).toBe('/repo/keep.js');
  });

  test('closeTab switches or detaches active editor model before disposing closed model', async () => {
    const callOrder = [];
    const modelA = {
      uri: { toString: () => 'file:///repo/a.js' },
      getAlternativeVersionId: () => 1,
      dispose: jest.fn(() => callOrder.push('dispose:a')),
    };
    const modelB = {
      uri: { toString: () => 'file:///repo/b.js' },
      getAlternativeVersionId: () => 1,
      dispose: jest.fn(() => callOrder.push('dispose:b')),
    };
    const blankModel = {
      uri: { toString: () => 'inmemory:///__blank__' },
      setValue: jest.fn(),
      dispose: jest.fn(),
    };
    let currentModel = modelB;

    const prevGetModel = global.monaco.editor.getModel;
    const prevCreateModel = global.monaco.editor.createModel;
    const prevUriFrom = global.monaco.Uri.from;
    global.monaco.Uri.from = ({ scheme, path: p }) => ({ path: p, toString: () => `${scheme}://${p}` });
    global.monaco.editor.getModel = (uri) => {
      if (uri?.toString?.() === 'file:///repo/a.js') return modelA;
      if (uri?.toString?.() === 'file:///repo/b.js') return modelB;
      if (uri?.toString?.() === 'inmemory:///__blank__') return blankModel;
      return null;
    };
    global.monaco.editor.createModel = jest.fn(() => blankModel);

    try {
      const { manager, editorState } = createManager({
        instance: {
          getModel: () => currentModel,
          setModel: jest.fn((m) => {
            currentModel = m;
            if (m === modelA) callOrder.push('setModel:a');
            else if (m === blankModel) callOrder.push('setModel:blank');
            else callOrder.push('setModel:other');
          }),
        },
      });

      await manager.closeTab('/repo/b.js');
      expect(callOrder).toEqual(['setModel:a', 'dispose:b']);
      expect(editorState.activeFilePath).toBe('/repo/a.js');

      callOrder.length = 0;
      await manager.closeTab('/repo/a.js');
      expect(callOrder).toEqual(['setModel:blank', 'dispose:a']);
      expect(editorState.activeFilePath).toBeNull();
    } finally {
      global.monaco.editor.getModel = prevGetModel;
      global.monaco.editor.createModel = prevCreateModel;
      if (prevUriFrom === undefined) delete global.monaco.Uri.from;
      else global.monaco.Uri.from = prevUriFrom;
    }
  });
});
