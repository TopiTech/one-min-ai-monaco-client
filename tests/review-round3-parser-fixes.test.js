/**
 * Regression tests for the agent XML parser hardening:
 * - a self-closing tool tag no longer crashes the agent loop with a TypeError,
 * - parameter extraction stays CDATA-aware and linear on large payloads.
 */
describe('agent XML parser', () => {
  test('a self-closing tool tag is a parse miss, not a TypeError', async () => {
    const { parseXMLTags } = await import('../public/js/utils.js');
    expect(() => parseXMLTags('<thought>x</thought><call_tool/>')).not.toThrow();
    expect(parseXMLTags('<thought>x</thought><call_tool/>')).toMatchObject({
      thought: 'x',
      toolCall: null,
    });
    expect(() => parseXMLTags('<finish>done</finish><tool_call />')).not.toThrow();
  });

  test('parameter extraction ignores a closing tag inside CDATA', async () => {
    const { parseXMLTags } = await import('../public/js/utils.js');
    const res = parseXMLTags(
      "<call_tool name='write_file'><parameter name='content'><![CDATA[</parameter>]]></parameter></call_tool>",
    );
    expect(res.toolCall?.name).toBe('write_file');
    expect(res.toolCall?.params?.content).toBe('</parameter>');
  });

  test('many unclosed thought tags parse in linear time', async () => {
    const { parseXMLTags } = await import('../public/js/utils.js');
    const input = '<thought>'.repeat(20000);
    const started = performance.now();
    expect(() => parseXMLTags(input)).not.toThrow();
    // Generous bound: the quadratic implementation took seconds here while
    // the linear one takes single-digit milliseconds.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('many parameters without CDATA parse in linear time', async () => {
    const { parseXMLTags } = await import('../public/js/utils.js');
    const input =
      "<call_tool name='write_file'>" + "<parameter name='a'>v</parameter>".repeat(5000) + '</call_tool>';
    const started = performance.now();
    const res = parseXMLTags(input);
    expect(res.toolCall?.params?.a).toBe('v');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
