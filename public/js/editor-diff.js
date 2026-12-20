import { toast } from './toast.js';
import { detectLanguageFromPath } from './language-detect.js';

const DIFF_MODEL_SCHEME = 'diff-preview';
const DIFF_LAYOUT_RETRY_COUNT = 8;
const DIFF_LAYOUT_RETRY_DELAY_MS = 50;

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function getSafeModelUris(filePath) {
  const baseName =
    filePath
      .split(/[\\/]/)
      .pop()
      ?.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'file';
  const dotIdx = baseName.lastIndexOf('.');
  const extSuffix = dotIdx > 0 && dotIdx < baseName.length - 1 ? baseName.slice(dotIdx) : '';
  const uniqueId = `${baseName}-${hashString(filePath)}`;
  const safePath = `/${uniqueId}`;

  return {
    originalUri: monaco.Uri.from({ scheme: DIFF_MODEL_SCHEME, path: `${safePath}/original${extSuffix}` }),
    modifiedUri: monaco.Uri.from({ scheme: DIFF_MODEL_SCHEME, path: `${safePath}/modified${extSuffix}` }),
  };
}

function setModalVisible(modal, visible) {
  modal.classList.toggle('u-hidden', !visible);
  modal.classList.toggle('is-hidden', !visible);
}

function isMonacoAvailable() {
  return typeof monaco !== 'undefined' && Boolean(monaco?.editor);
}

function disposeModel(model) {
  if (!model) return;
  try {
    model.dispose();
  } catch {
    // Ignore disposal races when the model was already released elsewhere.
  }
}

async function waitForDiffLayout(container, diffEditor) {
  for (let attempt = 0; attempt < DIFF_LAYOUT_RETRY_COUNT; attempt++) {
    await nextFrame();
    const rect = container.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      diffEditor.layout();
      return true;
    }
    if (attempt < DIFF_LAYOUT_RETRY_COUNT - 1) {
      await wait(DIFF_LAYOUT_RETRY_DELAY_MS);
    }
  }

  diffEditor.layout();
  return false;
}

export function createDiffDialog({ t, getThemeName }) {
  let diffEditor = null;
  let resizeObserver = null;
  let activeModels = { original: null, modified: null };
  let dialogQueue = Promise.resolve();

  function disconnectResizeObserver() {
    resizeObserver?.disconnect();
    resizeObserver = null;
  }

  function disposeActiveModels() {
    disposeModel(activeModels.original);
    disposeModel(activeModels.modified);
    activeModels = { original: null, modified: null };
  }

  function syncTheme() {
    // Android mode omits Monaco entirely; referencing `monaco` unguarded
    // threw a ReferenceError from the global theme toggle.
    if (!isMonacoAvailable()) return;
    const theme = getThemeName();
    monaco.editor.setTheme(theme);
    diffEditor?.layout();
  }

  function showDiffDialog(filePath, oldContent, newContent, options = {}) {
    const run = dialogQueue.then(() => showDiffDialogInternal(filePath, oldContent, newContent, options));
    dialogQueue = run.catch(() => {});
    return run;
  }

  async function showDiffDialogInternal(filePath, oldContent, newContent, options = {}) {
    const { signal } = options || {};
    if (signal?.aborted) return false;
    let modal = null;
    let container = null;
    let pathLabel;
    let inlineToggle = null;
    let applyButton = null;
    let cancelButton = null;
    let previousActiveElement = null;
    let focusTimerId = null;
    let fallbackLayoutTimer = null;
    let onKeyDown = null;
    let onBackdropClick = null;
    let onAbort = null;

    const cleanupSession = () => {
      if (signal && onAbort) {
        signal.removeEventListener?.('abort', onAbort);
        onAbort = null;
      }
      if (focusTimerId !== null) {
        clearTimeout(focusTimerId);
        focusTimerId = null;
      }
      if (fallbackLayoutTimer !== null) {
        clearTimeout(fallbackLayoutTimer);
        fallbackLayoutTimer = null;
      }

      disconnectResizeObserver();

      if (diffEditor) {
        diffEditor.setModel(null);
      }

      disposeActiveModels();

      if (modal) {
        setModalVisible(modal, false);
      }

      if (inlineToggle) {
        inlineToggle.onchange = null;
      }
      if (applyButton) {
        applyButton.onclick = null;
      }
      if (cancelButton) {
        cancelButton.onclick = null;
      }
      if (modal && onBackdropClick) {
        modal.removeEventListener('click', onBackdropClick);
      }
      if (onKeyDown) {
        document.removeEventListener('keydown', onKeyDown);
      }

      if (container) {
        container.style.minHeight = '';
      }

      if (
        previousActiveElement &&
        previousActiveElement.isConnected !== false &&
        typeof previousActiveElement.focus === 'function'
      ) {
        previousActiveElement.focus();
      }
    };

    if (!isMonacoAvailable()) return false;

    try {
      modal = document.getElementById('diffModal');
      container = document.getElementById('diffEditorContainer');
      pathLabel = document.getElementById('diffFilePath');
      inlineToggle = document.getElementById('diffInlineToggle');
      applyButton = document.getElementById('diffApply');
      cancelButton = document.getElementById('diffCancel');

      if (!modal || !container || !pathLabel || !applyButton || !cancelButton) {
        return false;
      }

      const theme = getThemeName();
      monaco.editor.setTheme(theme);

      pathLabel.textContent = t('diff_file_label', { path: filePath });
      setModalVisible(modal, true);
      previousActiveElement = document.activeElement;
      focusTimerId = setTimeout(() => {
        focusTimerId = null;
        if (cancelButton && typeof cancelButton.focus === 'function') {
          cancelButton.focus();
        }
      }, 0);

      let isInline = false;
      try {
        isInline = localStorage.getItem('diffRenderInline') === 'true';
      } catch {
        // Ignore storage access errors
      }
      if (inlineToggle) {
        inlineToggle.checked = isInline;
      }

      if (!diffEditor) {
        diffEditor = monaco.editor.createDiffEditor(container, {
          theme,
          readOnly: true,
          renderSideBySide: !isInline,
          scrollBeyondLastLine: false,
          automaticLayout: false,
          minimap: { enabled: false },
        });
      } else {
        diffEditor.updateOptions({
          readOnly: true,
          renderSideBySide: !isInline,
        });
      }

      disposeActiveModels();
      const { originalUri, modifiedUri } = getSafeModelUris(filePath);
      // Monaco does not infer the language from the URI; without this the diff
      // view of a .js/.json/... file renders as plaintext.
      const languageId = detectLanguageFromPath(filePath, monaco.languages?.getLanguages?.() || []);
      const originalModel = monaco.editor.createModel(oldContent ?? '', languageId, originalUri);
      activeModels = { original: originalModel, modified: null };
      const modifiedModel = monaco.editor.createModel(newContent ?? '', languageId, modifiedUri);
      activeModels = { original: originalModel, modified: modifiedModel };
      diffEditor.setModel({ original: originalModel, modified: modifiedModel });

      if (!container.getBoundingClientRect().width || !container.getBoundingClientRect().height) {
        container.style.minHeight = '420px';
      } else {
        container.style.minHeight = '';
      }

      disconnectResizeObserver();
      resizeObserver = new ResizeObserver(() => {
        if (modal && !modal.classList.contains('u-hidden')) {
          diffEditor?.layout();
        }
      });
      resizeObserver.observe(container);

      if (signal) {
        onAbort = () => settleRef.current?.(false);
        if (signal.aborted) {
          cleanupSession();
          return false;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      const settleRef = { current: null };
      let settled = false;
      let resolveDialog = null;
      const settle = (accepted) => {
        if (settled) return;
        settled = true;
        cleanupSession();
        if (resolveDialog) resolveDialog(accepted);
      };
      settleRef.current = settle;

      onKeyDown = (event) => {
        if (event.key === 'Escape' && modal && !modal.classList.contains('u-hidden')) {
          event.preventDefault?.();
          event.stopPropagation?.();
          settle(false);
          return;
        }
        if (event.key === 'Tab' && modal && !modal.classList.contains('u-hidden')) {
          const focusable = modal.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if (focusable.length > 0) {
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first.focus();
            }
          }
        }
      };

      onBackdropClick = (event) => {
        if (event.target === modal) {
          settle(false);
        }
      };

      if (inlineToggle) {
        inlineToggle.onchange = (event) => {
          const inline = event.target.checked;
          try {
            localStorage.setItem('diffRenderInline', String(inline));
          } catch {
            // Ignore storage quota/access errors
          }
          if (diffEditor) {
            diffEditor.updateOptions({ renderSideBySide: !inline });
            diffEditor.layout();
          }
        };
      }

      applyButton.onclick = () => settle(true);
      cancelButton.onclick = () => settle(false);
      document.addEventListener('keydown', onKeyDown);
      modal.addEventListener('click', onBackdropClick);

      await waitForDiffLayout(container, diffEditor);
      if (settled || signal?.aborted) {
        settle(false);
        return false;
      }

      fallbackLayoutTimer = window.setTimeout(() => {
        if (modal && !modal.classList.contains('u-hidden')) {
          diffEditor?.layout();
        }
      }, 200);

      return await new Promise((resolve) => {
        resolveDialog = resolve;
        if (settled) {
          resolve(false);
        }
      });
    } catch (error) {
      cleanupSession();
      console.error('showDiffDialog error:', error);
      toast.error(`${t('diff_error')}${error.message}`);
      modal?.classList.add('u-hidden');
      modal?.classList.add('is-hidden');
      return false;
    }
  }

  return { showDiffDialog, syncTheme };
}
