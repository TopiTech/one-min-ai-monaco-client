import express from 'express';
import { z } from 'zod';
import {
  callOneMin,
  isFailedResponse,
  extractFailureMessage,
  parseResponsePayload,
} from '../../utils/api-client.js';
import { HttpError, sendJsonError, shouldExposeErrorText } from '../../utils/errors.js';
import logger from '../../utils/logger.js';
import { serverConfig } from '../../config/server.js';
import { redactSecrets, sanitizeLogText } from '../../utils/sanitize.js';
import { assertCapability, getProvider, resolveProviderId } from '../../providers/index.js';
import {
  consumeOpenAiSseStream,
  DEFAULT_MAX_SSE_BYTES,
  readBoundedJsonResponse,
  readBoundedResponseText,
  readSseBlocks,
} from '../../utils/sse.js';
import {
  bindRequestAbortSignal,
  booleanFlagInput,
  getDefaultModel,
  handleAbortedOrNext,
  optionalNumberInput,
  optionalTrimmedString,
} from './utils.js';

const router = express.Router();

const rawAttachmentsSchema = z
  .preprocess(
    (val) => {
      if (val == null) return undefined;
      return val;
    },
    z
      .any()
      .superRefine((val, ctx) => {
        if (val === undefined) return;
        if (typeof val !== 'object' || Array.isArray(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'attachments must be an object',
          });
          return;
        }
        const looksLikeAssetRef = (s) =>
          typeof s === 'string' &&
          s.length <= 1024 &&
          (/^https?:\/\//i.test(s) || /^[A-Za-z0-9._/-]+$/.test(s));

        const validateList = (list, name) => {
          if (list !== undefined) {
            if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !looksLikeAssetRef(x))) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `attachments.${name} must be an array of URLs or 1min.ai asset keys`,
              });
            } else if (list.length > 16) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `attachments.${name} exceeds 16 entries`,
              });
            }
          }
        };

        validateList(val.images, 'images');
        validateList(val.files, 'files');
      })
      .transform((val) => {
        if (val === undefined || typeof val !== 'object' || Array.isArray(val)) return undefined;
        const out = {};
        const cleanList = (list) => {
          if (list === undefined || !Array.isArray(list)) return undefined;
          const cleaned = list.map((x) => (typeof x === 'string' ? x.slice(0, 1024) : '')).filter(Boolean);
          return cleaned.length ? cleaned : undefined;
        };
        const images = cleanList(val.images);
        const files = cleanList(val.files);
        if (images) out.images = images;
        if (files) out.files = files;
        return Object.keys(out).length ? out : undefined;
      }),
  )
  .optional();

const chatMessageSchema = z.object({
  role: z.string().max(50).default('user'),
  content: z.string().max(50000).default(''),
});

const MAX_CHAT_MESSAGES_CHARS = 200_000;

const chatRequestSchema = z
  .object({
    provider: z.enum(['1min', '1forall']).optional(),
    prompt: z.preprocess(
      (val) => (val === undefined || val === null ? '' : val),
      z.string().refine((val) => val.length <= 50000, {
        message: 'prompt exceeds maximum length of 50000 characters',
      }),
    ),
    messages: z.array(chatMessageSchema).max(200).optional(),
    model: optionalTrimmedString(200),
    maxTokens: optionalNumberInput(z.number().int().min(1).max(32768).optional()),
    conversationId: optionalTrimmedString(200),
    attachments: rawAttachmentsSchema,
    webSearch: booleanFlagInput(false),
    numOfSite: optionalNumberInput(
      z
        .number()
        .int()
        .min(1, { message: 'numOfSite must be a number between 1 and 10' })
        .max(10, { message: 'numOfSite must be a number between 1 and 10' })
        .optional(),
    ),
    maxWord: optionalNumberInput(
      z
        .number()
        .int()
        .min(100, { message: 'maxWord must be a number between 100 and 10000' })
        .max(10000, { message: 'maxWord must be a number between 100 and 10000' })
        .optional(),
    ),
    history: booleanFlagInput(true),
    withMemories: booleanFlagInput(false),
    brandVoiceId: optionalTrimmedString(200),
    isMixed: booleanFlagInput(false),
  })
  .superRefine((data, ctx) => {
    const hasPrompt = data.prompt.trim().length > 0;
    const hasMessages =
      Array.isArray(data.messages) && data.messages.some((m) => String(m.content || '').trim().length > 0);
    const hasAttachments = Boolean(
      data.attachments && (data.attachments.images?.length || data.attachments.files?.length),
    );
    if (!hasPrompt && !hasMessages && !hasAttachments) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'prompt is required',
      });
    }
    if (Array.isArray(data.messages)) {
      const totalChars = data.messages.reduce((sum, m) => sum + String(m.content || '').length, 0);
      if (totalChars > MAX_CHAT_MESSAGES_CHARS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `messages exceed maximum aggregate length of ${MAX_CHAT_MESSAGES_CHARS} characters`,
        });
      }
    }
  });

/** @param {Record<string, any>} params */
function buildChatPayload({
  prompt,
  messages,
  model,
  conversationId,
  attachments,
  webSearch,
  numOfSite,
  maxWord,
  history,
  withMemories,
  brandVoiceId,
  isMixed,
}) {
  const effectivePrompt =
    prompt && prompt.trim()
      ? String(prompt)
      : Array.isArray(messages)
        ? messages
            .filter((m) => String(m.content || '').trim())
            .map((m) => `${m.role}: ${m.content}`)
            .join('\n\n')
        : '';
  const hasAttachments = Boolean(attachments && (attachments.images?.length || attachments.files?.length));
  const finalPrompt = effectivePrompt || (hasAttachments ? 'Please analyze the attached file(s).' : '');

  return {
    type: 'UNIFY_CHAT_WITH_AI',
    model: model || getDefaultModel('CHAT'),
    promptObject: {
      prompt: finalPrompt,
      settings: {
        webSearchSettings: {
          webSearch: Boolean(webSearch),
          ...(numOfSite !== undefined ? { numOfSite: Number(numOfSite) } : {}),
          ...(maxWord !== undefined ? { maxWord: Number(maxWord) } : {}),
        },
        historySettings: {
          isMixed: Boolean(isMixed),
          historyMessageLimit: history ? 10 : 0,
        },
        withMemories: Boolean(withMemories),
      },
      ...(conversationId ? { conversationId } : {}),
      ...(attachments ? { attachments } : {}),
    },
    ...(brandVoiceId ? { brandVoiceId } : {}),
  };
}

function validateProviderChatCapabilities(providerId, data) {
  if (data.webSearch) assertCapability(providerId, 'webSearch', 'Web search');
  if (data.withMemories) assertCapability(providerId, 'memories', 'AI memories');
  if (data.attachments) assertCapability(providerId, 'chatAttachments', 'Chat attachments');
  if (data.conversationId) assertCapability(providerId, 'serverConversations', 'Server-side conversationId');
  if (data.brandVoiceId) assertCapability(providerId, 'serverConversations', 'Brand voice');
}

function parseChatRequest(body) {
  const result = chatRequestSchema.safeParse(body);
  if (!result.success) {
    const errorMsg = result.error.issues[0]?.message || 'Validation error';
    return { error: new HttpError(400, errorMsg, 'INVALID_REQUEST') };
  }
  const data = result.data;
  const providerId = resolveProviderId(data.provider);
  validateProviderChatCapabilities(providerId, data);

  // `maxTokens` is only implemented by the OpenAI-compatible 1forall adapter.
  // Accepting it for 1min and dropping it silently promised an output limit the
  // request never applied, so say so instead.
  if (providerId === '1min' && data.maxTokens !== undefined) {
    return {
      error: new HttpError(
        400,
        'maxTokens is not supported by provider "1min"; the 1min.ai chat feature does not accept an output-token limit',
        'UNSUPPORTED_FOR_PROVIDER',
      ),
    };
  }

  const payload = providerId === '1min' ? buildChatPayload(data) : null;
  return { providerId, data, payload };
}

router.post('/', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const { error, providerId, data, payload } = parseChatRequest(req.body);
    if (error) return next(error);

    if (providerId === '1forall') {
      const provider = getProvider('1forall');
      const result = await provider.chat({
        prompt: data.prompt,
        messages: data.messages,
        model: data.model,
        maxTokens: data.maxTokens,
        signal: controller.signal,
      });
      return res.json(result);
    }

    const responseData = await callOneMin('/api/chat-with-ai', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      idempotent: false,
      signal: controller.signal,
    });
    if (isFailedResponse(responseData)) {
      throw new HttpError(
        502,
        `1min.ai chat failed: ${extractFailureMessage(responseData)}`,
        'UPSTREAM_API_ERROR',
        responseData,
      );
    }
    res.json(responseData);
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

function setSseHeaders(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
}

function flushRes(res) {
  if (typeof (/** @type {any} */ (res).flush) === 'function') {
    /** @type {any} */ (res).flush();
  }
}

function startSseHeartbeat(res) {
  const interval = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(':\n\n');
        flushRes(res);
      } catch {
        clearInterval(interval);
      }
    }
  }, 15_000);
  interval.unref?.();
  return interval;
}

async function handleOneForAllChatStream(req, res, data, controller) {
  const provider = getProvider('1forall');
  const { response, format } = await provider.openChatStream({
    prompt: data.prompt,
    messages: data.messages,
    model: data.model,
    maxTokens: data.maxTokens,
    signal: controller.signal,
  });

  setSseHeaders(res);

  if (format === '1min-sse') {
    if (controller.signal.aborted || res.writableEnded || res.destroyed) {
      await response.body?.cancel?.().catch(() => {});
      return;
    }
    try {
      const { text: bodyText, truncated } = await readBoundedResponseText(response, DEFAULT_MAX_SSE_BYTES, {
        signal: controller.signal,
      });
      if (truncated) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `event: error\ndata: ${JSON.stringify({ error: 'Upstream stream exceeded maximum size' })}\n\n`,
          );
          flushRes(res);
          res.end();
        }
        return;
      }
      if (!controller.signal.aborted && !res.writableEnded && !res.destroyed) {
        res.write(bodyText);
        flushRes(res);
      }
    } catch (streamErr) {
      if (controller.signal.aborted || streamErr?.name === 'AbortError') {
        logger.info('1forall synthetic stream aborted due to client disconnection.');
      } else if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ error: 'Upstream stream interrupted' })}\n\n`);
          flushRes(res);
        } catch {
          // Best-effort write on tearing-down stream
        }
      }
    } finally {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore close error on already destroyed socket
        }
      }
    }
    return;
  }

  let heartbeatInterval = null;
  let streamErrorMsg = null;
  let finalUsage = null;
  try {
    heartbeatInterval = startSseHeartbeat(res);
    const result = await consumeOpenAiSseStream(response, {
      signal: controller.signal,
      onContent: (chunk) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`event: content\ndata: ${JSON.stringify({ content: chunk })}\n\n`);
          flushRes(res);
        }
      },
      onError: (msg) => {
        streamErrorMsg = msg;
      },
      onDone: ({ usage }) => {
        finalUsage = usage || null;
      },
    });

    if (streamErrorMsg) {
      if (!res.writableEnded && !res.destroyed) {
        const safeError = shouldExposeErrorText(502, req)
          ? sanitizeLogText(redactSecrets(String(streamErrorMsg)), 1000)
          : 'Upstream stream error';
        res.write(`event: error\ndata: ${JSON.stringify({ error: safeError })}\n\n`);
        flushRes(res);
      }
      return;
    }

    if (result.aborted || controller.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    const finalText = result.text || '';
    const finalRecord = {
      aiRecord: {
        status: 'SUCCESS',
        model: data.model || serverConfig.defaultChatModel1ForAll,
        aiRecordDetail: { resultObject: [finalText] },
        ...(finalUsage ? { usage: finalUsage } : {}),
      },
    };
    res.write(`event: final-result\ndata: ${JSON.stringify(finalRecord)}\n\n`);
    res.write('data: [DONE]\n\n');
    flushRes(res);
  } catch (streamErr) {
    if (controller.signal.aborted || streamErr?.name === 'AbortError') {
      logger.info('1forall stream reading aborted due to client disconnection.');
    } else if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(`event: error\ndata: ${JSON.stringify({ error: 'Upstream stream interrupted' })}\n\n`);
      } catch {
        // Ignore write failure on tearing-down stream
      }
    }
  } finally {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore end failure on already closed socket
      }
    }
  }
}

router.post('/stream', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const { error, providerId, data, payload } = parseChatRequest(req.body);
    if (error) return next(error);

    if (providerId === '1forall') {
      await handleOneForAllChatStream(req, res, data, controller);
      return;
    }

    const response = await callOneMin('/api/chat-with-ai?isStreaming=true', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      raw: true,
      signal: controller.signal,
      idempotent: false,
      timeout: serverConfig.apiStreamTimeoutMs,
    });

    if (controller.signal.aborted) {
      await response.body?.cancel?.().catch(() => {});
      return;
    }

    if (!response.ok) {
      const errorPayload = await parseResponsePayload(response, { signal: controller.signal });
      const exposeErrorText = shouldExposeErrorText(response.status, req);
      const rawDetail = errorPayload?.error?.message || errorPayload?.message || 'Upstream API Error';
      const safeDetail = sanitizeLogText(redactSecrets(String(rawDetail)), 1000);
      return sendJsonError(
        res,
        response.status,
        `1min.ai API error: ${response.status}`,
        'UPSTREAM_API_ERROR',
        { details: exposeErrorText ? safeDetail : 'Upstream API Error' },
      );
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const mimeType = contentType.split(';')[0].trim();
    if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
      const parsedJson = await readBoundedJsonResponse(response, { signal: controller.signal });
      const jsonData = parsedJson.ok ? parsedJson.data : null;
      if (!jsonData || typeof jsonData !== 'object') {
        throw new HttpError(502, '1min.ai returned an invalid JSON response', 'UPSTREAM_API_ERROR');
      }
      if (isFailedResponse(jsonData)) {
        throw new HttpError(
          502,
          `1min.ai conversation failed: ${extractFailureMessage(jsonData)}`,
          'UPSTREAM_API_ERROR',
          jsonData,
        );
      }
      if (!res.writableEnded && !res.destroyed) {
        setSseHeaders(res);
        res.write(`event: final-result\ndata: ${JSON.stringify(jsonData)}\n\n`);
        res.write('data: [DONE]\n\n');
        flushRes(res);
        res.end();
      }
      return;
    }

    if (!response.body) {
      throw new HttpError(502, '1min.ai stream returned empty response body', 'UPSTREAM_API_ERROR');
    }

    setSseHeaders(res);

    let heartbeatInterval = null;
    const resultBlocks = [];
    const doneBlocks = [];
    let streamLimitExceeded = false;

    const normalizeResultBlock = (block) => {
      const lines = block.split(/\r?\n/);
      let replaced = false;
      return lines
        .map((line) => {
          if (!replaced && line.startsWith('event:')) {
            replaced = true;
            return 'event: final-result';
          }
          return line;
        })
        .join('\n');
    };

    const classifySseBlock = (block) => {
      const trimmedBlock = block.trim();
      if (!trimmedBlock) return { type: 'ignore', block: '' };

      let eventName = 'message';
      const dataLines = [];
      for (const line of trimmedBlock.split(/\r?\n/)) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim() || 'message';
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (eventName === 'result' || eventName === 'final-result') {
        return { type: 'result', block: trimmedBlock };
      }
      if (eventName === 'done' || (dataLines.length === 1 && dataLines[0] === '[DONE]')) {
        return { type: 'done', block: trimmedBlock };
      }

      return {
        type: 'forward',
        block: trimmedBlock,
      };
    };

    const blocksIter = readSseBlocks(response, {
      maxBytes: DEFAULT_MAX_SSE_BYTES,
      signal: controller.signal,
    });

    try {
      heartbeatInterval = startSseHeartbeat(res);
      while (true) {
        const nextBlock = await blocksIter.next();
        if (nextBlock.done) {
          streamLimitExceeded = Boolean(nextBlock.value?.truncated);
          break;
        }
        const classified = classifySseBlock(nextBlock.value);
        if (classified.type === 'result') {
          resultBlocks.push(classified.block);
          continue;
        }
        if (classified.type === 'done') {
          doneBlocks.push(classified.block);
          continue;
        }
        if (classified.type === 'forward' && !res.writableEnded && !res.destroyed) {
          res.write(classified.block + '\n\n');
          flushRes(res);
        }
      }

      if (!streamLimitExceeded && !controller.signal.aborted) {
        if (resultBlocks.length > 0 && !res.writableEnded && !res.destroyed) {
          for (const resultBlock of resultBlocks) {
            res.write(normalizeResultBlock(resultBlock) + '\n\n');
          }
          flushRes(res);
        }
        if (doneBlocks.length > 0 && !res.writableEnded && !res.destroyed) {
          for (const doneBlock of doneBlocks) {
            res.write(doneBlock + '\n\n');
          }
          flushRes(res);
        } else if (resultBlocks.length === 0 && !res.writableEnded && !res.destroyed) {
          res.write(
            `event: error\ndata: ${JSON.stringify({ error: 'Upstream stream ended before completion', incomplete: true })}\n\n`,
          );
          flushRes(res);
        }
      }
    } catch (streamErr) {
      if (controller.signal.aborted || streamErr.name === 'AbortError') {
        logger.info('Stream reading aborted due to client disconnection.');
      } else {
        logger.warn('Stream interrupted', { error: streamErr.message });
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(`event: error\ndata: ${JSON.stringify({ error: 'Upstream stream interrupted' })}\n\n`);
          } catch {
            // Ignore write failure on tearing-down stream
          }
        }
      }
    } finally {
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      await blocksIter.return?.({ truncated: streamLimitExceeded, totalBytes: 0 }).catch(() => {});
      if (streamLimitExceeded && !res.writableEnded && !res.destroyed) {
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ error: 'Stream exceeded maximum size' })}\n\n`);
        } catch {
          // Ignore write failure on tearing-down stream
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore end failure on already closed socket
        }
      }
    }
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

export default router;
