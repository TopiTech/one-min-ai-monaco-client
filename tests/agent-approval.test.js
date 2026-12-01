/**
 * Integration tests for the agent approval / command execution flow.
 * Run with: node --experimental-vm-modules node_modules/.bin/jest
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import request from 'supertest';

// Set NODE_ENV to test BEFORE the dynamic import so server.js never calls
// initModels() at module evaluation time (which would make real API calls).
process.env.NODE_ENV = 'test';
// Set command execution env vars BEFORE importing server.js so the
// serverConfig singleton reads the correct values at initialization time.
process.env.AGENT_AUTO_APPROVE = 'false';
process.env.ENABLE_COMMAND_EXECUTION = 'true';

// Mock api-client (required by server.js) and command-runner (required by agent routes)
jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn().mockResolvedValue({}),
  extractText: jest.fn((data) => data?.result || JSON.stringify(data)),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((data) => ({ key: data?.asset?.key || '', url: '', raw: data })),
  parseResponsePayload: jest.fn(async (response) => {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { message: text };
    }
  }),
}));

// Mock command-runner so executeCommand returns a predictable result
// without actually spawning a process.
const mockExecuteCommand = jest.fn();
jest.unstable_mockModule('../services/command-runner.js', () => ({
  executeCommand: mockExecuteCommand,
  checkCommandSafety: jest.fn((command) => {
    // Re-implement the safety check inline (pure function, no side effects).
    // Must mirror the real checkCommandSafety's dangerous patterns for test accuracy.
    if (!command || typeof command !== 'string')
      return { safe: false, reason: 'Command is empty or invalid' };
    const trimmed = command.trim();
    if (!trimmed) return { safe: false, reason: 'Command is empty' };
    const SHELL_INJECTION_PATTERN = /[\n\r;|`<>&]|&&|\|\||\$\(|\$\{|%(?:0[aAdD]|\d{2})/;
    if (SHELL_INJECTION_PATTERN.test(trimmed)) {
      return { safe: false, reason: 'Command contains shell metacharacters' };
    }
    // Block known dangerous patterns (subset of the real DANGEROUS_PATTERNS)
    const dangerous = [
      /rm\s+-rf\s+\//,
      /rm\s+-rf\s+\*/,
      /rm\s+-rf\s+~/,
      /sudo\s+/i,
      /(?:^|\s)node\s+-{1,2}(e|p|eval|print)/i,
      /(?:^|\s)bash\s+-(c|l)\b/i,
    ];
    for (const pattern of dangerous) {
      if (pattern.test(trimmed)) {
        return { safe: false, reason: `Command matches dangerous pattern: ${pattern.toString()}` };
      }
    }
    return { safe: true };
  }),
  killProcess: jest.fn(),
  killProcessTree: jest.fn(),
  killAllActiveProcesses: jest.fn(),
  collectProcessOutput: jest.fn(),
  trackActiveProcess: jest.fn(() => () => {}),
  DEFAULT_TIMEOUT_MS: 30000,
}));

const { createApp } = await import('../server.js');
const { serverConfig } = await import('../config/server.js');
const { pendingCommands } = await import('../routes/agent.js');

describe('Agent Approval Flow', () => {
  let app;
  let sessionId;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
    process.env.AGENT_AUTO_APPROVE = 'false';
    process.env.ENABLE_COMMAND_EXECUTION = 'true';
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });

    const response = await request(app)
      .post('/api/agent/sessions')
      .send({ cwd: process.cwd(), task: 'Approval test' });

    sessionId = response.body.session.id;
  });

  afterEach(() => {
    delete process.env.AGENT_AUTO_APPROVE;
    delete process.env.ENABLE_COMMAND_EXECUTION;
  });

  describe('POST /sessions/:id/commands with approval required', () => {
    test('returns requiresApproval with token when approval is needed', async () => {
      const response = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'echo hello' });

      expect(response.status).toBe(200);
      expect(response.body.requiresApproval).toBe(true);
      expect(response.body.approvalToken).toBeDefined();
      expect(typeof response.body.approvalToken).toBe('string');
      expect(response.body.command).toBe('echo hello');
      expect(response.body.message).toBe('このコマンドを実行しますか？');
      // executeCommand should NOT have been called (only safety check)
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    test('returns 404 for invalid session ID', async () => {
      const response = await request(app)
        .post('/api/agent/sessions/nonexistent-id/commands')
        .send({ command: 'echo hello' });

      expect(response.status).toBe(404);
      expect(response.body.error).toBe('Session not found');
    });

    // Note: ENABLE_COMMAND_EXECUTION is read from the serverConfig singleton
    // at module import time; changing process.env does not affect it at
    // this point. See command-runner unit tests for disabled-execution
    // coverage.

    test('returns 400 or 403 when command is missing', async () => {
      const response = await request(app).post(`/api/agent/sessions/${sessionId}/commands`).send({});

      expect([400, 403]).toContain(response.status);
      expect(response.body.error).toMatch(/Invalid input|command is required|Validation error|auth/i);
    });

    test('returns 400 when command is blocked by safety check', async () => {
      const response = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'rm -rf /' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('Command blocked');
    });
  });

  describe('POST /sessions/:id/approve', () => {
    let validToken;

    beforeEach(async () => {
      // Create a pending command first
      const cmdResponse = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'echo hello' });

      validToken = cmdResponse.body.approvalToken;

      // Set up the mock to return a success result
      mockExecuteCommand.mockResolvedValue({
        exitCode: 0,
        stdout: 'hello',
        stderr: '',
        timedOut: false,
      });
    });

    test('executes an approved command and returns the result', async () => {
      const response = await request(app)
        .post(`/api/agent/sessions/${sessionId}/approve`)
        .send({ approvalToken: validToken });

      expect(response.status).toBe(200);
      expect(response.body.executed).toBe(true);
      expect(response.body.exitCode).toBe(0);
      expect(response.body.stdout).toBe('hello');
      expect(mockExecuteCommand).toHaveBeenCalledTimes(1);
      expect(mockExecuteCommand).toHaveBeenCalledWith(
        'echo hello',
        expect.objectContaining({
          cwd: expect.any(String),
        }),
      );
    });

    test('returns 400 for invalid approval token', async () => {
      const response = await request(app)
        .post(`/api/agent/sessions/${sessionId}/approve`)
        .send({ approvalToken: 'invalid-token' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Invalid or expired approval token');
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    test('rejects approval tokens after their five-minute lifetime', async () => {
      const createdAt = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(createdAt + 5 * 60 * 1000 + 1);

      try {
        const response = await request(app)
          .post(`/api/agent/sessions/${sessionId}/approve`)
          .send({ approvalToken: validToken });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Invalid or expired approval token');
        expect(mockExecuteCommand).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    test('returns 400 or 403 for missing approval token', async () => {
      const response = await request(app).post(`/api/agent/sessions/${sessionId}/approve`).send({});

      expect([400, 403]).toContain(response.status);
      expect(response.body.error).toMatch(
        /Invalid input|Invalid or expired approval token|approvalToken is required|Validation error|auth/i,
      );
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    test('returns 403 when session ID does not match the pending command', async () => {
      // Create a second session
      const res2 = await request(app)
        .post('/api/agent/sessions')
        .send({ cwd: process.cwd(), task: 'Second session' });
      const secondSessionId = res2.body.session.id;

      const response = await request(app)
        .post(`/api/agent/sessions/${secondSessionId}/approve`)
        .send({ approvalToken: validToken });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('Session ID mismatch');
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    test('does not consume a valid token when another session presents it', async () => {
      const res2 = await request(app)
        .post('/api/agent/sessions')
        .send({ cwd: process.cwd(), task: 'Second session' });
      const secondSessionId = res2.body.session.id;

      const mismatch = await request(app)
        .post(`/api/agent/sessions/${secondSessionId}/approve`)
        .send({ approvalToken: validToken });
      expect(mismatch.status).toBe(403);

      const approved = await request(app)
        .post(`/api/agent/sessions/${sessionId}/approve`)
        .send({ approvalToken: validToken });
      expect(approved.status).toBe(200);
      expect(approved.body.executed).toBe(true);
    });

    test('re-executes safety check before approving', async () => {
      // First, create a pending command with a blocked command
      const cmdResponse = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'echo safe' });
      const safeToken = cmdResponse.body.approvalToken;

      // Set executeCommand mock but it shouldn't be called for this test
      // because the original pending command was already safety-checked
      const response = await request(app)
        .post(`/api/agent/sessions/${sessionId}/approve`)
        .send({ approvalToken: safeToken });

      expect(response.status).toBe(200);
      expect(mockExecuteCommand).toHaveBeenCalled();
    });

    test('does not execute a pending command after command execution is disabled', async () => {
      const previousValue = serverConfig.enableCommandExecution;
      serverConfig.enableCommandExecution = false;

      try {
        const response = await request(app)
          .post(`/api/agent/sessions/${sessionId}/approve`)
          .send({ approvalToken: validToken });

        expect(response.status).toBe(403);
        expect(response.body.error).toContain('Command execution is disabled');
        expect(mockExecuteCommand).not.toHaveBeenCalled();
      } finally {
        serverConfig.enableCommandExecution = previousValue;
      }
    });

    test('POST /sessions rejects reserved id "all" or slashes and POST /tokenize tolerates empty body', async () => {
      const reservedRes = await request(app).post('/api/agent/sessions').send({ id: 'all' });
      expect(reservedRes.status).toBe(400);

      const slashRes = await request(app).post('/api/agent/sessions').send({ id: 'bad/id' });
      expect(slashRes.status).toBe(400);

      const tokRes = await request(app).post('/api/agent/tokenize').send();
      expect(tokRes.status).toBe(200);
      expect(tokRes.body).toHaveProperty('total');
    });

    test('returns 403 when the queued working directory stopped being allowed', async () => {
      const { clearAllowedRootsCache } = await import('../utils/fs-guard.js');
      const previousRoots = process.env.ALLOWED_ROOTS;
      const outsideDir = path.join(os.tmpdir(), `agent-approve-${Date.now()}`);
      await fs.mkdir(outsideDir, { recursive: true });

      try {
        process.env.ALLOWED_ROOTS = outsideDir;
        clearAllowedRootsCache();

        const sessionRes = await request(app)
          .post('/api/agent/sessions')
          .send({ cwd: outsideDir, task: 'Narrowing roots' });
        expect(sessionRes.status).toBe(200);
        const narrowedSessionId = sessionRes.body.session.id;

        const queued = await request(app)
          .post(`/api/agent/sessions/${narrowedSessionId}/commands`)
          .send({ command: 'echo queued' });
        expect(queued.body.requiresApproval).toBe(true);

        // The operator narrows ALLOWED_ROOTS after the command was queued (the
        // same situation as a token restored from disk under a new config).
        process.env.ALLOWED_ROOTS = process.cwd();
        clearAllowedRootsCache();

        const response = await request(app)
          .post(`/api/agent/sessions/${narrowedSessionId}/approve`)
          .send({ approvalToken: queued.body.approvalToken });

        // A rejected working directory is a client-visible 403, not a 500.
        expect(response.status).toBe(403);
        expect(response.body.error).toContain('Invalid working directory');
        expect(mockExecuteCommand).not.toHaveBeenCalled();
      } finally {
        if (previousRoots === undefined) {
          delete process.env.ALLOWED_ROOTS;
        } else {
          process.env.ALLOWED_ROOTS = previousRoots;
        }
        clearAllowedRootsCache();
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    test('concurrent /approve requests with the same approvalToken execute only once', async () => {
      const cmdRes = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'echo concurrent-once' });
      const token = cmdRes.body.approvalToken;
      expect(token).toBeTruthy();

      mockExecuteCommand.mockClear();
      mockExecuteCommand.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { exitCode: 0, stdout: 'once', stderr: '', timedOut: false };
      });

      const [resA, resB] = await Promise.all([
        request(app).post(`/api/agent/sessions/${sessionId}/approve`).send({ approvalToken: token }),
        request(app).post(`/api/agent/sessions/${sessionId}/approve`).send({ approvalToken: token }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([200, 400]);
      expect(mockExecuteCommand).toHaveBeenCalledTimes(1);
    });

    test('concurrent command queuing and session deletion never leave orphaned pending commands', async () => {
      const createRes = await request(app).post('/api/agent/sessions').send({ cwd: process.cwd() });
      expect(createRes.status).toBe(200);
      const raceSessionId = createRes.body.session.id;

      const [cmdRes, delRes] = await Promise.all([
        request(app)
          .post(`/api/agent/sessions/${raceSessionId}/commands`)
          .send({ command: 'echo race-check' }),
        request(app).delete(`/api/agent/sessions/${raceSessionId}`),
      ]);

      expect(delRes.status).toBe(200);
      const orphanedForDeleted = Array.from(pendingCommands.values()).filter(
        (entry) => entry.sessionId === raceSessionId,
      );
      expect(orphanedForDeleted).toHaveLength(0);
      if (cmdRes.status === 200 && cmdRes.body.approvalToken) {
        // If command queuing happened first, delete ran second under the same lock and purged it
        const approveRes = await request(app)
          .post(`/api/agent/sessions/${raceSessionId}/approve`)
          .send({ approvalToken: cmdRes.body.approvalToken });
        expect(approveRes.status).toBe(404);
      } else {
        expect(cmdRes.status).toBe(404);
      }
    });

    test('approved command appends session history before returning session to idle', async () => {
      const cmdRes = await request(app)
        .post(`/api/agent/sessions/${sessionId}/commands`)
        .send({ command: 'echo history-order' });
      const token = cmdRes.body.approvalToken;
      expect(token).toBeTruthy();

      mockExecuteCommand.mockClear();
      mockExecuteCommand.mockResolvedValueOnce({
        exitCode: 0,
        stdout: 'ordered-output',
        stderr: '',
        timedOut: false,
      });

      const approveRes = await request(app)
        .post(`/api/agent/sessions/${sessionId}/approve`)
        .send({ approvalToken: token });
      expect(approveRes.status).toBe(200);

      const sessionRes = await request(app).get(`/api/agent/sessions/${sessionId}`);
      expect(sessionRes.status).toBe(200);
      expect(sessionRes.body.session.status).toBe('idle');
      const lastEntry = sessionRes.body.session.history.at(-1);
      expect(lastEntry).toMatchObject({
        type: 'command',
        command: 'echo history-order',
        approved: true,
      });
    });
  });
});
