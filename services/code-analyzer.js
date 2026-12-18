import vm from 'node:vm';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import { getSafeEnv } from '../utils/env-guard.js';

function parseNodeCheckError(stderr) {
  if (!stderr) return { error: 'Unknown syntax error' };
  let line = undefined;
  let col = undefined;
  let errorMsg = 'Syntax error';

  const lineMatch = stderr.match(/\[stdin\]:(\d+)(?::(\d+))?/);
  if (lineMatch) {
    line = Number(lineMatch[1]);
    if (lineMatch[2]) col = Number(lineMatch[2]);
  }

  const errMatch = stderr.match(/SyntaxError:\s*([^\r\n]+)/);
  if (errMatch) {
    errorMsg = errMatch[1].trim();
  }

  return { error: errorMsg, line, column: col };
}

/**
 * `spawnSync` does not throw when the child cannot be started or is killed by
 * its timeout: it returns `{ error, status: null, stderr: null }`. Such a
 * result carries no syntax information, so it must not be parsed as one.
 *
 * @param {{ error?: Error|null, status?: number|null }|null|undefined} result
 * @returns {boolean}
 */
function didSyntaxCheckRun(result) {
  return Boolean(result) && !result.error && typeof result.status === 'number';
}

/**
 * @param {{ error?: Error|null }|null|undefined} result
 * @returns {Error}
 */
function syntaxCheckFailure(result) {
  return result?.error instanceof Error ? result.error : new Error('node --check did not run');
}

function validateJsInMemory(code) {
  try {
    new vm.Script(code, { filename: 'syntax_check.js' });
    return { valid: true };
  } catch (err) {
    const msg = err?.message || '';
    if (
      msg.includes('Cannot use import statement outside a module') ||
      msg.includes("Unexpected token 'export'")
    ) {
      const bracketErrors = checkBracketsBalance(code);
      if (bracketErrors) {
        return { valid: false, error: bracketErrors };
      }
      return { valid: true };
    }
    let line = undefined;
    let col = undefined;
    const stack = err.stack || '';
    const match = stack.match(/syntax_check\.js:(\d+)(?::(\d+))?/);
    if (match) {
      line = Number(match[1]);
      col = match[2] ? Number(match[2]) : undefined;
    }
    return { valid: false, error: msg, line, column: col };
  }
}

/**
 * Validate syntax of code in supported languages without executing it.
 *
 * @param {string} code - Source code string.
 * @param {string} language - Target language ('javascript', 'js', 'json', 'typescript', 'ts', 'css', etc.).
 * @returns {{ valid: boolean, error?: string, line?: number, column?: number }}
 */
export function validateCodeSyntax(code, language = 'javascript') {
  if (typeof code !== 'string') {
    return { valid: false, error: 'Code must be a string' };
  }

  const lang = String(language).toLowerCase().trim();

  // JSON Validation
  if (lang === 'json') {
    try {
      JSON.parse(code);
      return { valid: true };
    } catch (err) {
      let line = 1;
      let col = 1;
      const lineColMatch = err.message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
      const posMatch = err.message.match(/at position (\d+)/i);
      if (lineColMatch) {
        line = Number(lineColMatch[1]);
        col = Number(lineColMatch[2]);
      } else if (posMatch) {
        const pos = Number(posMatch[1]);
        const lines = code.slice(0, pos).split('\n');
        line = lines.length;
        col = lines[lines.length - 1].length + 1;
      }
      return { valid: false, error: err.message, line, column: col };
    }
  }

  // JavaScript Validation (ES module and script parsing via Node V8 AST check without executing)
  if (['javascript', 'js', 'mjs', 'cjs', 'node'].includes(lang)) {
    const runNodeCheck = (args) =>
      childProcess.spawnSync(process.execPath, args, {
        input: code,
        encoding: 'utf-8',
        env: getSafeEnv(),
        timeout: 2000,
        windowsHide: true,
      });

    try {
      if (lang === 'cjs') {
        const cjsRes = runNodeCheck(['--check']);
        if (cjsRes.status === 0) {
          return { valid: true };
        }
        if (!didSyntaxCheckRun(cjsRes)) {
          throw syntaxCheckFailure(cjsRes);
        }
        return { valid: false, ...parseNodeCheckError(cjsRes.stderr) };
      }

      const res = runNodeCheck(['--input-type=module', '--check']);

      if (res.status === 0) {
        return { valid: true };
      }

      // A spawn failure or timeout produced no exit status and no parser
      // output. Reporting "Unknown syntax error" for it marked valid files as
      // broken, and skipped the in-memory fallback below entirely.
      if (!didSyntaxCheckRun(res)) {
        throw syntaxCheckFailure(res);
      }

      // If failed due to CommonJS top-level return, check as CommonJS script
      if (res.stderr && res.stderr.includes('Illegal return statement')) {
        const cjsRes = runNodeCheck(['--check']);
        if (cjsRes.status === 0) {
          return { valid: true };
        }
        if (!didSyntaxCheckRun(cjsRes)) {
          throw syntaxCheckFailure(cjsRes);
        }
        const parsed = parseNodeCheckError(cjsRes.stderr);
        return { valid: false, ...parsed };
      }

      const parsed = parseNodeCheckError(res.stderr);
      return { valid: false, ...parsed };
    } catch {
      return validateJsInMemory(code);
    }
  }

  // TypeScript / JSX / TSX Lightweight check
  if (['typescript', 'ts', 'tsx', 'jsx'].includes(lang)) {
    // Check balanced brackets and common syntax errors
    const errors = checkBracketsBalance(code, { isJsx: lang === 'jsx' || lang === 'tsx' });
    if (errors) {
      return { valid: false, error: errors };
    }
    return { valid: true };
  }

  // CSS Validation (basic balanced braces)
  if (['css', 'scss', 'less'].includes(lang)) {
    const errors = checkBracketsBalance(code, {
      isCss: true,
      allowSlashComments: lang !== 'css',
    });
    if (errors) {
      return { valid: false, error: errors };
    }
    return { valid: true };
  }

  return { valid: true };
}

/**
 * Maximum number of concurrent `node --check` child processes started by
 * `validateCodeSyntaxAsync`. Without a bound, a burst of validate requests (the
 * only guard is the general API rate limit) could spawn hundreds of Node
 * processes at once; each request may also run a second CJS check.
 */
const MAX_CONCURRENT_SYNTAX_CHECKS = 4;
const SYNTAX_CHECK_QUEUE_TIMEOUT_MS = 5000;
let activeSyntaxChecks = 0;
/** @type {Array<() => void>} */
const syntaxCheckWaiters = [];

/** @returns {Promise<boolean>} true when a slot was acquired. */
function acquireSyntaxCheckSlot() {
  if (activeSyntaxChecks < MAX_CONCURRENT_SYNTAX_CHECKS) {
    activeSyntaxChecks++;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const waiter = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const index = syntaxCheckWaiters.indexOf(waiter);
      if (index !== -1) syntaxCheckWaiters.splice(index, 1);
      resolve(false);
    }, SYNTAX_CHECK_QUEUE_TIMEOUT_MS);
    timer.unref?.();
    syntaxCheckWaiters.push(waiter);
  });
}

function releaseSyntaxCheckSlot() {
  const next = syntaxCheckWaiters.shift();
  if (next) {
    // Hand the slot straight to the next waiter (the active count is unchanged).
    next();
    return;
  }
  activeSyntaxChecks = Math.max(0, activeSyntaxChecks - 1);
}

/**
 * Non-blocking syntax check suitable for Express handlers: uses async `spawn`
 * with a sanitized environment and falls back to `vm.Script` on spawn failure.
 *
 * @param {string} code - Source code string.
 * @param {string} [language='javascript'] - Target language.
 * @returns {Promise<{ valid: boolean, error?: string, line?: number, column?: number }>}
 */
export async function validateCodeSyntaxAsync(code, language = 'javascript') {
  if (typeof code !== 'string') {
    return { valid: false, error: 'Code must be a string' };
  }
  const lang = String(language).toLowerCase().trim();
  if (!['javascript', 'js', 'mjs', 'cjs', 'node'].includes(lang)) {
    return validateCodeSyntax(code, language);
  }

  const acquired = await acquireSyntaxCheckSlot();
  if (!acquired) {
    // Too many concurrent checks: answer with the in-process parser instead of
    // piling up more child processes.
    return validateJsInMemory(code);
  }
  try {
    return await runJavaScriptSyntaxChecks(lang, code);
  } finally {
    releaseSyntaxCheckSlot();
  }
}

/**
 * @param {string} lang
 * @param {string} code
 */
async function runJavaScriptSyntaxChecks(lang, code) {
  const runNodeCheckAsync = (args) =>
    new Promise((resolve) => {
      if (typeof childProcess.spawn !== 'function') {
        resolve({ error: new Error('spawn unavailable'), status: null, stderr: '' });
        return;
      }
      let settled = false;
      let stderr = '';
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      let child;
      try {
        child = childProcess.spawn(process.execPath, args, {
          env: getSafeEnv(),
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        finish({ error: err instanceof Error ? err : new Error(String(err)), status: null, stderr: '' });
        return;
      }
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish({ error: new Error('ETIMEDOUT'), status: null, stderr });
      }, 2000);
      timer.unref?.();
      child.stderr?.setEncoding('utf-8');
      child.stderr?.on('data', (chunk) => {
        // Slice the chunk: a length check before appending let one oversized
        // chunk through and retained it in full.
        if (stderr.length < 32768) stderr += String(chunk).slice(0, 32768 - stderr.length);
      });
      child.on('error', (err) => finish({ error: err, status: null, stderr }));
      child.on('close', (status) => finish({ error: null, status, stderr }));
      child.stdin?.on('error', () => {
        /* ignore EPIPE if node exited early */
      });
      child.stdin?.end(code);
    });

  try {
    if (lang === 'cjs') {
      const cjsRes = await runNodeCheckAsync(['--check']);
      if (cjsRes.status === 0) return { valid: true };
      if (!didSyntaxCheckRun(cjsRes)) throw syntaxCheckFailure(cjsRes);
      return { valid: false, ...parseNodeCheckError(cjsRes.stderr) };
    }

    const res = await runNodeCheckAsync(['--input-type=module', '--check']);
    if (res.status === 0) return { valid: true };
    if (!didSyntaxCheckRun(res)) throw syntaxCheckFailure(res);
    if (res.stderr && res.stderr.includes('Illegal return statement')) {
      const cjsRes = await runNodeCheckAsync(['--check']);
      if (cjsRes.status === 0) return { valid: true };
      if (!didSyntaxCheckRun(cjsRes)) throw syntaxCheckFailure(cjsRes);
      return { valid: false, ...parseNodeCheckError(cjsRes.stderr) };
    }
    return { valid: false, ...parseNodeCheckError(res.stderr) };
  } catch {
    return validateJsInMemory(code);
  }
}

/**
 * Check balanced pairs of braces, brackets, and parentheses with full state tracking
 * for strings, template literals with ${...}, and single-line/block comments.
 * @param {string} code
 * @param {{ isCss?: boolean, allowSlashComments?: boolean, isJsx?: boolean }} [options]
 */
function checkBracketsBalance(code, options = {}) {
  const { isCss = false, allowSlashComments = !isCss, isJsx = false } = options;
  /** @type {Array<{ ch: string, line: number, col: number, prevState?: string, prevJsxText?: boolean, prevJsxTag?: boolean, prevJsxTextDepth?: number }>} */
  const stack = [];
  const pairs = { '}': '{', ']': '[', ')': '(' };
  let state = 'code'; // 'code' | 'line_comment' | 'block_comment' | 'single_quote' | 'double_quote' | 'template' | 'regex'
  let stringStart = null;
  let escape = false;
  let regexInClass = false;
  let canPrecedeRegex = true;
  let prevOperatorCanPrecedeRegex = true;
  let currentWord = '';
  let jsxTextDepth = 0;
  let inJsxTag = false;
  let isJsxClosingTag = false;
  let inJsxText = false;

  const REGEX_PRECEDING_KEYWORDS = new Set([
    'return',
    'case',
    'throw',
    'else',
    'in',
    'of',
    'typeof',
    'void',
    'delete',
    'await',
    'yield',
  ]);
  const REGEX_PRECEDING_CHARS = new Set('([,{;:?!&|^~+-*%=>'.split(''));

  let line = 1;
  let col = 0;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    col++;

    if (ch === '\r' && code[i + 1] === '\n') {
      continue;
    }

    if (ch === '\n') {
      line++;
      col = 0;
      if (state === 'line_comment' || state === 'regex') {
        state = 'code';
        regexInClass = false;
        canPrecedeRegex = true;
        currentWord = '';
      } else if ((state === 'single_quote' || state === 'double_quote') && !escape) {
        // Raw newline in single/double quoted string without backslash escape is a syntax error
        return `Unterminated string literal at line ${stringStart.line}, column ${stringStart.col}`;
      }
      escape = false;
      continue;
    }

    if (escape) {
      escape = false;
      continue;
    }

    if (
      ch === '\\' &&
      (state === 'single_quote' || state === 'double_quote' || state === 'template' || state === 'regex')
    ) {
      escape = true;
      continue;
    }

    if (state === 'code') {
      if (isJsx && inJsxText) {
        if (ch === '{') {
          stack.push({ ch, line, col, prevJsxText: true, prevJsxTextDepth: jsxTextDepth });
          jsxTextDepth = 0;
          inJsxText = false;
          canPrecedeRegex = true;
          currentWord = '';
          continue;
        }
        if (ch === '<' && /[A-Za-z_/>]/.test(code[i + 1] || '')) {
          inJsxText = false;
          inJsxTag = true;
          isJsxClosingTag = code[i + 1] === '/';
          currentWord = '';
          continue;
        }
        continue;
      }
      if (
        ch === '/' &&
        code[i + 1] === '/' &&
        allowSlashComments &&
        !(isCss && i > 0 && code[i - 1] === ':')
      ) {
        state = 'line_comment';
        currentWord = '';
        i++;
        col++;
        continue;
      }
      if (ch === '/' && code[i + 1] === '*') {
        state = 'block_comment';
        currentWord = '';
        stringStart = { line, col };
        i++;
        col++;
        continue;
      }
      if (!isCss && !inJsxTag && ch === '/' && canPrecedeRegex && code[i + 1] !== '>') {
        state = 'regex';
        regexInClass = false;
        canPrecedeRegex = false;
        currentWord = '';
        continue;
      }
      if (ch === "'") {
        state = 'single_quote';
        canPrecedeRegex = false;
        currentWord = '';
        stringStart = { line, col };
        continue;
      }
      if (ch === '"') {
        state = 'double_quote';
        canPrecedeRegex = false;
        currentWord = '';
        stringStart = { line, col };
        continue;
      }
      if (!isCss && ch === '`') {
        state = 'template';
        canPrecedeRegex = false;
        currentWord = '';
        stringStart = { line, col };
        continue;
      }

      if (isJsx && !inJsxTag && ch === '<' && canPrecedeRegex && /[A-Za-z_>]/.test(code[i + 1] || '')) {
        inJsxTag = true;
        isJsxClosingTag = false;
        currentWord = '';
        continue;
      }

      if (isJsx && inJsxTag && ch === '>') {
        const selfClosing = i > 0 && code[i - 1] === '/' && !isJsxClosingTag;
        inJsxTag = false;
        if (!selfClosing) {
          if (isJsxClosingTag) {
            if (jsxTextDepth > 0) jsxTextDepth--;
          } else {
            jsxTextDepth++;
          }
        }
        isJsxClosingTag = false;
        inJsxText = jsxTextDepth > 0;
        canPrecedeRegex = !selfClosing;
        currentWord = '';
        continue;
      }

      if (ch === '{' || ch === '[' || ch === '(') {
        if (isJsx && ch === '{' && inJsxTag) {
          stack.push({ ch, line, col, prevJsxTag: true, prevJsxTextDepth: jsxTextDepth });
          jsxTextDepth = 0;
          inJsxTag = false;
        } else {
          stack.push({ ch, line, col });
        }
        canPrecedeRegex = true;
        currentWord = '';
      } else if (ch === '}' || ch === ']' || ch === ')') {
        const last = stack.pop();
        if (!last) {
          return `Unmatched closing '${ch}' at line ${line}, column ${col}`;
        }
        if (last.ch === '${' && ch === '}') {
          state = last.prevState || 'template';
          canPrecedeRegex = false;
          currentWord = '';
          continue;
        }
        if (last.ch !== pairs[ch]) {
          return `Unmatched closing '${ch}' at line ${line}, column ${col}`;
        }
        if (last.prevJsxText) {
          jsxTextDepth = last.prevJsxTextDepth ?? jsxTextDepth;
          inJsxText = true;
        } else if (last.prevJsxTag) {
          jsxTextDepth = last.prevJsxTextDepth ?? jsxTextDepth;
          inJsxTag = true;
        }
        canPrecedeRegex = ch === '}' && !last.prevJsxText && !last.prevJsxTag;
        currentWord = '';
      } else if (/[A-Za-z0-9_$]/.test(ch)) {
        currentWord += ch;
        canPrecedeRegex = false;
      } else if (!/\s/.test(ch)) {
        const isPostfixIncrementOrDecrement =
          (ch === '+' || ch === '-') && i > 0 && code[i - 1] === ch && !prevOperatorCanPrecedeRegex;
        prevOperatorCanPrecedeRegex = canPrecedeRegex;
        canPrecedeRegex = !isPostfixIncrementOrDecrement && ch !== '<' && REGEX_PRECEDING_CHARS.has(ch);
        currentWord = '';
      } else if (currentWord) {
        if (REGEX_PRECEDING_KEYWORDS.has(currentWord)) {
          canPrecedeRegex = true;
        }
        currentWord = '';
      }
    } else if (state === 'block_comment') {
      if (ch === '*' && code[i + 1] === '/') {
        state = 'code';
        i++;
        col++;
      }
    } else if (state === 'single_quote') {
      if (ch === "'") {
        state = 'code';
      }
    } else if (state === 'double_quote') {
      if (ch === '"') {
        state = 'code';
      }
    } else if (state === 'regex') {
      if (ch === '[') {
        regexInClass = true;
      } else if (ch === ']') {
        regexInClass = false;
      } else if (ch === '/' && !regexInClass) {
        state = 'code';
      }
    } else if (state === 'template') {
      if (ch === '`') {
        state = 'code';
      } else if (ch === '$' && code[i + 1] === '{') {
        stack.push({ ch: '${', line, col, prevState: 'template' });
        canPrecedeRegex = true;
        currentWord = '';
        i++;
        col++;
        state = 'code';
      }
    }
  }

  if (state === 'block_comment') {
    return `Unclosed block comment started at line ${stringStart.line}, column ${stringStart.col}`;
  }
  if (state === 'single_quote' || state === 'double_quote' || state === 'template') {
    return `Unclosed string literal started at line ${stringStart.line}, column ${stringStart.col}`;
  }

  if (stack.length > 0) {
    const unclosed = stack.pop();
    const symbol = unclosed.ch === '${' ? '${' : unclosed.ch;
    return `Unclosed '${symbol}' opened at line ${unclosed.line}, column ${unclosed.col}`;
  }

  return null;
}

/**
 * Extract outline symbols (functions, classes, exports, interfaces, methods) from code.
 *
 * @param {string} code - Source code string.
 * @param {string} language - Target language.
 * @returns {Array<{ name: string, type: string, line: number, signature?: string }>}
 */
export function extractSymbols(code, language = 'javascript') {
  if (typeof code !== 'string') return [];
  const symbols = [];
  const lines = code.split(/\r?\n/);
  const lang = String(language).toLowerCase();

  const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return']);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false;
      }
      continue;
    }

    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/', 2)) {
        inBlockComment = true;
      }
      continue;
    }

    // Skip empty or pure single-line comment lines
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) {
      continue;
    }

    if (['javascript', 'js', 'typescript', 'ts', 'jsx', 'tsx'].includes(lang)) {
      // 1. Function declarations (including generator, async, and multiline parameter definitions)
      const fnMatch = line.match(
        /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function(?:\s*\*|\s+)\s*([A-Za-z0-9_$]+)?(?:\s*\(([^)]*)\))?/,
      );
      if (fnMatch && (fnMatch[1] || line.includes('('))) {
        const name = fnMatch[1] || '(anonymous function)';
        const params = fnMatch[2] !== undefined ? fnMatch[2] : '...';
        symbols.push({
          name,
          type: 'function',
          line: lineNum,
          signature: `function ${name}(${params})`,
        });
        continue;
      }

      // 2. Class declarations: class Foo ...
      const classMatch = line.match(
        /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z0-9_$]+)(?:\s+extends\s+([A-Za-z0-9_$]+))?/,
      );
      if (classMatch) {
        symbols.push({
          name: classMatch[1],
          type: 'class',
          line: lineNum,
          signature: `class ${classMatch[1]}${classMatch[2] ? ` extends ${classMatch[2]}` : ''}`,
        });
        continue;
      }

      // 3. Arrow functions / Variable functions: const foo = (...) => ...
      const varFnMatch = line.match(
        /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|[A-Za-z0-9_$]+)?\s*=>/,
      );
      if (varFnMatch) {
        symbols.push({
          name: varFnMatch[1],
          type: 'function',
          line: lineNum,
          signature: `const ${varFnMatch[1]} = (${varFnMatch[2] || ''}) =>`,
        });
        continue;
      }

      // 4. Interfaces & Types (TypeScript)
      const typeMatch = line.match(/^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)/);
      if (typeMatch) {
        symbols.push({
          name: typeMatch[1],
          type: 'type',
          line: lineNum,
          signature: trimmed.split('{')[0].trim(),
        });
        continue;
      }

      // 5. Named exports: export { a, b }
      const exportMatch = line.match(/^export\s+\{([^}]+)\}/);
      if (exportMatch) {
        symbols.push({
          name: exportMatch[1].trim(),
          type: 'export',
          line: lineNum,
          signature: trimmed,
        });
        continue;
      }

      // 6. Class methods: e.g. constructor(...) or async myMethod(...) {
      const methodMatch = line.match(
        /^\s*(?:(?:public|private|protected|static|async)\s+)*([A-Za-z0-9_$]+)\s*\(([^)]*)\)\s*(?::\s*[^;{]+)?\s*\{/,
      );
      if (methodMatch && !KEYWORDS.has(methodMatch[1])) {
        symbols.push({
          name: methodMatch[1],
          type: 'method',
          line: lineNum,
          signature: `${methodMatch[1]}(${methodMatch[2] || ''})`,
        });
      }
    } else if (lang === 'python' || lang === 'py') {
      const pyDef = line.match(/^(?:\s*)def\s+([A-Za-z0-9_]+)\s*\(([^)]*)\)/);
      if (pyDef) {
        symbols.push({
          name: pyDef[1],
          type: 'function',
          line: lineNum,
          signature: `def ${pyDef[1]}(${pyDef[2]})`,
        });
        continue;
      }
      const pyClass = line.match(/^(?:\s*)class\s+([A-Za-z0-9_]+)(?:\(([^)]*)\))?:/);
      if (pyClass) {
        symbols.push({
          name: pyClass[1],
          type: 'class',
          line: lineNum,
          signature: `class ${pyClass[1]}${pyClass[2] ? `(${pyClass[2]})` : ''}`,
        });
      }
    }
  }

  return symbols;
}

/**
 * Inspect workspace metadata (package.json, tech stack, test runner, config files).
 *
 * @param {string} workspaceRoot - Absolute path to workspace root.
 * @returns {Promise<object>} Project metadata summary.
 */
export async function getProjectMetadata(workspaceRoot) {
  const info = {
    workspaceRoot,
    hasPackageJson: false,
    projectName: '',
    projectType: 'unknown',
    scripts: {},
    dependencies: [],
    devDependencies: [],
    testCommand: '',
    configFiles: [],
  };

  try {
    const pkgPath = path.join(workspaceRoot, 'package.json');
    const pkgStat = await fs.stat(pkgPath).catch(() => null);
    if (pkgStat && pkgStat.isFile()) {
      info.hasPackageJson = true;
      const raw = await fs.readFile(pkgPath, 'utf-8');
      const pkg = JSON.parse(raw);
      info.projectName = pkg.name || '';
      info.projectType = pkg.type || 'commonjs';
      info.scripts = pkg.scripts || {};
      info.dependencies = Object.keys(pkg.dependencies || {});
      info.devDependencies = Object.keys(pkg.devDependencies || {});
      if (pkg.scripts?.test) {
        info.testCommand = 'npm test';
      }
    }
  } catch {
    // Ignore parse error
  }

  // Detect key configuration files
  const probeFiles = [
    'tsconfig.json',
    'eslint.config.js',
    'vite.config.js',
    'next.config.js',
    'webpack.config.js',
    'jest.config.js',
    'pyproject.toml',
    'requirements.txt',
    'Cargo.toml',
  ];

  for (const f of probeFiles) {
    try {
      const p = path.join(workspaceRoot, f);
      const st = await fs.stat(p).catch(() => null);
      if (st && st.isFile()) {
        info.configFiles.push(f);
      }
    } catch {
      // Ignore file access errors
    }
  }

  return info;
}
