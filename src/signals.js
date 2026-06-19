import { insertSignal, getByIdemKey, listSignals } from './db.js';
import { checkAndConsume } from './rateLimit.js';

function nowMs() {
  return Date.now();
}

/**
 * POST /v1/signals - Create a new signal
 * 
 * Features:
 * - Rate limiting per userId (atomic database operations)
 * - Idempotency via Idempotency-Key header (database unique constraint)
 * - Retry/backoff for transient DB failures
 * 
 * @param {FastifyRequest} req
 * @param {FastifyReply} reply
 */
export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};

  // Validate request body
  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  // Check rate limit (atomic database operation)
  try {
    const { ok, remaining, resetMs } = await checkAndConsume(userId, nowMs());
    if (!ok) {
      return reply.code(429).send({
        error: 'rate_limited',
        remaining,
        resetMs
      });
    }
  } catch (e) {
    req.log.error({ err: e, ctx: 'rate_limit_check' });
    return reply.code(503).send({ error: 'service_unavailable' });
  }

  // Check for existing idempotency key
  if (idem) {
    try {
      const existing = await getByIdemKey(idem);
      if (existing) {
        // Return cached response for duplicate request
        return reply.code(200).send(existing);
      }
    } catch (e) {
      req.log.error({ err: e, ctx: 'idempotency_check' });
      return reply.code(503).send({ error: 'service_unavailable' });
    }
  }

  // Insert signal (with atomic idempotency via unique constraint)
  try {
    const t = nowMs();
    const info = await insertSignal(userId, type, payload, idem, t);
    
    const response = {
      id: info.lastInsertRowid,
      userId,
      type,
      payload: String(payload),
      idempotencyKey: idem,
      createdAt: t
    };
    
    return reply.code(201).send(response);
  } catch (e) {
    req.log.error({ err: e, ctx: 'insertSignal' });
    
    // Handle UNIQUE constraint violation (concurrent duplicate idempotency key)
    if (e.message?.includes('UNIQUE constraint failed')) {
      try {
        const existing = await getByIdemKey(idem);
        if (existing) {
          return reply.code(200).send(existing);
        }
      } catch (retryErr) {
        req.log.error({ err: retryErr, ctx: 'idempotency_recovery' });
      }
    }
    
    return reply.code(503).send({ error: 'service_unavailable' });
  }
}

/**
 * GET /v1/signals - List signals for a user
 * 
 * @param {FastifyRequest} req
 * @param {FastifyReply} reply
 */
export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};

  if (!userId) {
    return reply.code(400).send({ error: 'missing_userId' });
  }

  const lim = Math.min(Number(limit) || 20, 100);

  try {
    const rows = await listSignals(userId, lim);
    return reply.code(200).send({ items: rows });
  } catch (e) {
    req.log.error({ err: e, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'service_unavailable' });
  }
}
