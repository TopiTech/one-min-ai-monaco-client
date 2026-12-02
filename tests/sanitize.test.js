import {
  redactSecrets,
  registerSecretProvider,
  sanitizeLogText,
  sanitizePayload,
} from '../utils/sanitize.js';

describe('sanitize helpers', () => {
  test('does not let a __proto__ field alter the sanitized object prototype', () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"safe":"value"}');
    const sanitized = sanitizePayload(payload);

    expect({}.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(sanitized)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(sanitized, '__proto__')).toBe(true);
    expect(sanitized.safe).toBe('value');
  });

  test('redacts credentials and bounds arbitrary log text', () => {
    const text = sanitizeLogText('Authorization: Bearer secret-token\n' + 'x'.repeat(3000), 100);

    expect(text).toContain('Authorization: Bearer [REDACTED]');
    expect(text).not.toContain('secret-token');
    expect(text).toContain('...[truncated]');
    expect(text).not.toContain('\n');
  });

  test('redacts quoted credentials in upstream JSON text', () => {
    const text = sanitizeLogText('{"api_key":"secret-value","message":"failed"}');

    expect(text).not.toContain('secret-value');
    expect(text).toContain('[REDACTED]');
  });

  test('scrubs registered active secrets across strings, payloads, and log text', () => {
    const dynamicSecrets = ['sk-live-secret-abcdef1234', 'sk-live-secret'];
    registerSecretProvider(() => dynamicSecrets);
    try {
      expect(redactSecrets('failed with sk-live-secret-abcdef1234 inside')).toBe(
        'failed with [REDACTED] inside',
      );
      expect(sanitizeLogText('upstream echoed sk-live-secret-abcdef1234 without header')).toBe(
        'upstream echoed [REDACTED] without header',
      );
      expect(
        sanitizePayload({
          detail: 'using sk-live-secret-abcdef1234',
          nested: ['arr-sk-live-secret'],
        }),
      ).toEqual({
        detail: 'using [REDACTED]',
        nested: ['arr-[REDACTED]'],
      });
    } finally {
      dynamicSecrets.length = 0;
    }

    const shortSecrets = ['abc123'];
    registerSecretProvider(() => shortSecrets);
    try {
      expect(redactSecrets('token=abc123')).toBe('token=[REDACTED]');
    } finally {
      shortSecrets.length = 0;
    }
  });

  test('masks cookies, API key headers, and OAuth/private key fields', () => {
    const sanitized = sanitizePayload({
      cookie: 'session=abc',
      'set-cookie': 'id=xyz',
      'x-api-key': 'k1',
      'x-local-bff-token': 't1',
      access_token: 'at',
      refresh_token: 'rt',
      client_secret: 'cs',
      private_key: 'pk',
      safe: 'ok',
    });
    expect(sanitized).toEqual({
      cookie: '[MASKED]',
      'set-cookie': '[MASKED]',
      'x-api-key': '[MASKED]',
      'x-local-bff-token': '[MASKED]',
      access_token: '[MASKED]',
      refresh_token: '[MASKED]',
      client_secret: '[MASKED]',
      private_key: '[MASKED]',
      safe: 'ok',
    });
  });
});
