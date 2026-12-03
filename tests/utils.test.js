/**
 * Unit tests for the pure helper functions in public/js/utils.js.
 *
 * The module is browser-only (uses document / window) so we run it inside
 * jsdom. These tests are intentionally narrow: the helpers are stateless
 * and side-effect free.
 */
import { jest } from '@jest/globals';
import { TextEncoder } from 'util';

/**
 * Minimal browser-ish globals. We only need what utils.js touches:
 * document.createElementNS for the SVG helpers and window.* for the
 * markdown renderer fallback.
 */
const fakeSvgNS = 'http://www.w3.org/2000/svg';
const created = [];

global.document = {
  createElementNS: (_ns, tag) => {
    const el = {
      tagName: tag,
      attrs: {},
      children: [],
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      classList: { add: () => {} },
    };
    created.push(el);
    return el;
  },
  createTextNode: (text) => ({ nodeType: 3, data: String(text) }),
};

global.window = {};

// Make TextEncoder available for the runtime in case utils.js needs it.
if (typeof global.TextEncoder === 'undefined') {
  global.TextEncoder = TextEncoder;
}

const {
  escapeHtml,
  stripMarkdownCodeBlock,
  unescapeXmlText,
  parseXMLTags,
  repairAndParseJson,
  sanitizeXmlText,
  buildXmlRepairPrompt,
  createSvgIcon,
  appendStepIcon,
  SVG_NS,
} = await import('../public/js/utils.js');

describe('escapeHtml', () => {
  test('escapes all dangerous characters', () => {
    expect(escapeHtml(`<script>alert("x&y'z")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&amp;y&#039;z&quot;)&lt;/script&gt;',
    );
  });
  test('returns empty string for non-string input', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('');
  });
});

describe('stripMarkdownCodeBlock', () => {
  test('strips a single fenced block', () => {
    expect(stripMarkdownCodeBlock('```js\nconst x = 1;\n```')).toBe('const x = 1;');
  });
  test('returns the original text when not fenced', () => {
    expect(stripMarkdownCodeBlock('plain text')).toBe('plain text');
  });
});

describe('unescapeXmlText', () => {
  test('reverses the five XML entities', () => {
    expect(unescapeXmlText('a &lt; b &gt; c &amp; d &quot;e&quot; &apos;f&apos;')).toBe(
      'a < b > c & d "e" \'f\'',
    );
  });
});

describe('parseXMLTags', () => {
  test('extracts thought + call_tool + parameter', () => {
    const xml =
      '<thought>thinking</thought><call_tool name="read_file"><parameter name="path">a.js</parameter></call_tool>';
    const out = parseXMLTags(xml);
    expect(out.thought).toBe('thinking');
    expect(out.toolCall).toEqual({ name: 'read_file', params: { path: 'a.js' } });
  });
  test('decodes XML-escaped parameter values', () => {
    const xml =
      '<call_tool name="write_file"><parameter name="content">a &lt; b &amp;&amp; c &gt; d</parameter></call_tool>';
    const out = parseXMLTags(xml);
    expect(out.toolCall.params.content).toBe('a < b && c > d');
  });
  test('extracts finish tag', () => {
    const out = parseXMLTags('<finish>all done</finish>');
    expect(out.finish).toBe('all done');
  });
  test('falls back to JSON-shaped fragment', () => {
    const out = parseXMLTags('{"tool": "ls", "params": {"path": "."}}');
    expect(out.toolCall).toEqual({ name: 'ls', params: { path: '.' } });
  });
  test('returns nulls for empty input', () => {
    expect(parseXMLTags('')).toEqual({ thought: null, finish: null, toolCall: null });
    expect(parseXMLTags(null)).toEqual({ thought: null, finish: null, toolCall: null });
  });
  test('handles JSON with nested params', () => {
    const input = JSON.stringify({
      tool: 'read_file',
      parameters: { path: '/tmp/a.js', options: { recursive: true } },
    });
    const out = parseXMLTags(input);
    expect(out.toolCall).toEqual({
      name: 'read_file',
      params: { path: '/tmp/a.js', options: { recursive: true } },
    });
  });
  test('handles JSON with action field', () => {
    const input = JSON.stringify({ action: 'write_file', args: { content: 'hello world' } });
    const out = parseXMLTags(input);
    expect(out.toolCall).toEqual({ name: 'write_file', params: { content: 'hello world' } });
  });
  test('handles malformed XML gracefully', () => {
    const input = String.fromCharCode(60) + 'thought>partial';
    const out = parseXMLTags(input);
    expect(out.thought).toBe('partial');
    expect(out.finish).toBeNull();
    expect(out.toolCall).toBeNull();
  });
  test('handles non-string input', () => {
    expect(parseXMLTags(42)).toEqual({ thought: null, finish: null, toolCall: null });
    expect(parseXMLTags({})).toEqual({ thought: null, finish: null, toolCall: null });
  });
  test('extracts multiple parameters', () => {
    var dq = String.fromCharCode(34);
    var cp = String.fromCharCode(60) + '/parameter>';
    var cc = String.fromCharCode(60) + '/call_tool>';
    var input =
      String.fromCharCode(60) +
      'call_tool name=' +
      dq +
      'read_file' +
      dq +
      '>' +
      String.fromCharCode(60) +
      'parameter name=' +
      dq +
      'path' +
      dq +
      '>a.js' +
      cp +
      String.fromCharCode(60) +
      'parameter name=' +
      dq +
      'encoding' +
      dq +
      '>utf-8' +
      cp +
      cc;
    const out = parseXMLTags(input);
    expect(out.toolCall).toEqual({ name: 'read_file', params: { path: 'a.js', encoding: 'utf-8' } });
  });
  test('handles unquoted XML attribute', () => {
    var input =
      String.fromCharCode(60) +
      'call_tool name=git_status>' +
      String.fromCharCode(60) +
      'parameter name=repo>/tmp/my-repo' +
      String.fromCharCode(60) +
      '/parameter>' +
      String.fromCharCode(60) +
      '/call_tool>';
    const out = parseXMLTags(input);
    expect(out.toolCall).toEqual({ name: 'git_status', params: { repo: '/tmp/my-repo' } });
  });

  test('handles missing parameter closing tags gracefully without merging them', () => {
    const xml =
      '<call_tool name="write_file"><parameter name="path">src/app.js<parameter name="content">console.log(1);</parameter></call_tool>';
    const out = parseXMLTags(xml);
    expect(out.toolCall).toEqual({
      name: 'write_file',
      params: {
        path: 'src/app.js',
        content: 'console.log(1);',
      },
    });
  });

  test('handles XML tag casing variations (case-insensitive)', () => {
    const xml =
      '<THOUGHT>thinking...</THOUGHT><CALL_TOOL name="read_file"><PARAMETER name="path">a.js</PARAMETER></CALL_TOOL>';
    const out = parseXMLTags(xml);
    expect(out.thought).toBe('thinking...');
    expect(out.toolCall).toEqual({
      name: 'read_file',
      params: { path: 'a.js' },
    });
  });

  test('handles raw unescaped < and > inside parameter content without breaking next parameter', () => {
    const xml =
      '<call_tool name="test"><parameter name="code">if (a < b && c > d) { return; }</parameter><parameter name="opt">yes</parameter></call_tool>';
    const out = parseXMLTags(xml);
    expect(out.toolCall.params.code).toBe('if (a < b && c > d) { return; }');
    expect(out.toolCall.params.opt).toBe('yes');
  });

  // F-14: parseXMLTags must reject oversized input to prevent DoS.
  test('drops inputs larger than the maximum size cap', () => {
    const big = '<thought>' + 'a'.repeat(300 * 1024) + '</thought>';
    const out = parseXMLTags(big);
    expect(out).toEqual({ thought: null, finish: null, toolCall: null });
  });

  // F-14: parseXMLTags caps the number of JSON-fallback candidates.
  test('caps the JSON-fallback candidate count', () => {
    // Build a long string of 64 separate JSON object fragments so the
    // balanced-object extractor returns many candidates. parseXMLTags
    // should still complete quickly and not exceed the candidate cap.
    let payload = '';
    for (let i = 0; i < 64; i++) {
      payload += `{"tool":"t${i}","params":{"i":${i}}}`;
    }
    const out = parseXMLTags(payload);
    // Some tool call should be returned (within the cap), but never all 64.
    expect(out.toolCall).not.toBeNull();
    expect(out.toolCall.name).toMatch(/^t\d+$/);
    expect(Number(out.toolCall.params.i)).toBeLessThan(64);
  });

  test('extracts thought from <thinking> and <think> tags', () => {
    const thinkingXml =
      '<thinking>reasoning with thinking tag</thinking><call_tool name="read_file"><parameter name="path">a.js</parameter></call_tool>';
    const outThinking = parseXMLTags(thinkingXml);
    expect(outThinking.thought).toBe('reasoning with thinking tag');
    expect(outThinking.toolCall).toEqual({ name: 'read_file', params: { path: 'a.js' } });

    const thinkXml = '<think>reasoning with think tag</think><finish>done</finish>';
    const outThink = parseXMLTags(thinkXml);
    expect(outThink.thought).toBe('reasoning with think tag');
    expect(outThink.finish).toBe('done');
  });

  test('converts <artifact> tag into write_file toolCall when no call_tool is present', () => {
    const artifactXml =
      '<thinking>Building 3D portfolio</thinking>\n<artifact identifier="threejs-scroll-portfolio" type="text/html" title="Scroll-Synced 3D Portfolio">\n<!DOCTYPE html><html><body><h1>Portfolio</h1></body></html>\n</artifact>';
    const out = parseXMLTags(artifactXml);
    expect(out.thought).toBe('Building 3D portfolio');
    expect(out.toolCall).toEqual({
      name: 'write_file',
      params: {
        path: 'threejs-scroll-portfolio.html',
        content: '<!DOCTYPE html><html><body><h1>Portfolio</h1></body></html>',
      },
    });
  });

  test('converts <artifact> with file extension in identifier into write_file toolCall', () => {
    const artifactXml =
      '<artifact identifier="src/app.js" type="application/javascript">\nconsole.log(1);\n</artifact>';
    const out = parseXMLTags(artifactXml);
    expect(out.toolCall).toEqual({
      name: 'write_file',
      params: {
        path: 'src/app.js',
        content: 'console.log(1);',
      },
    });
  });

  test('treats non-thought text outside <thinking> as finish if no toolCall or finish tag exists', () => {
    const xml = '<thinking>I have checked everything.</thinking>\nAll tests pass and the code is clean.';
    const out = parseXMLTags(xml);
    expect(out.thought).toBe('I have checked everything.');
    expect(out.finish).toBe('All tests pass and the code is clean.');
    expect(out.toolCall).toBeNull();
  });

  test('sanitizeXmlText escapes XML metacharacters and strips control chars', () => {
    expect(sanitizeXmlText('a & b < c > d\u0001')).toBe('a &amp; b &lt; c &gt; d');
  });

  test('buildXmlRepairPrompt embeds safe original output and repair instructions', () => {
    const prompt = buildXmlRepairPrompt({
      aiText: '<finish>done</finish>',
      errorReason: 'missing close tag',
    });

    expect(prompt).toContain('XML format');
    expect(prompt).toContain('&lt;finish&gt;done&lt;/finish&gt;');
    expect(prompt).toContain('missing close tag');
    expect(prompt).toContain('<thought>, <call_tool>, <finish>');
  });

  test('repairAndParseJson preserves //, /* */, and single-quoted literals inside double-quoted JSON strings', () => {
    const raw = [
      '{',
      '  // outer comment that should be stripped',
      '  "thought": "add python helper",',
      '  "tool": "write_file",',
      '  "params": {',
      '    "path": "app.py",',
      "    \"content\": \"url = 'https://example.com' // keep comment\\n/* keep block */\\ncfg = {'k': 'v'}\",",
      '  }',
      '}',
    ].join('\n');

    const parsed = repairAndParseJson(raw);
    expect(parsed.tool).toBe('write_file');
    expect(parsed.params.content).toContain('// keep comment');
    expect(parsed.params.content).toContain('/* keep block */');
    expect(parsed.params.content).toContain("cfg = {'k': 'v'}");

    // Also repairs single-quoted JSON keys/values outside double strings while leaving inner string content intact
    const singleQuoted = `{'thought': 'edit', 'tool': 'read_file', 'params': {'path': 'a.js', 'note': "say 'hi'"}}`;
    expect(repairAndParseJson(singleQuoted)).toEqual({
      thought: 'edit',
      tool: 'read_file',
      params: { path: 'a.js', note: "say 'hi'" },
    });
  });
});

describe('createSvgIcon / appendStepIcon', () => {
  test('createSvgIcon builds an <svg> with the requested viewBox + path', () => {
    const svg = createSvgIcon('0 0 1 1', 'M0 0');
    expect(svg.tagName).toBe('svg');
    expect(svg.attrs.viewBox).toBe('0 0 1 1');
    expect(svg.children).toHaveLength(1);
    expect(svg.children[0].attrs.d).toBe('M0 0');
  });
  test("appendStepIcon falls back to 'thought' for unknown types", () => {
    const container = { appendChild: jest.fn() };
    appendStepIcon(container, 'this-type-does-not-exist');
    expect(container.appendChild).toHaveBeenCalled();
    // First call is the SVG, second is the text node.
    const textNode = container.appendChild.mock.calls[1][0];
    // i18n returns the key when translations aren't loaded in test environment
    expect(textNode.data.endsWith(': ')).toBe(true);
  });
  test('SVG_NS is the SVG namespace', () => {
    expect(SVG_NS).toBe(fakeSvgNS);
  });
});

describe('Batch 1 utility regressions', () => {
  test('readSpecificLines rejects on ENOENT instead of resolving to empty string', async () => {
    const { readSpecificLines } = await import('../utils/fs-utils.js');
    await expect(readSpecificLines('/definitely-nonexistent-path-123456.txt', 1, 5)).rejects.toThrow();
  });

  test('SessionLock clears key from AsyncLocalStorage store after fn settles', async () => {
    const { SessionLock } = await import('../utils/async-lock.js');
    const lock = new SessionLock();
    let detachedCheck = null;

    await lock.acquire('k1', async () => {
      detachedCheck = new Promise((resolve) => {
        setTimeout(async () => {
          let entered = false;
          // Should wait for a fresh acquisition, not bypass via stale store
          const p = lock.acquire('k1', async () => {
            entered = true;
          });
          resolve({ p, enteredImmediately: entered });
        }, 10);
      });
    });

    const out = await detachedCheck;
    await out.p;
    expect(out.enteredImmediately).toBe(false);
  });

  test('isS3BucketUrl matches allowExactHost case-insensitively and extractAssetKey caps recursion depth', async () => {
    const { isS3BucketUrl, extractAssetKey } = await import('../utils/asset-utils.js');
    expect(
      isS3BucketUrl(new URL('https://Asset.1Min.Ai/uploads/a.png'), ['asset.1min.ai'], {
        allowExactHost: true,
      }),
    ).toBe(true);

    let nested = 'uploads/final.png';
    for (let i = 0; i < 8; i++) {
      nested = `/api/assets/proxy?key=${encodeURIComponent(nested)}`;
    }
    const extracted = extractAssetKey(nested);
    expect(typeof extracted).toBe('string');
    expect(extracted.startsWith('api/assets/proxy')).toBe(true);
  });

  test('parseXMLTags ignores prefix-colliding tags like <call_tool_example> and <artifact_info>', () => {
    const text =
      '<thought>ok</thought><call_tool_example>ignored</call_tool_example><artifact_info>note</artifact_info><finish>real finish</finish>';
    const parsed = parseXMLTags(text);
    expect(parsed.toolCall).toBeNull();
    expect(parsed.finish).toBe('real finish');
  });

  test('parseXMLTags ignores literal <finish> and <thought> tags embedded inside <call_tool> or <artifact>', () => {
    const xmlTool =
      '<thought>Editing parser</thought><call_tool name="write_file"><parameter name="path">parser.js</parameter><parameter name="content">const sample = "<thought>inner</thought><finish>nested</finish>";</parameter></call_tool>';
    const parsedTool = parseXMLTags(xmlTool);
    expect(parsedTool.thought).toBe('Editing parser');
    expect(parsedTool.finish).toBeNull();
    expect(parsedTool.toolCall).toEqual({
      name: 'write_file',
      params: {
        path: 'parser.js',
        content: 'const sample = "<thought>inner</thought><finish>nested</finish>";',
      },
    });

    const xmlNoThought =
      '<call_tool name="write_file"><parameter name="path">doc.md</parameter><parameter name="content"><thought>example</thought><finish>done</finish></parameter></call_tool>';
    const parsedNoThought = parseXMLTags(xmlNoThought);
    expect(parsedNoThought.thought).toBeNull();
    expect(parsedNoThought.finish).toBeNull();
    expect(parsedNoThought.toolCall?.name).toBe('write_file');

    const xmlArtifact =
      '<thought>Draft page</thought><artifact identifier="demo.html" type="text/html"><div><finish>inner</finish></div></artifact>';
    const parsedArtifact = parseXMLTags(xmlArtifact);
    expect(parsedArtifact.thought).toBe('Draft page');
    expect(parsedArtifact.finish).toBeNull();
    expect(parsedArtifact.toolCall).toEqual({
      name: 'write_file',
      params: {
        path: 'demo.html',
        content: '<div><finish>inner</finish></div>',
      },
    });
  });

  test('parseXMLTags JSON fallback validates params objects and non-string thought/finish', () => {
    const badParams = parseXMLTags('{"thought":["not","str"],"tool":"read_file","params":["a"]}');
    expect(badParams.thought).toBeNull();
    expect(badParams.toolCall).toEqual({ name: 'read_file', params: {} });

    const badFinish = parseXMLTags('{"finish":{"nested":true}}');
    expect(badFinish.finish).toBeNull();
  });

  test('consumeOpenAiSseStream reports max-size truncation instead of missing [DONE]', async () => {
    const { consumeOpenAiSseStream } = await import('../utils/sse.js');
    const encoder = new TextEncoder();
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n'));
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"' + 'x'.repeat(200) + '"}}]}\n\n'),
          );
          controller.close();
        },
      }),
    );
    const onError = jest.fn();
    const result = await consumeOpenAiSseStream(res, { maxBytes: 80, onContent: () => {}, onError });
    expect(result.truncated).toBe(true);
    expect(onError).toHaveBeenCalledWith('Stream exceeded maximum size');
  });

  test('readSpecificLines treats blank string endLine as EOF, extractAssetKey trims, and extractTextFromOneMinResponse handles undefined', async () => {
    const { readSpecificLines } = await import('../utils/fs-utils.js');
    const { extractAssetKey } = await import('../utils/asset-utils.js');
    const { extractTextFromOneMinResponse } = await import('../public/js/one-min-response.js');
    const fs = await import('fs/promises');
    const os = await import('os');
    const path = await import('path');

    const tmpFile = path.join(os.tmpdir(), `read-lines-${Date.now()}.txt`);
    await fs.writeFile(tmpFile, 'line1\nline2\n', 'utf8');
    try {
      expect(await readSpecificLines(tmpFile, 1, '')).toBe('line1\nline2');
    } finally {
      await fs.rm(tmpFile, { force: true });
    }

    expect(extractAssetKey('  /api/assets/proxy?key=images%2Fa.png  ')).toBe('images/a.png');
    expect(extractTextFromOneMinResponse({ aiRecord: { resultObject: ['ok'] } })).toBe('ok');
  });
});

describe('Prototype pollution and dispatcher hardening regressions', () => {
  test('parseXMLTags strips __proto__, constructor, and prototype keys in XML and JSON parameters', () => {
    const xml =
      '<call_tool name="read_file">' +
      '<parameter name="__proto__">{"polluted":true}</parameter>' +
      '<parameter name="constructor">bad</parameter>' +
      '<parameter name="prototype">bad</parameter>' +
      '<parameter name="path">safe.txt</parameter>' +
      '</call_tool>';
    const parsedXml = parseXMLTags(xml);
    expect(parsedXml.toolCall.name).toBe('read_file');
    expect(parsedXml.toolCall.params).toEqual({ path: 'safe.txt' });
    expect(Object.hasOwn(parsedXml.toolCall.params, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsedXml.toolCall.params, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsedXml.toolCall.params, 'prototype')).toBe(false);
    expect({}.polluted).toBeUndefined();

    const jsonText =
      '{"tool":"read_file","params":{"__proto__":{"polluted2":true},"constructor":"bad","prototype":"bad","path":"json.txt"}}';
    const parsedJson = parseXMLTags(jsonText);
    expect(parsedJson.toolCall.name).toBe('read_file');
    expect(parsedJson.toolCall.params).toEqual({ path: 'json.txt' });
    expect(Object.hasOwn(parsedJson.toolCall.params, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsedJson.toolCall.params, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsedJson.toolCall.params, 'prototype')).toBe(false);
    expect({}.polluted2).toBeUndefined();
  });

  test('appendStepIcon ignores Object.prototype keys like constructor and toString', () => {
    for (const badType of ['constructor', 'toString', '__proto__']) {
      const container = { appendChild: jest.fn() };
      appendStepIcon(container, badType);
      expect(container.appendChild).toHaveBeenCalledTimes(2);
      expect(container.appendChild.mock.calls[0][0].tagName).toBe('svg');
      expect(container.appendChild.mock.calls[1][0].data.endsWith(': ')).toBe(true);
    }
  });
});
