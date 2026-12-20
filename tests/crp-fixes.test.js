/**
 * Regression tests for comprehensive review remediation items (CRP-01 .. CRP-23).
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import request from 'supertest';
import { createApp } from '../server.js';
import { serverConfig } from '../config/server.js';
import { checkCommandSafety } from '../services/command-runner.js';
import { isWriteProtectedPath } from '../utils/fs-guard.js';
import { validateBufferMimeType, detectBinaryContent } from '../utils/mime-guard.js';
import { resolveRequestProviderRaw } from '../providers/index.js';
import { sanitizeLogText, sanitizePayload } from '../utils/sanitize.js';
import { parseWebSearchParams } from '../utils/web-search.js';
import { readSpecificLines } from '../utils/fs-utils.js';
import { assertNoSecretsInStagedDir } from '../scripts/android-prepare.js';
import { parseXMLTags } from '../public/js/utils.js';
import { validateParamValues } from '../services/image-schema.js';

describe('CRP remediation regression tests', () => {
  const savedEnv = {
    APP_PLATFORM: process.env.APP_PLATFORM,
    NODE_ENV: process.env.NODE_ENV,
    TRUST_TLS_PROXY: process.env.TRUST_TLS_PROXY,
    ANDROID_BFF_NONCE: process.env.ANDROID_BFF_NONCE,
  };
  const savedEnableCodeRun = serverConfig.enableCodeRun;

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    serverConfig.enableCodeRun = savedEnableCodeRun;
    jest.restoreAllMocks();
  });

  test('CRP-01: command-runner blocks newly closed git/npm bypasses and preserves safe usage', () => {
    expect(checkCommandSafety('git difftool --extcmd=sh').safe).toBe(false);
    expect(checkCommandSafety('git mergetool --tool=vimdiff').safe).toBe(false);
    expect(checkCommandSafety('git rebase -xecho').safe).toBe(false);
    expect(checkCommandSafety('git -ap status').safe).toBe(false);
    expect(checkCommandSafety('git archive -o out.tar HEAD').safe).toBe(false);
    expect(checkCommandSafety('git format-patch -o out HEAD~1').safe).toBe(false);
    expect(checkCommandSafety('npm pkg set scripts.test=evil').safe).toBe(false);
    expect(checkCommandSafety('npm --prefix /tmp test').safe).toBe(false);
    expect(checkCommandSafety('git log -p -n 1').safe).toBe(true);
    expect(checkCommandSafety('npm --prefix . test').safe).toBe(true);
  });

  test('CRP-05: Android /api/health returns HMAC-SHA256 bootstrap proof header only in Android mode', async () => {
    const nonce = 'test-android-bootstrap-nonce-123456';
    const challenge = '0123456789abcdef0123456789abcdef';
    const expected = crypto.createHmac('sha256', nonce).update(challenge).digest('hex');

    process.env.APP_PLATFORM = 'android';
    process.env.ANDROID_BFF_NONCE = nonce;
    process.env.NODE_ENV = 'test';
    const androidApp = createApp({ requireLocalAuth: false, enableRateLimit: false });
    const androidRes = await request(androidApp).get(`/api/health?challenge=${challenge}`);
    expect(androidRes.status).toBe(200);
    expect(androidRes.headers['x-android-bootstrap-proof']).toBe(expected);

    delete process.env.APP_PLATFORM;
    const desktopApp = createApp({ requireLocalAuth: false, enableRateLimit: false });
    const desktopRes = await request(desktopApp).get(`/api/health?challenge=${challenge}`);
    expect(desktopRes.status).toBe(200);
    expect(desktopRes.headers['x-android-bootstrap-proof']).toBeUndefined();
  });

  test('CRP-06: production TLS-only headers depend on TRUST_TLS_PROXY or req.secure', async () => {
    delete process.env.APP_PLATFORM;
    process.env.NODE_ENV = 'production';
    delete process.env.TRUST_TLS_PROXY;

    const httpApp = createApp({
      requireLocalAuth: true,
      authToken: 'b'.repeat(48),
      enableRateLimit: false,
    });
    const httpRes = await request(httpApp).get('/');
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers['strict-transport-security']).toBeUndefined();
    expect(httpRes.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    const httpCookies = (httpRes.headers['set-cookie'] || []).join(';');
    expect(httpCookies).not.toMatch(/;\s*Secure\b/i);

    process.env.TRUST_TLS_PROXY = 'true';
    const httpsApp = createApp({
      requireLocalAuth: true,
      authToken: 'c'.repeat(48),
      enableRateLimit: false,
    });
    const httpsRes = await request(httpsApp).get('/');
    expect(httpsRes.status).toBe(200);
    expect(httpsRes.headers['strict-transport-security']).toBeDefined();
    expect(httpsRes.headers['content-security-policy']).toContain('upgrade-insecure-requests');
    const httpsCookies = (httpsRes.headers['set-cookie'] || []).join(';');
    expect(httpsCookies).toMatch(/;\s*Secure\b/i);
  });

  test('CRP-07: write-protection covers .vscode and command-runner blocks secret targets', () => {
    expect(isWriteProtectedPath(path.resolve('.vscode/tasks.json'))).toBe(true);
    expect(checkCommandSafety('cat .git/config').safe).toBe(false);
    expect(checkCommandSafety('cat prod.env').safe).toBe(false);
    expect(checkCommandSafety('cat .mimocode/data/api_keys.json').safe).toBe(false);
    expect(checkCommandSafety('cat .commandcode/state.json').safe).toBe(false);
    expect(checkCommandSafety('cat bff_session.token').safe).toBe(false);
  });

  test('CRP-08: MIME guard blocks active SVG and invalid MP3 sync while allowing safe data-* attrs', () => {
    expect(validateBufferMimeType(Buffer.from('<svg><script>alert(1)</script></svg>'), 'image/svg+xml')).toBe(
      false,
    );
    expect(validateBufferMimeType(Buffer.from('<svg onload="x()"></svg>'), 'image/svg+xml')).toBe(false);
    expect(
      validateBufferMimeType(Buffer.from('<svg><a href="javascript:alert(1)">x</a></svg>'), 'image/svg+xml'),
    ).toBe(false);
    expect(validateBufferMimeType(Buffer.from('<svg data-one="1"></svg>'), 'image/svg+xml')).toBe(true);
    expect(validateBufferMimeType(Buffer.from([0xff, 0xff, 0x00, 0x00]), 'audio/mpeg')).toBe(false);
    expect(detectBinaryContent(Buffer.from([0xff, 0xf2, 0x40, 0x00]))).toBe(true);
    expect(detectBinaryContent(Buffer.from([0xff, 0xe3, 0x40, 0x00]))).toBe(true);
  });

  test('CRP-10: resolveRequestProviderRaw prioritizes non-empty body.provider over query.provider', () => {
    expect(resolveRequestProviderRaw({ body: { provider: '1forall' }, query: { provider: '1min' } })).toBe(
      '1forall',
    );
    expect(resolveRequestProviderRaw({ body: { provider: '   ' }, query: { provider: '1forall' } })).toBe(
      '1forall',
    );
    expect(resolveRequestProviderRaw({ body: {}, query: { provider: '1min' } })).toBe('1min');
  });

  test('CRP-21: sanitize, web-search, and readSpecificLines hardenings work', async () => {
    const emojiText = 'a'.repeat(10) + '😀' + 'b'.repeat(5);
    const truncated = sanitizeLogText(emojiText, 11);
    expect(truncated.endsWith('\uD83D')).toBe(false);

    const sanitized = sanitizePayload({
      __bff_session: 'secret-session',
      __bff_csrf: 'secret-csrf',
      id_token: 'secret-id-token',
    });
    expect(sanitized.__bff_session).toBe('[MASKED]');
    expect(sanitized.__bff_csrf).toBe('[MASKED]');
    expect(sanitized.id_token).toBe('[MASKED]');

    expect(parseWebSearchParams({ webSearch: 'off' }).parsedWebSearch).toBe(false);
    expect(() => parseWebSearchParams({ webSearch: {} })).toThrow(/boolean/i);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crp21-'));
    try {
      const crFile = path.join(tmpDir, 'cr.txt');
      await fs.writeFile(crFile, 'line1\rline2\rline3\r', 'utf8');
      const res = await readSpecificLines(crFile, 2, 2, { maxBytes: 12 });
      expect(res).toBe('line2');

      const badUtf8File = path.join(tmpDir, 'bad.bin');
      await fs.writeFile(badUtf8File, Buffer.from([0x61, 0xc3, 0x28, 0x62]));
      await expect(readSpecificLines(badUtf8File, 1, 2, { fatalUtf8: true })).rejects.toMatchObject({
        code: 'INVALID_UTF8',
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('CRP-22: parseXMLTags handles trailing backslash JSON repair and CDATA-safe unclosed tags', () => {
    const parsedJson = parseXMLTags('{"tool":"list_files","params":{"path":"C:\\\\');
    expect(parsedJson.toolCall?.name).toBe('list_files');

    const withCdata = parseXMLTags(
      '<call_tool name="write_file"><parameter name="content"><![CDATA[<finish>keep</finish>]]></parameter>',
    );
    expect(withCdata.toolCall?.name).toBe('write_file');
    expect(withCdata.toolCall?.params?.content).toContain('<finish>keep</finish>');

    const withThought = parseXMLTags('<thought>internal</thought>Final answer text');
    expect(withThought.finish).toBe('Final answer text');
  });

  test('CRP-23: assertNoSecretsInStagedDir rejects case-varied and newly tracked secret files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crp23-'));
    try {
      for (const rel of ['.ENV', '.commandcode', 'api_keys.json', 'bff_session.token']) {
        const subDir = path.join(tmpDir, rel.replace(/[^a-zA-Z0-9]/g, '_'));
        await fs.mkdir(subDir, { recursive: true });
        await fs.writeFile(path.join(subDir, rel), 'secret', 'utf8');
        await expect(assertNoSecretsInStagedDir(subDir)).rejects.toThrow(
          new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
        );
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('CRP-04 & CRP-18: chat stream retry only allows 429 and drawer breakpoint matches 1200px CSS', async () => {
    const chatSrc = await fs.readFile(new URL('../public/js/chat.js', import.meta.url), 'utf8');
    expect(chatSrc).toContain('const RETRYABLE_STREAM_STATUSES = new Set([429]);');
    expect(chatSrc).toContain('Boolean(e?.status)');
    expect(chatSrc).toContain('e?.retryable !== false');

    const appSrc = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(appSrc).toContain('const COMPACT_DRAWER_BREAKPOINT_PX = 1200;');
    expect(appSrc).toContain('syncChatDrawerInert();');
  });

  test('CRP-15: POST /api/code/run rejects language/extension mismatch', async () => {
    serverConfig.enableCodeRun = true;
    const app = createApp({ requireLocalAuth: false, enableRateLimit: false });
    const res = await request(app)
      .post('/api/code/run')
      .send({ filePath: '.', code: 'print(1)', language: 'python', extension: 'js' });
    expect(res.status).toBe(400);
  });

  test('CRP-16: image-schema rejects non-finite output count strings', () => {
    const descriptors = [
      { key: 'num_outputs', type: 'number', allowOther: true, min: 1, max: 4, integer: true },
    ];
    const result = validateParamValues(descriptors, { num_outputs: 'abc' });
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.values.num_outputs).toBeUndefined();
  });
});
