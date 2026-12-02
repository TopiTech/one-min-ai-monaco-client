/**
 * Unit tests for config/models.js dynamic model fetching.
 *
 * Covers: initModels, fetchModels fallback, getModelSyncStatus,
 * and hardcoded model list shape.
 */
import { jest } from '@jest/globals';

// Stub fetch globally
const originalFetch = globalThis.fetch;
beforeEach(() => {
  process.env.ONE_MIN_AI_API_KEY = 'test-api-key';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

function mockFetchJson(data) {
  globalThis.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'application/json']]),
    json: async () => data,
    text: async () => JSON.stringify(data),
  }));
}

function mockFetchError(status = 500) {
  globalThis.fetch = jest.fn(async () => ({
    ok: false,
    status,
    headers: new Map([['content-type', 'application/json']]),
    json: async () => ({ error: 'fail' }),
    text: async () => JSON.stringify({ error: 'fail' }),
  }));
}

describe('config/models.js', () => {
  // ----------------------------------------------------------------
  // Hardcoded model lists
  // ----------------------------------------------------------------
  describe('hardcoded model lists', () => {
    test('getChatModels returns an array of models', async () => {
      const { getChatModels } = await import('../config/models.js');
      const models = getChatModels();
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBeGreaterThan(0);
      expect(models[0]).toHaveProperty('id');
      expect(models[0]).toHaveProperty('label');
      expect(models[0]).toHaveProperty('provider');
    });

    test('getCodeModels returns an array with code-tagged models', async () => {
      const { getCodeModels } = await import('../config/models.js');
      const models = getCodeModels();
      expect(models.length).toBeGreaterThan(0);
      expect(models.some((m) => m.id === 'qwen3-coder-plus')).toBe(true);
    });

    test('includes newly added Anthropic, OpenAI, and Z.AI models in chat and code models', async () => {
      const { getChatModels, getCodeModels } = await import('../config/models.js');
      const chatModels = getChatModels();
      const codeModels = getCodeModels();

      const newModelIds = [
        'qwen3.7-plus',
        'qwen3.6-max-preview',
        'claude-sonnet-5',
        'claude-opus-5',
        'claude-fable-5-1',
        'claude-fable-5',
        'deepseek-v4-pro',
        'gemini-3.8-flash',
        'moonshotai/kimi-k3',
        'gpt-5.6-terra',
        'gpt-5.6-sol',
        'gpt-5.6-luna',
        'grok-4.6',
        'glm-5.3',
        'glm-5.2',
        'glm-5.1',
        'glm-5',
      ];

      for (const id of newModelIds) {
        expect(chatModels.some((m) => m.id === id)).toBe(true);
        expect(codeModels.some((m) => m.id === id)).toBe(true);
      }
    });

    test('getImageModels returns an array with image models', async () => {
      const { getImageModels } = await import('../config/models.js');
      const models = getImageModels();
      expect(models.length).toBeGreaterThan(0);
      expect(models.some((m) => m.id === 'gpt-image-2')).toBe(true);
    });
  });

  test('normalizes the documented model catalog fields and ignores disabled models', async () => {
    globalThis.fetch = jest.fn(async (url) => {
      const feature = new URL(url).searchParams.get('feature');
      const models =
        feature === 'UNIFY_CHAT_WITH_AI'
          ? [
              {
                modelId: 'live-chat-model',
                name: 'Live Chat Model',
                provider: 'openai',
                status: 'ACTIVE',
                features: ['UNIFY_CHAT_WITH_AI'],
              },
              {
                modelId: 'disabled-chat-model',
                name: 'Disabled Chat Model',
                provider: 'openai',
                status: 'DISABLED',
                features: ['UNIFY_CHAT_WITH_AI'],
              },
            ]
          : [];
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ models }),
        text: async () => JSON.stringify({ models }),
      };
    });

    const { fetchModels, getChatModels } = await import('../config/models.js');
    await fetchModels();

    expect(getChatModels()).toEqual([
      {
        id: 'live-chat-model',
        label: 'Live Chat Model',
        provider: 'OpenAI',
        tags: [],
      },
    ]);
  });

  // ----------------------------------------------------------------
  // getModelSyncStatus
  // ----------------------------------------------------------------
  describe('getModelSyncStatus', () => {
    test('returns an object with ok, lastSync, error, and source', async () => {
      const { getModelSyncStatus } = await import('../config/models.js');
      const status = getModelSyncStatus();
      expect(status).toHaveProperty('ok');
      expect(status).toHaveProperty('lastSync');
      expect(status).toHaveProperty('source');
    });
  });

  // ----------------------------------------------------------------
  // fetchModels (initModels) - successful fetch
  // ----------------------------------------------------------------
  describe('initModels with successful model discovery fetches', () => {
    test('updates model lists when fetch succeeds', async () => {
      mockFetchJson({
        models: [
          { type: 'CHAT', id: 'test-chat-model', label: 'Test Chat' },
          { type: 'CODE_GENERATOR', id: 'test-code-model', label: 'Test Code' },
          { type: 'IMAGE_GENERATOR', id: 'test-image-model', label: 'Test Image' },
        ],
      });

      const { initModels } = await import('../config/models.js');
      await initModels();

      const status = await import('../config/models.js').then((m) => m.getModelSyncStatus());
      expect(status.ok).toBe(true);
      expect(status.lastSync).not.toBeNull();
      expect(status.source).toBe('remote');
      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      for (const feature of ['UNIFY_CHAT_WITH_AI', 'CODE_GENERATOR', 'IMAGE_GENERATOR', 'IMAGE_EDITOR']) {
        expect(globalThis.fetch).toHaveBeenCalledWith(
          expect.stringContaining(`/models?feature=${feature}`),
          expect.objectContaining({ method: 'GET' }),
        );
      }
    });
  });

  // ----------------------------------------------------------------
  // fetchModels - 404 fallback
  // ----------------------------------------------------------------
  describe('initModels with 404 from model discovery', () => {
    test('treats 404 as feature unavailable without error', async () => {
      mockFetchError(404);

      const { initModels, getModelSyncStatus } = await import('../config/models.js');
      await initModels();

      const status = getModelSyncStatus();
      expect(status.ok).toBe(true); // 404 = feature unavailable, not system error
      expect(status.source).toBe('fallback');
      expect(status.error).toContain('unavailable');
    });
  });

  // ----------------------------------------------------------------
  // fetchModels - 500 error
  // ----------------------------------------------------------------
  describe('initModels with 500 from model discovery', () => {
    test('marks sync as failed on server error', async () => {
      mockFetchError(500);

      const { serverConfig } = await import('../config/server.js');
      const previousAttempts = serverConfig.apiRetryAttempts;
      serverConfig.apiRetryAttempts = 0;

      try {
        const { initModels, getModelSyncStatus } = await import('../config/models.js');
        await initModels();

        const status = getModelSyncStatus();
        expect(status.ok).toBe(false);
        expect(status.error).toBeDefined();
        expect(status.source).toBe('fallback');
      } finally {
        serverConfig.apiRetryAttempts = previousAttempts;
      }
    });
  });

  // ----------------------------------------------------------------
  // fetchModels - different field names (type / featureType / modelType)
  // ----------------------------------------------------------------
  describe('fetchModels handles different model type field names', () => {
    test('accepts featureType as alternative to type', async () => {
      mockFetchJson({
        models: [{ featureType: 'CHAT', id: 'alt-chat-model', label: 'Alt Chat' }],
      });

      const { initModels, getModelSyncStatus } = await import('../config/models.js');
      await initModels();

      expect(getModelSyncStatus().ok).toBe(true);
    });

    test('normalizes malformed entries and removes duplicate model IDs', async () => {
      mockFetchJson({
        models: [
          { type: 'CHAT', id: 'safe-chat', label: 'Safe Chat', provider: '__proto__', tags: ['fast'] },
          { type: 'CHAT', id: 'safe-chat', label: 'Duplicate', provider: 'Other' },
          { type: 'CHAT', label: 'Missing ID', provider: 'Other' },
          null,
          { type: 'CHAT', id: 'fallback-label', provider: 'Other' },
        ],
      });

      const { fetchModels, getChatModels } = await import('../config/models.js');
      await fetchModels();

      expect(getChatModels()).toEqual([
        expect.objectContaining({
          id: 'safe-chat',
          label: 'Safe Chat',
          provider: '__proto__',
          tags: ['fast'],
        }),
        expect.objectContaining({
          id: 'fallback-label',
          label: 'fallback-label',
          provider: 'Other',
          tags: [],
        }),
      ]);
    });
  });

  describe('fetchModels skips 1min discovery when API key is missing', () => {
    test('keeps fallback status without making HTTP requests when ONE_MIN_AI_API_KEY is unset', async () => {
      const prevKey = process.env.ONE_MIN_AI_API_KEY;
      delete process.env.ONE_MIN_AI_API_KEY;
      mockFetchError(500);

      try {
        const { fetchModels, getModelSyncStatus } = await import('../config/models.js');
        await fetchModels({ provider: '1min' });

        expect(globalThis.fetch).not.toHaveBeenCalled();
        const status = getModelSyncStatus();
        expect(status.ok).toBe(true);
        expect(status.source).toBe('fallback');
        expect(status.error).toBeNull();
      } finally {
        if (prevKey !== undefined) {
          process.env.ONE_MIN_AI_API_KEY = prevKey;
        }
      }
    });
  });

  describe('1forall normalization, empty responses, and concurrent fetch coalescing', () => {
    test('deduplicates 1forall models, omits non-finite max_tokens, and updates status on empty catalogs', async () => {
      const prevKey = process.env.ONE_FOR_ALL_API_KEY;
      process.env.ONE_FOR_ALL_API_KEY = 'test-1forall-key';

      try {
        globalThis.fetch = jest.fn(async (url) => {
          if (String(url).includes('/v1/external/llm/models/')) {
            return new Response(
              JSON.stringify([
                {
                  code: 'dup-llm',
                  name: 'First',
                  min_max_tokens: 'bad',
                  default_max_tokens: '2048',
                },
                { code: 'dup-llm', name: 'Second' },
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        });

        const { fetchModels, getChatModels, getModelSyncStatus } = await import('../config/models.js');
        await fetchModels({ provider: '1forall' });

        const chatModels = getChatModels('1forall');
        expect(chatModels).toHaveLength(1);
        expect(chatModels[0].meta?.minMaxTokens).toBeUndefined();
        expect(chatModels[0].meta?.defaultMaxTokens).toBe(2048);

        // Now all 3 endpoints return empty arrays -> lastOneForAllFetchStatus should reflect fallback update
        globalThis.fetch = jest.fn(
          async () =>
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        );
        await fetchModels({ provider: '1forall' });
        const emptyStatus = getModelSyncStatus('1forall');
        expect(emptyStatus.ok).toBe(true);
        expect(emptyStatus.source).toBe('fallback');
        expect(emptyStatus.error).toContain('No active 1forall.ai models');
      } finally {
        if (prevKey === undefined) {
          delete process.env.ONE_FOR_ALL_API_KEY;
        } else {
          process.env.ONE_FOR_ALL_API_KEY = prevKey;
        }
      }
    });

    test('coalesces concurrent fetchModels calls per provider', async () => {
      const prevKey = process.env.ONE_MIN_AI_API_KEY;
      process.env.ONE_MIN_AI_API_KEY = 'test-1min-key';

      try {
        mockFetchJson({
          models: [{ type: 'CHAT', id: 'coalesced-chat', label: 'Coalesced Chat' }],
        });
        const { fetchModels } = await import('../config/models.js');
        await Promise.all([fetchModels({ provider: '1min' }), fetchModels({ provider: '1min' })]);
        expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      } finally {
        if (prevKey === undefined) {
          delete process.env.ONE_MIN_AI_API_KEY;
        } else {
          process.env.ONE_MIN_AI_API_KEY = prevKey;
        }
      }
    });

    test('does not tag non-reasoning models as reasoning', async () => {
      const { getChatModels, resetProviderModels } = await import('../config/models.js');
      resetProviderModels('1min');
      const grokNonReasoning = getChatModels('1min').find((m) => m.id === 'grok-4-fast-non-reasoning');
      expect(grokNonReasoning).toBeDefined();
      expect(grokNonReasoning.tags).not.toContain('reasoning');

      const { getVideoModels } = await import('../config/models.js');
      const veo3 = getVideoModels('1min').find((m) => m.id === 'veo3-video');
      expect(veo3).toBeDefined();
      expect(veo3.tags).not.toContain('reasoning');
    });

    test('coalesces queued extended model fetches while non-extended fetches run concurrently', async () => {
      const prevKey = process.env.ONE_MIN_AI_API_KEY;
      process.env.ONE_MIN_AI_API_KEY = 'test-1min-key';

      try {
        const resolversWave1 = [];
        const resolversWave2 = [];

        globalThis.fetch = jest.fn((url) => {
          const urlStr = String(url);
          const isExtendedOnly = urlStr.includes('VIDEO') || urlStr.includes('/openai/v1/models');
          return new Promise((resolve) => {
            if (!isExtendedOnly && resolversWave1.length < 4 && resolversWave2.length === 0) {
              resolversWave1.push(resolve);
            } else {
              resolversWave2.push(resolve);
            }
          });
        });

        const { fetchModels } = await import('../config/models.js');
        const okJson = (items = []) => ({
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ models: items }),
          text: async () => JSON.stringify({ models: items }),
        });

        // Start a non-extended fetch (4 feature endpoints)
        const p1 = fetchModels({ provider: '1min', includeAll: false });
        // Wait until wave 1's 4 requests are all in flight
        for (let i = 0; i < 20 && resolversWave1.length < 4; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(resolversWave1).toHaveLength(4);

        // Queue an extended fetch behind p1 — it must wait without starting wave 2 yet
        const p2 = fetchModels({ provider: '1min', includeAll: true });
        await new Promise((r) => setTimeout(r, 15));
        expect(resolversWave2).toHaveLength(0);

        // Complete wave 1
        for (const r of resolversWave1) r(okJson([{ type: 'CHAT', id: 'm1', label: 'M1' }]));
        await p1;

        // Now p2's wave 2 starts (6 feature calls, then 1 compat catalog call)
        for (let i = 0; i < 20 && resolversWave2.length < 6; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(resolversWave2).toHaveLength(6);
        for (const r of resolversWave2.splice(0)) {
          r(okJson([{ type: 'CHAT', id: 'm2', label: 'M2' }]));
        }
        // Resolve the compat catalog call that follows Promise.allSettled
        for (let i = 0; i < 20 && resolversWave2.length < 1; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (const r of resolversWave2.splice(0)) {
          r(okJson([]));
        }
        await p2;
      } finally {
        if (prevKey === undefined) {
          delete process.env.ONE_MIN_AI_API_KEY;
        } else {
          process.env.ONE_MIN_AI_API_KEY = prevKey;
        }
      }
    });

    test('ignores stale in-flight sync results if resetProviderModels runs mid-fetch', async () => {
      const prevKey = process.env.ONE_MIN_AI_API_KEY;
      process.env.ONE_MIN_AI_API_KEY = 'test-1min-key';

      try {
        const resolvers = [];
        globalThis.fetch = jest.fn(
          () =>
            new Promise((resolve) => {
              resolvers.push(resolve);
            }),
        );
        const { fetchModels, resetProviderModels, getModelSyncStatus, getChatModels } =
          await import('../config/models.js');
        const pending = fetchModels({ provider: '1min' });
        await Promise.resolve();
        resetProviderModels('1min');

        for (const resolveFetch of resolvers) {
          resolveFetch({
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'application/json']]),
            json: async () => ({
              models: [{ type: 'CHAT', id: 'stale-remote-model', label: 'Stale' }],
            }),
            text: async () => '{}',
          });
        }

        await pending;
        expect(getModelSyncStatus('1min').source).toBe('fallback');
        expect(getChatModels('1min').some((m) => m.id === 'stale-remote-model')).toBe(false);
      } finally {
        if (prevKey === undefined) {
          delete process.env.ONE_MIN_AI_API_KEY;
        } else {
          process.env.ONE_MIN_AI_API_KEY = prevKey;
        }
      }
    });

    test('clears in-flight promise across resetProviderModels, reports non-array 1forall catalogs as failures, and clears stale limits', async () => {
      const prev1Min = process.env.ONE_MIN_AI_API_KEY;
      const prev1ForAll = process.env.ONE_FOR_ALL_API_KEY;
      process.env.ONE_MIN_AI_API_KEY = 'test-1min-key';
      process.env.ONE_FOR_ALL_API_KEY = 'test-1forall-key';

      try {
        const { fetchModels, resetProviderModels, getModelSyncStatus, getChatModels } =
          await import('../config/models.js');
        const { resolveOneForAllMaxTokens } = await import('../providers/one-for-all/models.js');

        // 1. Seed a custom limit and verify non-array catalog response is recorded as a failure.
        let llmPayload = [{ code: 'custom-lim-model', name: 'Custom Limit', min_max_tokens: 9000 }];
        globalThis.fetch = jest.fn(async (url) => {
          if (String(url).includes('/v1/external/llm/models/')) {
            return new Response(JSON.stringify(llmPayload), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (String(url).includes('/v1/external/image/models/')) {
            return new Response(JSON.stringify({ invalid: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        });

        await fetchModels({ provider: '1forall' });
        expect(resolveOneForAllMaxTokens({ requestedMaxTokens: 5000, model: 'custom-lim-model' })).toBe(9000);
        const partialStatus = getModelSyncStatus('1forall');
        expect(partialStatus.error).toContain('Invalid image model catalog');

        // 2. Subsequent LLM sync removes old model -> stale custom limit is cleared.
        llmPayload = [{ code: 'next-lim-model', name: 'Next Limit', min_max_tokens: 7000 }];
        await fetchModels({ provider: '1forall' });
        expect(resolveOneForAllMaxTokens({ requestedMaxTokens: 5000, model: 'custom-lim-model' })).toBe(5000);
        expect(resolveOneForAllMaxTokens({ requestedMaxTokens: 5000, model: 'next-lim-model' })).toBe(7000);

        // 3. After resetProviderModels('1min'), a new fetch starts immediately instead of joining the stale pending call.
        const resolvers = [];
        globalThis.fetch = jest.fn(
          () =>
            new Promise((resolve) => {
              resolvers.push(resolve);
            }),
        );
        const staleFetch = fetchModels({ provider: '1min' });
        await Promise.resolve();
        resetProviderModels('1min');

        const freshFetch = fetchModels({ provider: '1min' });
        expect(globalThis.fetch.mock.calls.length).toBeGreaterThan(4);

        const stalePayload = {
          models: [{ type: 'CHAT', id: 'fresh-chat-model', label: 'Fresh' }],
        };
        for (const resolveFetch of resolvers) {
          resolveFetch({
            ok: true,
            status: 200,
            headers: new Map([['content-type', 'application/json']]),
            json: async () => stalePayload,
            text: async () => JSON.stringify(stalePayload),
          });
        }

        await Promise.all([staleFetch, freshFetch]);
        expect(getChatModels('1min').some((m) => m.id === 'fresh-chat-model')).toBe(true);
      } finally {
        if (prev1Min === undefined) delete process.env.ONE_MIN_AI_API_KEY;
        else process.env.ONE_MIN_AI_API_KEY = prev1Min;
        if (prev1ForAll === undefined) delete process.env.ONE_FOR_ALL_API_KEY;
        else process.env.ONE_FOR_ALL_API_KEY = prev1ForAll;
      }
    });
  });
});
