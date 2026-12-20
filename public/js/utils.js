/**
 * Pure helper functions shared across the app.
 *
 * These helpers are dependency-free (no global state, no DOM reads) so
 * they can be unit-tested in isolation and re-used from any feature
 * module. Anything that needs `state`, `dom`, `window`, or `monaco`
 * should stay in the originating feature file.
 */

import { t } from './i18n.js';

export const SVG_NS = 'http://www.w3.org/2000/svg';

const STEP_ICON_LABEL_KEYS = {
  thought: 'icon_thought',
  action: 'icon_tool_call',
  result: 'icon_result',
  error: 'icon_error',
  approval: 'icon_approval_req',
  user: 'icon_user',
  warn: 'icon_warn',
};

const STEP_ICON_MAP = {
  thought: {
    viewBox: '0 0 24 24',
    paths: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01M12 21a9 9 0 1 0-9-9',
  },
  action: {
    viewBox: '0 0 24 24',
    paths:
      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8.94-2.83 1.72 2.99a1 1 0 0 1-.41 1.36l-3.06 1.49a1 1 0 0 1-1.26-.27l-1.15-1.4a8 8 0 0 1-1.86.78l-.34 1.65A1 1 0 0 1 14 19h-4a1 1 0 0 1-1-.83l-.34-1.65a8 8 0 0 1-1.86-.78l-1.15 1.4a1 1 0 0 1-1.26.27L1.33 16.5a1 1 0 0 1-.41-1.36l1.72-2.99A8 8 0 0 1 3 10.5c0-.6.07-1.18.21-1.74L1.5 6.5a1 1 0 0 1 .41-1.36l3.06-1.49a1 1 0 0 1 1.26.27l1.15 1.4a8 8 0 0 1 1.86-.78L9.58 3a1 1 0 0 1 1-.83h4a1 1 0 0 1 1 .83l.34 1.65a8 8 0 0 1 1.86.78l1.15-1.4a1 1 0 0 1 1.26-.27l3.06 1.49a1 1 0 0 1 .41 1.36l-1.72 2.99c.14.56.21 1.14.21 1.74z',
  },
  result: {
    viewBox: '0 0 24 24',
    paths: 'M20 6 9 17l-5-5',
  },
  error: {
    viewBox: '0 0 24 24',
    paths: 'M12 9v4m0 4h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  },
  approval: {
    viewBox: '0 0 24 24',
    paths:
      'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4m0 4h.01',
  },
  user: {
    viewBox: '0 0 24 24',
    paths: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  },
  warn: {
    viewBox: '0 0 24 24',
    paths:
      'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4m0 4h.01',
  },
};

const MARKDOWN_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'a',
    'b',
    'blockquote',
    'br',
    'code',
    'del',
    'details',
    'em',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'img',
    'ins',
    'kbd',
    'li',
    'ol',
    'p',
    'pre',
    's',
    'strong',
    'sub',
    'summary',
    'sup',
    'table',
    'tbody',
    'td',
    'th',
    'thead',
    'tr',
    'ul',
  ],
  ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'src', 'alt', 'class', 'colspan', 'rowspan', 'align'],
  ALLOW_DATA_ATTR: false,
};

const registeredPurifyHooks = new WeakSet();

function ensureDomPurifyHook(purify) {
  if (!purify || typeof purify.addHook !== 'function' || registeredPurifyHooks.has(purify)) return;
  registeredPurifyHooks.add(purify);
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (!node || !node.tagName) return;
    const tag = node.tagName.toUpperCase();
    if (tag === 'A' && node.hasAttribute('href')) {
      const href = node.getAttribute('href') || '';
      // In-page anchors (a markdown table of contents, for example) must scroll
      // the current document. Forcing target="_blank" on them opened an empty
      // new tab instead.
      if (!href.trim().startsWith('#')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    } else if (tag === 'IMG' && node.hasAttribute('src')) {
      const src = node.getAttribute('src') || '';
      if (
        !/^(?:\/api\/assets\/proxy(?:\?|$)|data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+$|blob:)/i.test(
          src,
        )
      ) {
        node.removeAttribute('src');
      }
    }
  });
}

/**
 * HTML-escape a value for safe innerHTML insertion. Non-string inputs
 * are coerced to an empty string so the caller never has to special-case
 * undefined/null.
 */
export function escapeHtml(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Reads an integer from an element (or raw value) and clamps it into
 * `[min, max]`. Empty or non-integer input yields `undefined` so callers omit
 * the field instead of sending `NaN`/`0`. Browsers do not clamp typed values on
 * `type="number"` inputs, so without this an out-of-range entry produced a
 * guaranteed server-side 400 after the composer had already been cleared.
 *
 * @param {{ value?: unknown } | unknown} source
 * @param {number} min
 * @param {number} max
 * @returns {number | undefined}
 */
export function readIntInRange(source, min, max) {
  const raw =
    source && typeof source === 'object' && 'value' in source
      ? /** @type {{ value: unknown }} */ (source).value
      : source;
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return undefined;
  return Math.min(Math.max(value, min), max);
}

/**
 * Render a markdown string into an element using marked + DOMPurify
 * when those globals are available, falling back to plain text rendering
 * when either is missing (e.g. before the CDN script finishes loading).
 *
 * @warning DANGEROUS if either library or its configuration is
 * compromised. Keep DOMPurify + marked up-to-date. Never assign raw
 * user/AI text to innerHTML anywhere else in the app; funnel all
 * untrusted HTML through this single function.
 */
export function renderMarkdownSafely(element, markdown) {
  if (!element) return;
  if (typeof markdown !== 'string') {
    element.textContent = '';
    return;
  }
  if (typeof window === 'undefined' || !window.marked || !window.DOMPurify) {
    element.textContent = markdown;
    return;
  }
  ensureDomPurifyHook(window.DOMPurify);
  element.innerHTML = window.DOMPurify.sanitize(
    window.marked.parse(markdown, {
      gfm: true,
      breaks: false,
    }),
    MARKDOWN_PURIFY_CONFIG,
  );
}

/**
 * Build a 12x12 inline SVG icon with a single <path> element. Returns
 * the SVG element so callers can appendChild it into any container.
 */
export function createSvgIcon(viewBox, paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.classList.add('agent-step-icon-svg');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', paths);
  svg.appendChild(path);
  return svg;
}

/**
 * Append a labelled icon for an agent step (thought/action/result/...)
 * to the supplied container, followed by a "Label: " text node so
 * callers can add their own title.
 */
export function appendStepIcon(container, type) {
  const cfg = Object.hasOwn(STEP_ICON_MAP, type) ? STEP_ICON_MAP[type] : STEP_ICON_MAP.thought;
  const labelKey = Object.hasOwn(STEP_ICON_LABEL_KEYS, type)
    ? STEP_ICON_LABEL_KEYS[type]
    : STEP_ICON_LABEL_KEYS.thought;
  container.appendChild(createSvgIcon(cfg.viewBox, cfg.paths));
  container.appendChild(document.createTextNode(t(labelKey) + ': '));
}

/**
 * Strip a single leading and trailing ``` fence from a code block, if
 * present. Handles optional language tags and a missing closing fence.
 */
export function stripMarkdownCodeBlock(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:xml|js|javascript|json|text)?\s*\n?([\s\S]*?)\n?```$/i);
  return match ? match[1].trim() : text;
}

/**
 * Unescape XML entity references (used to recover raw code that was
 * escaped for transport inside <parameter> blocks).
 */
export function unescapeXmlText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// F-14: Hard caps on input size to prevent DoS via extremely large or
// deeply nested AI responses. These limits are intentionally generous —
// real model output rarely exceeds a few tens of KB — and only kick in
// when an attacker (or runaway loop) tries to allocate gigabytes.
const PARSE_INPUT_MAX_CHARS = 256 * 1024; // 256 KB
const PARSE_MAX_CANDIDATES = 32;

export const PARSE_LIMITS = Object.freeze({
  MAX_CHARS: PARSE_INPUT_MAX_CHARS,
  MAX_CANDIDATES: PARSE_MAX_CANDIDATES,
});

/**
 * Applies a cleaning function only to the regions of the agent response that
 * live OUTSIDE the structural tags (<call_tool>, <finish>, <artifact>, ...).
 * Content inside tool parameters is the agent's raw payload (e.g. file bodies
 * or diffs) and must never be rewritten by heuristic cleanup.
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

/**
 * Progressive JSON repair & parser.
 * Recovers valid objects from noisy, malformed, single-quoted, or markdown-wrapped LLM outputs.
 *
 * Handles:
 * - Markdown fences (```json ... ```)
 * - Trailing commas before } and ]
 * - Single-quoted keys/strings (e.g. {'tool': 'read_file'})
 * - Smart/curly quotes (“ ” ‘ ’)
 * - Unescaped raw newlines/tabs inside string literals
 * - JavaScript comments (// and /* ... *\/)
 * - Truncated JSON structures (auto-closing unclosed strings, braces, brackets)
 */
const MAX_REPAIR_DEPTH = 4;
const MAX_REPAIR_ATTEMPTS = 24;

export function repairAndParseJson(text) {
  return repairAndParseJsonInternal(text, 0, { remaining: MAX_REPAIR_ATTEMPTS });
}

function repairAndParseJsonInternal(text, depth, budget) {
  if (typeof text !== 'string') {
    throw new Error('Invalid JSON input: expected string');
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Empty JSON input');
  }

  // Fast path: standard JSON.parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // Continue to repair pipeline
  }

  let candidate = trimmed;

  // 1. Strip outer markdown code block if entire string is wrapped
  const fenceMatch = candidate.match(/^```(?:json|javascript|js)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
    try {
      return JSON.parse(candidate);
    } catch {
      // Continue to next repair strategy
    }
  }

  // 2. Structural extraction first: balanced JSON candidates are parsed from
  // the RAW text. Heuristic sanitization is deferred until structural parsing
  // has failed, because rewriting the payload can corrupt string values that
  // legitimately contain e.g. "Sources:" sections inside tool parameters.
  const balancedObjects = extractBalancedObjects(candidate);
  for (const objSpan of balancedObjects) {
    if (objSpan === candidate) continue; // Already tried direct JSON.parse
    try {
      return JSON.parse(objSpan);
    } catch {
      if (depth < MAX_REPAIR_DEPTH && budget.remaining > 0) {
        budget.remaining--;
        try {
          return repairAndParseJsonInternal(objSpan, depth + 1, budget);
        } catch {
          /* try next balanced object */
        }
      }
    }
  }

  // 3. Strip web search artifacts (e.g. Sources: ..., References: ...) and retry
  const sanitized = stripSearchArtifacts(candidate);
  if (sanitized && sanitized !== candidate) {
    try {
      return JSON.parse(sanitized);
    } catch {
      // Continue repair pipeline with sanitized candidate
    }
  }
  candidate = sanitized || candidate;

  // 4. Extract embedded code block if present inside text (e.g. fenced arrays
  // or objects wrapped in prose; balanced-object extraction above only finds
  // top-level {…} spans).
  const embeddedMatch = candidate.match(/```(?:json|javascript|js)?\s*\n?([\s\S]*?)\n?```/i);
  if (embeddedMatch) {
    try {
      return JSON.parse(embeddedMatch[1].trim());
    } catch {
      candidate = embeddedMatch[1].trim();
    }
  }

  function stripJsonCommentsOutsideStrings(str) {
    let out = '';
    let inString = false;
    let quoteChar = '';
    let escaped = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quoteChar) {
          inString = false;
          quoteChar = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        quoteChar = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && str[i + 1] === '*') {
        const endIdx = str.indexOf('*/', i + 2);
        i = endIdx === -1 ? str.length : endIdx + 1;
        continue;
      }
      if (ch === '/' && str[i + 1] === '/') {
        while (i + 1 < str.length && str[i + 1] !== '\n' && str[i + 1] !== '\r') {
          i++;
        }
        continue;
      }
      out += ch;
    }
    return out;
  }

  function convertSingleQuotedJsonOutsideDoubleStrings(str) {
    let out = '';
    let i = 0;
    while (i < str.length) {
      const ch = str[i];
      if (ch === '"') {
        out += ch;
        i++;
        let esc = false;
        while (i < str.length) {
          const c = str[i];
          out += c;
          i++;
          if (esc) {
            esc = false;
          } else if (c === '\\') {
            esc = true;
          } else if (c === '"') {
            break;
          }
        }
        continue;
      }
      if (ch === "'") {
        out += '"';
        i++;
        let esc = false;
        while (i < str.length) {
          const c = str[i];
          i++;
          if (esc) {
            esc = false;
            out += c === "'" ? "'" : '\\' + c;
            continue;
          }
          if (c === '\\') {
            esc = true;
            continue;
          }
          if (c === "'") {
            break;
          }
          out += c === '"' ? '\\"' : c;
        }
        if (esc) out += '\\\\';
        out += '"';
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  function normalizeSmartQuotesOutsideStrings(str) {
    let out = '';
    let inString = false;
    let closeQuote = '';
    let escaped = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        if (escaped) {
          escaped = false;
          out += ch;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          out += ch;
          continue;
        }
        if (ch === closeQuote) {
          inString = false;
          out += closeQuote === '\u201D' ? '"' : closeQuote === '\u2019' ? "'" : ch;
          closeQuote = '';
          continue;
        }
        out += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        closeQuote = ch;
        out += ch;
        continue;
      }
      if (ch === '\u201C') {
        inString = true;
        closeQuote = '\u201D';
        out += '"';
        continue;
      }
      if (ch === '\u2018') {
        inString = true;
        closeQuote = '\u2019';
        out += "'";
        continue;
      }
      if (ch === '\u201D') {
        out += '"';
        continue;
      }
      if (ch === '\u2019') {
        out += "'";
        continue;
      }
      out += ch;
    }
    return out;
  }

  function stripTrailingCommasOutsideStrings(str) {
    let out = '';
    let inString = false;
    let quoteChar = '';
    let escaped = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quoteChar) {
          inString = false;
          quoteChar = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        quoteChar = ch;
        out += ch;
        continue;
      }
      if (ch === ',') {
        let j = i + 1;
        while (j < str.length && /\s/.test(str[j])) j++;
        if (j < str.length && (str[j] === '}' || str[j] === ']')) {
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  let repaired = candidate;
  // 5. Normalize smart quotes outside ASCII string literals before fallback repair
  repaired = normalizeSmartQuotesOutsideStrings(repaired);

  // 6. Remove comments (single-line // and multi-line /* ... */) outside string literals
  repaired = stripJsonCommentsOutsideStrings(repaired);

  // 7. Remove trailing commas before } or ] outside string literals
  repaired = stripTrailingCommasOutsideStrings(repaired);
  try {
    return JSON.parse(repaired);
  } catch {
    // Continue to next repair strategy
  }

  // 8. Escape unescaped raw newlines/tabs inside string literals
  function escapeNewlinesInStrings(str) {
    let out = '';
    let inString = false;
    let quoteChar = '';
    let escape = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (escape) {
        escape = false;
        out += ch;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        out += ch;
        continue;
      }
      if (!inString && (ch === '"' || ch === "'")) {
        inString = true;
        quoteChar = ch;
        out += ch;
        continue;
      }
      if (inString && ch === quoteChar) {
        inString = false;
        quoteChar = '';
        out += ch;
        continue;
      }
      if (inString) {
        if (ch === '\n') {
          out += '\\n';
          continue;
        }
        if (ch === '\r') {
          out += '\\r';
          continue;
        }
        if (ch === '\t') {
          out += '\\t';
          continue;
        }
      }
      out += ch;
    }
    if (inString) {
      out = out.replace(/\\+$/, (slashes) => (slashes.length % 2 === 1 ? slashes.slice(0, -1) : slashes));
      out += quoteChar || '"';
    }
    return out;
  }

  let escaped = escapeNewlinesInStrings(repaired);
  escaped = stripTrailingCommasOutsideStrings(escaped);
  try {
    return JSON.parse(escaped);
  } catch {
    // Continue to next repair strategy
  }

  // 9. Handle single quotes for keys and string values outside valid double-quoted strings
  let sqFixed = convertSingleQuotedJsonOutsideDoubleStrings(escaped);
  sqFixed = stripTrailingCommasOutsideStrings(sqFixed);
  try {
    return JSON.parse(sqFixed);
  } catch {
    // Continue to next repair strategy
  }

  // 10. Truncated JSON auto-close with stack-based bracket pairing
  function closeTruncatedJson(str) {
    let s = str.trim();
    const stack = [];
    let inStr = false;
    let quoteChar = '"';
    let esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (inStr) {
        if (ch === quoteChar) {
          inStr = false;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = true;
        quoteChar = ch;
        continue;
      }
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
      }
    }
    if (inStr) {
      s = s.replace(/\\+$/, (slashes) => (slashes.length % 2 === 1 ? slashes.slice(0, -1) : slashes));
      s += quoteChar;
    }
    s = s.replace(/,\s*$/, '');
    while (stack.length > 0) {
      s += stack.pop();
    }
    return s;
  }

  const closed = closeTruncatedJson(sqFixed);
  return JSON.parse(closed);
}

/**
 * Unwrap CDATA content if present, or fall back to standard XML entity unescaping.
 */
function unwrapCdataOrUnescape(val) {
  if (typeof val !== 'string') return '';
  const cdataMatch = val.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdataMatch) {
    return cdataMatch[1];
  }
  return unescapeXmlText(val.trim());
}

const STRUCTURAL_TAG_NAMES = [
  'call_tool',
  'tool_call',
  'parameter',
  'finish',
  'thought',
  'thinking',
  'think',
  'artifact',
];

/**
 * Finds the next structural (`<call_tool>`, `<finish>`, …) opening tag at or
 * after `from` without a regex rescan. Used to bound an unclosed
 * `<thought>`/`<finish>` block the way the previous lazy regex did.
 *
 * @param {string} lowerInput Lower-cased input.
 * @param {number} from
 * @returns {number} Index of the next structural tag, or -1.
 */
function findNextStructuralTag(lowerInput, from) {
  let best = -1;
  for (const tag of STRUCTURAL_TAG_NAMES) {
    const prefix = `<${tag}`;
    let idx = lowerInput.indexOf(prefix, from);
    while (idx !== -1) {
      const boundaryChar = lowerInput[idx + prefix.length];
      if (!boundaryChar || /[\s>/]/.test(boundaryChar)) break;
      idx = lowerInput.indexOf(prefix, idx + prefix.length);
    }
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

/**
 * Parse the agent's output into a structured object ({ thought, finish, toolCall }).
 * Seamlessly supports both XML markup (<thought>, <call_tool>, <finish>)
 * and JSON-shaped tool calls (with automatic JSON self-repair).
 *
 * Hard caps on input length and JSON-fallback candidate count prevent
 * denial-of-service via oversized or pathological payloads.
 */
const FORBIDDEN_TOOL_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Builds a finder equivalent to `indexOf` that never matches inside a
 * `<![CDATA[...]]>` span of `haystackLower`.
 *
 * CDATA spans are located once and looked up by binary search: the previous
 * per-call `indexOf('<![cdata[', pos)` re-scanned the whole remainder for
 * every lookup, which is quadratic when a payload has many parameters and no
 * CDATA at all.
 *
 * @param {string} haystackLower Lower-cased haystack.
 * @returns {(targetLower: string, fromIdx?: number) => number}
 */
function createOutsideCdataFinder(haystackLower) {
  /** @type {Array<[number, number]>} */
  const spans = [];
  let scan = haystackLower.indexOf('<![cdata[');
  while (scan !== -1) {
    const end = haystackLower.indexOf(']]>', scan + 9);
    if (end === -1) {
      spans.push([scan, Infinity]);
      break;
    }
    spans.push([scan, end + 3]);
    scan = haystackLower.indexOf('<![cdata[', end + 3);
  }

  const spanContaining = (index) => {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [start, end] = spans[mid];
      if (index < start) hi = mid - 1;
      else if (index >= end) lo = mid + 1;
      else return spans[mid];
    }
    return null;
  };

  return (targetLower, fromIdx = 0) => {
    let pos = fromIdx;
    while (pos < haystackLower.length) {
      const matchIdx = haystackLower.indexOf(targetLower, pos);
      if (matchIdx === -1) return -1;
      const span = spanContaining(matchIdx);
      if (!span) return matchIdx;
      pos = span[1];
    }
    return -1;
  };
}

function sanitizeToolParams(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!FORBIDDEN_TOOL_PARAM_KEYS.has(key)) {
      out[key] = raw[key];
    }
  }
  return out;
}

export function parseXMLTags(text) {
  const empty = { thought: null, finish: null, toolCall: null };
  if (!text || typeof text !== 'string') return empty;

  // F-14: Reject absurdly large inputs up-front so we never spend CPU
  // on regex backtracking or JSON.parse over multi-megabyte strings.
  if (text.length > PARSE_INPUT_MAX_CHARS) {
    console.warn('parseXMLTags: input exceeds maximum size, dropping');
    return empty;
  }

  // Structural content (thought/finish text, tool payloads) must be extracted
  // from the raw response BEFORE any heuristic cleanup: stripSearchArtifacts
  // rewrites prose-like regions and would silently corrupt file contents or
  // diffs that legitimately contain e.g. a "Sources:" section. Sanitization
  // is applied afterwards and only to the non-structural remainder.
  const unwrappedText = stripMarkdownCodeBlock(text);
  const sanitized = stripSearchArtifacts(unwrappedText);
  const normalizedText = stripMarkdownCodeBlock(sanitized);

  const extractTag = (input, tag) => {
    const lowerInput = input.toLowerCase();
    const prefix = `<${tag.toLowerCase()}`;

    // Index-based start-tag scan. The previous regex
    // `<tag(?:\s+[\s\S]*?)?>` retried at every `<tag` occurrence and, for an
    // unclosed tag, lazily scanned to end-of-input each time: quadratic on a
    // runaway `<thought <thought <thought …` stream.
    let startIdx = -1;
    let endOfStartIdx = -1;
    let searchFrom = 0;
    while (searchFrom < lowerInput.length) {
      const idx = lowerInput.indexOf(prefix, searchFrom);
      if (idx === -1) return null;
      const boundaryChar = lowerInput[idx + prefix.length];
      if (!boundaryChar || !/[\s>/]/.test(boundaryChar)) {
        searchFrom = idx + prefix.length;
        continue;
      }
      const gtIdx = lowerInput.indexOf('>', idx + prefix.length);
      if (gtIdx === -1) return null; // Unclosed start tag: no value to extract.
      startIdx = idx;
      endOfStartIdx = gtIdx;
      break;
    }
    if (startIdx === -1) return null;

    const contentStart = endOfStartIdx + 1;
    if (input[endOfStartIdx - 1] === '/') {
      return unwrapCdataOrUnescape('');
    }

    const closeTag = `</${tag.toLowerCase()}>`;
    const closeIdx = lowerInput.indexOf(closeTag, contentStart);

    let rawVal;
    if (closeIdx !== -1) {
      rawVal = input.substring(contentStart, closeIdx).trim();
    } else {
      const nextTagIdx = findNextStructuralTag(lowerInput, contentStart);
      rawVal =
        nextTagIdx !== -1
          ? input.substring(contentStart, nextTagIdx).trim()
          : input.substring(contentStart).trim();
    }
    return unwrapCdataOrUnescape(rawVal);
  };

  let toolCall = null;

  // Custom simple parsing to prevent ReDoS on huge unclosed tags
  const lowerText = normalizedText.toLowerCase();
  const findOutsideCdata = createOutsideCdataFinder(lowerText);
  const findTag = (tagStr) => {
    const prefix = `<${tagStr}`;
    let searchFrom = 0;
    let startIdx = -1;
    while (searchFrom < lowerText.length) {
      const idx = findOutsideCdata(prefix, searchFrom);
      if (idx === -1) return null;
      const boundaryChar = lowerText[idx + prefix.length];
      if (boundaryChar && /[\s>/]/.test(boundaryChar)) {
        startIdx = idx;
        break;
      }
      searchFrom = idx + prefix.length;
    }
    if (startIdx === -1) return null;
    // Find the end of the start tag
    let endOfStartIdx = lowerText.indexOf('>', startIdx);
    if (endOfStartIdx === -1) return null;

    // Check if it's self-closing
    if (normalizedText[endOfStartIdx - 1] === '/') {
      // Keep the return shape identical to the regular branch: callers read
      // startTagContent unconditionally, and omitting it made a self-closing
      // <call_tool/> crash the whole agent loop with a TypeError.
      return {
        startIdx,
        contentStart: endOfStartIdx + 1,
        content: '',
        tagEndIdx: endOfStartIdx + 1,
        startTagContent: normalizedText.substring(startIdx + 1, endOfStartIdx),
      };
    }

    // Check attributes (basic)
    const startTagContent = normalizedText.substring(startIdx + 1, endOfStartIdx);
    const tagParts = startTagContent.split(/\s+/);
    const actualTag = tagParts[0];

    // Find the close tag (skipping <![CDATA[...]]> spans)
    const closeTag = `</${actualTag.toLowerCase()}>`;
    let closeIdx = findOutsideCdata(closeTag, endOfStartIdx + 1);
    if (closeIdx === -1) {
      // Fallback: till the next boundary-matched control <tag> outside CDATA or end of string.
      // `<parameter>` belongs inside `<call_tool>`/`<tool_call>`, so only break on it for other tags.
      const isToolContainer =
        actualTag.toLowerCase() === 'call_tool' || actualTag.toLowerCase() === 'tool_call';
      const fallbackTags = isToolContainer
        ? ['call_tool', 'tool_call', 'finish', 'thought', 'thinking', 'think', 'artifact']
        : ['call_tool', 'tool_call', 'parameter', 'finish', 'thought', 'thinking', 'think', 'artifact'];
      let earliestNext = -1;
      for (const candidate of fallbackTags) {
        const prefixToken = `<${candidate}`;
        let from = endOfStartIdx + 1;
        while (from < lowerText.length) {
          const idx = findOutsideCdata(prefixToken, from);
          if (idx === -1) break;
          const boundaryChar = lowerText[idx + prefixToken.length];
          if (boundaryChar && /[\s>/]/.test(boundaryChar)) {
            if (earliestNext === -1 || idx < earliestNext) {
              earliestNext = idx;
            }
            break;
          }
          from = idx + prefixToken.length;
        }
      }
      closeIdx = earliestNext !== -1 ? earliestNext : normalizedText.length;
    }

    const content = normalizedText.substring(endOfStartIdx + 1, closeIdx).trim();
    return {
      startIdx,
      contentStart: endOfStartIdx + 1,
      content,
      tagEndIdx:
        closeIdx +
        (lowerText.substring(closeIdx, closeIdx + closeTag.length) === closeTag ? closeTag.length : 0),
      startTagContent,
    };
  };

  /**
   * Collects top-level text with container tags (<call_tool>, <tool_call>, <artifact>)
   * stripped out so literal `<thought>` / `<finish>` strings inside tool file bodies
   * are never mistaken for agent control directives.
   */
  const extractOutsideContainers = (input) => {
    const lower = input.toLowerCase();
    const containerTags = new Set(['call_tool', 'tool_call', 'artifact']);
    const allTopTags = ['call_tool', 'tool_call', 'artifact', 'thinking', 'thought', 'think', 'finish'];

    // Skip CDATA ranges so literal closing/control tags inside tool payloads
    // (e.g. `<![CDATA[</call_tool><finish>...</finish>]]>`) cannot terminate
    // the enclosing container and hijack control directives.
    const cdataSpans = [];
    let cdataPos = 0;
    while (cdataPos < lower.length) {
      const start = lower.indexOf('<![cdata[', cdataPos);
      if (start === -1) break;
      const end = lower.indexOf(']]>', start + 9);
      if (end === -1) {
        cdataSpans.push([start, lower.length]);
        break;
      }
      cdataSpans.push([start, end + 3]);
      cdataPos = end + 3;
    }
    const createCdataFilter = () => {
      let spanIdx = 0;
      return (pos) => {
        while (spanIdx < cdataSpans.length && cdataSpans[spanIdx][1] <= pos) spanIdx++;
        return spanIdx < cdataSpans.length && pos >= cdataSpans[spanIdx][0] && pos < cdataSpans[spanIdx][1];
      };
    };
    const isOpenerInCdata = createCdataFilter();
    const isCloserInCdata = createCdataFilter();

    // One pass for openers and one for closers keeps the walk below linear.
    // The previous implementation re-scanned the remainder of the input for
    // every unclosed tag, which is quadratic on repeated openers (a runaway
    // `<thought>` stream froze the UI for seconds at ~180KB).
    const openings = [];
    const openerRe = new RegExp(`<(${allTopTags.join('|')})(?=[\\s>/]|$)`, 'g');
    let match;
    while ((match = openerRe.exec(lower)) !== null) {
      if (isOpenerInCdata(match.index)) continue;
      openings.push({ index: match.index, tag: match[1], startEnd: lower.indexOf('>', match.index) });
    }
    const closePositions = new Map();
    const closerRe = new RegExp(`</(${allTopTags.join('|')})>`, 'g');
    while ((match = closerRe.exec(lower)) !== null) {
      if (isCloserInCdata(match.index)) continue;
      const positions = closePositions.get(match[1]);
      if (positions) positions.push(match.index);
      else closePositions.set(match[1], [match.index]);
    }
    // `from` only grows per tag (openers are visited in document order), so
    // the per-tag pointer never rescans a close tag already passed.
    const closePointers = new Map();
    const findClose = (tag, from) => {
      const positions = closePositions.get(tag);
      if (!positions) return -1;
      let pointer = closePointers.get(tag) || 0;
      while (pointer < positions.length && positions[pointer] < from) pointer++;
      closePointers.set(tag, pointer);
      return pointer < positions.length ? positions[pointer] : -1;
    };

    let out = '';
    let cursor = 0;
    let openingIdx = 0;

    while (cursor < input.length) {
      while (openingIdx < openings.length && openings[openingIdx].index < cursor) openingIdx++;
      const opening = openingIdx < openings.length ? openings[openingIdx] : null;
      if (!opening || opening.startEnd === -1) {
        out += input.slice(cursor);
        break;
      }
      const endOfStart = opening.startEnd;
      out += input.slice(cursor, opening.index);

      const isSelfClosing = input[endOfStart - 1] === '/';
      const closeIdx = isSelfClosing ? endOfStart + 1 : findClose(opening.tag, endOfStart + 1);
      let blockEnd;
      if (closeIdx !== -1) {
        blockEnd = isSelfClosing ? endOfStart + 1 : closeIdx + opening.tag.length + 3;
      } else if (containerTags.has(opening.tag)) {
        blockEnd = input.length;
      } else {
        // Unclosed non-container tag ends before the next top-level tag so a
        // following <call_tool> / <artifact> block still gets excluded.
        let nextIdx = openingIdx + 1;
        while (nextIdx < openings.length && openings[nextIdx].index <= endOfStart) nextIdx++;
        blockEnd = nextIdx < openings.length ? openings[nextIdx].index : input.length;
      }

      if (!containerTags.has(opening.tag)) {
        out += input.slice(opening.index, blockEnd);
      }
      cursor = blockEnd;
    }

    return out;
  };

  // 1. Verbatim pass: extract thought/finish outside tool/artifact payloads
  // so embedded examples inside file contents never hijack control flow.
  const outsideContainersText = extractOutsideContainers(unwrappedText);
  let thought =
    extractTag(outsideContainersText, 'thought') ||
    extractTag(outsideContainersText, 'thinking') ||
    extractTag(outsideContainersText, 'think');
  let finish = extractTag(outsideContainersText, 'finish');

  // 2. XML tool-call pass (parameters are already excluded from cleanup by
  // stripSearchArtifacts' structural awareness).
  const toolMatch = findTag('call_tool') || findTag('tool_call');

  if (toolMatch) {
    const params = {};
    const innerText = toolMatch.content;

    // Extract name attribute
    let nameMatch = toolMatch.startTagContent.match(/name\s*=\s*["']?([\w-]+)["']?/i);
    const toolName = nameMatch ? nameMatch[1] : '';

    const lowerInner = innerText.toLowerCase();
    const findOutsideCdataInInner = createOutsideCdataFinder(lowerInner);
    const matches = [];
    let cursor = 0;
    while (cursor < innerText.length) {
      const paramStart = findOutsideCdataInInner('<parameter', cursor);
      if (paramStart === -1) break;
      const tagClose = innerText.indexOf('>', paramStart);
      if (tagClose === -1) break;
      const openTag = innerText.slice(paramStart, tagClose + 1);
      const nameAttr = openTag.match(/^<parameter\s+name\s*=\s*["']?([\w-]+)["']?\s*(?:[^>]*?)?>$/i);
      if (nameAttr) {
        matches.push({
          name: nameAttr[1],
          startIndex: paramStart,
          contentStart: tagClose + 1,
          selfClosing: /\/\s*>$/.test(openTag),
        });
      }
      cursor = tagClose + 1;
    }

    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      const next = matches[i + 1];
      const endTagIdx = current.selfClosing
        ? -1
        : findOutsideCdataInInner('</parameter>', current.contentStart);
      const endBound =
        endTagIdx !== -1 && (!next || endTagIdx < next.startIndex)
          ? endTagIdx
          : next
            ? next.startIndex
            : innerText.length;
      const rawVal = current.selfClosing ? '' : innerText.substring(current.contentStart, endBound);
      if (!FORBIDDEN_TOOL_PARAM_KEYS.has(current.name)) {
        params[current.name] = unwrapCdataOrUnescape(rawVal);
      }
    }
    if (toolName) {
      toolCall = { name: toolName, params };
    }
  }

  // 3. Fallback: <artifact ...>...</artifact> is treated as a write_file call.
  // Content is taken verbatim from the raw text.
  if (!toolCall) {
    const artifactMatch = findTag('artifact');
    if (artifactMatch && artifactMatch.content) {
      let identifier = '';
      let type = '';
      const idMatch = artifactMatch.startTagContent.match(/identifier\s*=\s*["']?([^"'\s>]+)["']?/i);
      if (idMatch) identifier = idMatch[1];
      const typeMatch = artifactMatch.startTagContent.match(/type\s*=\s*["']?([^"'\s>]+)["']?/i);
      if (typeMatch) type = typeMatch[1];
      const pathMatch = artifactMatch.startTagContent.match(
        /(?:path|file|filename)\s*=\s*["']?([^"'\s>]+)["']?/i,
      );

      let filePath = pathMatch ? pathMatch[1] : '';
      if (!filePath) {
        if (identifier && /\.[a-z0-9]+$/i.test(identifier)) {
          filePath = identifier;
        } else {
          let ext = '.html';
          if (/javascript|js/i.test(type)) ext = '.js';
          else if (/typescript|ts/i.test(type)) ext = '.ts';
          else if (/css/i.test(type)) ext = '.css';
          else if (/json/i.test(type)) ext = '.json';
          else if (/markdown|md/i.test(type)) ext = '.md';
          else if (/python|py/i.test(type)) ext = '.py';
          filePath = identifier ? `${identifier}${ext}` : `index${ext}`;
        }
      }
      toolCall = {
        name: 'write_file',
        params: {
          path: filePath,
          content: artifactMatch.content,
        },
      };
    }
  }

  // 4. JSON fallback pass. Balanced candidates are taken from the RAW text:
  // structural parsing precedes sanitization (repairAndParseJson applies
  // heuristics itself only when structural parsing fails).
  const applyParsedJsonFallback = (data) => {
    const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (!isPlainObject(data)) return;
    const jsonTool =
      data.tool || data.toolName || data.call_tool || data.toolCall?.name || data.action || data.name;
    const jsonParams = data.parameters ?? data.params ?? data.toolCall?.params ?? data.arguments ?? data.args;
    if (typeof jsonTool === 'string' && jsonTool.trim().length > 0) {
      toolCall = {
        name: jsonTool.trim(),
        params: isPlainObject(jsonParams) ? sanitizeToolParams(jsonParams) : {},
      };
    }
    const jsonThought = data.thought || data.thinking || data.think;
    if (typeof jsonThought === 'string' && jsonThought && !thought) {
      thought = jsonThought;
    }
    if (typeof data.finish === 'string' && data.finish && !finish) {
      finish = data.finish;
    }
  };

  if (!toolCall && !finish) {
    // 1. Walk through every top-level {...} candidate so nested JSON inside
    // `params` (e.g. {"params": {"path": "."}}) still parses correctly.
    let candidates = 0;
    for (const candidate of extractBalancedObjects(unwrappedText)) {
      // F-14: Cap the number of fallback candidates we attempt to parse.
      if (++candidates > PARSE_MAX_CANDIDATES) break;
      try {
        const data = repairAndParseJson(candidate);
        applyParsedJsonFallback(data);
        if (toolCall || finish) break;
      } catch {
        /* try the next candidate */
      }
    }

    // 2. Direct JSON fallback on whole normalizedText if no candidate succeeded
    if (!toolCall && !finish && (normalizedText.includes('{') || normalizedText.includes('```'))) {
      try {
        const data = repairAndParseJson(normalizedText);
        applyParsedJsonFallback(data);
      } catch {
        // Ignore fallback error
      }
    }

    // 3. Fallback: If thought/thinking was extracted and there is non-empty remaining text outside the thinking tags, treat as finish
    if (!toolCall && !finish && thought) {
      const stripThoughtBlocks = (input) => {
        const lower = input.toLowerCase();
        const tagNames = ['thought', 'thinking', 'think'];
        let out = '';
        let cursor = 0;
        while (cursor < input.length) {
          let nextIdx = -1;
          let matchedTag = '';
          for (const tag of tagNames) {
            let from = cursor;
            while (from < lower.length) {
              const idx = lower.indexOf(`<${tag}`, from);
              if (idx === -1) break;
              const boundary = lower[idx + tag.length + 1];
              if (boundary && /[\s>/]/.test(boundary)) {
                if (nextIdx === -1 || idx < nextIdx) {
                  nextIdx = idx;
                  matchedTag = tag;
                }
                break;
              }
              from = idx + tag.length + 1;
            }
          }
          if (nextIdx === -1) {
            out += input.slice(cursor);
            break;
          }
          out += input.slice(cursor, nextIdx);
          const openEnd = lower.indexOf('>', nextIdx);
          if (openEnd === -1) break;
          if (input[openEnd - 1] === '/') {
            cursor = openEnd + 1;
            continue;
          }
          const closeTag = `</${matchedTag}>`;
          const closeIdx = lower.indexOf(closeTag, openEnd + 1);
          if (closeIdx === -1) break;
          cursor = closeIdx + closeTag.length;
        }
        return out;
      };
      const outsideText = stripThoughtBlocks(normalizedText).trim();
      if (outsideText) {
        finish = outsideText;
      }
    }
  }

  return { thought, finish, toolCall };
}

export const parseAgentResponse = parseXMLTags;

// eslint-disable-next-line no-control-regex
const XML_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu;

export function sanitizeXmlText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(XML_CONTROL_CHAR_PATTERN, '')
    .replace(/&(?!(?:amp|lt|gt|apos|quot);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildXmlRepairPrompt({
  aiText,
  errorReason,
  expectedTags = '<thought>, <call_tool>, <finish>',
} = {}) {
  const sanitizedText = stripSearchArtifacts(typeof aiText === 'string' ? aiText : '');
  const safeAiText = sanitizeXmlText(sanitizedText);
  const safeReason = sanitizeXmlText(typeof errorReason === 'string' ? errorReason : 'XML parse failed');

  return [
    'Your previous output did not adhere to the defined XML format (or valid JSON tool call format).',
    `Issue: ${safeReason}`,
    `Required format: Valid XML with ${expectedTags} OR a valid JSON object.`,
    'Strictly follow these rules and re-output the response:',
    'Option A (XML):',
    '1. Top-level element MUST start with <thought> (or <thinking>) followed by <call_tool> or <finish>.',
    '2. When using <call_tool name="...">, include <parameter name="...">value</parameter>.',
    '3. To create or write files, use <call_tool name="write_file"><parameter name="path">...</parameter><parameter name="content">...</parameter></call_tool>. Do NOT output raw <artifact> tags.',
    '4. Character entities (&, <, >) inside tag values MUST be XML-escaped (&amp;, &lt;, &gt;) or wrapped in <![CDATA[...]]>.',
    '',
    'Option B (JSON):',
    '{"thought": "reasoning...", "tool": "tool_name", "params": {"param1": "value"}}',
    'OR if finished:',
    '{"thought": "reasoning...", "finish": "task summary"}',
    '',
    'IMPORTANT: Strictly do NOT perform web searches, URL crawling, or browsing. Output ONLY the valid format.',
    '',
    'Previous output (reference only, repair and re-send):',
    safeAiText || '(empty)',
  ].join('\n');
}

/**
 * Find every top-level {...} span in `text` while honouring string
 * literals and nested braces. Used as a fallback when the agent
 * returns JSON instead of <call_tool> markup; the naive
 * `\{[\s\S]*?\}` regex would stop at the first inner `}` and return
 * invalid JSON.
 */
function extractBalancedObjects(text) {
  const results = [];
  const openStack = [];
  let inString = false;
  let quoteChar = '';
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (
        ch === quoteChar ||
        (quoteChar === '\u201C' && ch === '\u201D') ||
        (quoteChar === '\u2018' && ch === '\u2019')
      ) {
        inString = false;
        quoteChar = '';
      }
      continue;
    }
    if (openStack.length > 0 && (ch === '"' || ch === "'" || ch === '\u201C' || ch === '\u2018')) {
      const isApostrophe =
        (ch === "'" || ch === '\u2018') &&
        i > 0 &&
        /[A-Za-z0-9]/.test(text[i - 1]) &&
        i + 1 < text.length &&
        /[A-Za-z0-9]/.test(text[i + 1]);
      if (!isApostrophe) {
        inString = true;
        quoteChar = ch;
        continue;
      }
    }
    if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}') {
      if (openStack.length > 0) {
        const start = openStack.pop();
        const candidate = text.substring(start, i + 1);
        // If this span looks like a top-level candidate or contains agent keys, record it
        if (
          openStack.length === 0 ||
          /["'\u201C\u2018]?(?:thought|thinking|think|tool|call_tool|toolName|action|finish)["'\u201D\u2019]?\s*:/i.test(
            candidate,
          )
        ) {
          results.push(candidate);
        }
      }
    }
  }
  return results;
}

/**
 * Extract the assistant text payload from a streamed `aiRecord` (or any
 * chunk shaped like an OpenAI completion response). Mirrors the same
 * fallback chain used while reading SSE chunks, so the final `result`
 * event can be parsed with the same logic.
 */
export function extractText(record) {
  if (!record) return '';
  if (typeof record === 'string') return record;
  return (
    record.content ||
    record?.choices?.[0]?.delta?.content ||
    record?.choices?.[0]?.message?.content ||
    record?.message?.content ||
    record?.delta?.content ||
    record?.text ||
    ''
  );
}

export const RAW_RESPONSE_DISPOSE_SYMBOL = Symbol.for('onemin.rawResponseDispose');
const _rawResponseCleanups = new WeakMap();

/**
 * Associates a cleanup callback with a `raw: true` Response so callers can
 * release its timeout timer and AbortSignal listener even if the object is non-extensible.
 *
 * @param {Response | null | undefined} res
 * @param {() => void} cleanup
 */
export function registerRawResponseCleanup(res, cleanup) {
  if (!res || typeof res !== 'object' || typeof cleanup !== 'function') return;
  _rawResponseCleanups.set(res, cleanup);
  if (Object.isExtensible(res)) {
    Object.defineProperty(res, RAW_RESPONSE_DISPOSE_SYMBOL, {
      value: cleanup,
      configurable: true,
    });
  }
}

/**
 * Releases any timeout timer, AbortSignal listener, and unconsumed body stream
 * retained for a `raw: true` Response when the caller skips reading its body.
 *
 * @param {Response | null | undefined} res
 */
export async function disposeRawResponse(res) {
  if (!res || typeof res !== 'object') return;
  const cleanup = _rawResponseCleanups.get(res) || res[RAW_RESPONSE_DISPOSE_SYMBOL];
  if (typeof cleanup === 'function') {
    cleanup();
  }
  if (res.body && typeof res.body.cancel === 'function' && !res.body.locked && !res.bodyUsed) {
    try {
      await res.body.cancel();
    } catch {
      // ignore cancellation failures on already closed or locked streams
    }
  }
}
