/**
 * Unit tests for api-client utility
 * Run with: node --experimental-vm-modules node_modules/.bin/jest
 */

import { extractText, normalizeAssetResponse } from '../utils/api-client.js';

// Mock environment variable
process.env.ONE_MIN_AI_API_KEY = 'test-api-key';

describe('api-client', () => {
  describe('extractText', () => {
    test('should extract text from aiRecord.aiRecordDetail.resultObject', () => {
      const data = {
        aiRecord: {
          aiRecordDetail: {
            resultObject: 'Hello, world!',
          },
        },
      };
      expect(extractText(data)).toBe('Hello, world!');
    });

    test('should extract text from aiRecord.aiRecordDetail.result', () => {
      const data = {
        aiRecord: {
          aiRecordDetail: {
            result: 'Test result',
          },
        },
      };
      expect(extractText(data)).toBe('Test result');
    });

    test('should extract text from result field', () => {
      const data = { result: 'Simple result' };
      expect(extractText(data)).toBe('Simple result');
    });

    test('should extract text from message field', () => {
      const data = { message: 'Message text' };
      expect(extractText(data)).toBe('Message text');
    });

    test('should extract text from text field', () => {
      const data = { text: 'Text content' };
      expect(extractText(data)).toBe('Text content');
    });

    test('should extract text from content field', () => {
      const data = { content: 'Content here' };
      expect(extractText(data)).toBe('Content here');
    });

    test('should extract text from aiRecord.output (image URL fallback)', () => {
      const data = {
        aiRecord: {
          output: 'images/2024_09_30_03_47_31_072_210865.webp',
        },
      };
      expect(extractText(data)).toBe('images/2024_09_30_03_47_31_072_210865.webp');
    });

    test('should handle array result', () => {
      const data = {
        aiRecord: {
          aiRecordDetail: {
            resultObject: ['Line 1', 'Line 2', 'Line 3'],
          },
        },
      };
      expect(extractText(data)).toBe('Line 1\nLine 2\nLine 3');
    });

    test('should handle object result by JSON stringifying', () => {
      const data = {
        aiRecord: {
          aiRecordDetail: {
            resultObject: { key: 'value' },
          },
        },
      };
      expect(extractText(data)).toBe(JSON.stringify({ key: 'value' }, null, 2));
    });

    test('should prefer chat resultObject over generic lifecycle message', () => {
      const data = {
        message: 'Stream completed',
        aiRecord: {
          aiRecordDetail: {
            responseObject: {},
            resultObject: ['It looks like you are testing the system.'],
          },
        },
      };
      expect(extractText(data)).toBe('It looks like you are testing the system.');
    });

    test('should ignore empty responseObject and extract nested chat output', () => {
      const data = {
        uuid: 'record-id',
        responseObject: {},
        aiRecordDetail: {
          responseObject: {},
          resultObject: ['Assistant answer'],
        },
      };
      expect(extractText(data)).toBe('Assistant answer');
    });

    test('should return JSON stringified data when no candidates match', () => {
      const data = { unknown: 'structure' };
      expect(extractText(data)).toBe(JSON.stringify(data, null, 2));
    });

    test('should handle null and undefined gracefully', () => {
      expect(extractText(null)).toBe('null');
      // extractText(undefined) returns undefined because JSON.stringify(undefined) returns undefined
      expect(extractText(undefined)).toBeUndefined();
    });

    test('should handle empty object', () => {
      expect(extractText({})).toBe('{}');
    });

    test('should ignore null candidate fields instead of short-circuiting with "null"', () => {
      expect(extractText({ content: null, text: 'Fallback answer' })).toBe('Fallback answer');
      expect(
        extractText({
          aiRecord: {
            aiRecordDetail: {
              resultObject: null,
              result: 'Real result',
            },
          },
        }),
      ).toBe('Real result');
      expect(extractText({ resultObject: [null, 'Valid item'] })).toBe('Valid item');
    });
  });

  describe('normalizeAssetResponse', () => {
    test('should normalize asset key and build asset URL', () => {
      const data = {
        asset: {
          key: 'uploads/example.png',
        },
      };

      expect(normalizeAssetResponse(data)).toEqual({
        key: 'uploads/example.png',
        url: 'https://asset.1min.ai/uploads/example.png',
        raw: data,
      });
    });

    test('should preserve absolute asset URLs', () => {
      const data = {
        fileContent: {
          path: 'https://asset.1min.ai/uploads/example.png',
        },
      };

      expect(normalizeAssetResponse(data)).toEqual({
        key: 'https://asset.1min.ai/uploads/example.png',
        url: 'https://asset.1min.ai/uploads/example.png',
        raw: data,
      });
    });

    test('should extract text from shared DAG objects while still guarding cycles', () => {
      const node = { foo: 'bar' };
      const dag = { content: node, text: { resultObject: node } };
      expect(extractText(dag)).toBe(JSON.stringify(node, null, 2));

      const cyclic = {};
      cyclic.self = cyclic;
      expect(() => extractText({ resultObject: cyclic })).not.toThrow();
    });
  });

  describe('normalizeOneMinRawResponse', () => {
    test('preserves streamed chunks when final-result has no text candidate', async () => {
      const { normalizeOneMinRawResponse } = await import('../utils/api-client.js');
      const sseBody = [
        'event: content',
        'data: {"content":"Hello "}',
        '',
        'event: content',
        'data: {"content":"world"}',
        '',
        'event: final-result',
        'data: {"aiRecord":{"status":"SUCCESS","aiRecordDetail":{"resultObject":[]}}}',
        '',
      ].join('\n');

      const fakeResp = new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
      const normalized = await normalizeOneMinRawResponse(fakeResp);
      expect(normalized.result).toBe('Hello world');
      expect(normalized.text).toBe('Hello world');
    });
  });
});
