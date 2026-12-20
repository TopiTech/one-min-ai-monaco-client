/**
 * CSP-safe dynamic style injection
 *
 * The server's `style-src` directive includes 'unsafe-inline' for
 * Monaco's CSSOM operations (insertRule). Our own dynamic styles are
 * funnelled through a single <style> element with the per-request nonce
 * attribute for defense-in-depth, keeping this helper resilient if
 * style-src is later tightened.
 *
 * Usage:
 *   injectStyle("#modelPickerDropdown { top: 100px; }");
 *   injectStyle(".cmp-abc .image-before { clip-path: polygon(...); }");
 *
 * Rules are keyed by a stable id (the first selector in the rule) and
 * replaced on subsequent calls so we don't leak duplicate rules.
 *
 * Rate limiting: Max MAX_INJECTS_PER_SECOND calls per second to mitigate
 * CSS-based exfiltration via rapid dynamic style generation.
 */

const STYLE_ELEMENT_ID = 'csp-dynamic-styles';
const MAX_INJECTS_PER_SECOND = 5;
const MAX_STYLE_CONTENT_LENGTH = 16_384; // 16KB safety limit

const ruleIndex = new Map(); // selector -> raw rule
const staticBlocks = new Map(); // static block id -> raw CSS
let styleEl = null;

// --- Rate limiter state ---
let injectTimestamps = [];

function canInject() {
  const now = performance.now();
  const oneSecondAgo = now - 1000;
  // Remove timestamps older than 1 second
  while (injectTimestamps.length > 0 && injectTimestamps[0] < oneSecondAgo) {
    injectTimestamps.shift();
  }
  return injectTimestamps.length < MAX_INJECTS_PER_SECOND;
}

function ensureStyleElement() {
  if (styleEl && document.head.contains(styleEl)) return styleEl;
  const nonce = document.querySelector('meta[name="csp-nonce"]')?.content || undefined;
  styleEl = document.getElementById(STYLE_ELEMENT_ID);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ELEMENT_ID;
    if (nonce) styleEl.setAttribute('nonce', nonce);
    document.head.appendChild(styleEl);
  } else if (nonce && !styleEl.getAttribute('nonce')) {
    styleEl.setAttribute('nonce', nonce);
  }
  return styleEl;
}

function extractNestedSelectors(blockBody) {
  const selectors = [];
  let depth = 0;
  let tokenStart = 0;
  for (let i = 0; i < blockBody.length; i++) {
    const ch = blockBody[i];
    if (ch === '{') {
      if (depth === 0) {
        const sel = blockBody.slice(tokenStart, i).trim().replace(/\s+/g, ' ');
        if (sel) selectors.push(sel);
      }
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) tokenStart = i + 1;
    }
  }
  return selectors;
}

function ruleKey(css) {
  // Use the selector before "{" as the dedup key; for conditional group
  // rules (@media, @supports, @container, @layer), include every nested
  // selector so distinct blocks under the same condition do not overwrite each other.
  const idx = css.indexOf('{');
  if (idx === -1) return css;
  const header = css.slice(0, idx).trim();
  if (/^@(?:media|supports|container|layer)\b/i.test(header)) {
    const lastClose = css.lastIndexOf('}');
    const body = lastClose > idx ? css.slice(idx + 1, lastClose) : css.slice(idx + 1);
    const selectors = extractNestedSelectors(body);
    if (selectors.length > 0) {
      return `${header} { ${selectors.join(' | ')}`;
    }
  }
  return header;
}

function serialize() {
  let out = '';
  for (const rule of ruleIndex.values()) {
    out += rule + '\n';
  }
  // Static blocks (module-level component CSS) live in the same <style>
  // element, so they must be part of every re-serialization. Keeping them
  // only in textContent meant the next injectStyle()/setCriticalStyle()
  // call silently erased them (toast styles disappeared after the first
  // image comparison slider update).
  for (const css of staticBlocks.values()) {
    out += css + '\n';
  }
  return out;
}

export function injectStyle(css) {
  if (typeof css !== 'string' || !css.trim()) return;

  // SEC: Rate limit to prevent CSS-based exfiltration via rapid injection
  if (!canInject()) return;

  // SEC: Cap total CSS content length to prevent memory abuse
  if (css.length > MAX_STYLE_CONTENT_LENGTH) return;

  const key = ruleKey(css);
  if (!key) return;

  injectTimestamps.push(performance.now());
  ruleIndex.set(key, css);
  const el = ensureStyleElement();
  el.textContent = serialize();
}

export function clearInjectedStyles() {
  ruleIndex.clear();
  if (styleEl && document.head.contains(styleEl)) {
    styleEl.textContent = serialize();
  }
}

export function removeCriticalStylesByPrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix) return;
  let removed = false;
  for (const key of ruleIndex.keys()) {
    if (key.startsWith(prefix)) {
      ruleIndex.delete(key);
      removed = true;
    }
  }
  if (removed && styleEl && document.head.contains(styleEl)) {
    styleEl.textContent = serialize();
  }
}

/**
 * Inject a style that MUST be applied immediately (e.g. a drag/animation
 * callback that fires faster than MAX_INJECTS_PER_SECOND). Unlike
 * `injectStyle`, this bypasses the per-second rate limiter so continuous
 * updates (image comparison slider position, resize handles, etc.) are
 * never dropped mid-interaction.
 *
 * Safety invariants preserved:
 * - Still capped by MAX_STYLE_CONTENT_LENGTH (no memory abuse).
 * - Still keyed by selector so repeated updates for the same target replace
 *   rather than accumulate.
 * - Uses the same CSP-nonced <style> element as injectStyle().
 *
 * @param {string} css - The CSS rule to inject.
 */
export function setCriticalStyle(css) {
  if (typeof css !== 'string' || !css.trim()) return;
  if (css.length > MAX_STYLE_CONTENT_LENGTH) return;

  const key = ruleKey(css);
  if (!key) return;

  ruleIndex.set(key, css);
  const el = ensureStyleElement();
  el.textContent = serialize();
}

/**
 * Inject a static block of CSS exactly once, bypassing the per-second
 * rate limit that protects `injectStyle`. Use this for module-load-time
 * styles (e.g. toast notifications) that need to be present on every
 * page render and are not subject to user-triggered rate amplification.
 *
 * The block is keyed by `id` so subsequent calls with the same id are
 * a no-op. The id should be unique to your component.
 *
 * @param {string} id - Stable identifier (e.g. "toast-styles").
 * @param {string} css - The full CSS text to inject.
 */
export function injectStaticStyles(id, css) {
  if (typeof id !== 'string' || !id || typeof css !== 'string' || !css.trim()) return;
  if (css.length > MAX_STYLE_CONTENT_LENGTH) return;

  if (staticBlocks.has(id)) return;
  staticBlocks.set(id, css);

  // Re-serialize so the new block survives (and keeps its position after
  // dynamic rules) on every later injectStyle()/setCriticalStyle() call.
  const el = ensureStyleElement();
  el.textContent = serialize();
}
