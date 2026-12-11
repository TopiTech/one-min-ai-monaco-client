import express from 'express';
import { HttpError } from '../../utils/errors.js';
import { getProvider } from '../../providers/index.js';
import { bindRequestAbortSignal, handleAbortedOrNext } from './utils.js';

const router = express.Router();

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const ALLOWED_KINDS = new Set(['image', 'video', 'llm']);

router.get('/:provider/:kind/:jobId', async (req, res, next) => {
  const { controller, cleanup } = bindRequestAbortSignal(res);
  try {
    const { provider: providerId, kind, jobId } = req.params;
    if (providerId !== '1min' && providerId !== '1forall') {
      return next(new HttpError(400, 'provider must be "1min" or "1forall"', 'INVALID_REQUEST'));
    }
    if (!ALLOWED_KINDS.has(kind)) {
      return next(new HttpError(400, 'kind must be image, video, or llm', 'INVALID_REQUEST'));
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
      return next(new HttpError(400, 'Invalid jobId format', 'INVALID_REQUEST'));
    }

    const provider = getProvider(providerId);
    const job = await provider.getJob(jobId, kind, { signal: controller.signal });
    res.json(job);
  } catch (err) {
    handleAbortedOrNext(err, controller, res, next);
  } finally {
    cleanup();
  }
});

export default router;
