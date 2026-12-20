/**
 * Agent timeline rendering module.
 *
 * Extracted from app.js to isolate the DOM-heavy timeline step/approval
 * card creation logic. All functions accept their dependencies (dom, t,
 * appendStepIcon, renderMarkdownSafely) via the factory parameter.
 */

import { appendStepIcon, renderMarkdownSafely } from './utils.js';
import { t } from './i18n.js';

/**
 * Create an agent timeline factory bound to a specific log container.
 * @param {{ agentActivityLog: HTMLElement|null }} dom
 */
export function createAgentTimeline(dom) {
  function toggleTimelineResult(stepId) {
    const box = document.getElementById(`result-${stepId}`);
    if (!box) return;
    const toggle = box.previousElementSibling;
    if (!toggle) return;
    const toggleSpan = toggle.querySelector('span');
    const willBeHidden = !box.classList.contains('u-hidden');
    box.classList.toggle('u-hidden', willBeHidden);
    toggle.setAttribute('aria-expanded', String(!willBeHidden));
    if (toggleSpan) {
      toggleSpan.textContent = willBeHidden ? t('show_output') : t('hide_output');
    }
  }

  function addStep(type, title, body, resultText = null) {
    const log = dom.agentActivityLog;
    if (!log) return;

    const placeholder = log.querySelector('.timeline-placeholder');
    if (placeholder) placeholder.remove();

    const stepId = 'step-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);

    const step = document.createElement('div');
    step.className = `agent-step ${type}`;
    step.id = stepId;

    const time = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const card = document.createElement('div');
    card.className = 'agent-step-card';

    const header = document.createElement('div');
    header.className = 'agent-step-header';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'agent-step-icon';
    appendStepIcon(iconSpan, type);
    iconSpan.appendChild(document.createTextNode(title));
    header.appendChild(iconSpan);

    const timeSpan = document.createElement('span');
    timeSpan.className = 'agent-step-time';
    timeSpan.textContent = time;
    header.appendChild(timeSpan);

    card.appendChild(header);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'agent-step-body';

    const isLongThought = type === 'thought' && body && body.length > 100;
    if (isLongThought) {
      const toggleButton = document.createElement('button');
      toggleButton.type = 'button';
      toggleButton.className = 'agent-step-thought-toggle';
      toggleButton.setAttribute('aria-expanded', 'false');
      toggleButton.setAttribute('aria-controls', `thought-${stepId}`);
      const toggleSpan = document.createElement('span');
      toggleSpan.textContent = t('thought_expand');
      toggleButton.appendChild(toggleSpan);

      const thoughtBox = document.createElement('div');
      thoughtBox.id = `thought-${stepId}`;
      thoughtBox.className = 'agent-step-thought-box u-hidden';
      thoughtBox.appendChild(bodyEl);

      toggleButton.onclick = () => {
        const willBeHidden = !thoughtBox.classList.contains('u-hidden');
        thoughtBox.classList.toggle('u-hidden', willBeHidden);
        toggleButton.setAttribute('aria-expanded', String(!willBeHidden));
        toggleSpan.textContent = willBeHidden ? t('thought_expand') : t('thought_collapse');
      };

      card.appendChild(toggleButton);
      card.appendChild(thoughtBox);
    } else {
      card.appendChild(bodyEl);
    }

    if (resultText != null) {
      const normalizedResult = String(resultText);
      const MAX_RESULT_VISIBLE = 10000;
      const isTruncated = normalizedResult.length > MAX_RESULT_VISIBLE;
      const displayText = isTruncated
        ? normalizedResult.slice(0, MAX_RESULT_VISIBLE) +
          `\n\n${t('output_exceeded', {
            count: (normalizedResult.length - MAX_RESULT_VISIBLE).toLocaleString(),
          })}`
        : normalizedResult;

      const toggleButton = document.createElement('button');
      toggleButton.type = 'button';
      toggleButton.className = 'agent-step-result-toggle';
      toggleButton.setAttribute('aria-expanded', 'false');
      toggleButton.setAttribute('aria-controls', `result-${stepId}`);
      const rToggleSpan = document.createElement('span');
      rToggleSpan.textContent = t('show_output');
      toggleButton.appendChild(rToggleSpan);
      if (isTruncated) {
        const warnSpan = document.createElement('span');
        warnSpan.className = 'result-truncated-badge';
        warnSpan.textContent = t('output_truncated');
        toggleButton.appendChild(warnSpan);
      }
      toggleButton.onclick = () => toggleTimelineResult(stepId);
      card.appendChild(toggleButton);

      const resultPre = document.createElement('pre');
      resultPre.id = 'result-' + stepId;
      resultPre.className = 'agent-step-result-box u-hidden';
      resultPre.textContent = displayText;
      card.appendChild(resultPre);
    }

    step.appendChild(card);
    if (bodyEl) {
      renderMarkdownSafely(bodyEl, body);
    }

    const wasNearBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 120;
    log.appendChild(step);
    if (wasNearBottom) {
      log.scrollTop = log.scrollHeight;
    }
    return stepId;
  }

  let _approvalStepSeq = 0;

  function addApprovalStep(command, cwd, _approvalToken, onApprove, onReject) {
    const log = dom.agentActivityLog;
    if (!log) return;
    const placeholder = log.querySelector('.timeline-placeholder');
    if (placeholder) placeholder.remove();

    const stepId = `step-approval-${Date.now()}-${++_approvalStepSeq}`;

    const step = document.createElement('div');
    step.className = 'agent-step approval';
    step.id = stepId;
    step.setAttribute('role', 'alertdialog');
    step.setAttribute('aria-label', t('cmd_approval_label'));

    const time = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const card = document.createElement('div');
    card.className = 'agent-step-card';

    const header = document.createElement('div');
    header.className = 'agent-step-header';

    const iconSpan = document.createElement('span');
    iconSpan.className = 'agent-step-icon';
    appendStepIcon(iconSpan, 'approval');
    iconSpan.appendChild(document.createTextNode(t('cmd_approval')));

    const timeSpan = document.createElement('span');
    timeSpan.className = 'agent-step-time';
    timeSpan.textContent = time;

    header.appendChild(iconSpan);
    header.appendChild(timeSpan);

    const body = document.createElement('div');
    body.className = 'agent-step-body';
    body.id = `approval-description-${stepId}`;
    step.setAttribute('aria-describedby', body.id);
    body.textContent = t('cmd_approval_desc');

    const details = document.createElement('div');
    details.className = 'approval-details';

    const cmdLabel = document.createElement('strong');
    cmdLabel.textContent = t('cmd_label');
    const cmdCode = document.createElement('code');
    cmdCode.textContent = command;

    const dirLabel = document.createElement('strong');
    dirLabel.textContent = t('cmd_dir_label');
    const dirCode = document.createElement('code');
    dirCode.textContent = cwd;

    details.appendChild(cmdLabel);
    details.appendChild(cmdCode);
    details.appendChild(document.createElement('br'));
    details.appendChild(dirLabel);
    details.appendChild(dirCode);

    const feedbackInput = document.createElement('input');
    feedbackInput.type = 'text';
    feedbackInput.id = `feedback-${stepId}`;
    feedbackInput.className = 'approval-feedback-input';
    feedbackInput.placeholder = t('cmd_reject_reason');
    feedbackInput.setAttribute('aria-label', t('cmd_reject_reason'));
    feedbackInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        rejectBtn.click();
      }
    });

    const actions = document.createElement('div');
    actions.className = 'approval-actions';

    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'approval-btn approve';
    approveBtn.id = `approve-${stepId}`;
    approveBtn.textContent = t('btn_approve');

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'approval-btn reject';
    rejectBtn.id = `reject-${stepId}`;
    rejectBtn.textContent = t('btn_reject');

    actions.appendChild(approveBtn);
    actions.appendChild(rejectBtn);

    body.appendChild(details);
    body.appendChild(feedbackInput);
    body.appendChild(actions);

    card.appendChild(header);
    card.appendChild(body);

    step.textContent = '';
    step.appendChild(card);

    const wasNearBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 120;
    log.appendChild(step);
    if (wasNearBottom) {
      log.scrollTop = log.scrollHeight;
    }
    // Deliberately do NOT move focus to the approve button. The agent panel is
    // visible while the user types elsewhere; focusing a button that executes a
    // shell command means the next Enter (meant for the chat composer) would
    // approve it. The card is announced through the log's aria-live region and
    // is reachable with Tab.

    // M-9: Fade out the approval step once it has been resolved.
    let finalized = false;
    let fadeTimerId = null;
    let removeTimerId = null;
    const cancelApprovalTimers = () => {
      if (fadeTimerId !== null) {
        clearTimeout(fadeTimerId);
        fadeTimerId = null;
      }
      if (removeTimerId !== null) {
        clearTimeout(removeTimerId);
        removeTimerId = null;
      }
    };
    const finalizeStep = () => {
      if (finalized) return;
      finalized = true;
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      feedbackInput.disabled = true;
      approveBtn.classList.add('is-disabled');
      rejectBtn.classList.add('is-disabled');
      fadeTimerId = setTimeout(() => {
        fadeTimerId = null;
        if (step.isConnected === false) return;
        step.classList.add('is-fading');
        removeTimerId = setTimeout(() => {
          removeTimerId = null;
          if (step.isConnected !== false) step.remove();
        }, 450);
      }, 1500);
    };
    // M-2: Expose finalizeStep on the step element so external flows
    // (reset, stop) can clean up pending approval cards.
    step.__finalizeApproval = finalizeStep;
    step.__cancelApprovalTimers = cancelApprovalTimers;

    approveBtn.onclick = () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      feedbackInput.disabled = true;
      approveBtn.textContent = t('btn_approved');
      approveBtn.classList.add('is-disabled');
      onApprove();
      finalizeStep();
    };

    rejectBtn.onclick = () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      feedbackInput.disabled = true;
      rejectBtn.textContent = t('btn_rejected');
      rejectBtn.classList.add('is-disabled');
      const reason = feedbackInput.value.trim() || t('default_reject_reason');
      onReject(reason);
      finalizeStep();
    };
  }

  return { addStep, addApprovalStep, toggleTimelineResult };
}
