import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// Enable WAL mode for better concurrency
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('cache_size = -64000');

// schema
db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  user_id TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_idem_key ON signals(idempotency_key);
`);

// Retry configuration for transient failures
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 10;
const MAX_BACKOFF_MS = 200;
const JITTER_FACTOR = 0.1;

function getRandomJitter() {
  return 1 + (Math.random() - 0.5) * JITTER_FACTOR * 2;
}

function calculateBackoff(attempt) {
  const exponential = Math.min(INITIAL_BACKOFF_MS * Math.pow(2, attempt), MAX_BACKOFF_MS);
  return exponential * getRandomJitter();
}

// failure simulation
function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

function isRetryableError(err) {
  return err.code === 'SQLITE_BUSY' || err.message?.includes('database is locked');
}

async function withRetry(operation, name) {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return operation();
    } catch (err) {
      lastError = err;
      if (!isRetryableError(err)) {
        throw err;
      }
      if (attempt < MAX_RETRIES - 1) {
        const backoffMs = calculateBackoff(attempt);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
    }
  }
  throw lastError;
}

export async function insertSignal(userId, type, payload, idemKey, nowMs) {
  return withRetry(() => {
    maybeFail();
    const stmt = db.prepare(
      'INSERT INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
    );
    return stmt.run(userId, type, String(payload), idemKey || null, nowMs);
  }, 'insertSignal');
}

export async function getByIdemKey(idemKey) {
  return withRetry(() => {
    maybeFail();
    const stmt = db.prepare(
      'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
    );
    return stmt.get(idemKey);
  }, 'getByIdemKey');
}

export async function listSignals(userId, limit) {
  return withRetry(() => {
    maybeFail();
    const stmt = db.prepare(
      'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'
    );
    return stmt.all(userId, limit);
  }, 'listSignals');
}

// Atomic rate limit check and consume
export async function checkAndConsumeRateLimit(userId, limit, nowMs) {
  return withRetry(() => {
    maybeFail();
    
    const windowStart = nowMs - 60000; // 60 second window
    
    // Use transaction for atomicity
    const transaction = db.transaction(() => {
      // Get current bucket
      const getStmt = db.prepare(
        'SELECT request_count, window_start FROM rate_limits WHERE user_id = ?'
      );
      const current = getStmt.get(userId);
      
      if (!current || current.window_start < windowStart) {
        // New window or expired window
        const upsertStmt = db.prepare(`
          INSERT INTO rate_limits (user_id, window_start, request_count, updated_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            window_start = excluded.window_start,
            request_count = 1,
            updated_at = excluded.updated_at
        `);
        upsertStmt.run(userId, nowMs, nowMs);
        return { ok: true, remaining: limit - 1, resetMs: nowMs + 60000 };
      } else {
        // Same window - check count
        const newCount = current.request_count + 1;
        const ok = newCount <= limit;
        
        if (ok) {
          const updateStmt = db.prepare(
            'UPDATE rate_limits SET request_count = request_count + 1, updated_at = ? WHERE user_id = ?'
          );
          updateStmt.run(nowMs, userId);
        }
        
        return {
          ok,
          remaining: Math.max(limit - newCount, 0),
          resetMs: current.window_start + 60000
        };
      }
    });
    
    return transaction();
  }, 'checkAndConsumeRateLimit');
}

export function close() {
  db.close();
}
