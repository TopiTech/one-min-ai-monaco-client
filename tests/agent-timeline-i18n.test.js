import { jest } from '@jest/globals';
import fs from 'fs/promises';

/**
 * Regression tests for i18n usage in the agent timeline.
 *
 * Bug: agent-timeline.js hardcoded the Japanese strings "切詰" and
 * "... [出力が N 文字を超過したため切り詰められました]" even though the
 * i18n catalogue already provided output_truncated / output_exceeded.
 * English users saw Japanese text, and the catalogue keys were dead.
 */

const TIMELINE_URL = new URL('../public/js/agent-timeline.js', import.meta.url);

async function loadTimelineModule() {
  jest.resetModules();

  const elements = [];
  const makeEl = () => {
    const el = {
      children: [],
      className: '',
      id: '',
      type: '',
      textContent: '',
      removed: false,
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      querySelector: () => null,
      setAttribute: jest.fn(),
      getAttribute: () => null,
      addEventListener: jest.fn(),
      classList: {
        add: jest.fn(),
        toggle: jest.fn(),
        contains: () => false,
      },
      remove() {
        this.removed = true;
      },
      focus: jest.fn(),
      click() {
        if (typeof this.onclick === 'function') this.onclick();
      },
    };
    elements.push(el);
    return el;
  };

  global.document = {
    readyState: 'complete',
    createElement: makeEl,
    createTextNode: (text) => ({ text }),
    createElementNS: makeEl,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: jest.fn(),
    documentElement: { lang: '' },
  };

  global.window = {
    dispatchEvent: jest.fn(),
  };

  global.localStorage = {
    getItem: () => null,
    setItem: jest.fn(),
  };

  // Minimal translation catalogue mirroring public/i18n/*.json
  const catalogue = {
    show_output: '▶ Show execution output',
    hide_output: '▼ Hide execution output',
    thought_expand: '▶ Expand thought process',
    thought_collapse: '▼ Collapse thought process',
    output_truncated: 'Truncated',
    output_exceeded: '... [Output exceeded by {count} characters and was truncated]',
    cmd_approval: 'Command Execution',
    cmd_approval_label: 'Command execution approval',
    cmd_approval_desc: 'The agent is about to execute the following command.',
    cmd_label: 'Command: ',
    cmd_dir_label: 'Execution directory: ',
    cmd_reject_reason: 'Enter reason if rejecting...',
    btn_approve: 'Approve',
    btn_reject: 'Reject',
    btn_approved: 'Approved',
    btn_rejected: 'Rejected',
    default_reject_reason: 'Rejected by user',
  };

  global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(catalogue) }));

  const timeline = await import('../public/js/agent-timeline.js');
  const i18n = await import('../public/js/i18n.js');
  await i18n.initI18n();

  return { timeline, catalogue };
}

afterEach(() => {
  jest.restoreAllMocks();
  delete global.document;
  delete global.window;
  delete global.localStorage;
  delete global.fetch;
});

describe('agent-timeline i18n (truncation UI)', () => {
  test('i18n catalogue defines output_truncated and output_exceeded for both languages', async () => {
    const [en, ja] = await Promise.all([
      fs.readFile(new URL('../public/i18n/en.json', import.meta.url), 'utf-8'),
      fs.readFile(new URL('../public/i18n/ja.json', import.meta.url), 'utf-8'),
    ]);
    const enKeys = JSON.parse(en);
    const jaKeys = JSON.parse(ja);

    expect(typeof enKeys.output_truncated).toBe('string');
    expect(typeof enKeys.output_exceeded).toBe('string');
    expect(typeof jaKeys.output_truncated).toBe('string');
    expect(typeof jaKeys.output_exceeded).toBe('string');
    // {count} placeholder must exist in both catalogues
    expect(enKeys.output_exceeded).toContain('{count}');
    expect(jaKeys.output_exceeded).toContain('{count}');
  });

  test('truncated result badge and message come from i18n, not hardcoded Japanese', async () => {
    const { timeline } = await loadTimelineModule();
    const dom = { agentActivityLog: global.document.createElement('div') };
    dom.agentActivityLog.scrollTop = 0;
    dom.agentActivityLog.scrollHeight = 0;
    const { addStep } = timeline.createAgentTimeline(dom);

    const longResult = 'x'.repeat(10001);
    addStep('result', 'Result', 'body', longResult);

    // The badge span must show the translated "Truncated" text
    const allElements = [];
    const walk = (el) => {
      allElements.push(el);
      (el.children || []).forEach(walk);
    };
    walk(dom.agentActivityLog);

    const badge = allElements.find((el) => el.className === 'result-truncated-badge');
    expect(badge).toBeDefined();
    expect(badge.textContent).toBe('Truncated');

    const pre = allElements.find((el) => typeof el.id === 'string' && el.id.startsWith('result-step-'));
    expect(pre).toBeDefined();
    expect(pre.textContent).toContain('Output exceeded by');
    expect(pre.textContent).not.toMatch(/出力が/);
  });

  test('source no longer contains the hardcoded truncation strings', async () => {
    const src = await fs.readFile(TIMELINE_URL, 'utf-8');
    expect(src).not.toContain('切詰');
    expect(src).not.toContain('切り詰められました');
    expect(src).toMatch(/t\('output_truncated'\)/);
    expect(src).toMatch(/t\('output_exceeded'/);
  });
});

describe('agent-timeline accessibility', () => {
  test('pressing Enter on feedback input triggers reject with feedback text', async () => {
    jest.useFakeTimers();
    try {
      const { timeline } = await loadTimelineModule();
      const dom = { agentActivityLog: global.document.createElement('div') };
      dom.agentActivityLog.scrollTop = 0;
      dom.agentActivityLog.scrollHeight = 0;
      const { addStep, addApprovalStep } = timeline.createAgentTimeline(dom);

      const onApprove = jest.fn();
      const onReject = jest.fn();

      addApprovalStep('npm test', '/workspace', 'token-123', onApprove, onReject);

      const allElements = [];
      const walk = (el) => {
        allElements.push(el);
        (el.children || []).forEach(walk);
      };
      walk(dom.agentActivityLog);

      const feedbackInput = allElements.find(
        (el) => typeof el.id === 'string' && el.id.startsWith('feedback-step-approval-'),
      );
      const rejectBtn = allElements.find(
        (el) => typeof el.id === 'string' && el.id.startsWith('reject-step-approval-'),
      );

      expect(feedbackInput).toBeDefined();
      expect(rejectBtn).toBeDefined();

      expect(feedbackInput.addEventListener).toHaveBeenCalledWith('keydown', expect.any(Function));

      const keydownCall = feedbackInput.addEventListener.mock.calls.find((call) => call[0] === 'keydown');
      const keydownHandler = keydownCall[1];

      feedbackInput.value = 'command is dangerous';
      const preventDefault = jest.fn();

      // IME composition Enter must NOT trigger rejection
      keydownHandler({ key: 'Enter', isComposing: true, preventDefault });
      expect(onReject).not.toHaveBeenCalled();

      keydownHandler({ key: 'Enter', preventDefault });

      expect(preventDefault).toHaveBeenCalled();
      expect(onReject).toHaveBeenCalledWith('command is dangerous');

      // Consecutive approval cards within the same millisecond get distinct DOM IDs
      addApprovalStep('npm lint', '/workspace', 'token-456', onApprove, onReject);
      const ids = [];
      const collectApprovalIds = (el) => {
        if (typeof el.id === 'string' && el.id.startsWith('step-approval-')) ids.push(el.id);
        (el.children || []).forEach(collectApprovalIds);
      };
      collectApprovalIds(dom.agentActivityLog);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);

      // user and warn step types render distinct badges/titles via STEP_ICON_MAP
      const userStepId = addStep('user', 'User prompt', 'hello');
      const warnStepId = addStep('warn', 'Retry notice', 'retrying');
      expect(userStepId).toBeTruthy();
      expect(warnStepId).toBeTruthy();

      jest.runAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });
});
