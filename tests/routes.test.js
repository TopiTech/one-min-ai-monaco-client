import { jest } from '@jest/globals';
import request from 'supertest';

// Mock the api-client module before importing anything that uses it
jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(),
  extractText: jest.fn((data) => {
    if (!data) return '';
    if (typeof data.result === 'string') return data.result;
    if (data.aiRecord?.aiRecordDetail?.resultObject) return data.aiRecord.aiRecordDetail.resultObject;
    return JSON.stringify(data);
  }),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((data) => {
    const key = data?.asset?.key || data?.fileContent?.path || '';
    return { key, url: key ? `https://asset.1min.ai/${key}` : '', raw: data };
  }),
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

// Re-import mocked client and other helpers after mocking
const { callOneMin } = await import('../utils/api-client.js');
const { createTestApp, testPayloads, mockResponses } = await import('./test-helper.js');

describe('AI Routes Integration Tests', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = createTestApp();
    process.env.ONE_MIN_AI_API_KEY = 'test-api-key';
  });

  describe('GET /api/models', () => {
    test('should return available models lists', async () => {
      const response = await request(app).get('/api/models');

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('chatModels');
      expect(response.body).toHaveProperty('codeModels');
      expect(response.body).toHaveProperty('imageModels');
    });
  });

  describe('POST /api/chat', () => {
    test('should call callOneMin and return chat response data', async () => {
      callOneMin.mockResolvedValue(mockResponses.chat);

      const response = await request(app).post('/api/chat').send(testPayloads.chat);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockResponses.chat);
      expect(callOneMin).toHaveBeenCalledWith('/api/chat-with-ai', expect.any(Object));
    });

    test('should return 400 if prompt is missing or empty', async () => {
      const response = await request(app).post('/api/chat').send({ model: 'gpt-4o-mini' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('prompt is required');
    });

    test.each([
      ['numOfSite', 0, 'numOfSite must be a number between 1 and 10'],
      ['numOfSite', 11, 'numOfSite must be a number between 1 and 10'],
      ['maxWord', 99, 'maxWord must be a number between 100 and 10000'],
      ['maxWord', 10001, 'maxWord must be a number between 100 and 10000'],
    ])('should reject out-of-range web-search %s', async (field, value, expectedError) => {
      const response = await request(app)
        .post('/api/chat')
        .send({ ...testPayloads.chat, webSearch: true, [field]: value });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(expectedError);
      expect(callOneMin).not.toHaveBeenCalled();
    });

    test('stream endpoint should preserve upstream JSON error status instead of returning SSE 200', async () => {
      callOneMin.mockResolvedValue({
        ok: false,
        status: 422,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ error: { message: 'Invalid prompt object' } }),
      });

      const response = await request(app).post('/api/chat/stream').send(testPayloads.chat);

      expect(response.status).toBe(422);
      expect(response.body.error).toBe('1min.ai API error: 422');
      // SSE-2: The server now exposes the actual upstream error message
      // instead of the generic "Upstream API Error" placeholder.
      expect(response.body.details).toBe('Invalid prompt object');
    });

    test('stream endpoint should buffer fragmented SSE result events and emit final-result once complete', async () => {
      const encoder = new TextEncoder();
      const chunks = [
        'event: content\n',
        'data: {"content":"Hel"}\n\n',
        'event: result\n',
        'data: {"aiRecord":{"aiRecordDetail":{"resultObject":"Hello"}}}',
        '\n\n',
        'data: [DONE]\n\n',
      ];
      callOneMin.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
      });

      const response = await request(app).post('/api/chat/stream').send(testPayloads.chat);

      expect(response.status).toBe(200);
      expect(response.text).toContain('event: content');
      expect(response.text).toContain('event: final-result');
      expect(response.text).not.toContain('event: result\n');
      expect(response.text).toContain('resultObject":"Hello"');
    });

    test('stream endpoint normalizes CRLF result events without leaving trailing CR on event line', async () => {
      const encoder = new TextEncoder();
      const chunks = [
        'event:content\r\ndata: {"content":"A"}\r\n\r\n',
        'event:result\r\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":"AB"}}}\r\n\r\n',
        'data: [DONE]\r\n\r\n',
      ];
      callOneMin.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
      });

      const response = await request(app).post('/api/chat/stream').send(testPayloads.chat);

      expect(response.status).toBe(200);
      expect(response.text).toContain('event: final-result\n');
      expect(response.text).not.toContain('event: final-result\r');
    });
  });

  describe('POST /api/images/generate', () => {
    test('should return generated image response', async () => {
      callOneMin.mockResolvedValue(mockResponses.image);

      const response = await request(app).post('/api/images/generate').send(testPayloads.image);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockResponses.image);
      expect(callOneMin).toHaveBeenCalledWith('/api/features', expect.any(Object));
    });

    test('should return 400 if image prompt is missing', async () => {
      const response = await request(app).post('/api/images/generate').send({ model: 'gpt-image-2' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('prompt is required');
    });
  });

  describe('POST /api/code/generate', () => {
    test('should return generated code response', async () => {
      callOneMin.mockResolvedValue(mockResponses.code);

      const response = await request(app).post('/api/code/generate').send(testPayloads.codeGenerate);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockResponses.code);
      expect(callOneMin).toHaveBeenCalledWith(
        '/api/features?isStreaming=true',
        expect.objectContaining({
          body: expect.stringContaining('"type":"CODE_GENERATOR"'),
          raw: true,
        }),
      );

      const sentBody = JSON.parse(callOneMin.mock.calls.at(-1)[1].body);
      expect(sentBody.promptObject).toEqual(
        expect.objectContaining({
          prompt: expect.stringContaining('User instruction:'),
          webSearch: false,
        }),
      );
      // Per 1min.ai CODE_GENERATOR docs, webSearch/numOfSite/maxWord live
      // directly on promptObject — there should be no `settings` wrapper.
      expect(sentBody.promptObject).not.toHaveProperty('settings');
    });

    test('should return 400 if instruction is missing', async () => {
      const response = await request(app).post('/api/code/generate').send({ code: 'console.log()' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('instruction is required');
    });
  });

  describe('POST /api/assets/upload', () => {
    test('should not return raw upstream payload', async () => {
      callOneMin.mockResolvedValue({
        asset: { key: 'uploads/test.txt' },
      });

      const response = await request(app)
        .post('/api/assets/upload')
        .attach('asset', Buffer.from('hello'), { filename: 'test.txt', contentType: 'text/plain' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        key: 'uploads/test.txt',
        url: 'https://asset.1min.ai/uploads/test.txt',
      });
      expect(response.body).not.toHaveProperty('raw');
    });
  });

  describe('POST /api/code/autocomplete', () => {
    test('should return suggestion code', async () => {
      callOneMin.mockResolvedValue({
        result: 'console.log("world");',
      });

      const response = await request(app).post('/api/code/autocomplete').send(testPayloads.codeAutocomplete);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('suggestion');
      expect(response.body.suggestion).toBe('console.log("world");');
      expect(callOneMin).toHaveBeenCalledWith(
        '/api/features?isStreaming=true',
        expect.objectContaining({
          body: expect.stringContaining('"type":"CODE_GENERATOR"'),
          raw: true,
        }),
      );
    });

    test('should raise max_completion_tokens floor for reasoning models in OpenAI-compat autocomplete', async () => {
      callOneMin.mockResolvedValue({
        choices: [{ message: { content: 'return x * 2;' } }],
      });

      const response = await request(app)
        .post('/api/code/autocomplete')
        .send({
          ...testPayloads.codeAutocomplete,
          model: 'o3-mini',
          useOpenAiCompat: true,
        });

      expect(response.status).toBe(200);
      expect(response.body.suggestion).toBe('return x * 2;');
      expect(callOneMin).toHaveBeenCalledWith(
        '/openai/v1/chat/completions',
        expect.objectContaining({
          method: 'POST',
        }),
      );
      const sentPayload = JSON.parse(callOneMin.mock.calls.at(-1)[1].body);
      expect(sentPayload.max_completion_tokens).toBe(4096);
    });
  });

  describe('POST /api/code/inline-chat', () => {
    test('should call CODE_GENERATOR through the streaming feature endpoint', async () => {
      callOneMin.mockResolvedValue({
        result: 'return a + b;',
      });

      const response = await request(app).post('/api/code/inline-chat').send({
        prompt: 'simplify this return statement',
        code: 'function add(a, b) {\n  return Number(a) + Number(b);\n}',
        line: 2,
        column: 3,
        fileName: 'math.js',
        language: 'javascript',
      });

      expect(response.status).toBe(200);
      expect(response.body.code).toBe('return a + b;');
      expect(callOneMin).toHaveBeenCalledWith(
        '/api/features?isStreaming=true',
        expect.objectContaining({
          body: expect.stringContaining('"type":"CODE_GENERATOR"'),
          raw: true,
        }),
      );
    });

    // M-3: The line/column schema is now strictly numeric. These tests
    // confirm that non-numeric, out-of-range, and missing values are
    // rejected with a 400, instead of being silently coerced to NaN.
    test('rejects non-numeric line in /api/code/inline-chat', async () => {
      const response = await request(app).post('/api/code/inline-chat').send({
        prompt: 'simplify this',
        code: 'return 1;',
        line: 'abc',
        column: 1,
      });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/finite numbers|integers/);
    });

    test('rejects line values that exceed the maximum in /api/code/inline-chat', async () => {
      const response = await request(app).post('/api/code/inline-chat').send({
        prompt: 'simplify this',
        code: 'return 1;',
        line: 2_000_000,
        column: 1,
      });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/<= 1000000/);
    });

    test('rejects column values that are below the minimum in /api/code/inline-chat', async () => {
      const response = await request(app).post('/api/code/inline-chat').send({
        prompt: 'simplify this',
        code: 'return 1;',
        line: 1,
        column: 0,
      });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/>= 1/);
    });
  });

  describe('POST /api/code/autocomplete line/column validation', () => {
    test('rejects non-numeric line in /api/code/autocomplete', async () => {
      const response = await request(app).post('/api/code/autocomplete').send({
        code: 'return 1;',
        line: 'not-a-number',
        column: 1,
      });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/finite numbers|integers/);
    });

    test('rejects missing line/column in /api/code/autocomplete', async () => {
      const response = await request(app).post('/api/code/autocomplete').send({
        code: 'return 1;',
      });
      expect(response.status).toBe(400);
      // Either the missing-line or missing-code message is acceptable
      expect(typeof response.body.error).toBe('string');
      expect(response.body.error.length).toBeGreaterThan(0);
    });

    test('accepts numeric string for line/column and coerces to number', async () => {
      callOneMin.mockResolvedValue({ result: 'x' });
      const response = await request(app).post('/api/code/autocomplete').send({
        code: 'return 1;',
        line: '5',
        column: '1',
      });
      expect(response.status).toBe(200);
    });
  });

  describe('POST /api/images/text-editor', () => {
    test('should return edited image response', async () => {
      callOneMin.mockResolvedValue({
        aiRecord: {
          uuid: 'edit-uuid-123',
          aiRecordDetail: {
            resultObject: ['images/edited-result.png'],
          },
        },
      });

      const response = await request(app).post('/api/images/text-editor').send({
        imageUrl: 'images/source.png',
        prompt: 'change background to sunset',
        model: 'gpt-image-2',
      });

      expect(response.status).toBe(200);
      expect(callOneMin).toHaveBeenCalledWith('/api/features', expect.any(Object));
    });

    test('should normalize various imageUrl formats to relative asset key before calling 1min.ai features', async () => {
      const mockResult = {
        aiRecord: {
          uuid: 'edit-uuid-123',
          aiRecordDetail: { resultObject: ['images/edited-result.png'] },
        },
      };

      const imageUrlsToTest = [
        // S3 path-style URL
        'https://s3.us-east-1.amazonaws.com/asset.1min.ai/images/docusaurus.png?X-Amz-Signature=123',
        // Direct domain / Virtual-host style URL
        'https://asset.1min.ai/images/docusaurus.png',
        // Local proxy URL
        '/api/assets/proxy?key=images%2Fdocusaurus.png',
        // Local proxy with nested S3 URL
        '/api/assets/proxy?url=https%3A%2F%2Fs3.us-east-1.amazonaws.com%2Fasset.1min.ai%2Fimages%2Fdocusaurus.png',
        // Relative key
        'images/docusaurus.png',
        // Relative key with leading slash
        '/images/docusaurus.png',
      ];

      for (const imgUrl of imageUrlsToTest) {
        callOneMin.mockReset();
        callOneMin.mockResolvedValue(mockResult);

        const response = await request(app).post('/api/images/text-editor').send({
          imageUrl: imgUrl,
          prompt: 'change background to sunset',
          model: 'gpt-image-2',
        });

        expect(response.status).toBe(200);
        expect(callOneMin).toHaveBeenCalledTimes(1);
        const sentPayload = JSON.parse(callOneMin.mock.calls[0][1].body);
        expect(sentPayload.promptObject.imageUrl).toBe('images/docusaurus.png');
      }
    });

    test('should return 400 if imageUrl is missing', async () => {
      const response = await request(app)
        .post('/api/images/text-editor')
        .send({ prompt: 'edit', model: 'gpt-image-2' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('imageUrl');
    });

    test('should return 400 if WxH size is malformed for gpt-image', async () => {
      const response = await request(app).post('/api/images/text-editor').send({
        imageUrl: 'images/source.png',
        prompt: 'edit',
        model: 'gpt-image-2',
        size: 'invalid-size',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('size must be in WxH format');
    });
  });

  describe('POST /api/agent/chat', () => {
    test('should accept prompt string and return agent response using CODE_GENERATOR', async () => {
      callOneMin.mockResolvedValue({
        result: 'I will fix this bug.',
      });

      const response = await request(app).post('/api/agent/chat').send({
        prompt: 'Fix the bug in the code',
        model: 'claude-sonnet-4-6',
        webSearch: false,
      });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('text');
      expect(response.body.text).toBe('I will fix this bug.');
      expect(response.body).toHaveProperty('raw');
      expect(callOneMin).toHaveBeenCalledWith('/api/features?isStreaming=true', expect.any(Object));
      expect(callOneMin.mock.calls.at(-1)[1]).toMatchObject({ raw: true });

      // Verify payload uses CODE_GENERATOR type
      const sentBody = JSON.parse(callOneMin.mock.calls.at(-1)[1].body);
      expect(sentBody.type).toBe('CODE_GENERATOR');
      expect(sentBody.model).toBe('claude-sonnet-4-6');
      expect(sentBody).not.toHaveProperty('conversationId');
      expect(sentBody.promptObject).toBeDefined();
      expect(sentBody.promptObject.prompt).toBe('Fix the bug in the code');
      // CODE_GENERATOR uses flat webSearch on promptObject (no settings wrapper)
      expect(sentBody.promptObject.webSearch).toBe(false);
      expect(sentBody.promptObject).not.toHaveProperty('settings');
    });

    test('should accept messages array and flatten into prompt', async () => {
      callOneMin.mockResolvedValue({
        result: 'Based on the conversation, here is the fix.',
      });

      const response = await request(app)
        .post('/api/agent/chat')
        .send({
          messages: [
            { role: 'user', content: 'Read the file utils/helper.js' },
            { role: 'assistant', content: 'I read the file. It exports an add function.' },
            { role: 'user', content: 'Add a multiply function' },
          ],
          model: 'claude-sonnet-4-6',
        });

      expect(response.status).toBe(200);
      expect(response.body.text).toBe('Based on the conversation, here is the fix.');

      // Verify that the flattened prompt contains role markers and uses CODE_GENERATOR
      const sentBody = JSON.parse(callOneMin.mock.calls.at(-1)[1].body);
      expect(sentBody.type).toBe('CODE_GENERATOR');
      expect(sentBody).not.toHaveProperty('conversationId');
      expect(sentBody.promptObject.prompt).toContain('<message role="user">');
      expect(sentBody.promptObject.prompt).toContain('<message role="assistant">');
      expect(sentBody.promptObject.prompt).toContain('Read the file');
      expect(sentBody.promptObject.prompt).toContain('Add a multiply function');
    });

    test('should return 400 when both prompt and messages are missing', async () => {
      const response = await request(app).post('/api/agent/chat').send({ model: 'claude-sonnet-4-6' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('prompt');
    });

    test('should return 400 when messages is an empty array', async () => {
      const response = await request(app)
        .post('/api/agent/chat')
        .send({ messages: [], model: 'claude-sonnet-4-6' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('prompt');
    });

    test('should reject oversized agent prompts and message batches', async () => {
      const oversizedPrompt = await request(app)
        .post('/api/agent/chat')
        .send({ prompt: 'x'.repeat(50001), model: 'claude-sonnet-4-6' });
      expect(oversizedPrompt.status).toBe(400);

      const oversizedMessages = await request(app)
        .post('/api/agent/chat')
        .send({
          messages: Array.from({ length: 101 }, () => ({ role: 'user', content: 'x' })),
          model: 'claude-sonnet-4-6',
        });
      expect(oversizedMessages.status).toBe(400);
    });

    test('should not include conversationId in payload (CODE_GENERATOR has no conversation concept)', async () => {
      callOneMin.mockResolvedValue({
        result: 'ok',
      });

      const response = await request(app).post('/api/agent/chat').send({
        prompt: 'Hello',
        conversationId: 'session-123',
      });

      expect(response.status).toBe(200);
      const sentBody = JSON.parse(callOneMin.mock.calls.at(-1)[1].body);
      // CODE_GENERATOR does not use conversation ID
      expect(sentBody).not.toHaveProperty('conversationId');
    });
  });

  describe('GET /api/assets/proxy', () => {
    let originalFetch;
    beforeAll(() => {
      originalFetch = global.fetch;
    });
    afterAll(() => {
      global.fetch = originalFetch;
    });

    test('should proxy asset from 1min.ai and return it', async () => {
      const mockResponseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('fake image data'));
          controller.close();
        },
      });
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        body: mockResponseBody,
      });

      const response = await request(app).get('/api/assets/proxy').query({ key: 'images/test.png' });

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      const receivedText = response.text || (response.body && response.body.toString()) || '';
      expect(receivedText).toBe('fake image data');
      expect(global.fetch).toHaveBeenCalledWith(
        'https://asset.1min.ai/images/test.png',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    test('should reject oversized upstream assets by Content-Length', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({
          'content-type': 'image/png',
          'content-length': String(50 * 1024 * 1024 + 1),
        }),
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      });

      const response = await request(app).get('/api/assets/proxy').query({ key: 'images/too-large.png' });

      expect(response.status).toBe(413);
      expect(response.body.error).toContain('too large');
    });

    test('should return 504 when upstream asset fetch is aborted', async () => {
      const abortError = new Error('aborted');
      abortError.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValue(abortError);

      const response = await request(app).get('/api/assets/proxy').query({ key: 'images/slow.png' });

      expect(response.status).toBe(504);
      expect(response.body.error).toContain('timed out');
    });

    test('should reject untrusted hosts', async () => {
      const response = await request(app)
        .get('/api/assets/proxy')
        .query({ url: 'https://evil.com/malicious.png' });

      expect(response.status).toBe(403);
      expect(response.body.error).toContain('Untrusted asset host');
    });

    test('should reject untrusted Amazon S3 hosts', async () => {
      const response = await request(app)
        .get('/api/assets/proxy')
        .query({ url: 'https://evil-bucket.s3.amazonaws.com/malicious.png' });

      expect(response.status).toBe(403);
      expect(response.body.error).toContain('Untrusted asset host');
    });

    test('should allow path-style Amazon S3 URLs for trusted bucket', async () => {
      const mockResponseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('fake s3 image data'));
          controller.close();
        },
      });
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        body: mockResponseBody,
      });

      const response = await request(app)
        .get('/api/assets/proxy')
        .query({ url: 'https://s3.us-east-1.amazonaws.com/asset.1min.ai/images/test.png' });

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      const receivedText = response.text || (response.body && response.body.toString()) || '';
      expect(receivedText).toBe('fake s3 image data');
      expect(global.fetch).toHaveBeenCalledWith(
        'https://s3.us-east-1.amazonaws.com/asset.1min.ai/images/test.png',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    test('should reject path-style Amazon S3 URLs for untrusted bucket', async () => {
      const response = await request(app)
        .get('/api/assets/proxy')
        .query({ url: 'https://s3.us-east-1.amazonaws.com/evil-bucket/malicious.png' });

      expect(response.status).toBe(403);
      expect(response.body.error).toContain('Untrusted asset host');
    });

    test('should return 400 for invalid URL format', async () => {
      const response = await request(app).get('/api/assets/proxy').query({ url: ':::not-a-valid-url:::' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('Invalid URL format');
    });

    test('should return 400 for unsupported URL protocol', async () => {
      const response = await request(app).get('/api/assets/proxy').query({ url: 'file:///etc/passwd' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('Only http and https protocols are supported');
    });

    test('should block redirect to untrusted host', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
      });

      const response = await request(app).get('/api/assets/proxy').query({ key: 'images/redirect-ssrf.png' });

      expect(response.status).toBe(403);
      expect(response.body.error).toContain('Untrusted redirect host');
    });

    test('should follow redirect to trusted host', async () => {
      const mockResponseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('redirected image data'));
          controller.close();
        },
      });

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          status: 302,
          ok: false,
          headers: new Headers({
            location: 'https://s3.us-east-1.amazonaws.com/asset.1min.ai/images/target.png',
          }),
        })
        .mockResolvedValueOnce({
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'image/png' }),
          body: mockResponseBody,
        });

      const response = await request(app).get('/api/assets/proxy').query({ key: 'images/source.png' });

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    test('should reject repeated array query params with 400 and cancel redirect body', async () => {
      const arrayRes = await request(app).get('/api/assets/proxy?key=a.png&key=b.png');
      expect(arrayRes.status).toBe(400);

      const redirectCancel = jest.fn(async () => {});
      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
        body: { cancel: redirectCancel },
      });

      const res = await request(app).get('/api/assets/proxy').query({ key: 'images/redirect.png' });
      expect(res.status).toBe(403);
      expect(redirectCancel).toHaveBeenCalledTimes(1);
    });
  });

  describe('SSE ordering, code fences, and strict numeric coercion', () => {
    test('holds data: [DONE] until after event: final-result even when upstream sends [DONE] directly', async () => {
      const encoder = new TextEncoder();
      const chunks = [
        'event: content\ndata: {"content":"chunk"}\n\n',
        'data: [DONE]\n\n',
        'event: result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":"done-text"}}}\n\n',
      ];
      callOneMin.mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        }),
      });

      const response = await request(app).post('/api/chat/stream').send(testPayloads.chat);
      expect(response.status).toBe(200);
      const finalIdx = response.text.indexOf('event: final-result');
      const doneIdx = response.text.indexOf('data: [DONE]');
      expect(finalIdx).toBeGreaterThan(-1);
      expect(doneIdx).toBeGreaterThan(finalIdx);
    });

    test('POST /api/code/autocomplete strips CRLF and c++ fenced code blocks cleanly', async () => {
      callOneMin.mockResolvedValueOnce({
        result: '```c++\r\nint x = 42;\r\n```',
      });

      const response = await request(app).post('/api/code/autocomplete').send({
        code: 'int main() {\n  ',
        line: 2,
        column: 3,
      });
      expect(response.status).toBe(200);
      expect(response.body.suggestion).toBe('int x = 42;\r\n');
    });

    test('treats null optional numeric params as omitted instead of 0 and rejects boolean values', async () => {
      callOneMin.mockResolvedValue({
        aiRecord: { aiRecordDetail: { resultObject: ['ok'] } },
      });

      const okChat = await request(app).post('/api/chat').send({
        prompt: 'hello',
        numOfSite: null,
        maxWord: null,
        maxTokens: null,
      });
      expect(okChat.status).toBe(200);

      const badChat = await request(app).post('/api/chat').send({
        prompt: 'hello',
        numOfSite: true,
      });
      expect(badChat.status).toBe(400);

      const badImage = await request(app).post('/api/images/generate').send({
        prompt: 'cat',
        num_outputs: true,
      });
      expect(badImage.status).toBe(400);

      const badEditorFormat = await request(app).post('/api/images/text-editor').send({
        imageUrl: 'images/a.png',
        prompt: 'edit',
        output_format: 'bmp',
      });
      expect(badEditorFormat.status).toBe(400);
    });

    test('defers event: done until after event: final-result and emits final-result on non-streaming fallback', async () => {
      const encoder = new TextEncoder();
      const chunks = [
        'event: content\ndata: {"content":"chunk"}\n\n',
        'event: done\ndata: {}\n\n',
        'event: result\ndata: {"aiRecord":{"aiRecordDetail":{"resultObject":"done-text"}}}\n\n',
      ];
      callOneMin.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        }),
      });

      const sseRes = await request(app).post('/api/chat/stream').send(testPayloads.chat);
      expect(sseRes.status).toBe(200);
      const finalIdx = sseRes.text.indexOf('event: final-result');
      const doneIdx = sseRes.text.indexOf('event: done');
      expect(finalIdx).toBeGreaterThan(-1);
      expect(doneIdx).toBeGreaterThan(finalIdx);

      callOneMin.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          aiRecord: { aiRecordDetail: { resultObject: ['json fallback text'] } },
        }),
      });
      const jsonFallbackRes = await request(app).post('/api/chat/stream').send(testPayloads.chat);
      expect(jsonFallbackRes.status).toBe(200);
      expect(jsonFallbackRes.text).toContain('event: final-result');
      expect(jsonFallbackRes.text).not.toContain('event: result\n');
    });

    test('POST /api/code/inline-chat accepts empty file content', async () => {
      callOneMin.mockResolvedValueOnce({ result: '// generated code' });
      const res = await request(app).post('/api/code/inline-chat').send({
        prompt: 'Add hello world',
        code: '',
        line: 1,
        column: 1,
        fileName: 'empty.js',
        language: 'javascript',
      });
      expect(res.status).toBe(200);
      expect(res.body.code).toContain('generated code');
    });

    test('booleanFlagInput strictly validates boolean values and rejects arbitrary non-boolean types', async () => {
      for (const badValue of ['yes', 123, { flag: true }, ['true']]) {
        const res = await request(app).post('/api/chat').send({
          prompt: 'hello',
          webSearch: badValue,
        });
        expect(res.status).toBe(400);
      }

      callOneMin.mockResolvedValue({ result: 'ok' });
      const strFalse = await request(app).post('/api/chat').send({
        prompt: 'hello',
        webSearch: 'false',
        history: 'false',
      });
      expect(strFalse.status).toBe(200);
      expect(callOneMin).toHaveBeenLastCalledWith(
        '/api/chat-with-ai',
        expect.objectContaining({
          body: expect.stringContaining('"webSearch":false'),
        }),
      );
    });

    test('/api/chat/stream scrubs secret tokens from upstream error details and handles +json fallback content-types', async () => {
      callOneMin.mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            error: { message: 'Invalid token Bearer super-secret-upstream-token for test-api-key' },
          }),
      });
      const errRes = await request(app).post('/api/chat/stream').send(testPayloads.chat);
      expect(errRes.status).toBe(400);
      expect(errRes.body.details).not.toContain('super-secret-upstream-token');
      expect(errRes.body.details).not.toContain('test-api-key');

      callOneMin.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'Application/vnd.api+json; charset=utf-8' }),
        text: async () =>
          JSON.stringify({
            aiRecord: { aiRecordDetail: { resultObject: ['plus-json fallback'] } },
          }),
      });
      const plusJsonRes = await request(app).post('/api/chat/stream').send(testPayloads.chat);
      expect(plusJsonRes.status).toBe(200);
      expect(plusJsonRes.text).toContain('plus-json fallback');
    });

    test('rejects aggregate oversized messages, non-string prompt objects, and handles /code/run edge cases', async () => {
      // Non-string prompt must return 400 instead of coercing "[object Object]"
      const objPromptRes = await request(app)
        .post('/api/chat')
        .send({ prompt: { bad: true } });
      expect(objPromptRes.status).toBe(400);

      // Aggregate messages > 200,000 chars must return 400
      const bigMessages = Array.from({ length: 5 }, () => ({ role: 'user', content: 'x'.repeat(45000) }));
      const bigMsgRes = await request(app).post('/api/chat').send({ messages: bigMessages });
      expect(bigMsgRes.status).toBe(400);

      // /code/run with code: "", uppercase extension, and missing parent dir
      const { serverConfig } = await import('../config/server.js');
      const prevRun = serverConfig.enableCodeRun;
      serverConfig.enableCodeRun = true;
      try {
        const emptyCodeRes = await request(app).post('/api/code/run').send({
          code: '',
          language: 'javascript',
          extension: 'JS',
        });
        expect(emptyCodeRes.status).toBe(200);
        expect(emptyCodeRes.body.exitCode).toBe(0);

        const missingDirRes = await request(app).post('/api/code/run').send({
          filePath: 'nonexistent-parent-dir-xyz/app.js',
          code: 'console.log(1)',
          language: 'javascript',
        });
        expect(missingDirRes.status).toBe(404);

        const uppercaseLangRes = await request(app).post('/api/code/run').send({
          code: 'console.log("ok")',
          language: 'JavaScript',
        });
        expect(uppercaseLangRes.status).toBe(200);
        expect(uppercaseLangRes.body.timedOut).toBe(false);
        expect(uppercaseLangRes.body.stdout).toContain('ok');

        const dirTargetRes = await request(app).post('/api/code/run').send({
          filePath: '.',
          language: 'javascript',
        });
        expect(dirTargetRes.status).toBe(400);
      } finally {
        serverConfig.enableCodeRun = prevRun;
      }

      // Trailing-dot/space source map paths are blocked (403)
      const mapRes = await request(app).get('/app.js.map.');
      expect(mapRes.status).toBe(403);

      // Overlong model id in chat stream fails validation cleanly
      const longModelRes = await request(app)
        .post('/api/chat/stream')
        .send({ prompt: 'hi', model: 'm'.repeat(205) });
      expect(longModelRes.status).toBe(400);
    });

    test('trims optional conversationId/brandVoiceId/model and rejects non-string types cleanly', async () => {
      // Whitespace-only conversationId/brandVoiceId collapse to undefined so 1forall does not reject them
      const prevEnvKey = process.env.ONE_FOR_ALL_API_KEY;
      const prevFetch = globalThis.fetch;
      process.env.ONE_FOR_ALL_API_KEY = 'sk_test_trim';
      globalThis.fetch = jest.fn(
        async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: 'trimmed ok' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      try {
        const res1fa = await request(app).post('/api/chat').send({
          provider: '1forall',
          prompt: 'hello',
          conversationId: '   ',
          brandVoiceId: '   ',
          model: '  openai/gpt-4o-mini  ',
        });
        expect(res1fa.status).toBe(200);
        const sentBody = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
        expect(sentBody.model).toBe('openai/gpt-4o-mini');
      } finally {
        globalThis.fetch = prevFetch;
        if (prevEnvKey === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
        else process.env.ONE_FOR_ALL_API_KEY = prevEnvKey;
      }

      // Surrounding whitespace on 1min conversationId/brandVoiceId is trimmed before upstream call
      callOneMin.mockResolvedValue({ aiRecord: { aiRecordDetail: { resultObject: ['ok'] } } });
      const res1min = await request(app).post('/api/chat').send({
        provider: '1min',
        prompt: 'hello',
        conversationId: '  conv-trimmed-1  ',
        brandVoiceId: '  bv-1  ',
      });
      expect(res1min.status).toBe(200);
      const sent1min = JSON.parse(callOneMin.mock.calls[0][1].body);
      expect(sent1min.promptObject.conversationId).toBe('conv-trimmed-1');
      expect(sent1min.brandVoiceId).toBe('bv-1');

      // Non-string types fail with 400 rather than coercing
      const badTypeRes = await request(app).post('/api/chat').send({
        prompt: 'hello',
        conversationId: 12345,
      });
      expect(badTypeRes.status).toBe(400);
    });
  });
});
