/**
 * Editor tab management module
 *
 * Handles multi-tab operations for the Monaco Editor: opening, closing,
 * switching between tabs, and saving files.
 */

import { api } from './api.js';
import { t } from './i18n.js';
import { toast } from './toast.js';

/**
 * Create the editor tab manager.
 * @param {object} editorState - Reference to state.editor
 * @param {object} editorManager - The editor manager instance
 * @param {object} dom - DOM element references
 * @param {{ setStatus?: (text: string, level?: string) => void }} [callbacks] - optional callbacks
 * @returns {{
 *   renderTabs: () => void,
 *   switchToTab: (filePath: string) => Promise<void>,
 *   closeTab: (filePath: string) => Promise<void>,
 *   closeTabInternal: (filePath: string) => void,
 *   openFile: (filePath: string) => Promise<void>,
 *   saveFile: () => Promise<void>,
 *   handlePathDeleted: (deletedPath: string) => void,
 *   handlePathRenamed: (oldPath: string, newPath: string) => void
 * }}
 */
export function createEditorTabManager(editorState, editorManager, dom, callbacks = {}) {
  const setStatus = typeof callbacks?.setStatus === 'function' ? callbacks.setStatus : null;
  let _saveStatusTimer = null;
  let _openFileSeq = 0;
  // Writes are chained per file: two Ctrl+S presses must reach the disk in the
  // order the user made them, otherwise the older content can land last and be
  // reported as saved.
  const _saveChains = new Map();

  function isReadOnly(filePath) {
    return Boolean(editorState.readOnlyFiles?.[filePath]);
  }

  function updateActiveFileUi(filePath) {
    const isFileReadOnly = isReadOnly(filePath);
    const fileName = filePath.replace(/\\/g, '/').split('/').pop();
    dom.currentFileName.removeAttribute?.('data-i18n');
    dom.currentFileName.textContent = isFileReadOnly ? `${fileName} (${t('file_read_only')})` : fileName;
    dom.currentFileName.title = isFileReadOnly ? `${filePath} (${t('file_read_only')})` : filePath;
    dom.saveFileBtn.disabled = isFileReadOnly;
    if (editorManager.instance) {
      editorManager.instance.updateOptions({ readOnly: isFileReadOnly });
    }
  }

  function renderTabs() {
    const container = dom.editorTabsBar;
    if (!container) return;
    // Preserve keyboard focus across rebuilds: remember which tab button
    // (name or close, by path) had focus and restore it on the rebuilt
    // equivalent afterwards. Without this, activating/closing a tab via
    // keyboard drops focus to <body> on every re-render.
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    let focusPath = null;
    let focusKind = 'name';
    let focusIndex = -1;
    if (activeEl && container.contains?.(activeEl)) {
      const tabEl = activeEl.closest?.('.editor-tab');
      const children = container.children ? [...container.children] : [];
      const idx = tabEl ? children.indexOf(tabEl) : -1;
      if (idx >= 0) {
        focusIndex = idx;
        focusPath = editorState.openTabs[idx] ?? null;
        focusKind = activeEl.classList?.contains?.('close-tab-btn') ? 'close' : 'name';
      }
    }
    container.textContent = '';

    editorState.openTabs.forEach((pathVal) => {
      const fileName = pathVal.replace(/\\/g, '/').split('/').pop();
      const tabEl = document.createElement('div');
      tabEl.className = `editor-tab ${pathVal === editorState.activeFilePath ? 'active' : ''}`;
      tabEl.title = pathVal;

      const nameSpan = document.createElement('button');
      nameSpan.type = 'button';
      nameSpan.className = 'editor-tab-button';
      nameSpan.textContent = fileName;
      nameSpan.onclick = () => {
        if (pathVal !== editorState.activeFilePath) {
          switchToTab(pathVal);
        }
      };
      tabEl.appendChild(nameSpan);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'close-tab-btn';
      closeBtn.setAttribute('aria-label', `${t('tab_close') || 'Close tab'}: ${fileName}`);
      closeBtn.textContent = '\u00d7';
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        closeTab(pathVal);
      };
      tabEl.appendChild(closeBtn);

      container.appendChild(tabEl);
    });

    if (focusPath !== null && editorState.openTabs.length > 0) {
      const targetIdx = editorState.openTabs.indexOf(focusPath);
      const useIdx = targetIdx >= 0 ? targetIdx : Math.min(focusIndex, editorState.openTabs.length - 1);
      const tabEl = container.children?.[useIdx];
      const btn = tabEl?.querySelector?.(focusKind === 'close' ? '.close-tab-btn' : '.editor-tab-button');
      btn?.focus?.();
    }
  }

  // Android mode and a failed AMD load both leave `monaco` undefined; every
  // access goes through these guards so a missing global cannot throw a
  // ReferenceError halfway through a tab operation.
  const isMonacoAvailable = () =>
    typeof monaco !== 'undefined' && Boolean(monaco?.Uri) && Boolean(monaco?.editor);
  const getMonacoModel = (filePath) =>
    isMonacoAvailable() ? monaco.editor.getModel(monaco.Uri.file(filePath)) : null;

  function resetEditorToBlank({ bumpSeq = true } = {}) {
    if (bumpSeq) {
      ++_openFileSeq;
    }
    editorState.activeFilePath = null;
    if (editorManager.instance) {
      editorManager.instance.updateOptions({ readOnly: false });
      if (isMonacoAvailable()) {
        const blankUri = monaco.Uri.from({ scheme: 'inmemory', path: '/__blank__' });
        const blankModel =
          monaco.editor.getModel(blankUri) || monaco.editor.createModel('', 'plaintext', blankUri);
        blankModel.setValue('');
        editorManager.instance.setModel(blankModel);
      }
    }
    dom.currentFileName.setAttribute?.('data-i18n', 'no_file_selected');
    dom.currentFileName.textContent = t('no_file_selected');
    dom.currentFileName.title = '';
    dom.saveFileBtn.disabled = true;
    document.querySelectorAll('.tree-node.file').forEach((x) => x.classList.remove('active'));
  }

  async function switchToTab(filePath) {
    try {
      const model = getMonacoModel(filePath);

      if (model) {
        ++_openFileSeq;
        if (editorManager.instance) {
          editorManager.instance.setModel(model);
          editorState.activeFilePath = filePath;
          updateActiveFileUi(filePath);

          document.querySelectorAll('.tree-node.file').forEach((x) => {
            x.classList.toggle('active', x.dataset.path === filePath);
          });
          renderTabs();
        }
      } else {
        await openFile(filePath);
      }
    } catch (e) {
      toast.error(t('tab_switch_failed', { error: e.message }));
      closeTabInternal(filePath);
    }
  }

  const _closingTabs = new Set();

  async function closeTab(filePath) {
    if (_closingTabs.has(filePath)) return;
    const tabIndex = editorState.openTabs.indexOf(filePath);
    if (tabIndex === -1) return;

    _closingTabs.add(filePath);
    try {
      if (editorManager.isDirty(filePath)) {
        const accepted = await toast.confirm(t('tab_close_confirm'), {
          confirmText: t('btn_close'),
          cancelText: t('btn_cancel'),
          type: 'warning',
        });
        if (!accepted) return;
      }

      closeTabInternal(filePath);
    } finally {
      _closingTabs.delete(filePath);
    }
  }

  function releaseClosedTabState(filePath, { preserveActiveLoad = false } = {}) {
    if (editorState.readOnlyFiles) {
      delete editorState.readOnlyFiles[filePath];
    }
    if (editorState.originalVersions) {
      delete editorState.originalVersions[filePath];
    }

    const fileUri = isMonacoAvailable() ? monaco.Uri.file(filePath) : null;
    const model = fileUri ? monaco.editor.getModel(fileUri) : null;
    if (model) {
      if (editorManager.instance?.getModel?.() === model) {
        resetEditorToBlank({ bumpSeq: !preserveActiveLoad });
      }
      model.dispose();
    }
  }

  function activateFallbackTab(preferredIndex) {
    if (editorState.openTabs.length === 0) {
      resetEditorToBlank();
      return;
    }
    const nextActivePath = editorState.openTabs[Math.min(preferredIndex, editorState.openTabs.length - 1)];
    editorState.activeFilePath = null;

    (async () => {
      try {
        await switchToTab(nextActivePath);
        if (editorState.activeFilePath === null) {
          resetEditorToBlank();
        }
      } catch {
        if (editorState.activeFilePath === null) {
          resetEditorToBlank();
        }
      }
    })().catch(() => {}); // #12: prevent unhandled rejection from resetEditorToBlank
  }

  function closeTabInternal(filePath) {
    const tabIndex = editorState.openTabs.indexOf(filePath);
    if (tabIndex === -1) return;

    const wasActive = editorState.activeFilePath === filePath;
    editorState.openTabs.splice(tabIndex, 1);

    try {
      if (wasActive) {
        activateFallbackTab(tabIndex);
      }
      releaseClosedTabState(filePath, {
        preserveActiveLoad: wasActive && editorState.openTabs.length > 0,
      });
    } finally {
      // Always repaint: a throw while releasing the model used to leave the
      // closed tab on screen but no longer closable.
      renderTabs();
    }
  }

  async function openFile(filePath, { reload = false } = {}) {
    // An open tab already holds this file's buffer. Re-reading it would call
    // model.setValue(), which resets the undo stack and the cursor position of
    // the tab the user is switching to; switch to the model instead unless an
    // explicit reload (e.g. after agent disk edit) was requested.
    const existingModel =
      typeof monaco !== 'undefined' && monaco?.Uri && monaco?.editor
        ? monaco.editor.getModel(monaco.Uri.file(filePath))
        : null;
    if (!reload && editorState.openTabs.includes(filePath) && existingModel) {
      await switchToTab(filePath);
      return;
    }
    const requestSeq = ++_openFileSeq;
    try {
      const data = await api(`/api/fs/read?path=${encodeURIComponent(filePath)}`);
      if (requestSeq !== _openFileSeq) return;
      if (editorManager.instance) {
        const contentSize = data.content ? data.content.length : 0;
        const LARGE_FILE_THRESHOLD = 2 * 1024 * 1024; // 2MB
        if (contentSize > LARGE_FILE_THRESHOLD) {
          const accepted = await toast.confirm(
            t('file_size_warning', { size: (contentSize / 1024 / 1024).toFixed(1) }),
            {
              confirmText: t('btn_open_file'),
              cancelText: t('btn_cancel'),
              type: 'warning',
            },
          );
          if (!accepted || requestSeq !== _openFileSeq) return;
        }

        const model = editorManager.getOrCreateModel(filePath, data.content);
        editorManager.instance.setModel(model);
        if (editorManager.isDirty?.(filePath) && model.getValue() !== data.content) {
          // Reload was skipped to preserve unsaved edits (see
          // getOrCreateModel): keep the buffer dirty and warn, instead of
          // marking clean over content that never reached disk.
          toast.warning(t('file_dirty_reload_skipped', { file: filePath.split(/[\\/]/).pop() || filePath }));
        } else {
          editorManager.markClean(filePath);
          editorState.readOnlyFiles[filePath] = data.writable === false;
        }

        if (!editorState.openTabs.includes(filePath)) {
          editorState.openTabs.push(filePath);
        }

        editorManager.disposeUnusedModels();

        editorState.activeFilePath = filePath;
        updateActiveFileUi(filePath);

        document.querySelectorAll('.tree-node.file').forEach((x) => {
          x.classList.toggle('active', x.dataset.path === filePath);
        });
        renderTabs();
      }
    } catch (e) {
      if (requestSeq !== _openFileSeq) return;
      toast.error(t('file_load_failed', { error: e.message }));
    }
  }

  async function saveFile() {
    if (!editorState.activeFilePath || !editorManager.instance) return;
    if (isReadOnly(editorState.activeFilePath)) {
      toast.warning(t('file_read_only_save_blocked'));
      return;
    }
    // Capture the target path and the edit version before awaiting: the user
    // can switch tabs or keep typing while the write is in flight, and marking
    // the *then active* file (or the then current version) clean would drop
    // unsaved state that was never written.
    const targetPath = editorState.activeFilePath;
    const wasOpen = Boolean(editorState.openTabs?.includes?.(targetPath));
    const content = editorManager.instance.getValue();
    const savedVersionId = editorManager.instance.getModel()?.getAlternativeVersionId();
    try {
      if (setStatus) setStatus(t('saving'), 'warn');
      const previousWrite = _saveChains.get(targetPath) ?? Promise.resolve();
      const write = previousWrite
        .catch(() => {})
        .then(() =>
          api('/api/fs/write', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: targetPath, content }),
          }),
        );
      _saveChains.set(targetPath, write);
      try {
        await write;
      } finally {
        if (_saveChains.get(targetPath) === write) _saveChains.delete(targetPath);
      }
      if (wasOpen && !editorState.openTabs?.includes?.(targetPath)) {
        if (setStatus) setStatus(t('status_ready'));
        return;
      }
      editorManager.markClean(targetPath, savedVersionId);
      if (setStatus) setStatus(t('save_complete'), 'ok');
      toast.success(t('file_saved'));
      if (_saveStatusTimer) clearTimeout(_saveStatusTimer);
      _saveStatusTimer = setTimeout(() => {
        if (document.getElementById('status')?.textContent === t('save_complete')) {
          if (setStatus) setStatus(t('status_ready'));
        }
      }, 2000);
    } catch (e) {
      if (_saveStatusTimer) clearTimeout(_saveStatusTimer);
      if (setStatus) setStatus(t('status_error'), 'err');
      toast.error(t('file_save_failed', { error: e.message }));
    }
  }

  function stripTrailingSeps(targetPath) {
    if (targetPath === '/' || targetPath === '\\') return targetPath;
    return targetPath.replace(/[\\/]+$/, '');
  }

  function normalizePathForCompare(targetPath) {
    return stripTrailingSeps(String(targetPath || ''))
      .replace(/\\/g, '/')
      .replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  }

  function matchesPathOrDescendant(candidatePath, basePath) {
    if (!candidatePath || !basePath) return false;
    if (candidatePath === basePath) return true;
    const normCand = normalizePathForCompare(candidatePath);
    const normBase = normalizePathForCompare(basePath);
    if (!normBase) return false;
    const prefix = normBase.endsWith('/') ? normBase : normBase + '/';
    return normCand === normBase || normCand.startsWith(prefix);
  }

  function computeRenamedPath(candidatePath, oldBase, newBase) {
    if (!candidatePath || !oldBase || !newBase) return null;
    if (candidatePath === oldBase) return newBase;
    const strippedCand = stripTrailingSeps(candidatePath);
    const strippedNew = stripTrailingSeps(newBase);
    const normCand = normalizePathForCompare(strippedCand);
    const normOld = normalizePathForCompare(oldBase);
    if (!normOld) return null;
    if (normCand === normOld) return strippedNew;
    const prefix = normOld.endsWith('/') ? normOld : normOld + '/';
    if (!normCand.startsWith(prefix)) return null;
    const suffix = normOld.endsWith('/')
      ? strippedCand.slice(normOld.length - 1)
      : strippedCand.slice(normOld.length);
    return strippedNew === '/' ? suffix : strippedNew + suffix;
  }

  function handlePathDeleted(deletedPath) {
    if (!deletedPath || !Array.isArray(editorState.openTabs)) return;
    const affectedTabs = editorState.openTabs.filter((tabPath) =>
      matchesPathOrDescendant(tabPath, deletedPath),
    );
    if (affectedTabs.length === 0) return;

    const activeIndex = editorState.activeFilePath
      ? editorState.openTabs.indexOf(editorState.activeFilePath)
      : -1;
    const wasActiveDeleted = Boolean(
      editorState.activeFilePath && matchesPathOrDescendant(editorState.activeFilePath, deletedPath),
    );

    const affectedSet = new Set(affectedTabs);
    editorState.openTabs = editorState.openTabs.filter((tabPath) => !affectedSet.has(tabPath));
    if (wasActiveDeleted) {
      activateFallbackTab(Math.max(0, activeIndex));
    }
    const preserveActiveLoad = wasActiveDeleted && editorState.openTabs.length > 0;
    for (const tabPath of affectedTabs) {
      releaseClosedTabState(tabPath, { preserveActiveLoad });
    }
    renderTabs();
  }

  /**
   * Guards a rename that would merge onto an already-open, modified destination
   * tab. The destination buffer wins in `handlePathRenamed`, so the source
   * buffer's unsaved edits were previously discarded with no warning.
   *
   * Called by the explorer *before* the rename request; returning false aborts
   * the operation while the file is still intact on disk.
   *
   * @param {string} oldPath
   * @param {string} newPath
   * @returns {Promise<boolean>}
   */
  async function confirmRenameOverwrite(oldPath, newPath) {
    if (!oldPath || !newPath || !Array.isArray(editorState.openTabs)) return true;
    const normOld = normalizePathForCompare(oldPath);
    const normNew = normalizePathForCompare(newPath);
    if (normOld === normNew) return true;

    let collidedDest = null;
    for (const tabPath of editorState.openTabs) {
      if (normalizePathForCompare(tabPath) === normNew && editorManager.isDirty?.(tabPath)) {
        collidedDest = tabPath;
        break;
      }
      const updatedPath = computeRenamedPath(tabPath, oldPath, newPath);
      if (!updatedPath) continue;
      const normUpdated = normalizePathForCompare(updatedPath);
      if (normalizePathForCompare(tabPath) === normUpdated) continue;
      const existingDest = editorState.openTabs.find(
        (candidate) => candidate !== tabPath && normalizePathForCompare(candidate) === normUpdated,
      );
      if (existingDest && editorManager.isDirty?.(existingDest)) {
        collidedDest = existingDest;
        break;
      }
    }
    if (!collidedDest) return true;
    const name = collidedDest.replace(/\\/g, '/').split('/').pop() || collidedDest;
    return toast.confirm(t('rename_overwrite_dirty_confirm', { name }), {
      confirmText: t('btn_apply'),
      cancelText: t('btn_cancel'),
      type: 'warning',
    });
  }

  function handlePathRenamed(oldPath, newPath) {
    if (!oldPath || !newPath || oldPath === newPath || !Array.isArray(editorState.openTabs)) return;
    let changed = false;

    for (let i = 0; i < editorState.openTabs.length; i++) {
      const tabPath = editorState.openTabs[i];
      const updatedPath = computeRenamedPath(tabPath, oldPath, newPath);
      if (!updatedPath || updatedPath === tabPath) continue;

      changed = true;
      const normUpdated = normalizePathForCompare(updatedPath);
      const existingIdx = editorState.openTabs.findIndex(
        (candidate, idx) => idx !== i && normalizePathForCompare(candidate) === normUpdated,
      );
      const destPath = existingIdx !== -1 ? editorState.openTabs[existingIdx] : updatedPath;
      if (existingIdx !== -1) {
        editorState.openTabs.splice(i, 1);
        i--;
      } else {
        editorState.openTabs[i] = updatedPath;
      }

      if (_saveChains.has(tabPath)) {
        const movedWrite = _saveChains.get(tabPath);
        _saveChains.delete(tabPath);
        const existingWrite = _saveChains.get(destPath);
        if (existingWrite) {
          const mergedWrite = Promise.allSettled([existingWrite, movedWrite]);
          _saveChains.set(destPath, mergedWrite);
          mergedWrite.finally(() => {
            if (_saveChains.get(destPath) === mergedWrite) _saveChains.delete(destPath);
          });
        } else {
          _saveChains.set(destPath, movedWrite);
          movedWrite.finally(() => {
            if (_saveChains.get(destPath) === movedWrite) _saveChains.delete(destPath);
          });
        }
      }

      const wasDirty = editorManager.isDirty?.(tabPath) || false;
      const destWasDirty = editorManager.isDirty?.(updatedPath) || false;
      const hasMonaco = typeof monaco !== 'undefined' && monaco?.Uri && monaco?.editor;
      let newModel = null;
      let oldModel = null;
      let destPreservedDirty = false;
      if (hasMonaco) {
        const oldUri = monaco.Uri.file(tabPath);
        oldModel = monaco.editor.getModel(oldUri);
        if (oldModel) {
          const content = oldModel.getValue();
          newModel = editorManager.getOrCreateModel
            ? editorManager.getOrCreateModel(updatedPath, content)
            : monaco.editor.createModel(content, undefined, monaco.Uri.file(updatedPath));
          destPreservedDirty = Boolean(
            destWasDirty && newModel && newModel !== oldModel && newModel.getValue?.() !== content,
          );
          if (newModel && newModel !== oldModel && newModel.getValue?.() !== content && !destPreservedDirty) {
            newModel.setValue(content);
          }
        }
      }

      if (
        editorState.readOnlyFiles &&
        Object.prototype.hasOwnProperty.call(editorState.readOnlyFiles, tabPath)
      ) {
        if (!destPreservedDirty) {
          editorState.readOnlyFiles[updatedPath] = editorState.readOnlyFiles[tabPath];
        }
        delete editorState.readOnlyFiles[tabPath];
      }

      if (editorState.activeFilePath === tabPath) {
        editorState.activeFilePath = updatedPath;
        if (editorManager.instance && newModel) {
          editorManager.instance.setModel(newModel);
        }
        updateActiveFileUi(updatedPath);
      }

      if (oldModel && oldModel !== newModel) {
        oldModel.dispose();
      }

      if (editorState.originalVersions) {
        delete editorState.originalVersions[tabPath];
      }
      if (wasDirty && newModel) {
        editorState.originalVersions ||= {};
        editorState.originalVersions[updatedPath] = -1;
      } else if (!wasDirty && newModel && !destPreservedDirty) {
        editorManager.markClean?.(updatedPath);
      }
    }

    if (changed) {
      renderTabs();
    }
  }

  return {
    renderTabs,
    switchToTab,
    closeTab,
    closeTabInternal,
    openFile,
    saveFile,
    handlePathDeleted,
    handlePathRenamed,
    confirmRenameOverwrite,
  };
}
