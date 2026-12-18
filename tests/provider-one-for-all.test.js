import { jest } from '@jest/globals';
import {
  buildOneForAllTitle,
  normalizeOneForAllJobStatus,
  ONE_FOR_ALL_MAX_SYSTEM_PROMPT_CHARS,
  oneForAllProvider,
  registerOneForAllModelLimits,
  resolveOneForAllMaxTokens,
} from '../providers/one-for-all/index.js';
import { consumeOpenAiSseStream } from '../utils/sse.js';
import { isTrustedAssetUrl } from '../services/asset-proxy.js';
import { normalizeOneForAllOutputs } from '../providers/one-for-all/images.js';

describe('1forall.ai provider adapter and SSE/Asset handling', () => {
  let originalFetch;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env.ONE_FOR_ALL_API_KEY = 'sk_live_1forall_test_key';
    process.env.ONE_MIN_AI_API_KEY = 'secret_1min_should_not_leak';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...savedEnv };
    jest.restoreAllMocks();
  });

  test('sends ONLY Authorization: Bearer and never sends API-KEY header', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Bakery slogan!' } }],
          usage: { total_tokens: 12 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await oneForAllProvider.chat({
      prompt: 'Write a slogan',
      model: 'gpt-4o-mini',
    });

    expect(result.text).toBe('Bakery slogan!');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, opts] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('https://api.1forall.ai/v1/chat/completions');
    expect(opts.headers.Authorization).toBe('Bearer sk_live_1forall_test_key');
    expect(opts.headers['API-KEY']).toBeUndefined();
    const sent = JSON.parse(opts.body);
    expect(sent.max_tokens).toBe(4096);
  });

  test('resolveOneForAllMaxTokens respects task defaults and clamps to min_max_tokens', () => {
    registerOneForAllModelLimits([{ id: 'strict-model', meta: { minMaxTokens: 512 } }]);
    expect(resolveOneForAllMaxTokens({ task: 'autocomplete', model: 'gpt-4o-mini' })).toBe(256);
    expect(resolveOneForAllMaxTokens({ task: 'inline', model: 'gpt-4o-mini' })).toBe(1024);
    expect(resolveOneForAllMaxTokens({ task: 'autocomplete', model: 'strict-model' })).toBe(512);
    expect(
      resolveOneForAllMaxTokens({ task: 'autocomplete', requestedMaxTokens: 256, model: 'openai/gpt-5' }),
    ).toBe(4096);
    expect(resolveOneForAllMaxTokens({ task: 'inline', model: 'openai/o3-mini' })).toBe(4096);
  });

  test('openChatStream falls back to non-streaming when model returns 400 stream unsupported', async () => {
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: 'This model does not support streaming',
              type: 'invalid_request_error',
              param: 'model',
              code: 'unsupported_parameter',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Non-stream fallback answer' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const { response, format } = await oneForAllProvider.openChatStream({
      prompt: 'Hi',
      model: 'non-stream-model',
    });

    expect(format).toBe('1min-sse');
    const body = await response.text();
    expect(body).toContain('event: content');
    expect(body).toContain('Non-stream fallback answer');
    expect(body).toContain('event: final-result');
    expect(body).toContain('data: [DONE]');
  });

  test('consumeOpenAiSseStream flags streams terminating without [DONE]', async () => {
    const encoder = new TextEncoder();
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

    const chunks = [];
    const errors = [];
    await consumeOpenAiSseStream(res, {
      onContent: (c) => chunks.push(c),
      onError: (e) => errors.push(e),
    });

    expect(chunks.join('')).toBe('Partial');
    expect(errors[0]).toContain('without [DONE]');
  });

  test('generateImage, editImage, generateVideo, and getJob map 1forall native & OpenAI endpoints', async () => {
    globalThis.fetch = jest.fn(async (url) => {
      const u = String(url);
      if (u.endsWith('/v1/images/generations')) {
        return new Response(
          JSON.stringify({ data: [{ url: 'https://voicegen-storage.s3.amazonaws.com/out.png' }] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (u.endsWith('/v1/external/image/image-to-image/')) {
        return new Response(JSON.stringify({ code_ref: 'img_ref_1', status: 'pending' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.endsWith('/v1/external/video/convert-to-video/')) {
        return new Response(JSON.stringify({ code_ref: 'vid_ref_1', status: 'pending' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.endsWith('/v1/external/video/check-status/vid_ref_1/')) {
        return new Response(
          JSON.stringify({
            status: 'completed',
            url_file: 'https://tts-clariteia.s3.eu-west-1.amazonaws.com/video/clip.mp4',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const img = await oneForAllProvider.generateImage({
      prompt: 'Lighthouse',
      model: 'dall-e-3',
      num_outputs: 10, // clamped to 4
    });
    expect(img.urls).toEqual(['https://voicegen-storage.s3.amazonaws.com/out.png']);
    expect(JSON.parse(globalThis.fetch.mock.calls[0][1].body).n).toBe(4);

    const edit = await oneForAllProvider.editImage({
      imageUrl: 'https://voicegen-storage.s3.amazonaws.com/media/images/src.png',
      prompt: 'Add label',
      model: 'stable-diffusion-image',
    });
    expect(edit).toMatchObject({ status: 'PROCESSING', jobId: 'img_ref_1', provider: '1forall' });

    const vid = await oneForAllProvider.generateVideo({
      prompt: 'A flying drone',
      model: 'google-veo3',
      aspect_ratio: '16:9',
    });
    expect(vid).toMatchObject({ status: 'PROCESSING', jobId: 'vid_ref_1', kind: 'video' });

    const job = await oneForAllProvider.getJob('vid_ref_1', 'video');
    expect(job).toMatchObject({
      status: 'completed',
      urls: ['https://tts-clariteia.s3.eu-west-1.amazonaws.com/video/clip.mp4'],
    });
  });

  test('isTrustedAssetUrl allows 1min storage and 1forall S3 buckets while blocking evil hosts', () => {
    expect(isTrustedAssetUrl(new URL('https://storage.1min.ai/videos/a.mp4'))).toBe(true);
    expect(isTrustedAssetUrl(new URL('https://voicegen-storage.s3.amazonaws.com/media/a.png'))).toBe(true);
    expect(isTrustedAssetUrl(new URL('https://tts-clariteia.s3.eu-west-1.amazonaws.com/video/a.mp4'))).toBe(
      true,
    );
    expect(isTrustedAssetUrl(new URL('https://evil-bucket.s3.amazonaws.com/x.png'))).toBe(false);
    expect(buildOneForAllTitle('Line 1\nLine 2')).toBe('Line 1');
  });

  test('uploadAsset sends title, format, and file to /v1/external/image/upload/', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          uploaded_image_url: 'https://voicegen-storage.s3.amazonaws.com/media/images/2026/uploaded.png',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const blob = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    const uploaded = await oneForAllProvider.uploadAsset({ blob, filename: 'sample.jpg' });

    expect(uploaded).toEqual({
      key: 'https://voicegen-storage.s3.amazonaws.com/media/images/2026/uploaded.png',
      url: 'https://voicegen-storage.s3.amazonaws.com/media/images/2026/uploaded.png',
    });
    const [url, opts] = globalThis.fetch.mock.calls[0];
    expect(url).toBe('https://api.1forall.ai/v1/external/image/upload/');
    expect(opts.headers.Authorization).toBe('Bearer sk_live_1forall_test_key');
    expect(opts.body).toBeInstanceOf(FormData);
    expect(opts.body.get('title')).toBe('sample.jpg');
    expect(opts.body.get('format')).toBe('jpeg');
    expect(opts.body.get('file')).toBeTruthy();
  });

  test('consumeOpenAiSseStream cancels upstream reader when exiting early on [DONE]', async () => {
    const cancelSpy = jest.fn(async () => {});
    const encoder = new TextEncoder();
    const res = {
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (!sent) {
                sent = true;
                return {
                  done: false,
                  value: encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n'),
                };
              }
              return { done: true, value: undefined };
            },
            cancel: cancelSpy,
            releaseLock: () => {},
          };
        },
      },
    };

    const chunks = [];
    await consumeOpenAiSseStream(res, { onContent: (c) => chunks.push(c) });
    expect(chunks.join('')).toBe('Hi');
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  test('openChatStream classifies charset=utf-8 OpenAI SSE responses as openai-sse even with empty response.url', async () => {
    const encoder = new TextEncoder();
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );
    });

    const { format } = await oneForAllProvider.openChatStream({
      prompt: 'Hi',
      model: 'gpt-4o-mini',
    });
    expect(format).toBe('openai-sse');
  });

  test('openChatStream does not retry invalid-model 400 errors that are unrelated to streaming', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            message: 'The model nonexistent-model does not exist',
            type: 'invalid_request_error',
            param: 'model',
            code: 'model_not_found',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });

    await expect(
      oneForAllProvider.openChatStream({
        prompt: 'Hi',
        model: 'nonexistent-model',
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test('generateImage (async) throws 502 when initial upstream response already reports failed', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          code_ref: 'img-fail-1',
          status: 'failed',
          error: 'Prompt rejected by safety filter',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    await expect(
      oneForAllProvider.generateImage({
        prompt: 'test',
        model: 'flux-1',
        async: true,
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  test('chat falls back to prompt when messages array contains only whitespace entries', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'fallback prompt ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await oneForAllProvider.chat({
      prompt: 'Actual user prompt',
      messages: [{ role: 'user', content: '   ' }],
      model: 'gpt-4o-mini',
    });
    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
    expect(sent.messages).toEqual([{ role: 'user', content: 'Actual user prompt' }]);
  });

  test('merges multiple system messages into one when the combined prompt fits the 5000 character limit', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await oneForAllProvider.chat({
      model: 'openai/gpt-4o',
      messages: [
        { role: 'system', content: 'Protocol instructions' },
        { role: 'system', content: 'Workspace context' },
        { role: 'user', content: 'Do the task' },
      ],
    });

    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
    expect(sent.messages).toEqual([
      { role: 'system', content: 'Protocol instructions\n\nWorkspace context' },
      { role: 'user', content: 'Do the task' },
    ]);
  });

  test('keeps the system prompt within 5000 chars and moves the overflow into the user turn', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const protocol = 'P'.repeat(1500);
    const workspace = 'W'.repeat(7000);
    await oneForAllProvider.chat({
      model: 'openai/gpt-4o',
      messages: [
        { role: 'system', content: protocol },
        { role: 'system', content: workspace },
        { role: 'user', content: 'Do the task' },
      ],
    });

    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
    const systemMessages = sent.messages.filter((m) => m.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0].content.length).toBeLessThanOrEqual(ONE_FOR_ALL_MAX_SYSTEM_PROMPT_CHARS);

    const userMessage = sent.messages.find((m) => m.role === 'user');
    expect(userMessage.content.endsWith('Do the task')).toBe(true);

    // No instruction text is dropped: system + user carry the whole prompt.
    const combined = systemMessages[0].content + userMessage.content;
    expect(combined).toContain('P'.repeat(1500));
    expect((combined.match(/W/g) || []).length).toBe(7000);
  });

  test('normalizeOneForAllJobStatus treats cancelled, expired, timeout, aborted, and error payloads as failed', () => {
    for (const status of ['cancelled', 'canceled', 'expired', 'timeout', 'timed_out', 'aborted']) {
      expect(normalizeOneForAllJobStatus({ status }, 'ref-1', 'video')).toMatchObject({
        status: 'failed',
        jobId: 'ref-1',
        provider: '1forall',
        kind: 'video',
        urls: [],
      });
    }

    expect(
      normalizeOneForAllJobStatus({ status: 'processing', error: 'Worker crashed' }, 'ref-2', 'image'),
    ).toMatchObject({
      status: 'failed',
      error: 'Worker crashed',
      urls: [],
    });

    expect(normalizeOneForAllJobStatus({ status: 'queued' }, 'ref-3', 'image')).toMatchObject({
      status: 'pending',
      urls: [],
    });
  });

  test('normalizeOneForAllOutputs extracts array and string child_conversions.urls', () => {
    const urls = normalizeOneForAllOutputs({
      url_file: 'https://cdn.example/top.png',
      child_conversions: [
        { urls: ['https://cdn.example/child-1.png', 'https://cdn.example/child-2.png'] },
        { urls: 'https://cdn.example/child-3.png, https://cdn.example/child-4.png' },
        { urls: '["https://cdn.example/child-5.png"]' },
      ],
    });
    expect(urls).toEqual([
      'https://cdn.example/top.png',
      'https://cdn.example/child-1.png',
      'https://cdn.example/child-2.png',
      'https://cdn.example/child-3.png',
      'https://cdn.example/child-4.png',
      'https://cdn.example/child-5.png',
    ]);
  });

  test('openChatStream parses uppercase JSON content-type and throws 502 UPSTREAM_INVALID_JSON on bad JSON', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response('{bad json', {
        status: 200,
        headers: { 'Content-Type': 'APPLICATION/JSON; charset=utf-8' },
      });
    });

    await expect(oneForAllProvider.openChatStream({ prompt: 'hi', model: 'gpt-4o' })).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_INVALID_JSON',
    });
  });

  test('generateVideo validates speed, resolves bare asset keys, and uploads data URIs', async () => {
    await expect(oneForAllProvider.generateVideo({ prompt: 'drone', speed: true })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_VIDEO_PARAMS',
    });

    const seenBodies = [];
    globalThis.fetch = jest.fn(async (url, opts) => {
      seenBodies.push({ url: String(url), opts });
      if (String(url).endsWith('/v1/external/image/upload/')) {
        return new Response(
          JSON.stringify({ uploaded_image_url: 'https://voicegen-storage.s3.amazonaws.com/video-src.png' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code_ref: 'vid_99', status: 'processing' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await oneForAllProvider.generateVideo({
      prompt: 'drone',
      imageUrl: 'images/frame.png',
      speed: '1.5',
    });
    const bareSent = JSON.parse(seenBodies[0].opts.body);
    expect(bareSent.source_image_path).toMatch(/\/images\/frame\.png$/);
    expect(bareSent.speed).toBe(1.5);

    const pngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABDQottAAAAABJRU5ErkJggg==';
    await oneForAllProvider.generateVideo({
      prompt: 'animate',
      imageUrl: pngBase64,
    });
    const uploadCall = seenBodies.find((entry) => entry.url.endsWith('/v1/external/image/upload/'));
    const dataVideoCall = seenBodies
      .filter((entry) => entry.url.endsWith('/v1/external/video/convert-to-video/'))
      .at(-1);
    expect(uploadCall).toBeDefined();
    expect(JSON.parse(dataVideoCall.opts.body).source_image_path).toBe(
      'https://voicegen-storage.s3.amazonaws.com/video-src.png',
    );
  });

  test('generateImage supports snake_case reference_images, enforces required fields when empty, and honors pre-aborted signals', async () => {
    const seen = [];
    globalThis.fetch = jest.fn(async (url, opts) => {
      seen.push({ url: String(url), opts });
      return new Response(JSON.stringify({ code_ref: 'img_ref_1', status: 'processing' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const entry = {
      id: 'ref-model',
      meta: {
        additionalFields: [
          { code: 'reference_images', name: 'Refs', type: 'ARRAY', itemsType: 'IMAGE', enabled: true },
          { code: 'required_style', name: 'Style', type: 'TEXT', required: true, enabled: true },
        ],
      },
    };

    await expect(
      oneForAllProvider.generateImage({
        prompt: 'portrait',
        model: 'ref-model',
        entry,
        params: {
          reference_images: ['https://voicegen-storage.s3.amazonaws.com/ref.png'],
        },
        extra: { required_style: 'cinematic' },
      }),
    ).resolves.toMatchObject({ jobId: 'img_ref_1' });

    const sentBody = JSON.parse(seen[0].opts.body);
    expect(sentBody.additional_fields.reference_images).toEqual([
      'https://voicegen-storage.s3.amazonaws.com/ref.png',
    ]);

    await expect(
      oneForAllProvider.generateImage({
        prompt: 'portrait',
        model: 'ref-model',
        entry,
        async: true,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_IMAGE_PARAMS' });

    const { downloadImageForUpload } = await import('../providers/one-for-all/images.js');
    const ac = new AbortController();
    ac.abort();
    await expect(
      downloadImageForUpload('https://voicegen-storage.s3.amazonaws.com/ref.png', { signal: ac.signal }),
    ).rejects.toThrow();
  });

  test('openChatStream propagates client abort during non-SSE JSON response reading instead of returning partial text', async () => {
    const ac = new AbortController();
    const encoder = new TextEncoder();
    let step = 0;

    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'Application/JSON; charset=utf-8' }),
      body: new ReadableStream({
        pull(controller) {
          step++;
          if (step === 1) {
            controller.enqueue(encoder.encode('{"choices":[{"message":{"content":"hel'));
            return;
          }
          ac.abort();
          controller.close();
        },
      }),
    }));

    await expect(
      oneForAllProvider.openChatStream({
        prompt: 'Hi',
        model: 'gpt-4o-mini',
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('Phase 2 provider edge cases: missing jobId, pixel-to-ratio sizing, and null min_max_tokens', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ status: 'pending' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await expect(
      oneForAllProvider.generateImage({
        prompt: 'test',
        model: 'flux-1',
        async: true,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'UPSTREAM_INVALID_RESPONSE' });

    const { pickOneForAllSize } = await import('../providers/one-for-all/images.js');
    const ratioEntry = {
      meta: {
        sizes: [
          { code: '1:1', ratio: '1:1', default: true, enabled: true },
          { code: '16:9', ratio: '16:9', enabled: true },
          { code: '3:4', ratio: '3:4', enabled: true },
        ],
      },
    };
    expect(pickOneForAllSize(ratioEntry, { size: '1280x720' })).toBe('16:9');
    expect(pickOneForAllSize(ratioEntry, { size: '1792x1024' })).toBe('16:9');

    const { registerOneForAllModelLimits } = await import('../providers/one-for-all/models.js');
    registerOneForAllModelLimits([{ id: 'null-min-model', min_max_tokens: null, default_max_tokens: null }]);
    expect(resolveOneForAllMaxTokens({ requestedMaxTokens: 0.5, model: 'null-min-model' })).toBe(1);
  });

  test('Unit 3 regressions: owned URL checks, octet-stream magic sniffing, ratio matching, non-sync image routing, and video negativePrompt', async () => {
    const { isOneForAllOwnedUrl, downloadImageForUpload, pickOneForAllSize } =
      await import('../providers/one-for-all/images.js');

    expect(isOneForAllOwnedUrl('https://voicegen-storage.s3.amazonaws.com/img.png')).toBe(true);
    expect(isOneForAllOwnedUrl('http://voicegen-storage.s3.amazonaws.com/img.png')).toBe(false);
    expect(isOneForAllOwnedUrl('https://voicegen-storage.s3.amazonaws.com:8443/img.png')).toBe(false);

    // application/octet-stream with valid PNG magic bytes succeeds
    const pngMagic = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    globalThis.fetch = jest.fn(
      async () =>
        new Response(pngMagic, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    );
    const pngBlob = await downloadImageForUpload('https://voicegen-storage.s3.amazonaws.com/raw.bin');
    expect(pngBlob.type).toBe('image/png');

    // application/octet-stream with invalid binary payload rejects with 415
    globalThis.fetch = jest.fn(
      async () =>
        new Response(Buffer.from('not-an-image'), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    );
    await expect(
      downloadImageForUpload('https://voicegen-storage.s3.amazonaws.com/bad.bin'),
    ).rejects.toMatchObject({ status: 415, code: 'INVALID_IMAGE_TYPE' });

    // pickOneForAllSize matches item.ratio and sync endpoint translates matched ratio to OpenAI pixels
    const ratioCodeEntry = {
      meta: {
        sizes: [
          { code: 'square_1_1', ratio: '1:1', default: true, enabled: true },
          { code: 'landscape_16_9', ratio: '16:9', enabled: true },
        ],
        additionalFields: [
          { code: 'mask_image', name: 'Mask', type: 'IMAGE', required: false, enabled: true },
          { code: 'steps', name: 'Steps', type: 'INTEGER', min: 1, max: 50, enabled: true },
        ],
      },
    };
    expect(pickOneForAllSize(ratioCodeEntry, { aspectRatio: '16:9' })).toBe('landscape_16_9');

    const captured = [];
    globalThis.fetch = jest.fn(async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/v1/images/generations')) {
        captured.push({ url: u, body: JSON.parse(opts.body) });
        return new Response(
          JSON.stringify({ data: [{ url: 'https://voicegen-storage.s3.amazonaws.com/sync.png' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.endsWith('/v1/external/image/upload/')) {
        captured.push({ url: u });
        return new Response(
          JSON.stringify({
            uploaded_image_url: 'https://voicegen-storage.s3.amazonaws.com/uploaded-mask.png',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.endsWith('/v1/external/image/text-to-image/')) {
        captured.push({ url: u, body: JSON.parse(opts.body) });
        return new Response(JSON.stringify({ code_ref: 'img-async-1', status: 'pending' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.endsWith('/v1/external/video/convert-to-video/')) {
        captured.push({ url: u, body: JSON.parse(opts.body) });
        return new Response(JSON.stringify({ code_ref: 'vid-1', status: 'pending' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    await oneForAllProvider.generateImage({
      prompt: 'sync landscape',
      model: 'flux-ratio',
      entry: ratioCodeEntry,
      aspect_ratio: '16:9',
    });
    expect(captured[0].body.size).toBe('1792x1024');

    // Non-sync canonical param / extra image upload routes to native async endpoint and uploads extra IMAGE field
    const asyncRes = await oneForAllProvider.generateImage({
      prompt: 'masked scene',
      model: 'flux-ratio',
      entry: ratioCodeEntry,
      params: { steps: 25 },
      extra: {
        mask_image:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      },
    });
    expect(asyncRes.jobId).toBe('img-async-1');
    expect(captured.some((c) => c.url.endsWith('/v1/external/image/upload/'))).toBe(true);
    const nativeBody = captured.find((c) => c.url.endsWith('/v1/external/image/text-to-image/')).body;
    expect(nativeBody.additional_fields).toMatchObject({
      steps: 25,
      mask_image: 'https://voicegen-storage.s3.amazonaws.com/uploaded-mask.png',
    });

    await oneForAllProvider.generateVideo({
      prompt: 'ocean storm',
      model: 'kling-v2',
      negativePrompt: 'blurry, lowres',
    });
    const videoBody = captured.find((c) => c.url.endsWith('/v1/external/video/convert-to-video/')).body;
    expect(videoBody.additional_fields).toEqual({ negative_prompt: 'blurry, lowres' });
  });

  test('chat and openChatStream raise HttpError 502 when HTTP 200 JSON carries an upstream error payload without choices', async () => {
    globalThis.fetch = jest.fn(async () => {
      return new Response(
        JSON.stringify({ error: { message: 'Upstream engine failure: bad model config' } }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    await expect(
      oneForAllProvider.chat({
        prompt: 'hello',
        model: 'openai/gpt-4o-mini',
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_API_ERROR',
      message: expect.stringContaining('Upstream engine failure'),
    });

    globalThis.fetch = jest.fn(async () => {
      return new Response(JSON.stringify({ error: 'Temporary provider overload' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      oneForAllProvider.openChatStream({
        prompt: 'hello',
        model: 'openai/gpt-4o-mini',
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_API_ERROR',
      message: expect.stringContaining('Temporary provider overload'),
    });
  });
});
