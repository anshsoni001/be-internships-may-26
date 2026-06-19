import { checkAndConsumeRateLimit } from './db.js';

const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 5);

/**
 * Check and consume rate limit for a user.
 * Uses database-backed atomic operations for multi-instance safety.
 * 
 * @param {string} userId - The user identifier
 * @param {number} nowMs - Current timestamp in milliseconds (for testing)
 * @returns {Promise<{ok: boolean, remaining: number, resetMs: number}>}
 */
export async function checkAndConsume(userId, nowMs = Date.now()) {
  return checkAndConsumeRateLimit(userId, RATE_LIMIT, nowMs);
}

export function getRateLimit() {
  return RATE_LIMIT;
}
