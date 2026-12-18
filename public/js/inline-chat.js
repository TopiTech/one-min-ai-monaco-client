/**
 * Inline chat widget for Monaco Editor
 *
 * Provides a Copilot-style inline chat dialog that lets users prompt
 * the AI for code modifications at the cursor position.
 */

import { api } from './api.js';
import { t } from './i18n.js';
import { toast } from './toast.js';
import { getActiveProvider } from './settings.js';
import { readIntInRange } from './utils.js';

const WIDGET_ID = 'inline.chat.widget';
const MAX_INLINE_CHAT_CODE_CHARS = 100000;

/**
 * Slice a large editor buffer around the cursor position so the API payload
 * stays within MAX_INLINE_CHAT_CODE_CHARS while preserving relative cursor coordinates.
 */
function sliceCodeWindow(fullCode, lineNumber, column, maxChars = MAX_INLINE_CHAT_CODE_CHARS) {
  if (typeof fullCode !== 'string' || fullCode.length <= maxChars) {
    return { code: fullCode || '', line: lineNumber, column };
  }
  const lines = fullCode.split('\n');
  const cursorIdx = Math.max(0, Math.min(lines.length - 1, (lineNumber || 1) - 1));
  const cursorLine = lines[cursorIdx] ?? '';
  if (cursorLine.length > maxChars) {
    const colIdx = Math.max(0, Math.min(cursorLine.length, (column || 1) - 1));
    const half = Math.floor(maxChars / 2);
    const startCol = Math.max(0, Math.min(cursorLine.length - maxChars, colIdx - half));
    return {
      code: cursorLine.slice(startCol, startCol + maxChars),
      line: 1,
      column: Math.max(1, colIdx - startCol + 1),
    };
  }
  let startIdx = cursorIdx;
  let endIdx = cursorIdx;
  let len = cursorLine.length;
  while (startIdx > 0 || endIdx < lines.length - 1) {
    let expanded = false;
    if (startIdx > 0 && len + 1 + lines[startIdx - 1].length <= maxChars) {
      startIdx--;
      len += 1 + lines[startIdx].length;
      expanded = true;
    }
    if (endIdx < lines.length - 1 && len + 1 + lines[endIdx + 1].length <= maxChars) {
      endIdx++;
      len += 1 + lines[endIdx].length;
      expanded = true;
    }
    if (!expanded) break;
  }
  return {
    code: lines.slice(startIdx, endIdx + 1).join('\n'),
    line: cursorIdx - startIdx + 1,
    column,
  };
}

/**
 * Create the inline chat content widget and its control functions.
 * @param {object} editorState - Reference to state.editor
 * @param {object} editorManager - The editor manager instance
 * @param {object} dom - DOM element references
 * @returns {{ widget: object, submitInlineChat: () => Promise<void>, toggleInlineChat: () => void, closeInlineChat: () => void }}
 */
export function createInlineChatManager(editorState, editorManager, dom) {
  let widgetDom = null;
  let isOpen = false;
  // Incremented whenever the widget is opened or closed so an in-flight request
  // can detect that the UI state it captured no longer exists.
  let widgetSession = 0;

  function refreshLocalizedLabels() {
    if (!widgetDom) return;
    widgetDom.setAttribute('aria-label', t('inline_chat_label'));
    const promptInput = widgetDom.querySelector('#inlineChatPrompt');
    if (promptInput) {
      promptInput.placeholder = t('inline_chat_placeholder');
      promptInput.setAttribute('aria-label', t('inline_chat_prompt_label'));
    }
    const submitBtn = widgetDom.querySelector('#inlineChatSubmit');
    if (submitBtn) {
      submitBtn.textContent = t('btn_send');
      submitBtn.setAttribute('aria-label', t('btn_send'));
    }
    const statusDiv = widgetDom.querySelector('#inlineChatStatus');
    if (statusDiv && !statusDiv.classList.contains('error')) {
      statusDiv.textContent = t('inline_chat_generating');
    }
  }

  function getOrCreateDomNode() {
    if (widgetDom) return widgetDom;

    widgetDom = document.createElement('div');
    widgetDom.className = 'inline-chat-widget';
    widgetDom.setAttribute('role', 'dialog');
    widgetDom.setAttribute('aria-label', t('inline_chat_label'));

    const inputRow = document.createElement('div');
    inputRow.className = 'inline-chat-input-row';

    const promptInput = document.createElement('input');
    promptInput.type = 'text';
    promptInput.id = 'inlineChatPrompt';
    promptInput.placeholder = t('inline_chat_placeholder');
    promptInput.setAttribute('aria-label', t('inline_chat_prompt_label'));

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.id = 'inlineChatSubmit';
    submitBtn.textContent = t('btn_send');
    submitBtn.setAttribute('aria-label', t('btn_send'));

    inputRow.appendChild(promptInput);
    inputRow.appendChild(submitBtn);

    const statusDiv = document.createElement('div');
    statusDiv.id = 'inlineChatStatus';
    statusDiv.className = 'inline-chat-status';
    statusDiv.textContent = t('inline_chat_generating');
    statusDiv.setAttribute('role', 'status');
    statusDiv.setAttribute('aria-live', 'polite');

    widgetDom.appendChild(inputRow);
    widgetDom.appendChild(statusDiv);

    promptInput.onkeydown = async (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        await submitInlineChat();
      } else if (e.key === 'Escape') {
        closeInlineChat();
      }
    };

    submitBtn.onclick = async () => {
      await submitInlineChat();
    };

    return widgetDom;
  }

  let _isSubmitting = false;
  let _submitAbortController = null;
  let _focusTimerId = null;

  const widget = {
    getId: () => WIDGET_ID,
    getDomNode: getOrCreateDomNode,
    getPosition: () => {
      const instance = editorManager.instance;
      if (!instance) return null;
      const pos = instance.getPosition();
      if (!pos) return null;
      return {
        position: pos,
        preference: [
          monaco.editor.ContentWidgetPositionPreference.BELOW,
          monaco.editor.ContentWidgetPositionPreference.ABOVE,
        ],
      };
    },
  };

  async function submitInlineChat() {
    if (_isSubmitting || !editorState.activeFilePath || !editorManager.instance) return;
    if (editorState.readOnlyFiles?.[editorState.activeFilePath]) {
      toast.warning(t('inline_chat_read_only'));
      return;
    }
    const domNode = getOrCreateDomNode();
    const input = domNode.querySelector('#inlineChatPrompt');
    const statusDiv = domNode.querySelector('#inlineChatStatus');
    const prompt = input.value.trim();
    if (!prompt) return;

    _isSubmitting = true;
    if (statusDiv) {
      statusDiv.classList.add('is-shown');
      statusDiv.className = 'inline-chat-status is-shown loading';
    }
    if (input) input.disabled = true;

    const abortController = new AbortController();
    _submitAbortController = abortController;
    const sessionAtSubmit = widgetSession;
    const targetFilePath = editorState.activeFilePath;
    const targetModel = editorManager.instance.getModel();
    const code = editorManager.instance.getValue();
    const position = editorManager.instance.getPosition();
    if (!position) {
      _isSubmitting = false;
      if (statusDiv) {
        statusDiv.className = 'inline-chat-status';
        statusDiv.classList.remove('is-shown', 'loading');
      }
      if (input) input.disabled = false;
      return;
    }
    const fileName = targetFilePath.split(/[\\/]/).pop();
    const language = targetModel?.getLanguageId() || 'plaintext';
    const slicedPayload = sliceCodeWindow(code, position.lineNumber, position.column);

    let failed = false;
    try {
      const activeProvider = getActiveProvider();
      const useWebSearch = activeProvider === '1min' && Boolean(dom.codeWebSearch?.checked);
      const numOfSiteVal = readIntInRange(dom.codeNumOfSite, 1, 10);
      const maxWordVal = readIntInRange(dom.codeMaxWord, 100, 10000);
      const data = await api('/api/code/inline-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: abortController.signal,
        body: JSON.stringify({
          provider: activeProvider,
          prompt,
          code: slicedPayload.code,
          line: slicedPayload.line,
          column: slicedPayload.column,
          fileName,
          language,
          model: dom.codeModel?.value || '',
          webSearch: useWebSearch,
          ...(useWebSearch && numOfSiteVal !== undefined ? { numOfSite: numOfSiteVal } : {}),
          ...(useWebSearch && maxWordVal !== undefined ? { maxWord: maxWordVal } : {}),
        }),
      });

      if (abortController.signal.aborted || sessionAtSubmit !== widgetSession) {
        return;
      }

      // An empty/missing/non-string suggestion is a failure, not success:
      // without this check the widget closed, the prompt was cleared, and
      // nothing was applied or reported.
      if (typeof data?.code !== 'string' || data.code.length === 0) {
        failed = true;
        toast.error(t('inline_chat_failed', { error: t('inline_chat_empty_response') }));
        return;
      }

      if (data.code) {
        const accepted = await toast.confirm(t('inline_chat_apply_confirm'), {
          confirmText: t('btn_apply'),
          cancelText: t('btn_discard'),
          type: 'info',
          signal: abortController.signal,
        });

        if (abortController.signal.aborted || sessionAtSubmit !== widgetSession) {
          return;
        }

        if (accepted) {
          if (editorState.readOnlyFiles?.[targetFilePath]) {
            toast.warning(t('inline_chat_read_only'));
            return;
          }
          const sameFilePath = editorState.activeFilePath === targetFilePath;
          const sameModel = editorManager.instance?.getModel() === targetModel;
          if (!sameFilePath || !sameModel) {
            toast.warning(t('inline_chat_target_changed'));
            return;
          }
          // The captured line/column is only valid while the document still
          // holds the text the suggestion was generated for; otherwise the
          // insertion would land at a stale offset inside unrelated code.
          // Compare contents (not version ids) so an edit that was undone, or
          // a reopen that re-set identical content, is not rejected.
          const modelDisposed = typeof targetModel?.isDisposed === 'function' && targetModel.isDisposed();
          const lineInBounds =
            typeof targetModel?.getLineCount !== 'function' ||
            position.lineNumber <= targetModel.getLineCount();
          const contentUnchanged =
            !modelDisposed &&
            lineInBounds &&
            typeof targetModel?.getValue === 'function' &&
            targetModel.getValue() === code;
          if (!contentUnchanged) {
            toast.warning(t('inline_chat_content_changed'));
            return;
          }
          const range = new monaco.Range(
            position.lineNumber,
            position.column,
            position.lineNumber,
            position.column,
          );
          const id = { major: 1, minor: 1 };
          const op = { identifier: id, range, text: data.code, forceMoveMarkers: true };
          editorManager.instance.pushUndoStop();
          editorManager.instance.executeEdits('copilot-inline-chat', [op]);
          editorManager.instance.pushUndoStop();
          toast.success(t('inline_chat_applied'));
        } else {
          toast.info(t('inline_chat_discarded'));
        }
      }
    } catch (e) {
      failed = true;
      if (e?.name !== 'AbortError' && !abortController.signal.aborted) {
        toast.error(t('inline_chat_failed', { error: e.message }));
      }
    } finally {
      if (_submitAbortController === abortController) {
        _submitAbortController = null;
        _isSubmitting = false;
        // The widget DOM node is reused across opens, so its busy state must be
        // cleared even when the widget was closed (or reopened) meanwhile;
        // otherwise the next open shows a disabled input and a stuck spinner.
        if (statusDiv) {
          statusDiv.className = 'inline-chat-status';
          statusDiv.classList.remove('is-shown', 'loading');
        }
        if (input) input.disabled = false;
      }
      if (sessionAtSubmit === widgetSession) {
        if (!failed) {
          if (input) input.value = '';
          closeInlineChat();
        } else {
          input?.focus();
        }
      }
    }
  }

  function toggleInlineChat() {
    if (!editorManager.instance) return;
    if (!editorState.activeFilePath) {
      toast.warning(t('inline_chat_no_file'));
      return;
    }
    if (!isOpen && editorState.readOnlyFiles?.[editorState.activeFilePath]) {
      toast.warning(t('inline_chat_read_only'));
      return;
    }
    if (isOpen) {
      closeInlineChat();
    } else {
      editorManager.instance.addContentWidget(widget);
      isOpen = true;
      widgetSession++;
      if (_focusTimerId !== null) {
        clearTimeout(_focusTimerId);
      }
      _focusTimerId = setTimeout(() => {
        _focusTimerId = null;
        const input = getOrCreateDomNode().querySelector('#inlineChatPrompt');
        if (input) input.focus();
      }, 50);
    }
  }

  function closeInlineChat() {
    if (_focusTimerId !== null) {
      clearTimeout(_focusTimerId);
      _focusTimerId = null;
    }
    if (_submitAbortController) {
      _submitAbortController.abort();
      _submitAbortController = null;
    }
    _isSubmitting = false;
    if (widgetDom) {
      const input = widgetDom.querySelector('#inlineChatPrompt');
      const statusDiv = widgetDom.querySelector('#inlineChatStatus');
      if (input) input.disabled = false;
      if (statusDiv) {
        statusDiv.className = 'inline-chat-status';
        statusDiv.classList.remove('is-shown', 'loading');
      }
    }
    if (isOpen) {
      editorManager.instance?.removeContentWidget(widget);
      isOpen = false;
      widgetSession++;
      editorManager.instance?.focus();
    }
  }

  editorState.inlineChatDom = getOrCreateDomNode();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('language-changed', refreshLocalizedLabels);
  }

  return { widget, submitInlineChat, toggleInlineChat, closeInlineChat };
}
