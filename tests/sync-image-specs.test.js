import { jest } from '@jest/globals';
import {
  extractParameterTables,
  extractNumericRange,
  toParam,
  buildSpec,
  fetchText,
} from '../scripts/sync-image-specs.js';
import { validateGradleArgs } from '../scripts/android-build.js';

describe('scripts/sync-image-specs', () => {
  test('extractParameterTables handles tables/rows with HTML attributes and deduplicates params', () => {
    const html = `
      <table class="params">
        <thead class="head"><tr class="row"><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th><th>Default</th></tr></thead>
        <tbody class="body">
          <tr class="row"><td>prompt</td><td>string</td><td>Yes</td><td>Text prompt</td><td>-</td></tr>
          <tr class="row"><td>go_fast</td><td>string</td><td>No</td><td>Fast mode</td><td>false</td></tr>
          <tr class="row"><td>1024 x 1024</td><td>string</td><td>No</td><td>Size table leak</td><td>-</td></tr>
          <tr class="row"><td>1-10</td><td>number</td><td>No</td><td>Range sub-row</td><td>-</td></tr>
          <tr class="row"><td>prompt</td><td>string</td><td>Yes</td><td>Duplicate row</td><td>dup</td></tr>
          <tr class="row"><td>num_outputs</td><td>integer</td><td>No</td><td>Images (1-4)</td><td>1</td></tr>
        </tbody>
      </table>
    `;

    const rows = extractParameterTables(html);
    expect(rows.map((r) => r.name)).toEqual(['prompt', 'go_fast', 'num_outputs']);
    expect(rows[1].type).toBe('boolean');
  });

  test('extractNumericRange ignores inverted ranges and merges multi-range descriptions', () => {
    expect(extractNumericRange('Scale factor (1-10)')).toEqual({ min: 1, max: 10 });
    expect(extractNumericRange('Broken range (10-1)')).toBeNull();
    expect(
      extractNumericRange('Number of diffusion steps; fewer (6-10) for speed, more (20-50) for quality'),
    ).toEqual({ min: 6, max: 50 });
  });

  test('toParam unquotes defaults and omits non-numeric defaults on number fields', () => {
    expect(
      toParam({
        name: 'style',
        type: 'string',
        required: false,
        defaultValue: '"anime"',
        description: '',
      }).default,
    ).toBe('anime');

    expect(
      toParam({
        name: 'seed',
        type: 'number',
        required: false,
        defaultValue: 'Random',
        description: '',
      }).default,
    ).toBeUndefined();

    expect(
      toParam({
        name: 'steps',
        type: 'integer',
        required: false,
        defaultValue: '25',
        description: 'Steps (1-50)',
      }),
    ).toEqual({
      name: 'steps',
      type: 'integer',
      required: false,
      min: 1,
      max: 50,
      default: '25',
      description: 'Steps (1-50)',
    });

    expect(
      toParam({
        name: 'go_fast',
        type: 'string',
        required: false,
        defaultValue: 'TRUE',
        description: '',
      }),
    ).toEqual({
      name: 'go_fast',
      type: 'boolean',
      required: false,
      default: 'true',
    });

    expect(
      toParam({
        name: 'additional_images',
        type: 'array',
        required: false,
        defaultValue: '[]',
        description: 'Reference images',
      }).default,
    ).toBeUndefined();

    expect(
      toParam({
        name: 'leonardo_elements',
        type: 'string[]',
        required: false,
        defaultValue: '[ ]',
        description: 'Elements',
      }).default,
    ).toBeUndefined();
  });

  test('buildSpec records the winning URL in kept and overwritten URL in ignored for duplicate model aliases', async () => {
    const pages = {
      'https://docs.1min.ai/sitemap.xml': `
        <urlset>
          <url><loc>https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-a</loc></url>
          <url><loc>https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-b</loc></url>
        </urlset>
      `,
      'https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-a': `
        <pre>{"model": "flux-pro", "type": "IMAGE_GENERATOR"}</pre>
        <table>
          <thead><tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th><th>Default</th></tr></thead>
          <tbody><tr><td>prompt</td><td>string</td><td>Yes</td><td>Prompt</td><td>-</td></tr></tbody>
        </table>
      `,
      'https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-b': `
        <pre>{"model": "flux-pro", "type": "IMAGE_GENERATOR"}</pre>
        <table>
          <thead><tr><th>Parameter</th><th>Type</th><th>Required</th><th>Description</th><th>Default</th></tr></thead>
          <tbody><tr><td>prompt</td><td>string</td><td>Yes</td><td>Updated prompt</td><td>-</td></tr></tbody>
        </table>
      `,
    };

    const spec = await buildSpec({
      fetchPage: async (url) => pages[url],
    });

    expect(spec.failures).toEqual([]);
    expect(spec.duplicates).toEqual([
      {
        feature: 'IMAGE_GENERATOR',
        model: 'flux-pro',
        kept: 'https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-b',
        ignored: 'https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-a',
      },
    ]);
    expect(spec.features.IMAGE_GENERATOR.models['flux-pro'].source).toBe(
      'https://docs.1min.ai/docs/api/ai-for-image/image-generator/alias-b',
    );
  });

  test('fetchText does not retry 404 responses and enforces MAX_DOC_PAGE_BYTES on text fallback', async () => {
    const origFetch = global.fetch;
    try {
      const mock404 = jest.fn(async () => ({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: new Headers(),
      }));
      global.fetch = mock404;
      await expect(fetchText('https://example.invalid/missing')).rejects.toThrow('404 Not Found');
      expect(mock404).toHaveBeenCalledTimes(1);

      const mockHuge = jest.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        body: null,
        text: async () => 'x'.repeat(10 * 1024 * 1024 + 1),
      }));
      global.fetch = mockHuge;
      await expect(fetchText('https://example.invalid/huge')).rejects.toThrow('Response too large');
      expect(mockHuge).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = origFetch;
    }
  });

  test('android-build validateGradleArgs rejects Windows cmd.exe metacharacters and allows safe flags', () => {
    expect(validateGradleArgs(['assembleDebug', ':app:assembleRelease', '-Pabis=arm64-v8a'], true)).toEqual([
      'assembleDebug',
      ':app:assembleRelease',
      '-Pabis=arm64-v8a',
    ]);
    for (const bad of ['%TEMP%', 'assembleDebug&whoami', 'a|b', 'a^b', '"quoted"', 'a\nb', '']) {
      expect(() => validateGradleArgs([bad], true)).toThrow();
    }
    expect(() => validateGradleArgs(['ok\0bad'], false)).toThrow();
  });
});
