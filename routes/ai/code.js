import express from 'express';
import { spawn } from 'child_process';
import { z } from 'zod';
import { collectProcessOutput, trackActiveProcess } from '../../services/command-runner.js';
import { HttpError } from '../../utils/errors.js';
import { extractText } from '../../utils/api-client.js';
import { parseWebSearchParams } from '../../utils/web-search.js';
import { assertCapability, getProvider, resolveProviderId } from '../../providers/index.js';
import fsPkg from 'fs/promises';
import pathPkg from 'path';
import cryptoPkg from 'crypto';
import {
  validatePath,
  assertNotProtectedPath,
  assertNotWriteProtectedPath,
  PROJECT_ROOT,
} from '../../utils/fs-guard.js';
import { getSafeEnv } from '../../utils/env-guard.js';
import { serverConfig } from '../../config/server.js';
import { resolveCodeRunTmpDir } from '../../config/paths.js';
import {
  bindRequestAbortSignal,
  booleanFlagInput,
  handleAbortedOrNext,
  optionalNumberInput,
  optionalTrimmedString,
} from './utils.js';

const router = express.Router();

const codeGenerateSchema = z.object({
  provider: z.enum(['1min', '1forall']).optional(),
  useOpenAiCompat: z.boolean().optional(),
  instruction: z.preprocess(
    (val) => (val === undefined || val === null ? '' : val),
    z
      .string()
      .refine((val) => val.trim().length > 0, { message: 'instruction is required' })
      .refine((val) => val.length <= 50000, { message: 'instruction exceeds 50000 characters' }),
  ),
  fileName: z.string().max(512).default('untitled'),
  language: z.string().max(50).default('plaintext'),
  code: z.preprocess(
    (val) => (val === undefined || val === null ? '' : val),
    z.string().refine((val) => val.length <= 100000, { message: 'code exceeds 100000 characters' }),
  ),
  model: optionalTrimmedString(200),
  webSearch: booleanFlagInput(false),
  numOfSite: optionalNumberInput(z.number().int().optional()),
  maxWord: optionalNumberInput(z.number().int().optional()),
});

function lineColumnSchema() {
  return optionalNumberInput(
    z
      .number({ message: 'line and column must be finite numbers' })
      .int({ message: 'line and column must be integers' })
      .min(1, { message: 'line and column must be >= 1' })
      .max(1000000, { message: 'line and column must be <= 1000000' }),
  );
}

const codeAutocompleteSchema = z.object({
  provider: z.enum(['1min', '1forall']).optional(),
  useOpenAiCompat: z.boolean().optional(),
  code: z
    .string({ message: 'code, line, and column are required' })
    .min(1, { message: 'code, line, and column are required' })
    .refine((val) => val.length <= 100000, { message: 'code exceeds 100000 characters' }),
  line: lineColumnSchema(),
  column: lineColumnSchema(),
  fileName: z.string().max(512).optional(),
  language: z.string().max(50).optional(),
  model: optionalTrimmedString(200),
  webSearch: booleanFlagInput(false),
  numOfSite: optionalNumberInput(z.number().int().optional()),
  maxWord: optionalNumberInput(z.number().int().optional()),
});

const codeInlineChatSchema = z.object({
  provider: z.enum(['1min', '1forall']).optional(),
  useOpenAiCompat: z.boolean().optional(),
  prompt: z
    .string({ message: 'prompt, code, line, and column are required' })
    .min(1, { message: 'prompt, code, line, and column are required' })
    .refine((val) => val.trim().length > 0, { message: 'prompt, code, line, and column are required' })
    .refine((val) => val.length <= 50000, { message: 'prompt exceeds 50000 characters' }),
  code: z
    .string({ message: 'prompt, code, line, and column are required' })
    .refine((val) => val.length <= 100000, { message: 'code exceeds 100000 characters' }),
  line: lineColumnSchema(),
  column: lineColumnSchema(),
  fileName: z.string().max(512).optional(),
  language: z.string().max(50).optional(),
  model: optionalTrimmedString(200),
  webSearch: booleanFlagInput(false),
  numOfSite: optionalNumberInput(z.number().int().optional()),
  maxWord: optionalNumberInput(z.number().int().optional()),
});

function buildCodeContext(code, line, column, contextLines = 100) {
  const lines = code.split(/\r?\n/);
  const lineIndex = line - 1;
  const colIndex = column - 1;

  const linesBefore = lines.slice(0, lineIndex);
  const currentLine = lines[lineIndex] || '';
  const beforeCurrent = currentLine.substring(0, colIndex);
  const afterCurrent = currentLine.substring(colIndex);
  const linesAfter = lines.slice(lineIndex + 1);

  const beforeCode = [...linesBefore.slice(-contextLines), beforeCurrent].join('\n');
  const afterCode = [afterCurrent, ...linesAfter.slice(0, contextLines)].join('\n');

  return { beforeCode, afterCode };
}

function sanitizeForPrompt(value, maxLen = 256) {
  if (typeof value !== 'string') return '';
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
      .replace(/`{3}/g, "'''")
      .slice(0, maxLen)
      .trim()
  );
}

function stripCodeFences(text) {
  if (!text.includes('```')) return text;
  const match = text.match(/```[^\r\n`]*\r?\n([\s\S]*?)```/);
  if (match) return match[1];
  return text.replace(/^\s*```[^\r\n`]*\r?\n?/, '').replace(/\r?\n?```\s*$/, '');
}

router.post('/generate', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const result = codeGenerateSchema.safeParse(req.body);
    if (!result.success) {
      const errorMsg = result.error.issues[0]?.message || 'Validation error';
      return next(new HttpError(400, errorMsg, 'INVALID_REQUEST'));
    }
    const data = result.data;
    const providerId = resolveProviderId(data.provider);
    const { parsedWebSearch, parsedNumOfSite, parsedMaxWord } = parseWebSearchParams({
      webSearch: data.webSearch,
      numOfSite: data.numOfSite,
      maxWord: data.maxWord,
    });
    if (parsedWebSearch) {
      assertCapability(providerId, 'webSearch', 'Web search');
    }

    const prompt = `You are an expert software engineer. Execute the user instruction on the following code.

Output rules:
- Return a complete code block if modified code is needed
- Briefly explain the reason for the changes
- Mention any important caveats or considerations if applicable

File name: ${sanitizeForPrompt(data.fileName)}
Language: ${sanitizeForPrompt(data.language)}

User instruction:
${data.instruction}

Current code:
\`\`\`${sanitizeForPrompt(data.language)}
${data.code}
\`\`\``;

    const provider = getProvider(providerId);
    const normalizedDataRes = await provider.codeComplete({
      prompt,
      model: data.model,
      webSearch: parsedWebSearch,
      parsedNumOfSite,
      parsedMaxWord,
      useOpenAiCompat: data.useOpenAiCompat,
      task: 'generate',
      context: 'Code Generator generate',
      signal: controller.signal,
      timeout: serverConfig.agentChatTimeoutMs,
    });
    res.json(normalizedDataRes);
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

router.post('/autocomplete', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const result = codeAutocompleteSchema.safeParse(req.body);
    if (!result.success) {
      const errorMsg = result.error.issues[0]?.message || 'Validation error';
      return next(new HttpError(400, errorMsg, 'INVALID_REQUEST'));
    }
    const data = result.data;
    const providerId = resolveProviderId(data.provider);
    const { parsedWebSearch, parsedNumOfSite, parsedMaxWord } = parseWebSearchParams({
      webSearch: data.webSearch,
      numOfSite: data.numOfSite,
      maxWord: data.maxWord,
    });
    if (parsedWebSearch) {
      assertCapability(providerId, 'webSearch', 'Web search');
    }

    const { beforeCode, afterCode } = buildCodeContext(data.code, data.line, data.column, 100);

    const prompt = `You are an AI coding assistant. The user is currently typing code in the editor. Suggest the code (a few lines up to approximately 20 lines) that should immediately follow the cursor position.
Output ONLY the suggested code. Do NOT include any explanations, markdown code block fences (\`\`\`), commentary, or greetings under any circumstances.
Ensure the suggested code connects seamlessly directly after the code before the cursor (do not duplicate code that has already been written).

Context:
File name: ${sanitizeForPrompt(data.fileName || 'untitled')}
Language: ${sanitizeForPrompt(data.language || 'plaintext')}

Code before cursor:
${beforeCode}

Code after cursor:
${afterCode}

Suggested code:`;

    const provider = getProvider(providerId);
    const normalizedDataRes = await provider.codeComplete({
      prompt,
      model: data.model,
      webSearch: parsedWebSearch,
      parsedNumOfSite,
      parsedMaxWord,
      useOpenAiCompat: data.useOpenAiCompat,
      task: 'autocomplete',
      context: 'Code Generator autocomplete',
      maxTokens: serverConfig.oneForAllMaxTokensAutocomplete,
      signal: controller.signal,
    });

    let suggestion = extractText(normalizedDataRes) ?? '';
    suggestion = stripCodeFences(suggestion);

    res.json({ suggestion });
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

router.post('/inline-chat', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const result = codeInlineChatSchema.safeParse(req.body);
    if (!result.success) {
      const errorMsg = result.error.issues[0]?.message || 'Validation error';
      return next(new HttpError(400, errorMsg, 'INVALID_REQUEST'));
    }
    const data = result.data;
    const providerId = resolveProviderId(data.provider);
    const { parsedWebSearch, parsedNumOfSite, parsedMaxWord } = parseWebSearchParams({
      webSearch: data.webSearch,
      numOfSite: data.numOfSite,
      maxWord: data.maxWord,
    });
    if (parsedWebSearch) {
      assertCapability(providerId, 'webSearch', 'Web search');
    }

    const { beforeCode, afterCode } = buildCodeContext(data.code, data.line, data.column, 150);

    const prompt = `You are an expert software engineer. Execute the user instruction at the editor cursor position and output the code to be inserted or modified.
Output ONLY the proposed code. Do NOT include any explanations or markdown code block fences (\`\`\`).

Context:
File name: ${sanitizeForPrompt(data.fileName || 'untitled')}
Language: ${sanitizeForPrompt(data.language || 'plaintext')}
User instruction: ${data.prompt}

Code before cursor:
${beforeCode}

Code after cursor:
${afterCode}

Inserted/Modified code:`;

    const provider = getProvider(providerId);
    const normalizedDataRes = await provider.codeComplete({
      prompt,
      model: data.model,
      webSearch: parsedWebSearch,
      parsedNumOfSite,
      parsedMaxWord,
      useOpenAiCompat: data.useOpenAiCompat,
      task: 'inline',
      context: 'Code Generator inline-chat',
      maxTokens: serverConfig.oneForAllMaxTokensInline,
      signal: controller.signal,
    });

    let codeResult = extractText(normalizedDataRes) ?? '';
    codeResult = stripCodeFences(codeResult);

    res.json({ code: codeResult });
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

const codeRunSchema = z.object({
  filePath: z
    .string()
    .max(4096)
    .refine((val) => /^[^"\n\r;|`<>&]*$/.test(val), {
      message: 'filePath contains invalid shell characters',
    })
    .optional(),
  code: z.string().max(500000, 'code exceeds 500000 characters').optional(),
  language: z.string().max(50).optional(),
  // SEC-5: `extension` is used to build the temp file name handed to node/python.
  // Restrict it to short alphanumeric strings so it can never inject path
  // separators or traversal sequences (`../`) into the resolved tmp path.
  extension: z
    .string()
    .regex(/^[a-zA-Z0-9]+$/, { message: 'extension must be alphanumeric only' })
    .max(10, { message: 'extension must be 10 characters or fewer' })
    .optional(),
});

router.post('/run', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  let targetPath;
  let temporaryTargetPath;
  let filePath;
  let resolvedFilePath;
  let code;
  let language;
  let extension;
  try {
    if (!serverConfig.enableCodeRun) {
      return next(
        new HttpError(
          403,
          'Code execution is disabled. Set ENABLE_CODE_RUN=true in .env to enable.',
          'FORBIDDEN',
        ),
      );
    }

    const result = codeRunSchema.safeParse(req.body);
    if (!result.success) {
      return next(
        new HttpError(400, result.error.issues[0]?.message || 'Validation error', 'INVALID_REQUEST'),
      );
    }

    ({ filePath, code, language, extension } = result.data);
    language = typeof language === 'string' ? language.trim().toLowerCase() : undefined;
    if (filePath) {
      resolvedFilePath = validatePath(filePath);
      assertNotProtectedPath(resolvedFilePath);
      if (code === undefined) {
        try {
          const targetStat = await fsPkg.stat(resolvedFilePath);
          if (!targetStat.isFile()) {
            return next(new HttpError(400, 'Target path is not a regular file.', 'INVALID_REQUEST'));
          }
        } catch (statErr) {
          if (statErr?.code === 'ENOENT') {
            return next(new HttpError(404, 'Target file does not exist.', 'NOT_FOUND'));
          }
          throw statErr;
        }
        assertNotWriteProtectedPath(resolvedFilePath);
      }
    }
    const ext = (
      extension || (resolvedFilePath ? pathPkg.extname(resolvedFilePath).replace('.', '') : '')
    ).toLowerCase();

    const isPythonExt = ext === 'py';
    const isJavascriptExt = ext === 'js' || ext === 'mjs' || ext === 'cjs';
    if (ext && language === 'python' && !isPythonExt) {
      return next(
        new HttpError(
          400,
          `Extension ".${ext.slice(0, 16)}" does not match language "python".`,
          'INVALID_REQUEST',
        ),
      );
    }
    if (ext && language === 'javascript' && !isJavascriptExt) {
      return next(
        new HttpError(
          400,
          `Extension ".${ext.slice(0, 16)}" does not match language "javascript".`,
          'INVALID_REQUEST',
        ),
      );
    }
    const isPython = isPythonExt || language === 'python';
    const isJavascript = isJavascriptExt || language === 'javascript';
    let runner = null;
    if (isPython) {
      runner = process.platform === 'win32' ? 'python' : 'python3';
    } else if (isJavascript) {
      // Note: `typescript` is intentionally not mapped to node — plain Node
      // cannot execute .ts sources directly on supported LTS runtimes, and
      // running them would surface a confusing SyntaxError instead of a
      // clear "unsupported language" response.
      runner = process.execPath;
    }

    if (!runner) {
      const displayLang = String(language || ext || 'unknown').slice(0, 32);
      return next(
        new HttpError(
          400,
          `Unsupported language for execution: ${displayLang}. Supported: node (js), python (py).`,
          'UNSUPPORTED_LANGUAGE',
        ),
      );
    }

    // Always execute the validated absolute path. Passing the original
    // relative path to spawn made execution depend on the server's current
    // directory instead of the path that was actually authorized.
    targetPath = resolvedFilePath;

    if (code !== undefined) {
      // SEC-5: Defense-in-depth. The schema already restricts `extension` to
      // alphanumeric, but sanitize again and assert the resolved tmp path stays
      // inside tmpDir before writing anything to disk.
      const defaultExt = isPython ? 'py' : 'js';
      const safeExt =
        String(ext || defaultExt)
          .replace(/[^a-zA-Z0-9]/g, '')
          .slice(0, 10) || defaultExt;
      const writeSnippet = async (dir) => {
        const tmpDir = pathPkg.resolve(dir);
        await fsPkg.mkdir(tmpDir, { recursive: true, mode: 0o700 });
        const candidate = pathPkg.join(
          tmpDir,
          `code_run_${cryptoPkg.randomBytes(6).toString('hex')}.${safeExt}`,
        );
        if (!pathPkg.resolve(candidate).startsWith(tmpDir + pathPkg.sep)) {
          throw new HttpError(400, 'Invalid extension', 'INVALID_EXTENSION');
        }
        await fsPkg.writeFile(candidate, code, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
        return candidate;
      };
      let tmpFile;
      try {
        tmpFile = await writeSnippet(resolveCodeRunTmpDir());
      } catch (err) {
        // The cached code-run dir may have become unwritable since startup
        // (resolveCodeRunTmpDir only checks existence on the cached path).
        // Re-probe once and fall back to a fresh OS temp directory.
        if (!['EACCES', 'EPERM', 'EROFS'].includes(err?.code)) throw err;
        tmpFile = await writeSnippet(resolveCodeRunTmpDir({ forceReprobe: true }));
      }
      targetPath = tmpFile;
      temporaryTargetPath = tmpFile;
    }

    if (!targetPath) {
      return next(new HttpError(400, 'No file path or code provided.', 'INVALID_REQUEST'));
    }

    let cwd = PROJECT_ROOT;
    if (resolvedFilePath) {
      let targetIsDir = false;
      if (code !== undefined) {
        try {
          targetIsDir = (await fsPkg.stat(resolvedFilePath)).isDirectory();
        } catch (statErr) {
          if (statErr?.code !== 'ENOENT') throw statErr;
        }
      }
      cwd = validatePath(targetIsDir ? resolvedFilePath : pathPkg.dirname(resolvedFilePath));
      assertNotProtectedPath(cwd);
    }
    try {
      const cwdStat = await fsPkg.stat(cwd);
      if (!cwdStat.isDirectory()) {
        return next(new HttpError(400, 'Working directory is not a directory.', 'INVALID_REQUEST'));
      }
    } catch (cwdErr) {
      if (cwdErr?.code === 'ENOENT') {
        return next(new HttpError(404, 'Working directory does not exist.', 'NOT_FOUND'));
      }
      throw cwdErr;
    }

    const safeEnv = getSafeEnv();

    const maxOutputSize =
      Number.isFinite(serverConfig.maxCommandOutputSize) && serverConfig.maxCommandOutputSize > 0
        ? Math.floor(serverConfig.maxCommandOutputSize)
        : 10 * 1024 * 1024;

    const child = spawn(runner, [targetPath], {
      cwd,
      env: safeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const cleanupProcess = trackActiveProcess(child);
    let output;
    try {
      output = await collectProcessOutput(child, {
        timeoutMs: serverConfig.commandTimeoutMs || 30000,
        maxOutputSize,
        rawError: true,
        signal: controller.signal,
      });
    } finally {
      cleanupProcess();
    }

    if (controller.signal.aborted || res.writableEnded || res.destroyed) return;

    res.json({
      ok: true,
      stdout: output.stdout || '',
      stderr: output.stderr || '',
      output: output.stdout || '',
      exitCode: output.exitCode ?? 1,
      timedOut: Boolean(output.timedOut),
      stdoutTruncated: output.stdoutTruncated,
      stderrTruncated: output.stderrTruncated,
    });
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
    if (temporaryTargetPath) {
      fsPkg.unlink(temporaryTargetPath).catch(() => {});
    }
  }
});

export default router;
