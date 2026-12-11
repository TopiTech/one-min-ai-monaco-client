import express from 'express';
import { z } from 'zod';
import { callOneMin, isFailedResponse, extractFailureMessage } from '../../utils/api-client.js';
import { HttpError } from '../../utils/errors.js';
import { assertCapability, resolveProviderId } from '../../providers/index.js';
import {
  bindRequestAbortSignal,
  getDefaultModel,
  handleAbortedOrNext,
  optionalTrimmedString,
} from './utils.js';

const router = express.Router();

const ALLOWED_CONVERSATION_TYPES = ['UNIFY_CHAT_WITH_AI', 'CODE_GENERATOR', 'IMAGE_GENERATOR'];

const conversationCreateSchema = z.object({
  provider: z.enum(['1min', '1forall']).optional(),
  title: z.preprocess(
    (val) => (val === undefined || val === null ? 'New AI Conversation' : val),
    z.string().min(1).max(500).default('New AI Conversation'),
  ),
  model: optionalTrimmedString(200),
  type: z.preprocess(
    (val) => (val === undefined || val === null ? 'UNIFY_CHAT_WITH_AI' : val),
    z
      .string()
      .refine((val) => ALLOWED_CONVERSATION_TYPES.includes(val), {
        message: `type must be one of: ${ALLOWED_CONVERSATION_TYPES.join(', ')}`,
      })
      .default('UNIFY_CHAT_WITH_AI'),
  ),
});

router.post('/', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const result = conversationCreateSchema.safeParse(req.body === undefined ? {} : req.body);
    if (!result.success) {
      const errorMsg = result.error.issues[0]?.message || 'Validation error';
      return next(new HttpError(400, errorMsg, 'INVALID_REQUEST'));
    }
    const { provider: rawProvider, title, model, type } = result.data;
    const providerId = resolveProviderId(rawProvider);
    assertCapability(providerId, 'serverConversations', 'Server-side conversations');

    const payload = {
      type,
      title,
      model: model || getDefaultModel(type),
    };
    const data = await callOneMin('/api/conversations', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      idempotent: false,
      signal: controller.signal,
    });
    if (isFailedResponse(data)) {
      throw new HttpError(
        502,
        `1min.ai conversation failed: ${extractFailureMessage(data)}`,
        'UPSTREAM_API_ERROR',
        data,
      );
    }
    res.json(data);
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

export default router;
