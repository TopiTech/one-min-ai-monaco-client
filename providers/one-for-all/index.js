import { serverConfig } from '../../config/server.js';
import { hasApiKey } from '../../services/key-store.js';
import { HttpError, invalidRequestError } from '../../utils/errors.js';
import { translateErrorMessage, parseResponsePayload } from '../../utils/http-client.js';
import logger from '../../utils/logger.js';
import { buildSyntheticSseBody, readBoundedJsonResponse } from '../../utils/sse.js';
import { callOneForAll } from './client.js';
import {
  buildOneForAllImageToImageBody,
  buildOneForAllTextToImageBody,
  buildOneForAllTitle,
  downloadImageForUpload,
  ensureOneForAllFileReference,
  normalizeOneForAllOutputs,
  ONE_FOR_ALL_SYNC_MAX_IMAGES,
  parseOptionalFiniteNumber,
  resolveOneForAllImageSource,
  toOpenAiPixelSize,
  pickOneForAllSize,
  uploadImageToLibrary,
} from './images.js';
import { registerOneForAllModelLimits, resolveOneForAllMaxTokens } from './models.js';
import {
  describeOneForAllParams,
  getCatalogImageFields,
  mapReferenceImages,
  normalizeReferenceImages,
} from '../../services/image-schema.js';

export { buildOneForAllTitle, registerOneForAllModelLimits, resolveOneForAllMaxTokens };

export const ONE_FOR_ALL_CAPABILITIES = Object.freeze({
  webSearch: false,
  memories: false,
  serverConversations: false,
  chatAttachments: false,
  imageGeneration: true,
  imageEdit: true,
  videoGeneration: true,
  imageToVideo: true,
  asyncJobs: true,
  maxImagesPerRequest: 4,
});

/** Shallow merge that drops undefined values so defaults are not overwritten. */
function mergeDefined(base, overrides = {}) {
  const merged = {};
  for (const source of [base, overrides]) {
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === null || value === '') continue;
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * 1forall rejects a request whose combined system messages exceed 5000
 * characters with HTTP 400 `Invalid system prompt length.` (verified against
 * /v1/chat/completions); user content may be far longer.
 */
export const ONE_FOR_ALL_MAX_SYSTEM_PROMPT_CHARS = 5000;

/**
 * Collapses the system messages into one and, when the combined text is over
 * the upstream limit, moves the overflow into the first user turn so no agent
 * instructions are lost.
 * @param {Array<{role: string, content: string}>} messages
 */
function applySystemPromptLimit(messages) {
  const systemIndexes = [];
  messages.forEach((message, index) => {
    if (message.role === 'system') systemIndexes.push(index);
  });
  if (systemIndexes.length === 0) return messages;

  const merged = systemIndexes.map((index) => messages[index].content).join('\n\n');
  const firstSystemIndex = systemIndexes[0];
  const extraSystemIndexes = new Set(systemIndexes.slice(1));
  const result = messages.filter((_, index) => !extraSystemIndexes.has(index));

  let head = merged;
  let overflow = '';
  if (merged.length > ONE_FOR_ALL_MAX_SYSTEM_PROMPT_CHARS) {
    const max = ONE_FOR_ALL_MAX_SYSTEM_PROMPT_CHARS;
    const lastNewline = merged.lastIndexOf('\n', max);
    const cut = lastNewline > max / 2 ? lastNewline : max;
    head = merged.slice(0, cut);
    overflow = merged.slice(cut).replace(/^\s+/, '');
  }
  result[firstSystemIndex] = { role: 'system', content: head };

  if (overflow.trim()) {
    const overflowText = `[ADDITIONAL SYSTEM INSTRUCTIONS]\n${overflow}`;
    const userIndex = result.findIndex(
      (message, index) => index > firstSystemIndex && message.role === 'user',
    );
    if (userIndex === -1) {
      result.push({ role: 'user', content: overflowText });
    } else {
      result[userIndex] = {
        ...result[userIndex],
        content: `${overflowText}\n\n${result[userIndex].content}`,
      };
    }
  }

  return result;
}

function normalizeOpenAiMessages({ prompt, messages, systemPrompt }) {
  const allowedRoles = new Set(['system', 'user', 'assistant']);
  /** @type {Array<{role: string, content: string}>} */
  const out = [];

  if (systemPrompt && typeof systemPrompt === 'string' && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt });
  }

  if (Array.isArray(messages) && messages.length > 0) {
    for (const m of messages) {
      const rawRole = String(m?.role || 'user').toLowerCase();
      const role = allowedRoles.has(rawRole) ? rawRole : 'user';
      const content = typeof m?.content === 'string' ? m.content : String(m?.content ?? '');
      if (content.trim()) {
        out.push({ role, content });
      }
    }
  }
  if (!out.some((m) => m.role !== 'system') && prompt && typeof prompt === 'string' && prompt.trim()) {
    out.push({ role: 'user', content: prompt });
  }

  return applySystemPromptLimit(out);
}

function extractOpenAiErrorDetail(payload, fallbackStatus) {
  const msg =
    payload?.error?.message ||
    (typeof payload?.error === 'string' ? payload.error : null) ||
    payload?.detail ||
    payload?.message ||
    `1forall.ai API error: ${fallbackStatus}`;
  return translateErrorMessage(String(msg));
}

function assertOpenAiChatPayload(payload, fallbackStatus = 502) {
  if (payload?.error && !payload?.choices?.[0]?.message?.content) {
    throw new HttpError(
      fallbackStatus,
      extractOpenAiErrorDetail(payload, fallbackStatus),
      'UPSTREAM_API_ERROR',
      payload,
    );
  }
  // A 200 without a choices array (and without an error detail above) is a
  // malformed completion, not a SUCCESS with empty text — surface it as a
  // 502 instead of fabricating an answer.
  if (!Array.isArray(payload?.choices)) {
    throw new HttpError(
      502,
      '1forall.ai returned a malformed chat completion response',
      'UPSTREAM_INVALID_RESPONSE',
      payload,
    );
  }
}

function isNonStreamingModelError(status, payload) {
  if (status !== 400) return false;
  const param = String(payload?.error?.param || '').toLowerCase();
  const msg = String(
    payload?.error?.message ||
      (typeof payload?.error === 'string' ? payload.error : '') ||
      payload?.detail ||
      payload?.message ||
      '',
  ).toLowerCase();
  return param === 'stream' || msg.includes('stream');
}

/**
 * Uploads every reference image to the 1forall library so the model receives
 * `additional_fields` values that `file_reference`-style inputs accept.
 * Returns null when the request carries no references.
 */
/**
 * @param {Record<string, any>|null} entry
 * @param {unknown} rawRefs
 * @param {{ prompt?: string, model?: string, signal?: AbortSignal }} [options]
 */
async function resolveOneForAllReferenceImages(entry, rawRefs, options) {
  const { prompt, model, signal } = options || {};
  const list = normalizeReferenceImages(rawRefs);
  if (list.length === 0) return null;
  const mapped = mapReferenceImages(describeOneForAllParams(entry), list, { allowDataUris: true });
  if (mapped.issue) {
    throw invalidRequestError(`1forall.ai model "${model}" ${mapped.issue}`, 'INVALID_IMAGE_PARAMS', {
      model,
      parameter: 'referenceImages',
      max: mapped.targets.max,
    });
  }
  return Promise.all(
    list.map((reference) =>
      ensureOneForAllFileReference(reference, {
        title: buildOneForAllTitle(prompt, 'Reference Image'),
        signal,
      }),
    ),
  );
}

const NON_SYNC_CANONICAL_KEYS = new Set([
  'output_format',
  'quality',
  'output_quality',
  'negative_prompt',
  'seed',
  'steps',
  'guidance',
  'speed',
]);

/**
 * @param {Record<string, any>|null} entry
 * @param {Record<string, any>|undefined} extra
 * @param {{ prompt?: string, signal?: AbortSignal }} [options]
 */
async function resolveOneForAllExtraImageFields(entry, extra, options) {
  const { prompt, signal } = options || {};
  if (!extra || typeof extra !== 'object' || Object.keys(extra).length === 0) {
    return extra;
  }
  const descriptors = describeOneForAllParams(entry);
  if (descriptors.length === 0) return extra;
  const byKey = new Map(descriptors.map((descriptor) => [descriptor.key, descriptor]));
  let updated = null;

  for (const [key, rawValue] of Object.entries(extra)) {
    if (rawValue === undefined || rawValue === null || rawValue === '') continue;
    const descriptor = byKey.get(key);
    if (!descriptor) continue;

    if (descriptor.type === 'image' && typeof rawValue === 'string') {
      const resolved = await ensureOneForAllFileReference(rawValue, {
        title: buildOneForAllTitle(prompt, 'Extra Image'),
        signal,
      });
      if (!updated) updated = { ...extra };
      updated[key] = resolved;
    } else if (descriptor.type === 'array' && descriptor.itemType === 'image') {
      const items =
        Array.isArray(rawValue) || typeof rawValue === 'string' ? normalizeReferenceImages(rawValue) : null;
      if (items && items.length > 32) {
        throw invalidRequestError(
          `1forall.ai parameter "${key}" exceeds maximum of 32 items`,
          'INVALID_IMAGE_PARAMS',
          { parameter: key, max: 32 },
        );
      }
      if (items && items.length > 0) {
        const resolvedItems = await Promise.all(
          items.map((item) =>
            ensureOneForAllFileReference(String(item).trim(), {
              title: buildOneForAllTitle(prompt, 'Extra Image'),
              signal,
            }),
          ),
        );
        if (!updated) updated = { ...extra };
        updated[key] = resolvedItems;
      }
    }
  }
  return updated || extra;
}

function buildOneForAllSubmitResponse(data, selectedModel, kind) {
  const codeRef = data?.code_ref || (data?.id != null && data?.id !== '' ? String(data.id) : '');
  const normalized = normalizeOneForAllJobStatus(data, codeRef, kind);
  if (normalized.status === 'failed') {
    throw new HttpError(502, normalized.error || `1forall.ai ${kind} job failed`, 'UPSTREAM_API_ERROR', data);
  }
  if (normalized.status === 'completed' && normalized.urls.length === 0) {
    // A "completed" job with no asset is not a success: the client would stop
    // polling and render an empty result with no error.
    throw new HttpError(
      502,
      `1forall.ai ${kind} job completed without any asset URL`,
      'UPSTREAM_INVALID_RESPONSE',
      data,
    );
  }
  const jobStatus = normalized.status === 'completed' ? 'SUCCESS' : 'PROCESSING';
  if (jobStatus === 'PROCESSING' && !codeRef) {
    throw new HttpError(
      502,
      `1forall.ai ${kind} job returned pending status without job identifier`,
      'UPSTREAM_INVALID_RESPONSE',
      data,
    );
  }
  return {
    status: jobStatus,
    jobId: codeRef,
    code_ref: codeRef,
    provider: '1forall',
    kind,
    urls: normalized.urls,
    aiRecord: {
      uuid: codeRef,
      status: jobStatus,
      model: selectedModel,
      temporaryUrl: normalized.url_file || null,
      aiRecordDetail: { resultObject: normalized.urls },
    },
    raw: data,
  };
}

const ONE_FOR_ALL_FAILED_STATUSES = new Set([
  'failed',
  'error',
  'failure',
  'cancelled',
  'canceled',
  'expired',
  'timeout',
  'timed_out',
  'aborted',
]);

export function normalizeOneForAllJobStatus(data, codeRef, kind = 'image') {
  const rawStatus = String(data?.status || '').toLowerCase();
  if (rawStatus === 'completed' || rawStatus === 'success') {
    const urls = normalizeOneForAllOutputs(data);
    if (urls.length === 0 && typeof data?.response === 'string' && data.response) {
      urls.push(data.response);
    }
    return {
      status: 'completed',
      jobId: codeRef,
      provider: '1forall',
      kind,
      urls,
      url_file: data?.url_file || null,
      response: data?.response || null,
      aiRecord: {
        uuid: codeRef,
        status: 'SUCCESS',
        temporaryUrl: data?.url_file || null,
        aiRecordDetail: {
          resultObject: urls,
        },
      },
      raw: data,
    };
  }

  if (ONE_FOR_ALL_FAILED_STATUSES.has(rawStatus) || Boolean(data?.error)) {
    const rawError =
      typeof data?.error === 'string' ? data.error : data?.error?.message || data?.error?.detail || null;
    const errText = translateErrorMessage(
      String(rawError || (rawStatus ? `1forall.ai job ${rawStatus}` : '1forall.ai job failed')),
    );
    return {
      status: 'failed',
      jobId: codeRef,
      provider: '1forall',
      kind,
      urls: [],
      error: errText,
      raw: data,
    };
  }

  return {
    status: 'pending',
    jobId: codeRef,
    provider: '1forall',
    kind,
    urls: [],
    aiRecord: {
      uuid: codeRef,
      status: 'PROCESSING',
      aiRecordDetail: { resultObject: [] },
    },
    raw: data,
  };
}

export const oneForAllProvider = {
  id: '1forall',
  label: '1forall.ai',
  capabilities: ONE_FOR_ALL_CAPABILITIES,

  isConfigured() {
    return hasApiKey('1forall');
  },

  /**
   * @param {{
   *   prompt?: string,
   *   messages?: any[],
   *   model?: string,
   *   systemPrompt?: string,
   *   maxTokens?: number,
   *   task?: string,
   *   signal?: AbortSignal,
   *   timeout?: number,
   * }} params
   */
  async chat({ prompt, messages, model, systemPrompt, maxTokens, task = 'chat', signal, timeout }) {
    const selectedModel = model || serverConfig.defaultChatModel1ForAll;
    const normalizedMessages = normalizeOpenAiMessages({ prompt, messages, systemPrompt });
    const effectiveMaxTokens = resolveOneForAllMaxTokens({
      task,
      requestedMaxTokens: maxTokens,
      model: selectedModel,
    });

    const data = await callOneForAll('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: selectedModel,
        messages: normalizedMessages,
        max_tokens: effectiveMaxTokens,
        stream: false,
      }),
      idempotent: false,
      signal,
      timeout,
    });

    assertOpenAiChatPayload(data);
    const text = data?.choices?.[0]?.message?.content ?? '';
    return {
      text,
      result: text,
      choices: data?.choices,
      usage: data?.usage,
      aiRecord: {
        status: 'SUCCESS',
        model: selectedModel,
        aiRecordDetail: {
          resultObject: [text],
        },
      },
      raw: data,
    };
  },

  /**
   * Starts a streaming chat completion against /v1/chat/completions.
   * If 1forall rejects streaming for the selected model with HTTP 400 (param: "model"),
   * automatically retries once with `stream: false` and emits a synthetic SSE response.
   */
  /**
   * @param {{
   *   prompt?: string,
   *   messages?: any[],
   *   model?: string,
   *   systemPrompt?: string,
   *   maxTokens?: number,
   *   signal?: AbortSignal,
   * }} params
   */
  async openChatStream({ prompt, messages, model, systemPrompt, maxTokens, signal }) {
    const selectedModel = model || serverConfig.defaultChatModel1ForAll;
    const normalizedMessages = normalizeOpenAiMessages({ prompt, messages, systemPrompt });
    const effectiveMaxTokens = resolveOneForAllMaxTokens({
      task: 'chat',
      requestedMaxTokens: maxTokens,
      model: selectedModel,
    });

    const runNonStreamFallback = async (reasonMsg) => {
      logger.info(reasonMsg, { model: selectedModel });
      const syncResult = await oneForAllProvider.chat({
        prompt,
        messages,
        model: selectedModel,
        systemPrompt,
        maxTokens: effectiveMaxTokens,
        task: 'chat',
        timeout: serverConfig.apiStreamTimeoutMs,
        signal,
      });
      const sseBody = buildSyntheticSseBody(syncResult.text, {
        model: selectedModel,
        usage: syncResult.usage,
      });
      return {
        response: new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
        format: '1min-sse',
      };
    };

    let response;
    try {
      response = await callOneForAll('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          messages: normalizedMessages,
          max_tokens: effectiveMaxTokens,
          stream: true,
          stream_options: { include_usage: true },
        }),
        raw: true,
        idempotent: false,
        signal,
        timeout: serverConfig.apiStreamTimeoutMs,
      });
    } catch (err) {
      // callOneForAll throws HttpError on non-2xx even when raw: true.
      // Intercept 400 model-does-not-support-streaming here to fall back cleanly.
      if (isNonStreamingModelError(err?.status, err?.payload)) {
        return await runNonStreamFallback(
          '1forall model does not support streaming; falling back to non-streaming call',
        );
      }
      throw err;
    }

    if (!response.ok) {
      const errPayload = await parseResponsePayload(response);
      if (isNonStreamingModelError(response.status, errPayload)) {
        return await runNonStreamFallback('1forall model rejected streaming response; retrying non-stream');
      }
      throw new HttpError(
        response.status,
        extractOpenAiErrorDetail(errPayload, response.status),
        'UPSTREAM_API_ERROR',
        errPayload,
      );
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const mimeType = contentType.split(';')[0].trim();
    if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
      const parsedJson = await readBoundedJsonResponse(response, { signal });
      if (!parsedJson.ok) {
        throw new HttpError(502, '1forall.ai returned invalid JSON response', 'UPSTREAM_INVALID_JSON');
      }
      const json = parsedJson.data;
      assertOpenAiChatPayload(json);
      const text = json?.choices?.[0]?.message?.content ?? '';
      const sseBody = buildSyntheticSseBody(text, { model: selectedModel, usage: json?.usage });
      return {
        response: new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
        format: '1min-sse',
      };
    }

    return {
      response,
      format: 'openai-sse',
    };
  },

  /**
   * @param {{
   *   prompt?: string,
   *   messages?: any[],
   *   model?: string,
   *   webSearch?: boolean,
   *   parsedNumOfSite?: number,
   *   parsedMaxWord?: number,
   *   maxTokens?: number,
   *   useOpenAiCompat?: boolean,
   *   task?: string,
   *   context?: string,
   *   signal?: AbortSignal,
   *   timeout?: number,
   * }} params
   */
  async codeComplete({ prompt, messages, model, task = 'inline', maxTokens, signal, timeout }) {
    const selectedModel = model || serverConfig.defaultCodeModel1ForAll;
    // Explicit provider reference (not `this`): destructured extraction of
    // codeComplete must not crash with an undefined receiver.
    const res = await oneForAllProvider.chat({
      prompt,
      messages,
      model: selectedModel,
      task,
      maxTokens,
      signal,
      timeout,
    });
    return {
      result: res.text,
      text: res.text,
      usage: res.usage,
      raw: res.raw,
    };
  },

  /**
   * Generates an image either through the asynchronous native endpoint
   * (`text-to-image` + `check-status`) or the synchronous OpenAI-compatible
   * endpoint, depending on `async`.
   *
   * `entry` is the catalog entry for `model` (config/models.js); it carries the
   * model's `sizes` and `additional_fields`, so per-model parameters are
   * validated against what 1forall actually accepts.
   *
   * @param {{
   *   prompt: string,
   *   model?: string,
   *   entry?: object|null,
   *   params?: Record<string, any>,
   *   extra?: Record<string, any>,
   *   async?: boolean,
   *   signal?: AbortSignal,
   *   num_outputs?: number,
   *   aspect_ratio?: string,
   *   size?: string,
   *   output_format?: string,
   * }} options
   */
  async generateImage({
    prompt,
    model,
    entry = null,
    params = {},
    extra = {},
    async: useAsync = false,
    signal,
    // Legacy top-level equivalents, kept for callers written before `params`.
    num_outputs,
    aspect_ratio,
    size,
    output_format,
  }) {
    const selectedModel = model || serverConfig.defaultImageModel1ForAll;
    const effectiveParams = mergeDefined({ num_outputs, aspect_ratio, size, output_format }, params);
    const rawReferenceImages = effectiveParams.referenceImages ?? effectiveParams.reference_images;
    delete effectiveParams.reference_images;
    const referenceImages = await resolveOneForAllReferenceImages(entry, rawReferenceImages, {
      prompt,
      model: selectedModel,
      signal,
    });
    if (referenceImages) effectiveParams.referenceImages = referenceImages;
    const resolvedExtra = await resolveOneForAllExtraImageFields(entry, extra, {
      prompt,
      signal,
    });
    const hasExtraParams = Object.entries(resolvedExtra || {}).some(
      ([, v]) => v !== undefined && v !== null && v !== '',
    );
    // Presence of any non-sync canonical param routes natively (where the
    // builder rejects genuinely unsupported ones with a documented 400,
    // matching the 1min provider). Gating on descriptor support here sent
    // such requests to the sync endpoint, which silently discarded them.
    const hasNonSyncParams = Object.keys(effectiveParams).some(
      (k) =>
        NON_SYNC_CANONICAL_KEYS.has(k) &&
        effectiveParams[k] !== undefined &&
        effectiveParams[k] !== null &&
        effectiveParams[k] !== '',
    );
    // The OpenAI-compatible endpoint only accepts model/prompt/n/size, so requests
    // carrying references, extra fields, or non-sync canonical params use the native
    // asynchronous route.
    if (useAsync || referenceImages || hasExtraParams || hasNonSyncParams) {
      const body = buildOneForAllTextToImageBody({
        entry,
        model: selectedModel,
        prompt,
        params: effectiveParams,
        extra: resolvedExtra,
      });
      const data = await callOneForAll('/v1/external/image/text-to-image/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        idempotent: false,
        signal,
      });

      return buildOneForAllSubmitResponse(data, selectedModel, 'image');
    }

    const requested = Number(effectiveParams.num_outputs ?? effectiveParams.n ?? 1);
    const n = Math.min(
      Math.max(Number.isFinite(requested) ? Math.round(requested) : 1, 1),
      ONE_FOR_ALL_SYNC_MAX_IMAGES,
    );
    // The sync endpoint only takes a pixel size; map the catalog ratio to one.
    let selectedSize;
    if (entry) {
      const sizeCode = pickOneForAllSize(entry, {
        size: effectiveParams.size,
        aspectRatio: effectiveParams.aspect_ratio,
      });
      const { sizes } = getCatalogImageFields(entry);
      const matched = sizes.find((item) => item?.code === sizeCode && item.enabled !== false);
      selectedSize = toOpenAiPixelSize(matched?.ratio || sizeCode);
    } else {
      selectedSize = toOpenAiPixelSize(effectiveParams.size || effectiveParams.aspect_ratio);
    }

    const data = await callOneForAll('/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: selectedModel,
        prompt: String(prompt).slice(0, 5000),
        n,
        size: selectedSize,
        response_format: 'url',
      }),
      idempotent: false,
      signal,
    });

    const urls = Array.isArray(data?.data)
      ? data.data
          .map((item) => item?.url || (item?.b64_json ? `data:image/png;base64,${item.b64_json}` : null))
          .filter(Boolean)
      : [];

    if (urls.length === 0) {
      // `{"created":1}` / `{"data":[]}` (content filter, adapter change) used to
      // be reported as a successful generation with no images.
      throw new HttpError(
        502,
        '1forall.ai returned no images for the generation request',
        'UPSTREAM_INVALID_RESPONSE',
        data,
      );
    }

    return {
      status: 'SUCCESS',
      provider: '1forall',
      urls,
      aiRecord: {
        status: 'SUCCESS',
        model: selectedModel,
        aiRecordDetail: { resultObject: urls },
      },
      data: data?.data,
      raw: data,
    };
  },

  /**
   * Edits an image through the native `image-to-image` endpoint. The source is
   * uploaded to the 1forall library first when it is not already a library URL,
   * because `file_reference` only accepts those.
   *
   * @param {{
   *   imageUrl: string,
   *   prompt: string,
   *   model?: string,
   *   entry?: object|null,
   *   params?: Record<string, any>,
   *   extra?: Record<string, any>,
   *   additionalFields?: Record<string, any>,
   *   signal?: AbortSignal,
   * }} options
   */
  async editImage({
    imageUrl,
    prompt,
    model,
    entry = null,
    params = {},
    extra = {},
    additionalFields,
    signal,
  }) {
    const selectedModel = model || serverConfig.defaultImageEditorModel1ForAll;
    const fileReference = await ensureOneForAllFileReference(imageUrl, {
      title: buildOneForAllTitle(prompt, 'Edited Image'),
      signal,
    });
    const effectiveParams = { ...params };
    const rawReferenceImages = effectiveParams.referenceImages ?? effectiveParams.reference_images;
    delete effectiveParams.reference_images;
    const referenceImages = await resolveOneForAllReferenceImages(entry, rawReferenceImages, {
      prompt,
      model: selectedModel,
      signal,
    });
    if (referenceImages) effectiveParams.referenceImages = referenceImages;
    const mergedExtra = await resolveOneForAllExtraImageFields(entry, mergeDefined(extra, additionalFields), {
      prompt,
      signal,
    });
    const body = buildOneForAllImageToImageBody({
      entry,
      model: selectedModel,
      prompt,
      fileReference,
      params: effectiveParams,
      extra: mergedExtra,
    });
    const data = await callOneForAll('/v1/external/image/image-to-image/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      idempotent: false,
      signal,
    });

    return buildOneForAllSubmitResponse(data, selectedModel, 'image');
  },

  /**
   * @param {{
   *   model?: string,
   *   prompt?: string,
   *   imageUrl?: string,
   *   aspect_ratio?: string,
   *   duration?: number,
   *   resolution?: string,
   *   audio?: boolean,
   *   negativePrompt?: string,
   *   mode?: string,
   *   version?: string,
   *   speed?: number | string | null,
   *   additionalFields?: Record<string, any>,
   *   signal?: AbortSignal,
   * }} params
   */
  async generateVideo({
    prompt = '',
    model,
    imageUrl,
    aspect_ratio = '16:9',
    duration,
    resolution,
    audio,
    speed,
    negativePrompt,
    additionalFields,
    signal,
  }) {
    const selectedModel = model || serverConfig.defaultVideoModel1ForAll;
    const resolvedSpeed = parseOptionalFiniteNumber(speed, 'speed', 'INVALID_VIDEO_PARAMS');

    let sourceImagePath;
    if (imageUrl) {
      const resolvedSource = resolveOneForAllImageSource(imageUrl);
      if (/^data:/i.test(resolvedSource)) {
        const blob = await downloadImageForUpload(resolvedSource, { signal });
        sourceImagePath = await uploadImageToLibrary(blob, {
          title: buildOneForAllTitle(prompt, 'Video Source Image'),
          signal,
        });
      } else {
        sourceImagePath = resolvedSource;
      }
    }

    // Canonical duration/resolution/audio are forwarded as additional_fields
    // (explicit additionalFields win on conflict) instead of being silently
    // discarded while the caller believes they were applied.
    const combinedAdditionalFields = {
      ...(duration !== undefined ? { duration } : {}),
      ...(resolution ? { resolution } : {}),
      ...(audio !== undefined ? { audio } : {}),
      ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
      ...(additionalFields || {}),
    };

    const body = {
      title: buildOneForAllTitle(prompt, 'Generated Video'),
      model: selectedModel,
      ...(prompt ? { text: String(prompt).slice(0, 5000) } : {}),
      ...(aspect_ratio ? { ratio: aspect_ratio } : {}),
      ...(sourceImagePath ? { source_image_path: sourceImagePath } : {}),
      ...(resolvedSpeed !== undefined ? { speed: resolvedSpeed } : {}),
      ...(Object.keys(combinedAdditionalFields).length > 0
        ? { additional_fields: combinedAdditionalFields }
        : {}),
    };

    const data = await callOneForAll('/v1/external/video/convert-to-video/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      idempotent: false,
      signal,
    });

    return buildOneForAllSubmitResponse(data, selectedModel, 'video');
  },

  /**
   * @param {string} codeRef
   * @param {string} [kind='image']
   * @param {{ signal?: AbortSignal }} [options]
   */
  async getJob(codeRef, kind = 'image', { signal } = {}) {
    const segment = kind === 'video' ? 'video' : kind === 'llm' ? 'llm' : 'image';
    const data = await callOneForAll(`/v1/external/${segment}/check-status/${encodeURIComponent(codeRef)}/`, {
      method: 'GET',
      idempotent: true,
      signal,
    });
    return normalizeOneForAllJobStatus(data, codeRef, kind);
  },

  /**
   * @param {{ blob: Blob, filename?: string, signal?: AbortSignal }} options
   */
  async uploadAsset({ blob, filename, signal }) {
    const safeFilename = String(filename || 'upload.png');
    const url = await uploadImageToLibrary(blob, {
      title: buildOneForAllTitle(safeFilename, 'Uploaded Image'),
      filename: safeFilename,
      signal,
    });
    return {
      key: url,
      url,
    };
  },
};
