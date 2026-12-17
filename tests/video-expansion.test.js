/**
 * Coverage for 1forall.ai video catalog normalization, schema descriptors,
 * catalog-strict vs legacy-compat video payload building, /api/videos/* routes,
 * and dynamic frontend video capability controls.
 */
import { jest } from '@jest/globals';
import fs from 'fs';
import request from 'supertest';

const { createApp } = await import('../server.js');
const { fetchOneForAllModels, getOneForAllVideoModel, resetProviderModels } =
  await import('../config/models.js');
const {
  describeOneForAllImage,
  describeOneForAllParams,
  describeOneForAllVideo,
  isReferenceImageKey,
  validateParamValues,
} = await import('../services/image-schema.js');
const { oneForAllProvider } = await import('../providers/one-for-all/index.js');

const ONE_FOR_ALL_VIDEO_CATALOG = [
  {
    code: 'google/veo-3',
    name: 'Google Veo 3',
    mode: 'TEXT_TO_VIDEO',
    enabled: true,
    recommended: true,
    credits_at_defaults: 2400,
    sizes: [
      { code: '16:9', name: '16:9', ratio: '16:9', default: true, enabled: true },
      { code: '9:16', name: '9:16', ratio: '9:16', default: false, enabled: true },
    ],
    additional_fields: [
      {
        code: 'duration',
        name: 'Duration',
        type: 'SELECT_INTEGER',
        options: '4,6,8',
        default_value: '8',
        required: false,
        enabled: true,
      },
      {
        code: 'image',
        name: 'Image',
        type: 'IMAGE',
        required: false,
        enabled: true,
      },
      {
        code: 'negative_prompt',
        name: 'Negative Prompt',
        type: 'TEXT',
        required: false,
        enabled: true,
      },
      {
        code: 'resolution',
        name: 'Resolution',
        type: 'SELECT',
        options: '720p,1080p',
        default_value: '1080p',
        required: false,
        enabled: true,
      },
      {
        code: 'generate_audio',
        name: 'Generate Audio',
        type: 'BOOLEAN',
        default_value: 'True',
        required: false,
        enabled: true,
      },
    ],
  },
  {
    code: 'wan-video/wan-2.5-i2v',
    name: 'Wan 2.5 I2V',
    mode: 'IMAGE_TO_VIDEO',
    enabled: true,
    sizes: [],
    additional_fields: [
      { code: 'image', name: 'Image', type: 'IMAGE', required: true, enabled: true },
      {
        code: 'duration',
        name: 'Duration',
        type: 'SELECT_INTEGER',
        options: '5,10',
        default_value: '5',
        required: false,
        enabled: true,
      },
      {
        code: 'enable_prompt_expansion',
        name: 'Expand Prompt',
        type: 'BOOLEAN',
        default_value: 'False',
        required: false,
        enabled: true,
      },
    ],
  },
  {
    code: 'pixverse/lipsync',
    name: 'PixVerse LipSync',
    mode: 'ADD_AUDIO_TO_VIDEO',
    enabled: true,
    sizes: [],
    additional_fields: [
      { code: 'video', name: 'Video', type: 'VIDEO', required: true, enabled: true },
      { code: 'audio', name: 'Audio', type: 'AUDIO', required: true, enabled: true },
    ],
  },
  {
    code: 'minimax/h3-lite',
    name: 'MiniMax H3 Lite',
    mode: 'TEXT_TO_VIDEO',
    enabled: true,
    sizes: [],
    additional_fields: [
      { code: 'first_frame_image', name: 'First Frame', type: 'IMAGE', required: false, enabled: true },
      { code: 'last_frame_image', name: 'Last Frame', type: 'IMAGE', required: false, enabled: true },
      {
        code: 'reference_image_urls',
        name: 'Ref Images',
        type: 'ARRAY',
        items_type: 'INPUT',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'reference_video_urls',
        name: 'Ref Videos',
        type: 'ARRAY',
        items_type: 'INPUT',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'reference_audio_urls',
        name: 'Ref Audios',
        type: 'ARRAY',
        items_type: 'INPUT',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'ratio',
        name: 'Ratio',
        type: 'SELECT',
        options: '21:9,16:9,4:3,1:1,3:4,9:16',
        default_value: '16:9',
        required: false,
        enabled: true,
      },
    ],
  },
  {
    code: 'alibaba/happywan',
    name: 'HappyWan',
    mode: 'TEXT_TO_VIDEO',
    enabled: true,
    sizes: [
      { code: 'adaptive', name: 'adaptive', ratio: 'adaptive', default: true, enabled: true },
      { code: '16:9', name: '16:9', ratio: '16:9', default: false, enabled: true },
    ],
    additional_fields: [
      { code: 'first_frame_image', name: 'First Frame', type: 'IMAGE', required: false, enabled: true },
      { code: 'last_frame_image', name: 'Last Frame', type: 'IMAGE', required: false, enabled: true },
      {
        code: 'reference_images',
        name: 'Ref Images',
        type: 'ARRAY',
        items_type: 'IMAGE',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'reference_videos',
        name: 'Ref Videos',
        type: 'ARRAY',
        items_type: 'VIDEO',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'reference_audios',
        name: 'Ref Audios',
        type: 'ARRAY',
        items_type: 'AUDIO',
        default_value: '[]',
        required: false,
        enabled: true,
      },
      {
        code: 'duration',
        name: 'Duration',
        type: 'SLIDER',
        min: '-1.00',
        max: '45.00',
        step: '1.00',
        default_value: '5',
        required: false,
        enabled: true,
      },
      {
        code: 'generate_audio',
        name: 'Audio',
        type: 'BOOLEAN',
        default_value: 'True',
        required: false,
        enabled: true,
      },
    ],
  },
  {
    code: 'leonardo-motion-t',
    name: 'Leonardo Motion T',
    mode: 'TEXT_TO_VIDEO',
    enabled: true,
    sizes: [{ code: '16:9', name: '16:9', ratio: '16:9', default: true, enabled: true }],
    additional_fields: [
      {
        code: 'color_theme_style',
        name: 'Color Theme',
        type: 'SELECT',
        options: 'None, autumn, warm',
        default_value: 'None',
        required: true,
        enabled: true,
      },
      {
        code: 'vibe_style',
        name: 'Vibe',
        type: 'SELECT',
        options: 'None, sci_fi',
        default_value: 'None',
        required: true,
        enabled: true,
      },
    ],
  },
  {
    code: 'wan-video/wan2.6-i2v-flash',
    name: 'Wan 2.6 I2V Flash',
    mode: 'IMAGE_TO_VIDEO',
    enabled: true,
    sizes: [],
    additional_fields: [
      { code: 'image', name: 'Image', type: 'IMAGE', required: true, enabled: true },
      { code: 'audio', name: 'Audio', type: 'AUDIO', required: false, enabled: true },
      {
        code: 'audio_enabled',
        name: 'Audio Enabled',
        type: 'BOOLEAN',
        default_value: 'True',
        required: false,
        enabled: true,
      },
      {
        code: 'multi_shots',
        name: 'Multi Shots',
        type: 'BOOLEAN',
        default_value: 'False',
        required: false,
        enabled: true,
      },
    ],
  },
  {
    code: 'kwaivgi/kling-v2.5-turbo-pro',
    name: 'Kling v2.5 Turbo Pro',
    mode: 'TEXT_TO_VIDEO',
    enabled: true,
    sizes: [{ code: '16:9', name: '16:9', ratio: '16:9', default: true, enabled: true }],
    additional_fields: [
      { code: 'start_image', name: 'Start Image', type: 'IMAGE', required: false, enabled: true },
      { code: 'image', name: 'Image (Deprecated)', type: 'IMAGE', required: false, enabled: true },
      { code: 'end_image', name: 'End Image', type: 'IMAGE', required: false, enabled: true },
    ],
  },
];

describe('Video generation expansion (1forall catalog-driven support)', () => {
  let app;
  let originalFetch;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env.ONE_MIN_AI_API_KEY = 'test_1min_key_12345';
    process.env.ONE_FOR_ALL_API_KEY = 'sk_live_1forall_test_12345';
    resetProviderModels('1forall');
    app = createApp({ requireLocalAuth: false, enableRateLimit: false });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...savedEnv };
    resetProviderModels('1forall');
    jest.restoreAllMocks();
  });

  describe('Step 1 & 2: Catalog normalization and video schema descriptors', () => {
    test('normalizes video catalog sizes, additionalFields, recommended and exposes getOneForAllVideoModel', async () => {
      globalThis.fetch = jest.fn(async (url) => {
        if (String(url).endsWith('/v1/external/video/models/')) {
          return new Response(JSON.stringify(ONE_FOR_ALL_VIDEO_CATALOG), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      await fetchOneForAllModels();

      const veo = getOneForAllVideoModel('google/veo-3');
      expect(veo).toBeTruthy();
      expect(veo.meta?.mode).toBe('TEXT_TO_VIDEO');
      expect(veo.meta?.recommended).toBe(true);
      expect(veo.meta?.sizes.map((s) => s.code)).toEqual(['16:9', '9:16']);
      expect(veo.meta?.additionalFields.map((f) => f.code)).toEqual([
        'duration',
        'image',
        'negative_prompt',
        'resolution',
        'generate_audio',
      ]);
      expect(getOneForAllVideoModel('non-existent-video-model')).toBeNull();
      expect(getOneForAllVideoModel('')).toBeNull();
    });

    test('describeOneForAllParams maps VIDEO/AUDIO and normalizes "True"/"False" boolean defaults', () => {
      const wanFlash = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'wan-video/wan2.6-i2v-flash');
      const params = describeOneForAllParams(wanFlash);
      const byKey = Object.fromEntries(params.map((p) => [p.key, p]));

      expect(byKey.image.type).toBe('image');
      expect(byKey.audio.type).toBe('audio');
      expect(byKey.audio_enabled).toMatchObject({ type: 'boolean', default: true });
      expect(byKey.multi_shots).toMatchObject({ type: 'boolean', default: false });

      const lipsync = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'pixverse/lipsync');
      const lipDesc = describeOneForAllVideo(lipsync, 'pixverse/lipsync');
      expect(lipDesc).toMatchObject({
        provider: '1forall',
        kind: 'video',
        feature: 'ADD_AUDIO_TO_VIDEO',
        mode: 'ADD_AUDIO_TO_VIDEO',
        model: 'pixverse/lipsync',
        sizes: [],
      });
      expect(lipDesc.params.map((p) => [p.key, p.type])).toEqual([
        ['video', 'video'],
        ['audio', 'audio'],
      ]);
      expect(lipDesc.referenceImages.supported).toBe(false);
    });

    test('coerceSingleValue validates video/audio URLs and ARRAY<VIDEO|AUDIO|INPUT> without confusing image refs', () => {
      const happywan = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'alibaba/happywan');
      const desc = describeOneForAllVideo(happywan, 'alibaba/happywan');
      // reference_images is detected, reference_videos/audios are NOT treated as reference images
      expect(desc.referenceImages).toMatchObject({
        supported: true,
        target: 'reference_images',
        keys: ['reference_images'],
      });
      expect(isReferenceImageKey('reference_videos')).toBe(false);
      expect(isReferenceImageKey('reference_video_urls')).toBe(false);
      expect(isReferenceImageKey('reference_audios')).toBe(false);
      expect(isReferenceImageKey('reference_audio_urls')).toBe(false);
      expect(isReferenceImageKey('reference_images')).toBe(true);
      expect(isReferenceImageKey('reference_image_urls')).toBe(true);

      const h3 = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'minimax/h3-lite');
      const h3Desc = describeOneForAllVideo(h3, 'minimax/h3-lite');
      expect(h3Desc.referenceImages).toMatchObject({
        supported: true,
        target: 'reference_image_urls',
      });

      const lipsync = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'pixverse/lipsync');
      const lipParams = describeOneForAllParams(lipsync);
      const badLip = validateParamValues(lipParams, { video: 123, audio: '   ' });
      expect(badLip.issues).toEqual([
        'video must be a non-empty video URL',
        'audio must be a non-empty audio URL',
      ]);

      const tooLong = validateParamValues(lipParams, {
        video: `https://example.com/${'a'.repeat(4100)}.mp4`,
        audio: 'https://example.com/a.mp3',
      });
      expect(tooLong.issues[0]).toContain('exceeds 4096');

      const goodHappy = validateParamValues(desc.params, {
        reference_videos: ['https://example.com/r1.mp4'],
        reference_audios: ['https://example.com/a1.mp3'],
        duration: -1,
        generate_audio: 'False',
      });
      expect(goodHappy.issues).toEqual([]);
      expect(goodHappy.values).toEqual({
        reference_videos: ['https://example.com/r1.mp4'],
        reference_audios: ['https://example.com/a1.mp3'],
        duration: -1,
        generate_audio: false,
      });

      // Ensure describeOneForAllImage remains untouched in shape
      const imgDesc = describeOneForAllImage(
        { mode: 'TEXT_TO_IMAGE', sizes: [], additional_fields: [] },
        'm',
      );
      expect(imgDesc.kind).toBeUndefined();
      expect(imgDesc.feature).toBe('IMAGE_GENERATOR');
    });
  });

  describe('Step 3 & 4: Provider video payload builder (strict vs legacy compat)', () => {
    test('maps normalized fields, fills required defaults, ignores unsupported normalized fields, and rejects unknown params', async () => {
      const sentBodies = [];
      globalThis.fetch = jest.fn(async (url, opts) => {
        if (String(url).endsWith('/v1/external/video/convert-to-video/')) {
          sentBodies.push(JSON.parse(opts.body));
          return new Response(JSON.stringify({ code_ref: 'vid-strict-1', status: 'pending' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      // 1. wan2.6-i2v-flash has audio:AUDIO and audio_enabled:BOOLEAN -> boolean audio maps to audio_enabled; fps is unsupported normalized -> ignored
      const wanEntry = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'wan-video/wan2.6-i2v-flash');
      await oneForAllProvider.generateVideo({
        model: 'wan-video/wan2.6-i2v-flash',
        entry: wanEntry,
        prompt: 'Motion clip',
        imageUrl: 'https://voicegen-storage.s3.amazonaws.com/start.png',
        audio: false,
        fps: 24,
        aspect_ratio: '16:9',
      });
      expect(sentBodies[0]).toEqual({
        title: 'Motion clip',
        model: 'wan-video/wan2.6-i2v-flash',
        text: 'Motion clip',
        additional_fields: {
          image: 'https://voicegen-storage.s3.amazonaws.com/start.png',
          audio_enabled: false,
        },
      });
      expect(sentBodies[0].source_image_path).toBeUndefined();
      expect(sentBodies[0].ratio).toBeUndefined();

      // 2. kwaivgi/kling-v2.5-turbo-pro prefers start_image over deprecated image
      const klingEntry = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'kwaivgi/kling-v2.5-turbo-pro');
      await oneForAllProvider.generateVideo({
        model: 'kwaivgi/kling-v2.5-turbo-pro',
        entry: klingEntry,
        prompt: 'Sunset',
        imageUrl: 'https://voicegen-storage.s3.amazonaws.com/s.png',
        lastFrameImage: 'https://voicegen-storage.s3.amazonaws.com/e.png',
      });
      expect(sentBodies[1].ratio).toBe('16:9');
      expect(sentBodies[1].additional_fields).toEqual({
        start_image: 'https://voicegen-storage.s3.amazonaws.com/s.png',
        end_image: 'https://voicegen-storage.s3.amazonaws.com/e.png',
      });

      // 3. leonardo-motion-t fills required fields from catalog defaults when omitted
      const leoEntry = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'leonardo-motion-t');
      await oneForAllProvider.generateVideo({
        model: 'leonardo-motion-t',
        entry: leoEntry,
        prompt: 'Space walk',
      });
      expect(sentBodies[2].additional_fields).toEqual({
        color_theme_style: 'None',
        vibe_style: 'None',
      });

      // 4. Rejects missing required media input (IMAGE_TO_VIDEO without image), bad enum, and unknown params/additionalFields
      await expect(
        oneForAllProvider.generateVideo({
          model: 'wan-video/wan2.6-i2v-flash',
          entry: wanEntry,
          prompt: 'Missing image',
        }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_VIDEO_PARAMS' });

      const veoEntry = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'google/veo-3');
      await expect(
        oneForAllProvider.generateVideo({
          model: 'google/veo-3',
          entry: veoEntry,
          prompt: 'Bad duration',
          duration: 5, // veo-3 only accepts 4,6,8
        }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_VIDEO_PARAMS' });

      await expect(
        oneForAllProvider.generateVideo({
          model: 'google/veo-3',
          entry: veoEntry,
          prompt: 'Unknown param',
          params: { unknown_field: 'x' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_VIDEO_PARAMS' });
    });

    test('uploads IMAGE/ARRAY<IMAGE> while passing VIDEO/AUDIO/ARRAY<VIDEO|AUDIO|INPUT> as URL strings without uploading', async () => {
      const calls = [];
      globalThis.fetch = jest.fn(async (url, opts) => {
        const u = String(url);
        calls.push({ url: u, body: opts?.body });
        if (u.endsWith('/v1/external/image/upload/')) {
          return new Response(
            JSON.stringify({
              uploaded_image_url: 'https://voicegen-storage.s3.amazonaws.com/media/images/uploaded-ref.png',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('/v1/external/video/convert-to-video/')) {
          return new Response(JSON.stringify({ code_ref: 'vid-media-1', status: 'pending' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      const happywan = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'alibaba/happywan');
      const pngBase64 =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABDQottAAAAABJRU5ErkJggg==';

      await oneForAllProvider.generateVideo({
        model: 'alibaba/happywan',
        entry: happywan,
        prompt: 'Multi-modal',
        firstFrameImage: pngBase64,
        lastFrameImage: '/api/assets/proxy?url=https%3A%2F%2Fvoicegen-storage.s3.amazonaws.com%2Flast.png',
        referenceImages: [pngBase64],
        referenceVideos: ['/api/assets/proxy?url=https%3A%2F%2Fcdn.example.com%2Fref.mp4'],
        referenceAudios: ['https://cdn.example.com/ref.mp3'],
      });

      const uploadCalls = calls.filter((c) => c.url.endsWith('/v1/external/image/upload/'));
      expect(uploadCalls).toHaveLength(2); // firstFrameImage + referenceImages[0]; NOT lastFrame (already owned), NOT video/audio!

      const submitBody = JSON.parse(
        calls.find((c) => c.url.endsWith('/v1/external/video/convert-to-video/')).body,
      );
      expect(submitBody.ratio).toBe('adaptive');
      expect(submitBody.additional_fields).toEqual({
        first_frame_image: 'https://voicegen-storage.s3.amazonaws.com/media/images/uploaded-ref.png',
        last_frame_image: 'https://voicegen-storage.s3.amazonaws.com/last.png',
        reference_images: ['https://voicegen-storage.s3.amazonaws.com/media/images/uploaded-ref.png'],
        reference_videos: ['https://cdn.example.com/ref.mp4'],
        reference_audios: ['https://cdn.example.com/ref.mp3'],
      });

      // ARRAY<INPUT> on minimax/h3-lite must NOT trigger image upload even for reference_image_urls
      calls.length = 0;
      const h3 = ONE_FOR_ALL_VIDEO_CATALOG.find((m) => m.code === 'minimax/h3-lite');
      await oneForAllProvider.generateVideo({
        model: 'minimax/h3-lite',
        entry: h3,
        prompt: 'H3 refs',
        aspect_ratio: '9:16',
        referenceImages: ['https://cdn.example.com/pub-ref.png'],
        referenceVideos: ['https://cdn.example.com/pub-vid.mp4'],
        referenceAudios: ['https://cdn.example.com/pub-aud.mp3'],
      });
      expect(calls.filter((c) => c.url.endsWith('/v1/external/image/upload/'))).toHaveLength(0);
      const h3Body = JSON.parse(calls[0].body);
      expect(h3Body.ratio).toBeUndefined();
      expect(h3Body.additional_fields).toEqual({
        ratio: '9:16',
        reference_image_urls: ['https://cdn.example.com/pub-ref.png'],
        reference_video_urls: ['https://cdn.example.com/pub-vid.mp4'],
        reference_audio_urls: ['https://cdn.example.com/pub-aud.mp3'],
      });
    });

    test('preserves legacy compatibility mode when catalog entry is absent or lacks additionalFields', async () => {
      const sent = [];
      globalThis.fetch = jest.fn(async (url, opts) => {
        if (String(url).endsWith('/v1/external/video/convert-to-video/')) {
          sent.push(JSON.parse(opts.body));
          return new Response(JSON.stringify({ code_ref: 'vid-compat-1', status: 'pending' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      await oneForAllProvider.generateVideo({
        prompt: 'Legacy Veo',
        model: 'google/veo-3',
      });
      expect(sent[0]).toEqual({
        title: 'Legacy Veo',
        model: 'google/veo-3',
        text: 'Legacy Veo',
        ratio: '16:9',
      });

      await oneForAllProvider.generateVideo({
        prompt: 'Storm',
        model: 'kling-v2',
        negativePrompt: 'blurry, lowres',
      });
      expect(sent[1].additional_fields).toEqual({ negative_prompt: 'blurry, lowres' });

      await expect(oneForAllProvider.generateVideo({ prompt: 'drone', speed: true })).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_VIDEO_PARAMS',
      });
    });
  });

  describe('Step 5: Routes (/api/videos/capabilities and /api/videos/generate)', () => {
    test('GET /api/videos/capabilities serves 1forall catalog descriptors and 1min minimal payload', async () => {
      globalThis.fetch = jest.fn(async (url) => {
        if (String(url).endsWith('/v1/external/video/models/')) {
          return new Response(JSON.stringify(ONE_FOR_ALL_VIDEO_CATALOG), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      await fetchOneForAllModels();

      const faRes = await request(app).get('/api/videos/capabilities?provider=1forall&model=google/veo-3');
      expect(faRes.status).toBe(200);
      expect(faRes.body).toMatchObject({
        provider: '1forall',
        kind: 'video',
        feature: 'TEXT_TO_VIDEO',
        mode: 'TEXT_TO_VIDEO',
        model: 'google/veo-3',
      });
      expect(faRes.body.sizes.map((s) => s.code)).toEqual(['16:9', '9:16']);
      const genAudio = faRes.body.params.find((p) => p.key === 'generate_audio');
      expect(genAudio).toMatchObject({ type: 'boolean', default: true });

      const minRes = await request(app).get('/api/videos/capabilities?provider=1min&model=kling');
      expect(minRes.status).toBe(200);
      expect(minRes.body).toMatchObject({
        provider: '1min',
        kind: 'video',
        model: 'kling',
        sizes: [],
        params: [],
        referenceImages: { supported: false, max: 0 },
      });

      const badProv = await request(app).get('/api/videos/capabilities?provider=bogus');
      expect(badProv.status).toBe(400);
      expect(badProv.body.code).toBe('INVALID_PROVIDER');

      const badModel = await request(app).get('/api/videos/capabilities?provider=1min&model=a&model=b');
      expect(badModel.status).toBe(400);
    });

    test('POST /api/videos/generate resolves 1forall catalog entry, validates params/media, and supports video+audio without prompt', async () => {
      globalThis.fetch = jest.fn(async (url) => {
        if (String(url).endsWith('/v1/external/video/models/')) {
          return new Response(JSON.stringify(ONE_FOR_ALL_VIDEO_CATALOG), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      await fetchOneForAllModels();

      const sentPayloads = [];
      globalThis.fetch = jest.fn(async (url, opts) => {
        if (String(url).endsWith('/v1/external/video/convert-to-video/')) {
          sentPayloads.push(JSON.parse(opts.body));
          return new Response(JSON.stringify({ code_ref: 'route-vid-1', status: 'pending' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      // LipSync with sourceVideoPath + sourceAudioPath and NO prompt / NO imageUrl
      const lipRes = await request(app).post('/api/videos/generate').send({
        provider: '1forall',
        model: 'pixverse/lipsync',
        sourceVideoPath: '/api/assets/proxy?url=https%3A%2F%2Fcdn.example.com%2Fface.mp4',
        sourceAudioPath: 'https://cdn.example.com/voice.mp3',
      });
      expect(lipRes.status).toBe(200);
      expect(sentPayloads[0]).toEqual({
        title: 'Generated Video',
        model: 'pixverse/lipsync',
        additional_fields: {
          video: 'https://cdn.example.com/face.mp4',
          audio: 'https://cdn.example.com/voice.mp3',
        },
      });

      // Params + unknown key rejection
      const badParamRes = await request(app)
        .post('/api/videos/generate')
        .send({
          provider: '1forall',
          model: 'google/veo-3',
          prompt: 'Ocean waves',
          params: { non_existent_flag: true },
        });
      expect(badParamRes.status).toBe(400);
      expect(badParamRes.body.code).toBe('INVALID_VIDEO_PARAMS');

      // Speed boolean rejection maintained at route validation
      const badSpeed = await request(app).post('/api/videos/generate').send({
        provider: '1forall',
        model: 'google/veo-3',
        prompt: 'Ocean waves',
        speed: true,
      });
      expect(badSpeed.status).toBe(400);
      expect(badSpeed.body.code).toBe('INVALID_REQUEST');

      // Prototype pollution in params rejected
      const protoParams = await request(app)
        .post('/api/videos/generate')
        .set('Content-Type', 'application/json')
        .send('{"provider":"1forall","model":"google/veo-3","prompt":"ok","params":{"__proto__":"bad"}}');
      expect(protoParams.status).toBe(400);
    });
  });

  describe('Step 6: Frontend video capability UI, collection, stale guard, and minimal DOM safety', () => {
    function makeEl(tag, id = '') {
      const listeners = new Map();
      const classes = new Set();
      let textValue = '';
      const el = {
        tagName: tag.toUpperCase(),
        id,
        value: '',
        checked: false,
        disabled: false,
        get textContent() {
          return textValue;
        },
        set textContent(v) {
          textValue = v == null ? '' : String(v);
          el.children.length = 0;
        },
        set innerHTML(v) {
          textValue = v == null ? '' : String(v);
          el.children.length = 0;
        },
        title: '',
        placeholder: '',
        dataset: {},
        children: [],
        style: {},
        className: '',
        classList: {
          add: (...cls) => cls.forEach((c) => classes.add(c)),
          remove: (...cls) => cls.forEach((c) => classes.delete(c)),
          contains: (c) => classes.has(c),
          toggle: (c, force) => {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) classes.add(c);
            else classes.delete(c);
          },
        },
        setAttribute: (k, v) => {
          el[`attr_${k}`] = String(v);
        },
        getAttribute: (k) => el[`attr_${k}`] ?? null,
        appendChild: (child) => {
          child.parentElement = el;
          el.children.push(child);
          return child;
        },
        prepend: (child) => {
          child.parentElement = el;
          el.children.unshift(child);
          return child;
        },
        remove: () => {
          if (el.parentElement) {
            const idx = el.parentElement.children.indexOf(el);
            if (idx >= 0) el.parentElement.children.splice(idx, 1);
            el.parentElement = null;
          }
        },
        addEventListener: (type, fn) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatchEvent: (ev) => {
          for (const fn of listeners.get(ev.type) || []) fn(ev);
        },
        querySelectorAll: (sel) => {
          const out = [];
          const walk = (node) => {
            for (const c of node.children || []) {
              if (sel === '[data-param-key]' && c.dataset?.paramKey) out.push(c);
              walk(c);
            }
          };
          walk(el);
          return out;
        },
        querySelector: () => null,
      };
      return el;
    }

    test('public/index.html contains dynamic video parameter containers', () => {
      const html = fs.readFileSync('public/index.html', 'utf8');
      for (const id of [
        'videoFixedParamsGroup',
        'videoAspectRatioWrap',
        'videoDurationWrap',
        'videoResolutionWrap',
        'videoLegacyExtraRow',
        'videoModelParamsSection',
        'videoModelParamsGrid',
      ]) {
        expect(html).toContain(`id="${id}"`);
      }
    });

    test('loads /api/videos/capabilities in video mode, renders/collects params, prevents stale submit, and avoids extra fetch on minimal DOM', async () => {
      const prevDoc = global.document;
      const prevWin = global.window;
      const prevFetch = global.fetch;
      const prevStorage = global.localStorage;
      const prevDOMParser = global.DOMParser;

      global.DOMParser = class {
        parseFromString() {
          return { documentElement: { tagName: 'svg', querySelector: () => null } };
        }
      };

      const storage = new Map([['monaco_client_active_provider', '1forall']]);
      global.localStorage = {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      };

      const winListeners = new Map();
      global.window = {
        addEventListener: (t, fn) => {
          if (!winListeners.has(t)) winListeners.set(t, []);
          winListeners.get(t).push(fn);
        },
        removeEventListener: () => {},
        dispatchEvent: (e) => {
          for (const fn of winListeners.get(e.type) || []) fn(e);
        },
      };

      const byId = new Map();
      const reg = (tag, id) => {
        const el = makeEl(tag, id);
        byId.set(id, el);
        return el;
      };
      const videoModel = reg('input', 'videoModel');
      videoModel.value = 'google/veo-3';
      const videoAspectRatio = reg('select', 'videoAspectRatio');
      videoAspectRatio.value = '16:9';
      reg('div', 'videoAspectRatioWrap');
      const videoDurationWrap = reg('div', 'videoDurationWrap');
      const videoResolutionWrap = reg('div', 'videoResolutionWrap');
      const videoLegacyExtraRow = reg('div', 'videoLegacyExtraRow');
      reg('div', 'videoFixedParamsGroup');
      reg('div', 'videoParams');
      const videoSection = reg('div', 'videoModelParamsSection');
      const videoGrid = reg('div', 'videoModelParamsGrid');

      global.document = {
        cookie: '',
        body: makeEl('body'),
        head: makeEl('head'),
        createElement: (tag) => makeEl(tag),
        createTextNode: (t) => ({ nodeType: 3, textContent: t }),
        getElementById: (id) => byId.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      };

      const fetchLog = [];
      let resolveSlowCap = null;
      let slowMode = false;
      global.fetch = jest.fn(async (url, opts) => {
        const u = String(url);
        fetchLog.push({ url: u, body: opts?.body ? JSON.parse(opts.body) : null });
        if (u.startsWith('/api/videos/capabilities')) {
          if (slowMode) {
            return new Promise((resolve) => {
              resolveSlowCap = resolve;
            });
          }
          return new Response(
            JSON.stringify({
              provider: '1forall',
              kind: 'video',
              model: videoModel.value,
              mode: 'TEXT_TO_VIDEO',
              sizes: [
                { code: '16:9', label: '16:9', default: true },
                { code: '9:16', label: '9:16', default: false },
              ],
              params: [
                { key: 'duration', type: 'select', options: ['4', '6', '8'], default: 8, required: false },
                { key: 'generate_audio', type: 'boolean', default: true, required: false },
                { key: 'negative_prompt', type: 'text', required: false },
              ],
              referenceImages: { supported: false, max: 0 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u === '/api/videos/generate') {
          return new Response(
            JSON.stringify({ status: 'SUCCESS', urls: ['https://voicegen-storage.s3.amazonaws.com/v.mp4'] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      try {
        jest.resetModules();
        const { toast } = await import('../public/js/toast.js');
        jest.spyOn(toast, 'success').mockImplementation(() => {});
        jest.spyOn(toast, 'error').mockImplementation(() => {});
        jest.spyOn(toast, 'warning').mockImplementation(() => {});

        const { createImageManager } = await import('../public/js/image.js');
        const dom = {
          imageGallery: makeEl('div', 'imageGallery'),
          editorImageUrl: makeEl('input', 'editorImageUrl'),
          imagePrompt: Object.assign(makeEl('textarea', 'imagePrompt'), { value: 'Mountain sunrise' }),
          imageModel: makeEl('input', 'imageModel'),
          imageModelLabel: makeEl('span', 'imageModelLabel'),
          generateImage: makeEl('button', 'generateImage'),
          uploadAsset: makeEl('button', 'uploadAsset'),
          clearImageBtn: makeEl('button', 'clearImageBtn'),
          assetResult: makeEl('pre', 'assetResult'),
        };
        const mgr = createImageManager(dom);

        // 1. Entering video mode fetches /api/videos/capabilities once
        mgr.setMediaMode('video');
        await new Promise((r) => setTimeout(r, 15));
        expect(fetchLog.filter((f) => f.url.startsWith('/api/videos/capabilities'))).toHaveLength(1);
        expect(videoSection.classList.contains('u-hidden')).toBe(false);
        expect(videoDurationWrap.classList.contains('u-hidden')).toBe(true);
        expect(videoResolutionWrap.classList.contains('u-hidden')).toBe(true);
        expect(videoLegacyExtraRow.classList.contains('u-hidden')).toBe(true);
        expect(videoAspectRatio.children.map((c) => c.value)).toEqual(['16:9', '9:16']);

        // Edit dynamic controls and verify POST /api/videos/generate uses params without legacy duration/resolution/audio
        const inputs = videoGrid.querySelectorAll('[data-param-key]');
        const negInput = inputs.find((n) => n.dataset.paramKey === 'negative_prompt');
        const audioInput = inputs.find((n) => n.dataset.paramKey === 'generate_audio');
        expect(audioInput.checked).toBe(true);
        negInput.value = 'watermark';
        audioInput.checked = false;
        videoAspectRatio.value = '9:16';

        await mgr.generateVideo();
        const postBody = fetchLog.find((f) => f.url === '/api/videos/generate').body;
        expect(postBody).toEqual({
          provider: '1forall',
          prompt: 'Mountain sunrise',
          model: 'google/veo-3',
          aspect_ratio: '9:16',
          params: {
            duration: '8',
            generate_audio: false,
            negative_prompt: 'watermark',
          },
        });

        // 2. Switching model while capabilities are still loading prevents sending stale params
        slowMode = true;
        videoModel.value = 'alibaba/wan-3';
        global.window.dispatchEvent({
          type: 'model-selected',
          detail: { type: 'video', id: 'alibaba/wan-3' },
        });
        expect(mgr.collectVideoParams()).toEqual({});
        resolveSlowCap(
          new Response(JSON.stringify({ error: 'failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }),
        );
        await new Promise((r) => setTimeout(r, 15));
        expect(videoSection.classList.contains('u-hidden')).toBe(true);
        expect(videoDurationWrap.classList.contains('u-hidden')).toBe(false);
        expect(videoAspectRatio.children.map((c) => c.value)).toEqual(['16:9', '9:16', '1:1']);

        // 3. Minimal DOM without #videoModelParamsSection / #videoModelParamsGrid does NOT fetch /api/videos/capabilities
        byId.delete('videoModelParamsSection');
        byId.delete('videoModelParamsGrid');
        fetchLog.length = 0;
        slowMode = false;
        const minMgr = createImageManager(dom);
        minMgr.setMediaMode('video');
        global.window.dispatchEvent({ type: 'provider-changed' });
        await new Promise((r) => setTimeout(r, 15));
        expect(fetchLog.filter((f) => f.url.startsWith('/api/videos/capabilities'))).toHaveLength(0);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
        global.fetch = prevFetch;
        global.localStorage = prevStorage;
        global.DOMParser = prevDOMParser;
      }
    });
  });
});
