import { serverConfig } from '../config/server.js';
import { BadRequestError } from './errors.js';

/**
 * Validates and parses web search parameters.
 * @param {object} [params] - The parameters to validate.
 * @param {boolean|string} [params.webSearch] - Whether web search is enabled.
 * @param {number|string} [params.numOfSite] - Number of sites to search.
 * @param {number|string} [params.maxWord] - Maximum words per site.
 * @returns {{ parsedWebSearch: boolean, parsedNumOfSite?: number, parsedMaxWord?: number }}
 */
export function parseWebSearchParams({ webSearch = false, numOfSite, maxWord } = {}) {
  let parsedWebSearch;
  if (typeof webSearch === 'boolean') {
    parsedWebSearch = webSearch;
  } else if (typeof webSearch === 'string') {
    const normalized = webSearch.trim().toLowerCase();
    parsedWebSearch =
      normalized !== '' &&
      normalized !== 'false' &&
      normalized !== '0' &&
      normalized !== 'no' &&
      normalized !== 'off';
  } else if (webSearch === null || webSearch === undefined) {
    parsedWebSearch = false;
  } else if (typeof webSearch === 'number') {
    parsedWebSearch = webSearch !== 0 && !Number.isNaN(webSearch);
  } else {
    throw new BadRequestError('webSearch must be a boolean');
  }

  let parsedNumOfSite;
  if (numOfSite !== undefined && numOfSite !== null && numOfSite !== '') {
    if (typeof numOfSite !== 'number' && typeof numOfSite !== 'string') {
      throw new BadRequestError('numOfSite must be a number between 1 and 10');
    }
    const raw = typeof numOfSite === 'string' ? numOfSite.trim() : numOfSite;
    if (typeof raw === 'string' && !/^-?\d+$/.test(raw)) {
      throw new BadRequestError('numOfSite must be a number between 1 and 10');
    }
    parsedNumOfSite = Number(raw);
    if (!Number.isInteger(parsedNumOfSite) || parsedNumOfSite < 1 || parsedNumOfSite > 10) {
      throw new BadRequestError('numOfSite must be a number between 1 and 10');
    }
  }

  let parsedMaxWord;
  if (maxWord !== undefined && maxWord !== null && maxWord !== '') {
    if (typeof maxWord !== 'number' && typeof maxWord !== 'string') {
      throw new BadRequestError('maxWord must be a number between 100 and 10000');
    }
    const raw = typeof maxWord === 'string' ? maxWord.trim() : maxWord;
    if (typeof raw === 'string' && !/^-?\d+$/.test(raw)) {
      throw new BadRequestError('maxWord must be a number between 100 and 10000');
    }
    parsedMaxWord = Number(raw);
    if (!Number.isInteger(parsedMaxWord) || parsedMaxWord < 100 || parsedMaxWord > 10000) {
      throw new BadRequestError('maxWord must be a number between 100 and 10000');
    }
  }

  return { parsedWebSearch, parsedNumOfSite, parsedMaxWord };
}

/**
 * Builds web search settings in the shape currently used by Chat with AI.
 * @param {object} opts
 * @param {boolean} opts.webSearch
 * @param {number} [opts.parsedNumOfSite]
 * @param {number} [opts.parsedMaxWord]
 * @returns {{ webSearch: boolean, numOfSite?: number, maxWord?: number }}
 */
export function buildWebSearchSettings({ webSearch, parsedNumOfSite, parsedMaxWord }) {
  return {
    webSearch,
    ...(parsedNumOfSite !== undefined ? { numOfSite: parsedNumOfSite } : {}),
    ...(parsedMaxWord !== undefined ? { maxWord: parsedMaxWord } : {}),
  };
}

/**
 * Builds a CODE_GENERATOR payload matching the 1min.ai API schema:
 * promptObject.prompt + flat webSearch/numOfSite/maxWord on promptObject.
 * @param {object} opts
 * @param {string} opts.prompt - The prompt text.
 * @param {string} [opts.model] - The model to use.
 * @param {boolean} opts.webSearch
 * @param {number} [opts.parsedNumOfSite]
 * @param {number} [opts.parsedMaxWord]
 * @returns {{ type: string, model: string, promptObject: { prompt: string, webSearch: boolean, numOfSite?: number, maxWord?: number } }} The payload object.
 */
export function buildCodePayload({ prompt, model, webSearch, parsedNumOfSite, parsedMaxWord }) {
  const isWebSearch = Boolean(webSearch);
  return {
    type: 'CODE_GENERATOR',
    model: model || serverConfig.defaultCodeModel,
    promptObject: {
      prompt,
      webSearch: isWebSearch,
      ...(isWebSearch && parsedNumOfSite !== undefined ? { numOfSite: parsedNumOfSite } : {}),
      ...(isWebSearch && parsedMaxWord !== undefined ? { maxWord: parsedMaxWord } : {}),
    },
  };
}

/**
 * Applies a cleaning function only to the regions of the agent response that
 * live OUTSIDE the structural tags (<call_tool>, <finish>, <artifact>, ...).
 * Content inside tool parameters is the agent's raw payload (e.g. file bodies
 * or diffs) and must never be rewritten by heuristic cleanup.
 * @param {string} text
 * @param {(segment: string, meta?: { isFirst: boolean, isLast: boolean, followedByStructuralTag: boolean }) => string} cleanFn
 * @returns {string}
 */
export function cleanOutsideStructuralTags(text, cleanFn) {
  if (typeof text !== 'string' || typeof cleanFn !== 'function') return text;
  // Monotonic linear scan for structural regions: the cursor only moves
  // forward, so unclosed opening tags cannot cause quadratic rescanning
  // (the previous lazy-regex matchAll rescanned to end-of-string per tag).
  // An opening tag without a matching close protects the remainder.
  const regions = [];
  const openRe = /<(call_tool|tool_call|finish|artifact)\b[^>]*>/gi;
  let scanCursor = 0;
  let openMatch;
  while ((openMatch = openRe.exec(text)) !== null) {
    if (openMatch.index < scanCursor) continue;
    if (/\/\s*>$/.test(openMatch[0])) {
      const regionEnd = openRe.lastIndex;
      regions.push({ start: openMatch.index, end: regionEnd });
      scanCursor = regionEnd;
      continue;
    }
    const closePrefix = `</${openMatch[1].toLowerCase()}`;
    let pos = openRe.lastIndex;
    let regionEnd = -1;
    while (pos < text.length) {
      const lt = text.indexOf('<', pos);
      if (lt === -1) break;
      if (text.startsWith('<![CDATA[', lt)) {
        const cdataEnd = text.indexOf(']]>', lt + 9);
        if (cdataEnd === -1) {
          break;
        }
        pos = cdataEnd + 3;
        continue;
      }
      if (text.slice(lt, lt + closePrefix.length).toLowerCase() === closePrefix) {
        let after = lt + closePrefix.length;
        while (after < text.length && /\s/.test(text[after])) after++;
        if (after < text.length && text[after] === '>') {
          regionEnd = after + 1;
          break;
        }
      }
      pos = lt + 1;
    }
    if (regionEnd === -1) {
      regions.push({ start: openMatch.index, end: text.length });
      break;
    }
    regions.push({ start: openMatch.index, end: regionEnd });
    scanCursor = regionEnd;
    openRe.lastIndex = regionEnd;
  }
  if (regions.length === 0) {
    return cleanFn(text, { isFirst: true, isLast: true, followedByStructuralTag: false });
  }
  let out = '';
  let cursor = 0;
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    out += cleanFn(text.slice(cursor, region.start), {
      isFirst: i === 0,
      isLast: false,
      followedByStructuralTag: true,
    });
    out += text.slice(region.start, region.end); // structural content verbatim
    cursor = region.end;
  }
  out += cleanFn(text.slice(cursor), {
    isFirst: false,
    isLast: true,
    followedByStructuralTag: false,
  });
  return out;
}

function stripCrawlStatusLines(cleaned) {
  // Tightened: the loose 'Searching for ...' form matched legitimate content,
  // so bare prose is preserved now. Status-like lines are only removed when
  // they carry a URL, except the explicit 'Searching the web' form which is
  // always treated as a status line.
  return cleaned.replace(
    /(?:^|\n)[ \t]*(?:⚙\s*|[•\-*]\s*)?(?:(?:Crawling(?:\s+site)?|Crawled(?:\s+site)?|Browsing(?:\s+page|\s+site)?|Reading\s+site|Navigating\s+to|Fetching(?:\s+URL)?|Searching(?:\s+the\s+web|\s+for)?)[^\n]*https?:\/\/\S*|Searching\s+the\s+web[^\n]*)[^\n]*(?=\n|$)/gi,
    '',
  );
}

/**
 * Strips web search artifacts, grounding preambles, and citation footers
 * that may be injected into the LLM output by search-enabled models or 1min.ai
 * grounding features.
 *
 * Structural regions of agent output (<call_tool>..., <finish>..., <artifact>...)
 * are never rewritten: their content is the agent's raw payload (file bodies,
 * diffs), and heuristic cleanup would silently corrupt it.
 * @param {string} text
 * @returns {string}
 */
export function stripSearchArtifacts(text) {
  if (typeof text !== 'string') return '';

  // Anchored to the segment start (modulo whitespace): an unanchored test
  // deleted legitimate leading prose that merely mentioned "Search results:".
  const preambleRegex =
    /^\s*(?:(?:Web\s+)?Search\s+results?(?:\s+for[^\n]*)?|Searching\s+the\s+web[^\n]*|Grounding\s+results?):?\s*\n+/i;

  const cleanSegment = (segment, { isFirst = true, isLast = true, followedByStructuralTag = false } = {}) => {
    let cleaned = segment;

    // 1. Remove trailing sources / references / citations blocks (final segment only)
    if (isLast) {
      cleaned = cleaned.replace(
        /\n+(?:(?:Web\s+)?Sources?|(?:Web\s+)?References?|Citations?|External\s+[Ll]inks?|Web\s+Search\s+Sources?):\s*\n+[\s\S]*$/i,
        '',
      );
      cleaned = cleaned.replace(/\n+(?:\[\d+\]:?\s*https?:\/\/[^\s\n]+[\s\S]*)$/i, '');
      cleaned = cleaned.replace(/\n+(?:\[\^\d+\]:?[\s\S]*)$/i, '');
    }

    // 2. Remove crawl / browsing / search status lines (URL-anchored)
    cleaned = stripCrawlStatusLines(cleaned);

    // 3. Remove leading search result blocks (linear index scan to avoid quadratic backtracking)
    const markerMatch = cleaned.match(
      /<(?:thought|thinking|think|call_tool|tool_call|finish|artifact)\b|```(?:json|xml)?|\{\s*["'\u201C\u2018]?(?:thought|thinking|think|tool|call_tool|action|finish)/i,
    );
    if (markerMatch && typeof markerMatch.index === 'number' && markerMatch.index > 0) {
      const prefix = cleaned.slice(0, markerMatch.index);
      if (preambleRegex.test(prefix)) {
        cleaned = cleaned.slice(markerMatch.index);
      }
    } else if (!markerMatch && isFirst && followedByStructuralTag && preambleRegex.test(cleaned)) {
      cleaned = '';
    }

    return cleaned;
  };

  return cleanOutsideStructuralTags(text, cleanSegment).trim();
}
