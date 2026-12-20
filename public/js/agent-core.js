import { buildXmlRepairPrompt, disposeRawResponse, readIntInRange, stripSearchArtifacts } from './utils.js';
import { getActiveProvider } from './settings.js';

// Cache for workspace file lists to avoid redundant API calls during agent loops.
// Capped at 20 entries to prevent unbounded memory growth when switching workspaces.
const _fileListCache = new Map();
const FILE_LIST_CACHE_TTL_MS = 30_000;
const FILE_LIST_CACHE_MAX = 20;

function buildAgentPromptInstructions(useWebSearch = false) {
  return [
    'IMPORTANT PROTOCOL INSTRUCTIONS:',
    'You can format your response in EITHER valid XML tags OR a single valid JSON object.',
    'Format Option 1 (XML):',
    '<thought>your reasoning</thought><call_tool name="tool_name"><parameter name="param_name">value</parameter></call_tool>',
    'Or to complete:',
    '<thought>summary of actions</thought><finish>concise conclusion</finish>',
    '',
    'Format Option 2 (JSON):',
    '{"thought": "your reasoning", "tool": "tool_name", "params": {"param_name": "value"}}',
    'Or to complete:',
    '{"thought": "summary of actions", "finish": "concise conclusion"}',
    '',
    'Rules:',
    '- You may use <thought> or <thinking> for your thought process.',
    '- Do NOT output conversational chit-chat outside the tags/JSON object.',
    '- To create, write, or replace files, you MUST use <call_tool name="write_file"><parameter name="path">...</parameter><parameter name="content">...</parameter></call_tool> or <call_tool name="apply_diff">. Do NOT output raw <artifact> tags.',
    '- In XML parameter values, escape XML metacharacters (&, <, >) or wrap in <![CDATA[...]]>.',
    '- In JSON values, escape double quotes and newlines properly.',
    ...(!useWebSearch
      ? [
          '- Strictly do NOT perform web searches, URL crawling, browsing, or search grounding under any circumstances.',
          '- Strictly do NOT output crawling status (e.g. "⚙ Crawling site ...") or web search results, source URLs, citations, or references.',
        ]
      : []),
  ].join('\n');
}

async function fetchWorkspaceFiles(apiFn, workspaceRoot, signal) {
  const cacheKey = workspaceRoot || '__default__';
  const cached = _fileListCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < FILE_LIST_CACHE_TTL_MS) {
    return cached.text;
  }
  const query = workspaceRoot ? `?dir=${encodeURIComponent(workspaceRoot)}` : '';
  const listRes = await apiFn(`/api/fs/list${query}`, { signal });
  const resolvedRoot = listRes.dir || workspaceRoot || '.';
  const filesList = (listRes.items || [])
    .map((item) => `- ${item.isDirectory ? '[Dir] ' : '[File] '}${item.name}`)
    .join('\n');
  const text = `Workspace path: ${resolvedRoot}\n` + filesList;
  _fileListCache.set(cacheKey, { text, timestamp: Date.now() });
  // Evict oldest entry when cache exceeds limit
  if (_fileListCache.size > FILE_LIST_CACHE_MAX) {
    const oldestKey = _fileListCache.keys().next().value;
    _fileListCache.delete(oldestKey);
  }
  return text;
}

function invalidateFileListCache(workspaceRoot) {
  if (workspaceRoot) {
    _fileListCache.delete(workspaceRoot);
  } else {
    _fileListCache.clear();
  }
}

function resolvePathRelativeToWorkspace(workspaceRoot, filePath) {
  if (/^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith('/') || filePath.startsWith('\\')) {
    return filePath;
  }
  if (!workspaceRoot) return filePath;
  const separator = workspaceRoot.includes('\\') ? '\\' : '/';
  const rootTrimmed = workspaceRoot.replace(/[\\/]+$/, '');
  const fileTrimmed = filePath.replace(/^[\\/]+/, '');
  return `${rootTrimmed}${separator}${fileTrimmed}`;
}

function abortableDelay(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const _tokenCache = new Map();
const TOKEN_CACHE_MAX = 500;

function setTokenCache(hash, count) {
  _tokenCache.set(hash, count);
  if (_tokenCache.size > TOKEN_CACHE_MAX) {
    while (_tokenCache.size > TOKEN_CACHE_MAX) {
      const oldestKey = _tokenCache.keys().next().value;
      _tokenCache.delete(oldestKey);
    }
  }
}

function fallbackHash(text) {
  let h1 = 0xdeadbeef ^ 0;
  let h2 = 0x41c6ce57 ^ 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'fb_' + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
}

async function computeHash(text) {
  if (!text) return '';
  try {
    if (typeof window !== 'undefined' && window.crypto?.subtle?.digest) {
      const msgBuffer = new TextEncoder().encode(text);
      const hashBuffer = await window.crypto.subtle.digest('SHA-256', msgBuffer);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Web Crypto subtle unavailable or failed, fall back to deterministic hash
  }
  return fallbackHash(text);
}

async function estimateTokensBatch(apiFn, texts, signal) {
  if (!texts || texts.length === 0) return [];
  const results = new Array(texts.length).fill(0);
  const missingIndices = [];
  const missingTexts = [];
  const missingHashes = [];

  const hashes = await Promise.all(texts.map((t) => (t ? computeHash(t) : Promise.resolve(''))));

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (!text) {
      results[i] = 0;
      continue;
    }
    const hash = hashes[i];
    const cached = _tokenCache.get(hash);
    if (cached !== undefined) {
      _tokenCache.delete(hash);
      _tokenCache.set(hash, cached);
      results[i] = cached;
    } else {
      missingIndices.push(i);
      missingTexts.push(text);
      missingHashes.push(hash);
    }
  }

  if (missingTexts.length > 0) {
    try {
      const res = await apiFn('/api/agent/tokenize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ texts: missingTexts }),
      });
      const counts = res.counts || [];
      for (let j = 0; j < missingTexts.length; j++) {
        const hash = missingHashes[j];
        const count = counts[j] || 0;
        setTokenCache(hash, count);
        results[missingIndices[j]] = count;
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      // Fallback heuristic for all missing (do not cache transient fallback estimates)
      for (let j = 0; j < missingTexts.length; j++) {
        const text = missingTexts[j];
        const latinMatch = text.match(/[a-zA-Z0-9\s!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?~`]/g);
        const latinCount = latinMatch ? latinMatch.length : 0;
        const multiByteCount = text.length - latinCount;
        const count = Math.ceil(latinCount / 3.5 + multiByteCount * 1.5);
        results[missingIndices[j]] = count;
      }
    }
  }

  return results;
}

const MAX_AGENT_HISTORY_MESSAGE_CHARS = 48000;
const MAX_AGENT_HISTORY_MESSAGES = 98;
const MAX_AGENT_HISTORY_TOTAL_CHARS = 190000;
const MAX_AGENT_PROMPT_CHARS = 200000;
const MAX_AGENT_WIRE_MESSAGES = 100;
const MAX_COMMAND_STREAM_VISIBLE_CHARS = 10000;
const XML_MESSAGE_WRAPPER_OVERHEAD = '<message role=""><![CDATA[\n\n]]></message>'.length;

export function estimateAgentFlattenedLength(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = (messages.length - 1) * 2; // '\n\n' separators
  for (const m of messages) {
    const rawRole = String(m?.role || 'user').toLowerCase();
    const role = rawRole.replace(/[^a-z0-9_-]/g, '').slice(0, 50) || 'user';
    const content = typeof m?.content === 'string' ? m.content : '';
    const escapedCdataCount = (content.match(/\]\]>/g) || []).length;
    total += XML_MESSAGE_WRAPPER_OVERHEAD + role.length + content.length + escapedCdataCount * 12;
  }
  return total;
}

/**
 * Fits `[...systemMessages, ...history]` within routes/agent-chat.js wire limits
 * (`MAX_AGENT_PROMPT_CHARS`, `MAX_AGENT_MESSAGES`, per-message limit), accounting
 * for system messages and `<message role="..."><![CDATA[...]]></message>` XML framing.
 */
export function fitAgentMessagesToBudget(
  systemMessages,
  history,
  {
    omissionTextFn = (count) => `【過去の経緯省略 (${count}件のステップを圧縮)】`,
    maxPromptChars = MAX_AGENT_PROMPT_CHARS,
    maxMessages = MAX_AGENT_WIRE_MESSAGES,
    maxMessageChars = MAX_AGENT_HISTORY_MESSAGE_CHARS,
  } = {},
) {
  const sys = (Array.isArray(systemMessages) ? systemMessages : []).map((m) => ({
    role: m?.role || 'system',
    content: capAgentMessageContent(String(m?.content || ''), maxMessageChars),
  }));
  const hist = Array.isArray(history) ? history.map((m) => ({ ...m })) : [];

  for (let i = 0; i < hist.length; i++) {
    const raw = typeof hist[i]?.content === 'string' ? hist[i].content : String(hist[i]?.content ?? '');
    if (raw.length > maxMessageChars) {
      hist[i] = { ...hist[i], content: capAgentMessageContent(raw, maxMessageChars) };
    }
  }

  const maxHistoryCount = Math.max(2, maxMessages - sys.length);
  if (hist.length > maxHistoryCount && hist.length > 2) {
    const removeCount = hist.length - maxHistoryCount + 1;
    const removed = hist.splice(1, removeCount);
    hist.splice(1, 0, {
      role: 'user',
      content: omissionTextFn(removed.length),
    });
  }

  while (hist.length > 2 && estimateAgentFlattenedLength([...sys, ...hist]) > maxPromptChars) {
    if (hist.length === 3) {
      hist.splice(1, 1);
      break;
    }
    const middleEnd = hist.length - 1;
    let removeCount = 1;
    while (1 + removeCount < middleEnd) {
      const candidate = [
        ...sys,
        hist[0],
        { role: 'user', content: omissionTextFn(removeCount) },
        ...hist.slice(1 + removeCount),
      ];
      if (estimateAgentFlattenedLength(candidate) <= maxPromptChars) break;
      removeCount++;
    }
    const removed = hist.splice(1, removeCount);
    hist.splice(1, 0, {
      role: 'user',
      content: omissionTextFn(removed.length),
    });
    if (hist.length === 3 && estimateAgentFlattenedLength([...sys, ...hist]) > maxPromptChars) {
      hist.splice(1, 1);
      break;
    }
  }

  // Last-resort safeguard if sys + <=2 history messages alone still exceed maxPromptChars
  const combined = [...sys, ...hist];
  let safetyPass = 0;
  while (estimateAgentFlattenedLength(combined) > maxPromptChars && safetyPass < 8) {
    safetyPass++;
    const overage = estimateAgentFlattenedLength(combined) - maxPromptChars;
    let longestIdx = -1;
    let longestLen = 400;
    for (let i = 0; i < combined.length; i++) {
      const len = String(combined[i]?.content || '').length;
      if (len > longestLen) {
        longestLen = len;
        longestIdx = i;
      }
    }
    if (longestIdx === -1) break;
    const nextCap = Math.max(200, longestLen - Math.max(overage, Math.floor(longestLen * 0.2)));
    combined[longestIdx] = {
      ...combined[longestIdx],
      content: capAgentMessageContent(combined[longestIdx].content, nextCap),
    };
  }

  return combined;
}

function capAgentMessageContent(content, maxChars = MAX_AGENT_HISTORY_MESSAGE_CHARS) {
  if (typeof content !== 'string' || content.length <= maxChars) {
    return content;
  }
  const omitted = content.length - maxChars;
  const notice = `\n\n...[出力が大きすぎるため ${omitted} 文字を省略しました]...\n\n`;
  const keepBudget = Math.max(200, maxChars - notice.length);
  const headLen = Math.floor(keepBudget * 0.7);
  const tailLen = keepBudget - headLen;
  return `${content.slice(0, headLen)}${notice}${content.slice(content.length - tailLen)}`;
}

async function trimAgentHistory(apiFn, history, t, creditSaving, maxTokens, signal) {
  const limit = maxTokens === undefined ? (creditSaving ? 12000 : 40000) : maxTokens;

  for (let i = 0; i < history.length; i++) {
    if (
      typeof history[i]?.content === 'string' &&
      history[i].content.length > MAX_AGENT_HISTORY_MESSAGE_CHARS
    ) {
      history[i] = {
        ...history[i],
        content: capAgentMessageContent(history[i].content, MAX_AGENT_HISTORY_MESSAGE_CHARS),
      };
    }
  }

  // Enforce hard message count and total char caps before estimating tokens
  if (history.length > MAX_AGENT_HISTORY_MESSAGES) {
    const removeCount = history.length - MAX_AGENT_HISTORY_MESSAGES + 1;
    const removed = history.splice(1, removeCount);
    history.splice(1, 0, {
      role: 'user',
      content:
        t('context_omitted', { count: removed.length }) ||
        `【過去の経緯省略 (${removed.length}件のステップを圧縮)】`,
    });
  }

  let totalChars = history.reduce((sum, h) => sum + String(h?.content || '').length, 0);
  if (totalChars > MAX_AGENT_HISTORY_TOTAL_CHARS && history.length > 2) {
    let removeUpTo = 0;
    for (let i = 1; i < history.length - 1; i++) {
      totalChars -= String(history[i]?.content || '').length;
      removeUpTo = i;
      if (totalChars <= MAX_AGENT_HISTORY_TOTAL_CHARS) break;
    }
    if (removeUpTo >= 1) {
      const removed = history.splice(1, removeUpTo);
      history.splice(1, 0, {
        role: 'user',
        content:
          t('context_omitted', { count: removed.length }) ||
          `【過去の経緯省略 (${removed.length}件のステップを圧縮)】`,
      });
    }
  }

  // Batch estimate all messages in history
  const contents = history.map((h) => h.content || '');
  const counts = await estimateTokensBatch(apiFn, contents, signal);

  // Reserve initial instruction (history[0]) and newest message (history[history.length - 1])
  // when trimming intermediate steps to prevent both goal amnesia and dropping latest tool output.
  if (history.length <= 2) return;
  let totalTokens = (counts[0] || 0) + (counts[history.length - 1] || 0);
  for (let i = history.length - 2; i >= 1; i--) {
    totalTokens += counts[i] || 0;
    if (totalTokens > limit) {
      const removed = history.splice(1, i);
      history.splice(1, 0, {
        role: 'user',
        content:
          t('context_omitted', { count: removed.length }) ||
          `【過去の経緯省略 (${removed.length}件のステップを圧縮)】`,
      });
      return;
    }
  }
}
async function readHttpErrorMessage(response) {
  try {
    const payload = await response.json();
    return payload?.error || payload?.message || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

async function processCommandStream(res, stepId, t, signal) {
  let finalResult = null;
  let streamError = null;
  const resultBox = document.getElementById(`result-${stepId}`);
  if (resultBox) {
    const toggle = resultBox.previousElementSibling;
    if (toggle) {
      toggle.classList.remove('u-hidden');
      toggle.setAttribute('aria-expanded', 'true');
      const span = toggle.querySelector('span');
      if (span) span.textContent = t('hide_output');
    }
    resultBox.classList.remove('u-hidden');
    resultBox.textContent = '';
  }

  const reader = res?.body?.getReader?.();
  if (!reader) {
    await disposeRawResponse(res);
    return null;
  }
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  let reachedEof = false;
  let liveVisibleChars = 0;
  let liveTruncated = false;
  let scrollRafId = null;

  const scheduleScrollToBottom = () => {
    if (!resultBox) return;
    if (typeof requestAnimationFrame === 'function') {
      if (scrollRafId !== null) return;
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = null;
        resultBox.scrollTop = resultBox.scrollHeight;
      });
    } else {
      resultBox.scrollTop = resultBox.scrollHeight;
    }
  };

  const processBlock = (block) => {
    let eventName = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (trimmedLine.startsWith('event:')) {
        eventName = trimmedLine.slice(6).trim() || 'message';
      } else if (trimmedLine.startsWith('data:')) {
        const val = trimmedLine.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    const data = dataLines.join('\n');

    if (data) {
      try {
        const parsed = JSON.parse(data);
        if (eventName === 'done') {
          finalResult = parsed;
        } else if (eventName === 'error') {
          streamError = parsed.error || parsed.message || 'Command execution failed';
        } else if (eventName === 'stdout' || eventName === 'stderr') {
          if (resultBox && !liveTruncated) {
            const incoming = parsed.text || '';
            if (liveVisibleChars + incoming.length <= MAX_COMMAND_STREAM_VISIBLE_CHARS) {
              resultBox.textContent += incoming;
              liveVisibleChars += incoming.length;
            } else {
              const remaining = Math.max(0, MAX_COMMAND_STREAM_VISIBLE_CHARS - liveVisibleChars);
              if (remaining > 0) {
                resultBox.textContent += incoming.slice(0, remaining);
                liveVisibleChars += remaining;
              }
              resultBox.textContent += '\n... (output truncated)';
              liveTruncated = true;
            }
            scheduleScrollToBottom();
          }
        }
      } catch (e) {
        console.error('Failed to parse SSE data', e);
      }
    }
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        const tail = decoder.decode();
        if (tail) carry += tail;
        if (carry.trim()) {
          for (const block of carry.split(/\r?\n\r?\n/)) {
            if (block.trim()) {
              processBlock(block);
            }
          }
        }
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      const rawBlocks = (carry + chunk).split(/\r?\n\r?\n/);
      carry = rawBlocks.pop() || '';

      for (const block of rawBlocks) {
        if (block.trim()) {
          processBlock(block);
        }
      }
    }
  } finally {
    if (scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    if (!reachedEof) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (streamError) {
    throw new Error(streamError);
  }
  return finalResult;
}

function buildSystemPrompt({ workspaceFilesText, activeFilePath, projectInfoText }) {
  const boundedFilesText = capAgentMessageContent(String(workspaceFilesText || ''), 30_000);
  const promptText = `You are an exceptionally talented software engineer AI agent.
Your objective is to achieve the user's instructions accurately and safely.
You are in a privileged session where you can inspect and modify files within an isolated workspace.

${projectInfoText ? `[PROJECT ENVIRONMENT]\n${projectInfoText}\n\n` : ''}[SUPPORTED RESPONSE FORMATS]
You can format your response in EITHER valid XML tags OR a single valid JSON object.

Format Option 1 (XML):
<thought>Brief thought process</thought><call_tool name="tool_name"><parameter name="param_name">value</parameter></call_tool>
(Note: <thinking>...</thinking> is also accepted for the thought process. To create files, use <call_tool name="write_file">, never raw <artifact> tags.)
Or to finish:
<thought>Summary</thought><finish>All tasks completed successfully</finish>

Format Option 2 (JSON):
{"thought": "Brief thought process", "tool": "tool_name", "params": {"param_name": "value"}}
Or to finish:
{"thought": "Summary", "finish": "All tasks completed successfully"}

[AVAILABLE TOOLS]

1. read_file
   - Parameters: { "path": "file path", "startLine": number (optional, 1-based), "endLine": number (optional, 1-based) }
   - Purpose: Read file contents. Specify startLine and endLine for large files.
   <call_tool name="read_file"><parameter name="path">src/app.js</parameter><parameter name="startLine">1</parameter><parameter name="endLine">50</parameter></call_tool>

2. write_file
   - Parameters: { "path": "file path", "content": "complete file content" }
   - Purpose: Create a new file or propose replacing an entire existing file. User confirmation is required.
   - Important: Prefer apply_diff for modifying existing files. Never include markdown code fences in content.

3. apply_diff
   - Parameters: { "path": "file path", "diff": "SEARCH/REPLACE block format diff", "startLine": number (optional line hint) }
   - Purpose: Surgically edit specific sections of a file.
   - Format:
<<<<<<< SEARCH
[Original code in file]
=======
[New replacement code]
>>>>>>> REPLACE

4. find_files
   - Parameters: { "pattern": "glob pattern like **/*.js or tests/*.test.js", "dir": "optional dir", "maxResults": 50 }
   - Purpose: Rapidly find files matching a glob pattern across the project without listing every directory.
   <call_tool name="find_files"><parameter name="pattern">**/*.test.js</parameter></call_tool>

5. get_file_outline
   - Parameters: { "path": "file path", "language": "optional language" }
   - Purpose: Extract functions, classes, methods, and exports with line numbers from large files before reading or editing.
   <call_tool name="get_file_outline"><parameter name="path">server.js</parameter></call_tool>

6. list_directory
   - Parameters: { "path": "directory path" }
   - Purpose: List immediate contents of a directory.
   <call_tool name="list_directory"><parameter name="path">src</parameter></call_tool>

7. search_files
   - Parameters: { "query": "search query string", "dir": "optional dir" }
   - Purpose: Search for specific symbols or text patterns across the entire project with ripgrep/grep.
   <call_tool name="search_files"><parameter name="query">app.listen</parameter></call_tool>

8. validate_code
   - Parameters: { "code": "source code string", "language": "javascript/json/typescript/css" }
   - Purpose: Check code for syntax errors in memory before saving or proposing diffs.
   <call_tool name="validate_code"><parameter name="language">javascript</parameter><parameter name="code">const x = 1;</parameter></call_tool>

9. run_command
   - Parameters: { "command": "shell command" }
   - Purpose: Execute test suites (npm test), type checks, etc. Requires user approval.
   <call_tool name="run_command"><parameter name="command">npm test</parameter></call_tool>

[BEST PRACTICES & CODING DISCIPLINE]
1. Investigate first: Always inspect files using find_files, get_file_outline, search_files, or read_file before proposing changes.
2. Minimal surgical edits: Prefer apply_diff for existing files to keep modifications clear and minimize breakage.
3. Self-verification: Validate syntax using validate_code or run tests using run_command before finishing.
4. When finished, report concise summary with <finish>summary</finish> or {"finish": "summary"}.

Current workspace structure:
${boundedFilesText}

Currently open file in Monaco editor:
Path: ${activeFilePath || 'None'}
`;
  return capAgentMessageContent(promptText, MAX_AGENT_HISTORY_MESSAGE_CHARS);
}

export function createAgentRuntime({
  dom,
  state,
  api,
  t,
  parseXMLTags,
  setAgentStatus,
  addAgentTimelineStep,
  addAgentApprovalStep,
}) {
  const openFileEvent = (filePath, options = {}) => {
    document.dispatchEvent(
      new CustomEvent('editor:open-file', {
        detail: { path: filePath, reload: Boolean(options.reload) },
      }),
    );
  };

  const showDiffDialogEvent = (displayPath, oldContent, content, signal) => {
    return new Promise((resolve) => {
      document.dispatchEvent(
        new CustomEvent('editor:show-diff', {
          detail: {
            path: displayPath,
            oldContent,
            newContent: content,
            signal,
            resolve,
          },
        }),
      );
    });
  };
  // Agent context token limits — updated from server config at start of each loop
  let agentMaxContextTokens = undefined;
  let agentMaxContextTokensCreditSaving = undefined;

  const trimHistory = async (history, maxTokensOverride, signal) => {
    const limit =
      maxTokensOverride ?? (state.creditSaving ? agentMaxContextTokensCreditSaving : agentMaxContextTokens);
    return await trimAgentHistory(api, history, t, state.creditSaving, limit, signal);
  };

  function pruneAgentTimeline(maxSteps = 100) {
    const log = dom.agentActivityLog;
    if (!log) return;
    const isAtBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 80;
    let previousScrollHeight = 0;
    if (!isAtBottom) {
      previousScrollHeight = log.scrollHeight;
    }
    while (log.children.length > maxSteps) {
      log.removeChild(log.firstChild);
    }
    if (!isAtBottom) {
      const heightDelta = previousScrollHeight - log.scrollHeight;
      log.scrollTop = Math.max(0, log.scrollTop - heightDelta);
    }
  }

  const addTimelineStepAndPrune = (...args) => {
    const stepId = addAgentTimelineStep(...args);
    pruneAgentTimeline();
    return stepId;
  };

  function cleanupPendingApprovals() {
    document.querySelectorAll('.agent-step.approval').forEach((el) => el.__finalizeApproval?.());
  }

  async function previewFullFileWrite({ sessionId, workspaceRoot, fullPath, displayPath, content, signal }) {
    const readUrl = `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(fullPath)}`;
    let oldContent = '';
    let existed = false;

    const currentRes = await api(readUrl, { raw: true, manageStatus: false, signal });
    if (currentRes.ok) {
      const currentData = await currentRes.json().catch(() => ({}));
      oldContent = typeof currentData?.content === 'string' ? currentData.content : '';
      existed = true;
    } else if (currentRes.status !== 404) {
      const errorData = await currentRes.json().catch(() => ({}));
      throw new Error(errorData?.error || errorData?.message || `HTTP ${currentRes.status}`);
    } else {
      await disposeRawResponse(currentRes);
    }

    const approved = await showDiffDialogEvent(displayPath, oldContent, content, signal);
    if (!approved) {
      if (signal?.aborted) {
        return {
          success: false,
          abort: true,
          text: '',
        };
      }
      return {
        success: false,
        text: 'ユーザーによって拒否されました',
      };
    }

    // Re-read immediately before writing: the approval dialog may have sat
    // open while the file changed on disk (another tab or editor). Never
    // overwrite intervening changes the user never saw in the diff.
    const recheckRes = await api(readUrl, { raw: true, manageStatus: false, signal });
    let changedDuringReview;
    if (recheckRes.ok) {
      const recheckData = await recheckRes.json().catch(() => ({}));
      const latestContent = typeof recheckData?.content === 'string' ? recheckData.content : '';
      changedDuringReview = !existed || latestContent !== oldContent;
    } else if (recheckRes.status === 404) {
      await disposeRawResponse(recheckRes);
      changedDuringReview = existed;
    } else {
      const errorData = await recheckRes.json().catch(() => ({}));
      throw new Error(errorData?.error || errorData?.message || `HTTP ${recheckRes.status}`);
    }
    if (changedDuringReview) {
      return {
        success: false,
        text: `ファイル ${displayPath} は確認中に変更されました。中止しました。最新の内容を確認してから再実行してください。`,
      };
    }

    await api(`/api/agent/sessions/${sessionId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ path: fullPath, content }),
    });
    invalidateFileListCache(workspaceRoot);
    await openFileEvent(fullPath, { reload: true });

    return {
      success: true,
      text: existed
        ? `ファイル ${displayPath} の全体置換を適用しました。`
        : `新規ファイル ${displayPath} を作成しました。`,
    };
  }

  const agentToolHandlers = {
    read_file: async ({ sessionId, workspaceRoot, params, signal }) => {
      const { path: filePath, startLine, endLine } = params;
      if (!filePath) throw new Error('path パラメータが必要です');
      const fullPath = resolvePathRelativeToWorkspace(workspaceRoot, filePath);
      let url = `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(fullPath)}`;
      if (startLine !== undefined && startLine !== null && startLine !== '') {
        url += `&startLine=${encodeURIComponent(String(startLine))}`;
      }
      if (endLine !== undefined && endLine !== null && endLine !== '') {
        url += `&endLine=${encodeURIComponent(String(endLine))}`;
      }
      const data = await api(url, { signal });
      await openFileEvent(fullPath);
      return { text: data.content, success: true };
    },
    write_file: async ({ sessionId, workspaceRoot, params, signal }) => {
      const { path: filePath, content } = params;
      if (!filePath) throw new Error('path パラメータが必要です');
      if (typeof content !== 'string') throw new Error('content パラメータが必要です');
      const fullPath = resolvePathRelativeToWorkspace(workspaceRoot, filePath);
      return previewFullFileWrite({
        sessionId,
        workspaceRoot,
        fullPath,
        displayPath: filePath,
        content,
        signal,
      });
    },
    apply_diff: async ({ sessionId, workspaceRoot, params, signal }) => {
      const { path: filePath, diff, startLine } = params;
      if (!filePath) throw new Error('path パラメータが必要です');
      if (diff === undefined) throw new Error('diff パラメータが必要です');
      const fullPath = resolvePathRelativeToWorkspace(workspaceRoot, filePath);

      const current = await api(
        `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(fullPath)}`,
        { signal },
      );
      const preview = await api(`/api/agent/sessions/${sessionId}/diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ path: fullPath, diff, dryRun: true, startLine }),
      });

      if (
        await showDiffDialogEvent(filePath, current.content, preview.newContent ?? current.content, signal)
      ) {
        const recheck = await api(
          `/api/agent/sessions/${sessionId}/files?path=${encodeURIComponent(fullPath)}`,
          { signal },
        );
        if (recheck.content !== current.content) {
          return {
            text: `ファイル ${filePath} は確認中に変更されました。中止しました。最新の内容を確認してから再実行してください。`,
            success: false,
          };
        }
        const res = await api(`/api/agent/sessions/${sessionId}/diff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({ path: fullPath, diff, startLine }),
        });
        invalidateFileListCache(workspaceRoot);
        await openFileEvent(fullPath, { reload: true });
        return { text: res.message || '置換成功', success: true };
      }
      if (signal?.aborted) {
        return { text: '', success: false, abort: true };
      }
      return { text: 'ユーザーによって拒否されました', success: false };
    },
    find_files: async ({ sessionId, workspaceRoot, params, signal }) => {
      const pattern = params.pattern || params.query || '*';
      const dir = params.dir || '';
      const fullDir = resolvePathRelativeToWorkspace(workspaceRoot, dir);
      let url = `/api/agent/sessions/${sessionId}/find-files?pattern=${encodeURIComponent(pattern)}`;
      if (dir) url += `&dir=${encodeURIComponent(fullDir)}`;
      if (params.maxResults !== undefined && params.maxResults !== null && params.maxResults !== '') {
        url += `&maxResults=${encodeURIComponent(params.maxResults)}`;
      }
      const data = await api(url, { signal });
      const text = data.files?.length
        ? `Found ${data.files.length} matching files:\n` +
          data.files.map((f) => `- ${f.relativePath}`).join('\n')
        : '一致するファイルは見つかりませんでした。';
      return { text, success: true };
    },
    get_file_outline: async ({ sessionId, workspaceRoot, params, signal }) => {
      const filePath = params.path;
      if (!filePath) throw new Error('path パラメータが必要です');
      const fullPath = resolvePathRelativeToWorkspace(workspaceRoot, filePath);
      let url = `/api/agent/sessions/${sessionId}/outline?path=${encodeURIComponent(fullPath)}`;
      if (params.language) url += `&language=${encodeURIComponent(params.language)}`;
      const data = await api(url, { signal });
      const text = data.symbols?.length
        ? `Outline for ${filePath} (${data.symbols.length} symbols):\n` +
          data.symbols.map((s) => `• [L${s.line}] (${s.type}) ${s.signature || s.name}`).join('\n')
        : `No top-level symbols detected in ${filePath}`;
      return { text, success: true };
    },
    list_directory: async ({ sessionId, workspaceRoot, params, signal }) => {
      const dirPath = params.path || '';
      const fullPath = resolvePathRelativeToWorkspace(workspaceRoot, dirPath);
      const data = await api(`/api/agent/sessions/${sessionId}/dir?path=${encodeURIComponent(fullPath)}`, {
        signal,
      });
      const text = data.items?.length
        ? data.items.map((i) => `- ${i.isDirectory ? '[Dir] ' : '[File] '}${i.name}`).join('\n')
        : 'ディレクトリは空または存在しません。';
      return { text, success: true };
    },
    search_files: async ({ sessionId, workspaceRoot, params, signal }) => {
      const { query, dir, maxResults } = params;
      if (!query) throw new Error('query パラメータが必要です');
      let url = `/api/agent/sessions/${sessionId}/search?query=${encodeURIComponent(query)}`;
      if (dir) {
        const fullDir = resolvePathRelativeToWorkspace(workspaceRoot, dir);
        url += `&dir=${encodeURIComponent(fullDir)}`;
      }
      if (maxResults !== undefined && maxResults !== null && maxResults !== '') {
        url += `&maxResults=${encodeURIComponent(maxResults)}`;
      }
      const data = await api(url, {
        signal,
      });
      const text = data.results?.length
        ? data.results.map((r) => `${r.file}:${r.line}: ${r.content}`).join('\n')
        : '検索結果なし';
      return { text, success: true };
    },
    validate_code: async ({ sessionId, params, signal }) => {
      const { code, language } = params;
      if (typeof code !== 'string') throw new Error('code パラメータが必要です');
      const data = await api(`/api/agent/sessions/${sessionId}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ code, language: language || 'javascript' }),
      });
      if (data.valid) {
        return { text: '構文チェック合格: エラーはありません。', success: true };
      }
      const loc = data.line ? ` (Line ${data.line}${data.column ? `, Col ${data.column}` : ''})` : '';
      return { text: `構文エラー検出${loc}: ${data.error}`, success: false };
    },
    run_command: async ({ sessionId, workspaceRoot, params, signal }) => {
      const { command } = params;
      if (!command) throw new Error('command パラメータが必要です');

      if (state.agent.resolver) {
        return {
          text: '別のコマンドが承認待ちです。先に承認/却下してください。',
          success: false,
          retryable: true,
        };
      }

      const runResRaw = await api(`/api/agent/sessions/${sessionId}/commands?stream=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, cwd: workspaceRoot }),
        signal,
        raw: true,
        manageStatus: false,
        // A streamed command can run up to COMMAND_TIMEOUT_MS (10 min max).
        // Without an explicit timeout the default 60 s request deadline would
        // abort the body mid-command.
        timeout: 600000,
      });

      // api(raw: true) does not reject on HTTP errors, so a 403/500 JSON
      // payload would otherwise be read as a command result and reported as
      // "Exit Code: undefined" instead of the actual server error.
      if (!runResRaw.ok) {
        throw new Error(await readHttpErrorMessage(runResRaw));
      }

      let runRes;
      const contentType = runResRaw.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        runRes = await runResRaw.json();
      } else {
        const stepId = addTimelineStepAndPrune(
          'action',
          `コマンド実行: ${command.split(' ')[0]}`,
          '自動承認により実行を開始します...',
          '',
        );
        runRes = await processCommandStream(runResRaw, stepId, t, signal);
      }

      if (!runRes) {
        if (signal?.aborted) {
          return { text: 'ABORTED', success: false, abort: true };
        }
        return { text: 'コマンドの実行結果を取得できませんでした。', success: false };
      }

      if (!runRes.requiresApproval) {
        invalidateFileListCache();
        return {
          text: `Exit Code: ${runRes.exitCode}\n\nSTDOUT:\n${runRes.stdout}\n\nSTDERR:\n${runRes.stderr}`,
          success: runRes.exitCode === 0,
        };
      }

      setAgentStatus(t('agent_status_awaiting') || '承認待ち...', 'awaiting_approval');
      const approvalResult = await new Promise((resolve) => {
        let settled = false;
        const onAbort = () => settle({ abort: true });
        const settle = (value) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener?.('abort', onAbort);
          resolve(value);
        };
        if (signal?.aborted) {
          settle({ abort: true });
          return;
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
        state.agent.resolver = settle;
        addAgentApprovalStep(
          command,
          workspaceRoot,
          runRes.approvalToken,
          async () => {
            state.agent.resolver = null;
            setAgentStatus(t('agent_status_executing') || '実行中...', 'executing');
            try {
              const resRaw = await api(`/api/agent/sessions/${sessionId}/approve?stream=true`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ approvalToken: runRes.approvalToken }),
                signal,
                raw: true,
                manageStatus: false,
                // Same 10-minute ceiling as the command stream itself.
                timeout: 600000,
              });
              if (!resRaw.ok) {
                throw new Error(await readHttpErrorMessage(resRaw));
              }

              let res;
              const resContentType = resRaw.headers.get('content-type') || '';
              if (resContentType.includes('application/json')) {
                res = await resRaw.json();
              } else {
                const stepId = addTimelineStepAndPrune(
                  'action',
                  `コマンド実行: ${command.split(' ')[0]}`,
                  '実行を開始します...',
                  '',
                );
                res = await processCommandStream(resRaw, stepId, t, signal);
              }
              settle({ approved: true, result: res });
            } catch (e) {
              settle({ approved: true, error: e });
            }
          },
          (reason) => settle({ approved: false, reason }),
        );
      });

      state.agent.resolver = null;
      cleanupPendingApprovals();
      if (approvalResult.abort || signal?.aborted) return { text: 'ABORTED', success: false, abort: true };
      if (!approvalResult.approved)
        return { text: t('cmd_reject_prefix', { reason: approvalResult.reason }), success: false };
      if (approvalResult.error) return { text: `エラー: ${approvalResult.error.message}`, success: false };

      const { result } = approvalResult;
      if (!result) {
        return { text: '承認されたコマンドの実行結果を取得できませんでした。', success: false };
      }
      invalidateFileListCache();
      return {
        text: `Exit Code: ${result.exitCode}\n\nSTDOUT:\n${result.stdout}\n\nSTDERR:\n${result.stderr}`,
        success: result.exitCode === 0,
      };
    },
  };

  let _activeRunId = 0;

  async function runAgentLoop(initialInstruction) {
    const runId = ++_activeRunId;
    if (state.agent.abortController) {
      state.agent.abortController.abort();
    }
    const loopAbortController = new AbortController();
    state.agent.abortController = loopAbortController;
    const loopSignal = loopAbortController.signal;
    let loopExitReason = null;

    const workspaceRoot = dom.explorerPath?.value || '';
    const createSession = async () => {
      const sessionData = await api('/api/agent/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: loopSignal,
        body: JSON.stringify({
          cwd: workspaceRoot,
          task: initialInstruction,
        }),
      });
      if (!state.agent.active || loopSignal.aborted) return null;
      state.agent.sessionId = sessionData.session.id;
      state.agent.sessionWorkspaceRoot = workspaceRoot;
      return sessionData.session.id;
    };

    try {
      setAgentStatus(t('agent_status_initializing', '初期化中...'), 'thinking');
      addTimelineStepAndPrune('user', '指示', initialInstruction);

      if (
        state.agent.sessionId &&
        state.agent.sessionWorkspaceRoot !== undefined &&
        state.agent.sessionWorkspaceRoot !== '' &&
        workspaceRoot !== '' &&
        state.agent.sessionWorkspaceRoot !== workspaceRoot
      ) {
        const previousId = state.agent.sessionId;
        state.agent.sessionId = null;
        state.agent.sessionWorkspaceRoot = undefined;
        state.agent.history = [];
        api(`/api/agent/sessions/${encodeURIComponent(previousId)}`, { method: 'DELETE' }).catch(() => {});
      }

      if (!state.agent.sessionId) {
        try {
          const createdId = await createSession();
          if (!createdId) return;
          addTimelineStepAndPrune(
            'thought',
            'セッション開始',
            `エージェントセッションが開始されました。\nワークスペース: ${workspaceRoot}`,
          );
        } catch (e) {
          if (e?.name === 'AbortError' || loopSignal.aborted) return;
          addTimelineStepAndPrune(
            'error',
            'セッション作成失敗',
            `セッションの初期化に失敗しました: ${e.message}`,
          );
          setAgentStatus(t('status_error', 'エラー'), 'error');
          return;
        }
      } else {
        addTimelineStepAndPrune('thought', 'セッション再開', '既存のセッションで追加指示を実行します。');
      }

      let sessionId = state.agent.sessionId;
      if (state.agent.history.length === 0) {
        // System prompt is now injected fresh on each loop iteration,
        // so we only store the user instruction in history.
        state.agent.history = [{ role: 'user', content: capAgentMessageContent(initialInstruction) }];
      } else {
        state.agent.history.push({
          role: 'user',
          content: capAgentMessageContent(`【ユーザーからの追加指示】\n${initialInstruction}`),
        });
        await trimHistory(state.agent.history, undefined, loopSignal);
      }

      let loopCount = 0;
      let maxLoops = 20;
      let consecutiveParseErrors = 0;
      let maxParseFailures = 3;
      try {
        const agentConfig = await api('/api/agent/config', { signal: loopSignal });
        if (agentConfig.maxLoops) maxLoops = agentConfig.maxLoops;
        if (agentConfig.maxParseFailures) maxParseFailures = agentConfig.maxParseFailures;
        if (agentConfig.maxContextTokens) agentMaxContextTokens = agentConfig.maxContextTokens;
        if (agentConfig.maxContextTokensCreditSaving) {
          agentMaxContextTokensCreditSaving = agentConfig.maxContextTokensCreditSaving;
        }
      } catch (cfgErr) {
        if (cfgErr?.name === 'AbortError' || loopSignal.aborted) return;
        // Use default
      }

      // Retrieve workspace project metadata once per loop session
      let projectInfoText = '';
      const formatProjectInfo = (projRes) => {
        if (!projRes?.project?.hasPackageJson) return '';
        const p = projRes.project;
        return `Project: ${p.projectName || 'unnamed'} (${p.projectType}) | Test Command: ${p.testCommand || 'none'} | Configs: ${p.configFiles?.join(', ') || 'none'}`;
      };
      try {
        const projRes = await api(`/api/agent/sessions/${sessionId}/project-info`, { signal: loopSignal });
        projectInfoText = formatProjectInfo(projRes);
      } catch (projErr) {
        if (projErr?.name === 'AbortError' || loopSignal.aborted) return;
        if (Number(projErr?.status) === 404 && state.agent.active && !loopSignal.aborted) {
          try {
            const recoveredId = await createSession();
            if (!recoveredId) return;
            sessionId = recoveredId;
            const projRes = await api(`/api/agent/sessions/${sessionId}/project-info`, {
              signal: loopSignal,
            });
            projectInfoText = formatProjectInfo(projRes);
          } catch (recoverErr) {
            if (recoverErr?.name === 'AbortError' || loopSignal.aborted) return;
            addTimelineStepAndPrune(
              'error',
              'セッション作成失敗',
              `セッションの初期化に失敗しました: ${recoverErr.message}`,
            );
            setAgentStatus(t('status_error', 'エラー'), 'error');
            return;
          }
        }
        // Other errors: project info is optional enhancement
      }

      while (state.agent.active && !loopSignal.aborted && loopCount < maxLoops) {
        loopCount++;
        if (Array.isArray(state.agent.pendingFeedback) && state.agent.pendingFeedback.length > 0) {
          const queued = state.agent.pendingFeedback.splice(0);
          for (const fb of queued) {
            state.agent.history.push({
              role: 'user',
              content: capAgentMessageContent(`【ユーザーの追加フィードバック】\n${fb}`),
            });
          }
          await trimHistory(state.agent.history, undefined, loopSignal);
        }
        setAgentStatus(t('agent_status_thinking', '思考中...'), 'thinking');

        // Re-inject a fresh system prompt on every iteration so the model
        // always sees the current workspace state and active file, even
        // after the conversation history has been trimmed.
        let workspaceFilesText;
        try {
          workspaceFilesText = await fetchWorkspaceFiles(api, workspaceRoot, loopSignal);
        } catch (filesErr) {
          if (filesErr?.name === 'AbortError' || loopSignal.aborted) {
            loopExitReason = 'aborted';
            break;
          }
          workspaceFilesText = `Workspace path: ${workspaceRoot}\n(Failed to fetch file list)`;
        }
        if (!state.agent.active || loopSignal.aborted) {
          loopExitReason = 'aborted';
          break;
        }

        const useWebSearch = Boolean(dom.codeWebSearch?.checked && !dom.codeWebSearch?.disabled);
        const numOfSiteVal = readIntInRange(dom.codeNumOfSite, 1, 10);
        const maxWordVal = readIntInRange(dom.codeMaxWord, 100, 10000);

        const freshSysPrompt = buildSystemPrompt({
          workspaceRoot,
          workspaceFilesText,
          activeFilePath: state.editor?.activeFilePath,
          projectInfoText,
        });

        // Prepend fresh system prompt before the conversation history and enforce
        // total serialized prompt limits (system prompts + history + XML wrappers).
        const messagesForApi = fitAgentMessagesToBudget(
          [
            { role: 'system', content: buildAgentPromptInstructions(useWebSearch) },
            { role: 'system', content: freshSysPrompt },
          ],
          state.agent.history,
          {
            omissionTextFn: (count) =>
              t('context_omitted', { count }) || `【過去の経緯省略 (${count}件のステップを圧縮)】`,
          },
        );

        let chatRes;
        let networkRetryCount = 0;
        const maxNetworkRetries = 3;
        while (networkRetryCount < maxNetworkRetries) {
          try {
            chatRes = await api('/api/agent/chat', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: loopSignal,
              body: JSON.stringify({
                provider: getActiveProvider(),
                messages: messagesForApi,
                model:
                  dom.codeModel?.value ||
                  (getActiveProvider() === '1forall' ? 'openai/gpt-4o' : 'qwen3-coder-plus'),
                webSearch: useWebSearch,
                ...(useWebSearch && numOfSiteVal !== undefined ? { numOfSite: numOfSiteVal } : {}),
                ...(useWebSearch && maxWordVal !== undefined ? { maxWord: maxWordVal } : {}),
              }),
              timeout: 600000,
            });
            break;
          } catch (e) {
            if (e?.name === 'AbortError' || loopSignal.aborted || !state.agent.active) {
              chatRes = null;
              break;
            }
            const status = Number(e?.status);
            if (
              Number.isFinite(status) &&
              status >= 400 &&
              status < 500 &&
              status !== 408 &&
              status !== 429
            ) {
              addTimelineStepAndPrune('error', 'AI通信失敗', `AIとの通信に失敗しました: ${e.message}`);
              setAgentStatus(t('status_error', 'エラー'), 'error');
              chatRes = null;
              break;
            }
            networkRetryCount++;
            if (networkRetryCount < maxNetworkRetries) {
              addTimelineStepAndPrune(
                'warn',
                `AI通信リトライ (${networkRetryCount}/${Math.max(1, maxNetworkRetries - 1)})`,
                `AIとの通信に失敗しました (${e.message})。3秒後に自動再試行します...`,
              );
              try {
                await abortableDelay(3000, loopSignal);
              } catch {
                chatRes = null;
                break;
              }
            } else {
              addTimelineStepAndPrune('error', 'AI通信失敗', `AIとの通信に失敗しました: ${e.message}`);
              setAgentStatus(t('status_error', 'エラー'), 'error');
              loopExitReason = 'error';
              break;
            }
          }
        }

        if (!chatRes || !state.agent.active || loopSignal.aborted) {
          if (loopSignal.aborted || !state.agent.active) {
            loopExitReason = 'aborted';
          } else {
            loopExitReason = loopExitReason || 'error';
          }
          break;
        }

        const aiText = chatRes.text || '';
        if (!aiText) {
          addTimelineStepAndPrune('error', t('status_error'), 'AIからの応答が空でした。');
          setAgentStatus(t('status_error'), 'error');
          loopExitReason = 'error';
          break;
        }

        const parsed = parseXMLTags(aiText);

        if (parsed.thought) {
          addTimelineStepAndPrune('thought', '思考プロセス', parsed.thought);
        }

        if (parsed.finish) {
          state.agent.history.push({
            role: 'assistant',
            content: capAgentMessageContent(stripSearchArtifacts(aiText)),
          });
          addTimelineStepAndPrune(
            'result',
            'タスク完了',
            `エージェントがタスクの完了を報告しました。\n\n要約:\n${parsed.finish}`,
          );
          setAgentStatus(t('status_done'), 'completed');
          loopExitReason = 'finished';
          break;
        }

        if (parsed.toolCall) {
          consecutiveParseErrors = 0;
          const toolName = parsed.toolCall.name;
          const params = parsed.toolCall.params;

          // A write_file call carries the whole file body as a parameter. The
          // action card runs markdown + DOMPurify over the body, and up to 100
          // cards are retained, so an unbounded parameter dump stalls the UI.
          const MAX_ACTION_PARAM_CHARS = 4000;
          const rawParamListStr = Object.entries(params)
            .map(([k, v]) => `• ${k}: ${v}`)
            .join('\n');
          const paramListStr =
            rawParamListStr.length > MAX_ACTION_PARAM_CHARS
              ? `${rawParamListStr.slice(0, MAX_ACTION_PARAM_CHARS)}\n… (${t('output_truncated')})`
              : rawParamListStr;
          addTimelineStepAndPrune('action', `ツール呼び出し: ${toolName}`, paramListStr);
          setAgentStatus(t('agent_status_executing') || '実行中...', 'executing');

          let toolResultText;
          let toolSuccess;

          try {
            const handler = Object.hasOwn(agentToolHandlers, toolName) ? agentToolHandlers[toolName] : null;
            if (!handler) throw new Error(`未知のツール: ${toolName}`);

            const result = await handler({
              sessionId,
              workspaceRoot,
              params,
              signal: loopSignal,
            });

            if (result.abort) {
              loopExitReason = 'aborted';
              break;
            }

            if (result.retryable) {
              state.agent.history.push({ role: 'assistant', content: capAgentMessageContent(aiText) });
              state.agent.history.push({
                role: 'user',
                content: capAgentMessageContent(`<tool_response>\n${result.text}\n</tool_response>`),
              });
              await trimHistory(state.agent.history, undefined, loopSignal);
              loopCount = Math.max(0, loopCount - 1);
              try {
                await abortableDelay(1500, loopSignal);
              } catch {
                loopExitReason = 'aborted';
                break;
              }
              continue;
            }

            toolResultText = result.text;
            toolSuccess = result.success;
          } catch (err) {
            if (err?.name === 'AbortError' || loopSignal.aborted || !state.agent.active) {
              loopExitReason = 'aborted';
              break;
            }
            toolResultText = `エラー: ${err.message}`;
            toolSuccess = false;
          }

          if (loopSignal.aborted || !state.agent.active) {
            loopExitReason = 'aborted';
            break;
          }

          addTimelineStepAndPrune(
            toolSuccess ? 'result' : 'error',
            `ツール結果: ${toolName}`,
            toolSuccess ? 'ツールの実行が完了しました。' : 'エラーまたはキャンセルが発生しました。',
            toolResultText,
          );

          const feedbackMsg = capAgentMessageContent(`<tool_response>\n${toolResultText}\n</tool_response>`);

          state.agent.history.push({
            role: 'assistant',
            content: capAgentMessageContent(stripSearchArtifacts(aiText)),
          });
          state.agent.history.push({ role: 'user', content: feedbackMsg });
          await trimHistory(state.agent.history, undefined, loopSignal);
        } else {
          consecutiveParseErrors++;
          console.warn(
            `[Code Generator Agent] Format parse failed on AI response (attempt ${consecutiveParseErrors}/${maxParseFailures}). Raw response:\n`,
            aiText,
          );
          const cleanedAiText = stripSearchArtifacts(aiText);
          const repairPrompt = buildXmlRepairPrompt({
            aiText: cleanedAiText,
            errorReason:
              'Output did not match XML tags (<thought>/<thinking>, <call_tool>, <finish>) or valid JSON tool call format.',
          });
          const shouldRetryRepair = consecutiveParseErrors <= Math.floor(maxParseFailures / 2);
          if (consecutiveParseErrors >= maxParseFailures) {
            addTimelineStepAndPrune(
              'error',
              'パースエラー',
              `AIがフォーマットに従わない状態が ${maxParseFailures} 回連続したため、安全のためにエージェントを強制停止します。`,
              cleanedAiText,
            );
            setAgentStatus(t('status_error'), 'error');
            loopExitReason = 'error';
            break;
          }

          const errMsg =
            'Error: Failed to parse response. Please output valid XML (<thought> or <thinking>, <call_tool>, or <finish>) or a valid JSON object {"thought": "...", "tool": "...", "params": {...}}. Do not perform web searches or crawl URLs.';
          addTimelineStepAndPrune(
            'error',
            'パース失敗',
            'AIの出力フォーマットを解析できませんでした。自動修正指示を送信します。',
            cleanedAiText,
          );

          state.agent.history.push({ role: 'assistant', content: capAgentMessageContent(cleanedAiText) });
          state.agent.history.push({
            role: 'user',
            content: capAgentMessageContent(shouldRetryRepair ? repairPrompt : errMsg),
          });
          await trimHistory(state.agent.history, undefined, loopSignal);

          if (shouldRetryRepair) {
            try {
              await abortableDelay(500, loopSignal);
            } catch {
              loopExitReason = 'aborted';
              break;
            }
            loopCount = Math.max(0, loopCount - 1);
            continue;
          }
        }

        try {
          await abortableDelay(800, loopSignal);
        } catch {
          loopExitReason = 'aborted';
          break;
        }
      }

      if (loopExitReason === null && loopCount >= maxLoops && state.agent.active && !loopSignal.aborted) {
        addTimelineStepAndPrune(
          'error',
          t('agent_status_limit_reached') || '制限到達',
          t('agent_status_limit_desc', { max: maxLoops }) ||
            `実行ステップ数が上限 (${maxLoops}) に達したため、安全のために停止しました。`,
        );
        setAgentStatus(t('status_error'), 'error');
      }
    } catch (err) {
      if ((err?.name === 'AbortError' || loopSignal.aborted) && (loopSignal.aborted || !state.agent.active)) {
        return;
      }
      throw err;
    } finally {
      if (runId === _activeRunId) {
        if (state.agent.abortController === loopAbortController) {
          state.agent.abortController = null;
        }
        state.agent.active = false;
        dom.startAgentBtn.classList.remove('is-hidden');
        dom.sendAgentFeedbackBtn.classList.remove('is-shown');
        dom.stopAgentBtn.classList.remove('is-shown');
        dom.resetAgentBtn.classList.remove('is-hidden');
        dom.agentInstruction.placeholder = t('agent_instruction_placeholder');
        if (
          loopExitReason !== 'aborted' &&
          !loopSignal.aborted &&
          !dom.agentStatus.classList.contains('completed') &&
          !dom.agentStatus.classList.contains('error')
        ) {
          setAgentStatus(t('agent_status_idle'), 'idle');
        }
      }
    }
  }

  return {
    runAgentLoop,
    invalidateActiveRun: () => {
      _activeRunId++;
    },
    cleanupPendingApprovals,
    pruneAgentTimeline,
  };
}
