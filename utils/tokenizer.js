import { getEncoding } from 'js-tiktoken';

let tokenizerCache = null;

function getTokenizer() {
  if (!tokenizerCache) {
    tokenizerCache = getEncoding('cl100k_base');
  }
  return tokenizerCache;
}

/**
 * Tokenize a single text string and return the token count.
 *
 * @param {string} text
 * @returns {number}
 */
export function countTokens(text) {
  // Nullish-only coercion: `text || ''` turns the legitimate inputs 0/false
  // into empty strings, undercounting them (countTokens(0) must equal
  // countTokens('0') === 1). null/undefined still count as empty.
  return getTokenizer().encode(text == null ? '' : String(text), undefined, []).length;
}

/**
 * Tokenize multiple text strings and return an array of token counts.
 *
 * @param {string[]} texts
 * @returns {number[]}
 */
export function countTokensMultiple(texts) {
  const tokenizer = getTokenizer();
  return (Array.isArray(texts) ? texts : [texts]).map(
    (t) => tokenizer.encode(t == null ? '' : String(t), undefined, []).length,
  );
}
