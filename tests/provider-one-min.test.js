import { jest } from '@jest/globals';
import { isFailedResponse, extractFailureMessage } from '../utils/api-client.js';
import { isPendingStatusResponse } from '../utils/http-client.js';
import { buildOneMinVideoPayload } from '../providers/one-min/video.js';
import {
  buildOneMinOpenAiChatPayload,
  isReasoningModel,
  REASONING_MIN_COMPLETION_TOKENS,
  shouldUseOneMinOpenAiCompat,
  supportsSamplingControls,
} from '../providers/one-min/openai-compat.js';
import { normalizeOneMinJobStatus, oneMinProvider } from '../providers/one-min/index.js';

describe('1min.ai provider helpers and latest spec compliance', () => {
  test('isPendingStatusResponse and isFailedResponse distinguish PROCESSING from FAILURE', () => {
    const processing = { aiRecord: { uuid: 'u1', status: 'PROCESSING' } };
    const failure = {
      aiRecord: {
        uuid: 'u2',
        status: 'FAILURE',
        aiRecordDetail: {
          resultObject: {
            code: 'PIAPI_TASK_RESPONSE_ERROR',
            message: 'The piapi service is busy',
          },
        },
      },
    };
    const success = { aiRecord: { uuid: 'u3', status: 'SUCCESS' } };

    expect(isPendingStatusResponse(processing)).toBe(true);
    expect(isFailedResponse(processing)).toBe(false);

    expect(isPendingStatusResponse(failure)).toBe(false);
    expect(isFailedResponse(failure)).toBe(true);
    expect(extractFailureMessage(failure)).toBe('The piapi service is busy');

    expect(isPendingStatusResponse(success)).toBe(false);
    expect(isFailedResponse(success)).toBe(false);
  });

  test('normalizeOneMinJobStatus handles PROCESSING, SUCCESS with temporaryUrl, FAILURE, and null aiRecord', () => {
    expect(
      normalizeOneMinJobStatus({ aiRecord: { uuid: 'j1', status: 'PROCESSING' } }, 'j1', 'video'),
    ).toMatchObject({
      status: 'pending',
      jobId: 'j1',
      provider: '1min',
      kind: 'video',
      urls: [],
    });

    expect(
      normalizeOneMinJobStatus(
        {
          aiRecord: {
            uuid: 'j2',
            status: 'SUCCESS',
            temporaryUrl: 'https://storage.1min.ai/videos/out.mp4?sig=abc',
            aiRecordDetail: { resultObject: ['videos/out.mp4'] },
          },
        },
        'j2',
        'video',
      ),
    ).toMatchObject({
      status: 'completed',
      urls: ['https://storage.1min.ai/videos/out.mp4?sig=abc'],
      temporaryUrl: 'https://storage.1min.ai/videos/out.mp4?sig=abc',
    });

    expect(() => normalizeOneMinJobStatus({ aiRecord: null }, 'missing-id', 'image')).toThrow(
      'Job missing-id not found',
    );

    expect(
      normalizeOneMinJobStatus({ aiRecord: { uuid: 'j3', status: 'IN_PROGRESS' } }, 'j3', 'video'),
    ).toMatchObject({ status: 'pending', jobId: 'j3', urls: [] });

    expect(
      normalizeOneMinJobStatus(
        { aiRecord: { uuid: 'j4', status: 'CANCELLED', aiRecordDetail: { errorMessage: 'User cancelled' } } },
        'j4',
        'video',
      ),
    ).toMatchObject({ status: 'failed', jobId: 'j4', error: 'User cancelled', urls: [] });

    expect(
      normalizeOneMinJobStatus({ aiRecord: { uuid: 'j5' }, error: 'Gateway timeout' }, 'j5', 'image'),
    ).toMatchObject({ status: 'failed', jobId: 'j5', error: 'Gateway timeout', urls: [] });
  });

  test('oneMinProvider.getJob forwards AbortSignal to fetch', async () => {
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.ONE_MIN_AI_API_KEY;
    process.env.ONE_MIN_AI_API_KEY = 'test-1min-signal-key';
    let observedSignal = null;
    globalThis.fetch = jest.fn(async (_url, opts) => {
      observedSignal = opts?.signal;
      return new Response(JSON.stringify({ aiRecord: { uuid: 'sig-1', status: 'IN_PROGRESS' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const controller = new AbortController();
    try {
      const res = await oneMinProvider.getJob('sig-1', 'video', { signal: controller.signal });
      expect(res.status).toBe('pending');
      expect(observedSignal).toBeDefined();
      expect(observedSignal.aborted).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.ONE_MIN_AI_API_KEY;
      else process.env.ONE_MIN_AI_API_KEY = prevKey;
    }
  });

  test('shouldUseOneMinOpenAiCompat routes eligible models and respects webSearch and size limits', () => {
    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'gpt-4.1-mini',
        webSearch: false,
        prompt: 'hello',
      }),
    ).toBe(true);

    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'claude-sonnet-4-6',
        webSearch: false,
        prompt: 'hello',
      }),
    ).toBe(false);

    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'gpt-4.1-mini',
        webSearch: true,
        prompt: 'hello',
      }),
    ).toBe(false);

    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'gpt-4.1-mini',
        webSearch: false,
        prompt: 'x'.repeat(100_001),
      }),
    ).toBe(false);

    // systemPrompt length and slot must also count against OpenAI-compat limits
    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'gpt-4.1-mini',
        webSearch: false,
        systemPrompt: 's'.repeat(90_000),
        prompt: 'x'.repeat(10_001),
      }),
    ).toBe(false);

    expect(
      shouldUseOneMinOpenAiCompat({
        model: 'gpt-4.1-mini',
        webSearch: false,
        systemPrompt: 'sys',
        messages: Array.from({ length: 200 }, (_, i) => ({ role: 'user', content: `m${i}` })),
      }),
    ).toBe(false);
  });

  test('buildOneMinOpenAiChatPayload clamps max_completion_tokens and preserves messages', () => {
    expect(supportsSamplingControls('o3-mini')).toBe(false);
    expect(supportsSamplingControls('gpt-5')).toBe(false);
    expect(supportsSamplingControls('deepseek-flash')).toBe(false);
    expect(supportsSamplingControls('glm-5')).toBe(false);
    expect(supportsSamplingControls('gpt-4.1-mini')).toBe(true);

    const payload = buildOneMinOpenAiChatPayload({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
      maxTokens: 32000,
    });
    expect(payload.max_completion_tokens).toBe(16384);
    expect(payload.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ]);
  });

  test('buildOneMinVideoPayload adapts parameters per model family (Kling, Veo3, Sora, Wan)', () => {
    const kling = buildOneMinVideoPayload({
      model: 'kling',
      prompt: 'cyberpunk street',
      aspect_ratio: '16:9',
      duration: 5,
    });
    expect(kling).toMatchObject({
      type: 'TEXT_TO_VIDEO',
      async: true,
      promptObject: { prompt: 'cyberpunk street', duration: 5, mode: 'std', version: '1.0' },
    });

    const klingI2V = buildOneMinVideoPayload({
      model: 'kling',
      prompt: 'animate',
      imageUrl: 'https://asset.1min.ai/images/src.png',
    });
    expect(klingI2V.type).toBe('IMAGE_TO_VIDEO');
    expect(klingI2V.promptObject.imageUrl).toBe('images/src.png');

    const veo3 = buildOneMinVideoPayload({
      model: 'veo3-video',
      prompt: 'eagle soaring',
      resolution: '1080p',
      audio: true,
    });
    expect(veo3.promptObject).toMatchObject({
      veo3_duration: '8s',
      resolution: '1080p',
      generate_audio: true,
    });

    const sora = buildOneMinVideoPayload({
      model: 'sora-2-pro',
      prompt: 'kite',
      aspect_ratio: '9:16',
      resolution: '1080p',
      duration: 8,
    });
    expect(sora.promptObject).toMatchObject({ seconds: 8, size: '1024x1792' });

    const wan = buildOneMinVideoPayload({
      model: 'wan3.0-video',
      prompt: 'river',
      resolution: '720p',
      aspect_ratio: '16:9',
    });
    expect(wan.promptObject).toMatchObject({ resolution: '720P', ratio: '16:9', audio: true });
  });

  test('Batch 2 one-min provider regressions: codeComplete fallback messages, image size preservation, openai-compat floor/system, numeric video version', async () => {
    const { oneMinProvider } = await import('../providers/one-min/index.js');
    const { buildOneMinImagePayload } = await import('../providers/one-min/images.js');
    const { buildOneMinOpenAiChatPayload } = await import('../providers/one-min/openai-compat.js');

    globalThis.fetch = jest.fn(async (url, opts) => {
      if (String(url).includes('/openai/v1/chat/completions')) {
        return new Response(JSON.stringify({ error: { message: 'not found' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsed = JSON.parse(opts.body);
      return new Response(JSON.stringify({ result: parsed.promptObject.prompt }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const fallbackRes = await oneMinProvider.codeComplete({
      messages: [{ role: 'user', content: 'write fibonacci' }],
      useOpenAiCompat: true,
    });
    expect(fallbackRes.result).toContain('write fibonacci');

    const imgPayload = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'gpt-image-2',
      params: {
        prompt: 'sunset',
        size: '1024x1536',
        aspect_ratio: '16:9',
      },
    });
    expect(imgPayload.size).toBe('1024x1536');

    const compatPayload = buildOneMinOpenAiChatPayload({
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: 'be concise' }],
      prompt: 'hello',
      maxTokens: 100.9,
    });
    expect(compatPayload.max_completion_tokens).toBe(100);
    expect(compatPayload.messages).toEqual([
      { role: 'system', content: 'be concise' },
      { role: 'user', content: 'hello' },
    ]);

    const vidPayload = buildOneMinVideoPayload({
      model: 'kling',
      prompt: 'waves',
      version: 3,
    });
    expect(vidPayload.promptObject.version).toBe('3');
  });

  test('codeComplete rejects OpenAI-compat 200 payload with FAILED status instead of returning error payload as code', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          status: 'FAILED',
          error: { message: 'Upstream moderation failure' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    await expect(
      oneMinProvider.codeComplete({
        messages: [{ role: 'user', content: 'generate helper' }],
        useOpenAiCompat: true,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_API_ERROR' });
  });

  test('generateVideo rejects pending response when aiRecord.uuid is missing', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ aiRecord: { status: 'PROCESSING' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      oneMinProvider.generateVideo({
        model: 'kling',
        prompt: 'waves',
      }),
    ).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_INVALID_RESPONSE' });
  });

  test('Unit 3 one-min regressions: namespaced video models, image aliases/defaults, and new built-in schemas', async () => {
    const { buildOneMinImagePayload } = await import('../providers/one-min/images.js');

    const klingNamespaced = buildOneMinVideoPayload({
      model: 'klingai/kling-v2',
      prompt: 'neon skyline',
      aspect_ratio: '16:9',
      duration: 5,
    });
    expect(klingNamespaced.promptObject).toMatchObject({
      prompt: 'neon skyline',
      duration: 5,
      aspect_ratio: '16:9',
      version: '1.0',
    });

    // Does not map aspect_ratio onto imageSize when size is absent (e.g. gemini-3.1-flash-image-preview)
    const gemini = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'gemini-3.1-flash-image-preview',
      params: { prompt: 'crystal lake', aspect_ratio: '16:9' },
    });
    expect(gemini).toMatchObject({ aspectRatio: '16:9', imageSize: '1K' });

    // Accepts samples & aspectRatio aliases and model-specific required defaults
    const dzine = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'dzine',
      params: { prompt: 'comic panel', num_outputs: 2 },
      extra: { style_code: 'Style_01', style_base_model: 'S' },
    });
    expect(dzine).toMatchObject({ quality: 'STANDARD', output_format: 'webp' });

    const ideogramExtend = buildOneMinImagePayload({
      feature: 'IMAGE_EXTENDER',
      model: 'ideogram-3',
      params: { imageUrl: 'https://asset.1min.ai/images/src.png' },
    });
    expect(ideogramExtend).toMatchObject({ resolution: '1024x1024' });

    // Built-in model schemas added via 1min-overrides.json
    const sd3Medium = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'sd3.5-medium',
      params: { prompt: 'forest cabin' },
    });
    expect(sd3Medium).toMatchObject({ aspect_ratio: '1:1', output_format: 'png' });

    const grok = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'grok-imagine-image',
      params: { prompt: 'desert dunes', num_outputs: 2, aspect_ratio: '16:9' },
    });
    expect(grok).toMatchObject({ prompt: 'desert dunes', n: 2, aspect_ratio: '16:9' });

    const qwenPlus = buildOneMinImagePayload({
      feature: 'IMAGE_GENERATOR',
      model: 'qwen-image-plus',
      params: { prompt: 'watercolor mountain' },
    });
    expect(qwenPlus).toMatchObject({ width: 1024, height: 1024 });
  });

  test('isReasoningModel and buildOneMinOpenAiChatPayload protect reasoning models from tiny max_completion_tokens', () => {
    expect(isReasoningModel('o3')).toBe(true);
    expect(isReasoningModel('o3-mini')).toBe(true);
    expect(isReasoningModel('gpt-5')).toBe(true);
    expect(isReasoningModel('gpt-5.4-mini')).toBe(true);
    expect(isReasoningModel('gpt-6-astra')).toBe(true);
    expect(isReasoningModel('openai/gpt-5-mini')).toBe(true);
    expect(isReasoningModel('deepseek-reasoner')).toBe(true);
    expect(isReasoningModel('gpt-4o-mini')).toBe(false);
    expect(isReasoningModel('gpt-4.1')).toBe(false);
    expect(isReasoningModel('deepseek-chat')).toBe(false);

    expect(
      buildOneMinOpenAiChatPayload({
        model: 'o3-mini',
        prompt: 'complete function',
        maxTokens: 256,
      }).max_completion_tokens,
    ).toBe(REASONING_MIN_COMPLETION_TOKENS);

    expect(
      buildOneMinOpenAiChatPayload({
        model: 'gpt-5',
        prompt: 'inline refactor',
        maxTokens: 1024,
      }).max_completion_tokens,
    ).toBe(REASONING_MIN_COMPLETION_TOKENS);

    expect(
      buildOneMinOpenAiChatPayload({
        model: 'o3',
        prompt: 'large output',
        maxTokens: 8192,
      }).max_completion_tokens,
    ).toBe(8192);

    expect(
      buildOneMinOpenAiChatPayload({
        model: 'gpt-4o-mini',
        prompt: 'complete function',
        maxTokens: 256,
      }).max_completion_tokens,
    ).toBe(256);

    expect(
      buildOneMinOpenAiChatPayload({
        model: 'gpt-4o-mini',
        prompt: 'bad boolean',
        maxTokens: /** @type {any} */ (true),
      }).max_completion_tokens,
    ).toBe(4096);
  });
});
