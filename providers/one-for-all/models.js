/**
 * 1forall.ai text-model token limits.
 *
 * Lives in its own module so config/models.js can register catalog limits
 * without importing the provider (which would be a circular import).
 */
import { serverConfig } from '../../config/server.js';
import { isReasoningModel, REASONING_MIN_COMPLETION_TOKENS } from '../one-min/openai-compat.js';

/** @type {Map<string, { minMaxTokens?: number, defaultMaxTokens?: number }>} */
const modelTokenLimits = new Map();

export function registerOneForAllModelLimits(models) {
  if (!Array.isArray(models)) return;
  for (const model of models) {
    if (!model?.id) continue;
    const rawMin = model?.meta?.minMaxTokens ?? model?.min_max_tokens;
    const rawDef = model?.meta?.defaultMaxTokens ?? model?.default_max_tokens;
    const min = rawMin != null && rawMin !== '' ? Number(rawMin) : NaN;
    const def = rawDef != null && rawDef !== '' ? Number(rawDef) : NaN;
    if (Number.isFinite(min) || Number.isFinite(def)) {
      modelTokenLimits.set(model.id, {
        minMaxTokens: Number.isFinite(min) && min > 0 ? min : undefined,
        defaultMaxTokens: Number.isFinite(def) && def > 0 ? def : undefined,
      });
    }
  }
}

export function resetOneForAllModelLimits() {
  modelTokenLimits.clear();
}

/**
 * Resolves `max_tokens` for 1forall text calls, honoring task defaults (cost
 * control) and ensuring the value never drops below the model's
 * `min_max_tokens`.
 */
export function resolveOneForAllMaxTokens({ task = 'chat', requestedMaxTokens, model }) {
  // Only a real number is a token count. `Number(true)` is 1 and `Number('12')`
  // is 12, so coercing here silently turned a boolean into `max_tokens: 1` and
  // truncated the answer.
  const hasRequested =
    typeof requestedMaxTokens === 'number' && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0;

  let base;
  if (hasRequested) {
    base = Math.max(1, Math.floor(requestedMaxTokens));
  } else if (task === 'autocomplete') {
    base = serverConfig.oneForAllMaxTokensAutocomplete;
  } else if (task === 'inline') {
    base = serverConfig.oneForAllMaxTokensInline;
  } else {
    base = serverConfig.oneForAllMaxTokensChat;
  }

  const limits = model ? modelTokenLimits.get(model) : undefined;
  // `min_max_tokens` is the provider's documented *lower bound* for max_tokens.
  // `default_max_tokens` is only the provider's own default when no value is
  // sent; the app deliberately keeps its smaller cost-capped defaults, so it is
  // not treated as an upper bound here.
  const minTokens = Math.max(
    limits?.minMaxTokens ?? 1,
    isReasoningModel(model) ? REASONING_MIN_COMPLETION_TOKENS : 1,
  );
  return Math.max(base, minTokens);
}
