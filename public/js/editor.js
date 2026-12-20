/**
 * Monaco Editor management module
 */

import { api } from './api.js';
import { isDarkTheme } from './theme.js';
import { getActiveProvider } from './settings.js';
import { detectLanguageFromPath } from './language-detect.js';
import { readIntInRange } from './utils.js';

const MAX_OPEN_MODELS = 20;
const AUTOCOMPLETE_CONTEXT_BEFORE_LINES = 80;
const AUTOCOMPLETE_CONTEXT_AFTER_LINES = 40;
const AUTOCOMPLETE_MIN_PREFIX_LENGTH = 3;
const AUTOCOMPLETE_DEBOUNCE_MS = 180;
const MAX_AUTOCOMPLETE_CONTEXT_CHARS = 100_000;

function getAutocompleteContext(model, position) {
  const lineCount = model.getLineCount();
  const startLine = Math.max(1, position.lineNumber - AUTOCOMPLETE_CONTEXT_BEFORE_LINES);
  const endLine = Math.min(lineCount, position.lineNumber + AUTOCOMPLETE_CONTEXT_AFTER_LINES);
  const context = model.getValueInRange({
    startLineNumber: startLine,
    startColumn: 1,
    endLineNumber: endLine,
    endColumn: model.getLineMaxColumn(endLine),
  });

  const relLine = position.lineNumber - startLine + 1;
  if (context.length <= MAX_AUTOCOMPLETE_CONTEXT_CHARS) {
    return {
      code: context,
      line: relLine,
      column: position.column,
    };
  }

  const lines = context.split('\n');
  let cursorOffset = 0;
  for (let i = 0; i < relLine - 1 && i < lines.length; i++) {
    cursorOffset += lines[i].length + 1;
  }
  cursorOffset += Math.max(0, position.column - 1);
  const beforeBudget = Math.floor(MAX_AUTOCOMPLETE_CONTEXT_CHARS * 0.7);
  const start = Math.max(
    0,
    Math.min(context.length - MAX_AUTOCOMPLETE_CONTEXT_CHARS, cursorOffset - beforeBudget),
  );
  const sliced = context.slice(start, start + MAX_AUTOCOMPLETE_CONTEXT_CHARS);
  const beforeCursorLines = sliced.slice(0, cursorOffset - start).split('\n');
  return {
    code: sliced,
    line: beforeCursorLines.length,
    column: beforeCursorLines[beforeCursorLines.length - 1].length + 1,
  };
}

export function createEditorState() {
  return {
    activeFilePath: null,
    openTabs: [],
    isInlineChatOpen: false,
    inlineChatDom: null,
    originalVersions: {},
    readOnlyFiles: {},
  };
}

export function createEditorManager(state) {
  let _instance = null;
  let _resizeObserver = null;
  let _providerDisposables = [];
  let _lastAutocompleteKey = '';
  let _lastAutocompleteAt = 0;
  let _themesRegistered = false;

  function ensureStudioThemes() {
    if (_themesRegistered || typeof monaco?.editor?.defineTheme !== 'function') return;
    _themesRegistered = true;
    monaco.editor.defineTheme('studio-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [],
      colors: {
        'editor.background': '#0a0e16',
        'editorGutter.background': '#0a0e16',
        'editorLineNumber.foreground': '#475569',
        'editorLineNumber.activeForeground': '#94a3b8',
        'editor.lineHighlightBackground': '#ffffff08',
        'editor.selectionBackground': '#4f8cff38',
        'editorWidget.background': '#111723',
        'editorWidget.border': '#ffffff1a',
        'minimap.background': '#090d14',
      },
    });
    monaco.editor.defineTheme('studio-light', {
      base: 'vs',
      inherit: true,
      rules: [],
      colors: {
        'editor.background': '#fbfcfe',
        'editorGutter.background': '#fbfcfe',
        'editorLineNumber.foreground': '#94a3b8',
        'editorLineNumber.activeForeground': '#334155',
        'editor.lineHighlightBackground': '#0f172a08',
        'editor.selectionBackground': '#2563eb26',
        'editorWidget.background': '#ffffff',
        'editorWidget.border': '#0f172a1a',
        'minimap.background': '#f4f7fb',
      },
    });
  }

  function getTheme() {
    // UI-9: Respect OS high-contrast preference
    if (window.matchMedia?.('(prefers-contrast: more)')?.matches) {
      return isDarkTheme() ? 'hc-black' : 'hc-light';
    }
    ensureStudioThemes();
    if (typeof monaco?.editor?.defineTheme === 'function') {
      return isDarkTheme() ? 'studio-dark' : 'studio-light';
    }
    return isDarkTheme() ? 'vs-dark' : 'vs';
  }

  function init() {
    const theme = getTheme();

    _instance = monaco.editor.create(document.getElementById('editor'), {
      value: `/* \u2b05 \u5de6\u306e\u30c4\u30ea\u30fc\u304b\u3089\u30d5\u30a1\u30a4\u30eb\u3092\u9078\u629e\u3059\u308b\u304b\u3001\u30d1\u30b9\u3092\u5165\u529b\u3057\u3066\u8aad\u307f\u8fbc\u3093\u3067\u304f\u3060\u3055\u3044 */\n`,
      language: 'plaintext',
      theme,
      automaticLayout: false,
      minimap: { enabled: true },
      fontSize: 14,
      wordWrap: 'on',
      inlineSuggest: { enabled: true },
    });

    const container = document.getElementById('editor');
    if (container) {
      _resizeObserver = new ResizeObserver(() => {
        if (_instance) _instance.layout();
      });
      _resizeObserver.observe(container);
    }

    _instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      document.dispatchEvent(new CustomEvent('editor-save'));
    });

    _instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, () => {
      document.dispatchEvent(new CustomEvent('editor-toggle-inline-chat'));
    });

    registerProviders();
  }

  function dispose() {
    if (_resizeObserver) {
      _resizeObserver.disconnect();
      _resizeObserver = null;
    }
    for (const d of _providerDisposables) {
      d?.dispose?.();
    }
    _providerDisposables = [];
    if (_instance) {
      _instance.dispose();
      _instance = null;
    }
  }

  function registerProviders() {
    for (const d of _providerDisposables) {
      d?.dispose?.();
    }
    _providerDisposables = [];
    const languages = ['javascript', 'typescript', 'python', 'html', 'css', 'json', 'markdown', 'plaintext'];
    for (const lang of languages) {
      const disposable = monaco.languages.registerInlineCompletionsProvider(lang, {
        // Defer to Monaco's built-in debouncing. Only our Copilot-like
        // provider needs explicit yielding behaviour so the editor still
        // shows other registered providers (e.g. word-based completions)
        // immediately when this provider is slow to respond.
        yieldsToGroupIds: ['monaco-word-based'],
        provideInlineCompletions: async (model, position, context, token) => {
          // Check cancellation before kicking off the network call so we
          // don't waste an API request for keystrokes that have already
          // been superseded.
          if (token.isCancellationRequested) return;

          try {
            const autocompleteContext = getAutocompleteContext(model, position);
            const linePrefix = model
              .getLineContent(position.lineNumber)
              .slice(0, Math.max(0, position.column - 1));
            const currentTokenPrefix = linePrefix.match(/[A-Za-z0-9_.$-]+$/)?.[0] || '';
            if (currentTokenPrefix.length < AUTOCOMPLETE_MIN_PREFIX_LENGTH) return;

            const requestKey = [
              state.activeFilePath || 'untitled',
              model.getLanguageId(),
              autocompleteContext.line,
              autocompleteContext.column,
              currentTokenPrefix,
            ].join('|');
            const now = Date.now();
            if (requestKey === _lastAutocompleteKey && now - _lastAutocompleteAt < AUTOCOMPLETE_DEBOUNCE_MS) {
              return;
            }
            _lastAutocompleteKey = requestKey;
            _lastAutocompleteAt = now;

            const activeProvider = getActiveProvider();
            const useWebSearch =
              activeProvider === '1min' && (document.getElementById('codeWebSearch')?.checked || false);
            const abortController = new AbortController();
            const cancelSub =
              typeof token.onCancellationRequested === 'function'
                ? token.onCancellationRequested(() => abortController.abort())
                : null;
            let data;
            try {
              data = await api('/api/code/autocomplete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  provider: activeProvider,
                  code: autocompleteContext.code,
                  line: autocompleteContext.line,
                  column: autocompleteContext.column,
                  fileName: state.activeFilePath ? state.activeFilePath.split(/[\\/]/).pop() : 'untitled',
                  language: model.getLanguageId(),
                  model: document.getElementById('codeModel')?.value,
                  webSearch: useWebSearch,
                  ...(useWebSearch
                    ? {
                        numOfSite: readIntInRange(document.getElementById('codeNumOfSite'), 1, 10),
                        maxWord: readIntInRange(document.getElementById('codeMaxWord'), 100, 10000),
                      }
                    : {}),
                }),
                signal: abortController.signal,
                manageStatus: false,
              });
            } finally {
              cancelSub?.dispose?.();
            }
            if (!data?.suggestion || token.isCancellationRequested) return;

            return {
              items: [
                {
                  insertText: data.suggestion,
                  range: new monaco.Range(
                    position.lineNumber,
                    position.column,
                    position.lineNumber,
                    position.column,
                  ),
                },
              ],
            };
          } catch (e) {
            if (e.name !== 'AbortError') console.error('Autocomplete error:', e);
          }
        },
        freeInlineCompletions: () => {},
      });
      if (disposable) {
        _providerDisposables.push(disposable);
      }
    }
  }

  function getRegisteredLanguages() {
    try {
      return typeof monaco !== 'undefined' && typeof monaco?.languages?.getLanguages === 'function'
        ? monaco.languages.getLanguages()
        : [];
    } catch {
      return [];
    }
  }

  function getOrCreateModel(filePath, content, language) {
    const fileUri = monaco.Uri.file(filePath);
    let model = monaco.editor.getModel(fileUri);
    if (model) {
      // Never overwrite unsaved edits with disk content: agent-write reloads
      // and rename transfers both funnel through here, and setValue would
      // silently destroy the dirty buffer (and its undo stack).
      if (content !== undefined && !(isDirty(filePath) && model.getValue() !== content)) {
        model.setValue(content);
      }
    } else {
      // Without an explicit language Monaco creates the model as plaintext;
      // detect it from the path so opened files keep highlighting/features.
      const languageId = language || detectLanguageFromPath(filePath, getRegisteredLanguages());
      model = monaco.editor.createModel(content || '', languageId, fileUri);
    }
    return model;
  }

  function disposeUnusedModels() {
    if (!_instance) return;
    const allModels = monaco.editor.getModels();
    if (allModels.length > MAX_OPEN_MODELS) {
      const active = _instance.getModel();
      const openUris = new Set(state.openTabs.map((p) => monaco.Uri.file(p).toString()));
      const unused = allModels.filter(
        (m) => m !== active && m.uri.scheme === 'file' && !openUris.has(m.uri.toString()),
      );
      for (const m of unused.slice(0, allModels.length - MAX_OPEN_MODELS)) {
        m.dispose();
      }
    }
  }

  function updateTheme() {
    if (_instance) {
      monaco.editor.setTheme(getTheme());
    }
  }

  function getValue() {
    return _instance?.getValue() || '';
  }

  function getPosition() {
    return _instance?.getPosition() || { lineNumber: 1, column: 1 };
  }

  function getLanguageId() {
    return _instance?.getModel()?.getLanguageId() || 'plaintext';
  }

  function focus() {
    _instance?.focus();
  }

  function layout() {
    _instance?.layout();
  }

  /**
   * Records the edit version that is known to be on disk.
   *
   * `versionId` must be captured *before* the write is awaited: the live model
   * can keep changing while the request is in flight, and those edits were not
   * part of the written content, so they have to stay dirty.
   */
  function markClean(filePath, versionId) {
    const fileUri = monaco.Uri.file(filePath);
    const model = monaco.editor.getModel(fileUri);
    if (!model) return;
    const cleanVersion = versionId ?? model.getAlternativeVersionId();
    if (cleanVersion === undefined) return;
    state.originalVersions[filePath] = cleanVersion;
  }

  function isDirty(filePath) {
    const fileUri = monaco.Uri.file(filePath);
    const model = monaco.editor.getModel(fileUri);
    if (!model) return false;
    const currentVersion = model.getAlternativeVersionId();
    const originalVersion = state.originalVersions[filePath];
    return originalVersion !== undefined && currentVersion !== originalVersion;
  }

  function isAnyDirty() {
    return state.openTabs.some((filePath) => isDirty(filePath));
  }

  return {
    init,
    dispose,
    getTheme,
    getOrCreateModel,
    disposeUnusedModels,
    updateTheme,
    getValue,
    getPosition,
    getLanguageId,
    focus,
    layout,
    markClean,
    isDirty,
    isAnyDirty,
    get instance() {
      return _instance;
    },
  };
}
