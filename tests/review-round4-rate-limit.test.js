/**
 * Regression test: paid/spawning endpoints get their own (tighter) rate limit
 * instead of sharing the 180/min general API budget.
 *
 * The environment is configured before importing server.js because
 * `serverConfig` snapshots the environment at module evaluation.
 */
import { jest } from '@jest/globals';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_GENERATION_MAX = '1';
process.env.RATE_LIMIT_MAX = '1000';

jest.unstable_mockModule('../utils/api-client.js', () => ({
  callOneMin: jest.fn(async () => ({
    aiRecord: { status: 'SUCCESS', aiRecordDetail: { resultObject: ['https://storage.1min.ai/x.png'] } },
  })),
  extractText: jest.fn(() => ''),
  isFailedResponse: jest.fn(() => false),
  extractFailureMessage: jest.fn(() => 'mocked failure'),
  normalizeOneMinRawResponse: jest.fn(async (data) => data),
  normalizeAssetResponse: jest.fn((d) => ({ key: d?.asset?.key || '', url: '', raw: d })),
  parseResponsePayload: jest.fn(async () => ({})),
}));

const { createApp } = await import('../server.js');

describe('generation rate limiting', () => {
  let app;

  beforeEach(() => {
    app = createApp({ requireLocalAuth: false, enableRateLimit: true });
  });

  test('a second paid generation within the window is rejected with 429', async () => {
    const first = await request(app).post('/api/images/generate').send({ prompt: 'a cat' });
    expect(first.status).toBe(200);

    const second = await request(app).post('/api/images/generate').send({ prompt: 'a dog' });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('TOO_MANY_REQUESTS');
  });

  test('cheap capabilities reads are not counted against the generation budget', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/api/images/capabilities');
      expect(res.status).toBe(200);
    }
  });
});
