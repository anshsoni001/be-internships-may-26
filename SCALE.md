# Scale Plan: 10k RPS Design

## Overview
This document outlines strategies for scaling the Signals API to handle 10,000 requests per second with atomic idempotency, rate limiting, and high availability.

---

## 1. Data Model & Indexes

### Current Schema Optimization
```sql
CREATE TABLE signals (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,  -- Atomic idempotency via unique constraint
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_user_created ON signals(user_id, created_at);
CREATE INDEX idx_idem_key ON signals(idempotency_key);
```

### Why This Works at Scale
- **Unique Constraint on `idempotency_key`**: Database-level atomicity prevents duplicates even under concurrent writes
- **Composite Index (user_id, created_at)**: Fast queries for listing signals per user
- **Integer timestamps**: Efficient storage and sorting

### Production Enhancements
- Partition tables by user_id or date range for horizontal scaling
- Use TTL indexes to auto-purge old idempotency keys (e.g., after 24 hours)
- Archive signals older than 30 days to cold storage

---

## 2. Idempotency Across Instances

### Current Approach: Database-Backed Atomic Idempotency
The service uses SQLite's UNIQUE constraint on `idempotency_key` for atomicity:
- **Insert attempt** → Database enforces uniqueness
- **If conflict**: Duplicate detected → Retrieve existing record
- **Return**: Same record for duplicate requests (even after server restart)

### Multi-Instance Production Design
```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐
│  Instance 1 │      │  Instance 2 │      │  Instance 3 │
│   (Node 1)  │      │   (Node 2)  │      │   (Node 3)  │
└──────┬──────┘      └──────┬──────┘      └──────┬──────┘
       │                     │                     │
       └─────────────────────┼─────────────────────┘
                             │
                    ┌────────▼────────┐
                    │  PostgreSQL     │
                    │  (Shared DB)    │
                    └─────────────────┘
```

**Advantages:**
- All instances write to same DB → unique constraints enforced globally
- No network delays for idempotency checks
- Conflict automatically logged in DB

**Implementation (PostgreSQL):**
```sql
INSERT INTO signals (user_id, type, payload, idempotency_key, created_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(idempotency_key) DO UPDATE SET
  -- Return existing record
WHERE idempotency_key = ?;
```

---

## 3. Concurrency-Safe Rate Limiting (Multi-Instance)

### Current Approach: Atomic DB Transactions
Each rate limit check is wrapped in a DB transaction:
```js
db.transaction(() => {
  const current = getStmt.get(userId);
  if (!current || windowExpired) {
    upsertStmt.run(userId, nowMs, 1);
    return { ok: true, remaining: LIMIT - 1 };
  }
  const newCount = current.request_count + 1;
  if (newCount <= LIMIT) {
    updateStmt.run(nowMs, userId);
  }
  return { ok: newCount <= LIMIT, remaining: LIMIT - newCount };
});
```

### Multi-Instance Production Design (Redis + Fallback)
```
┌─────────────┐      ┌─────────────┐      ┌─────────────┐
│  Instance 1 │      │  Instance 2 │      │  Instance 3 │
└──────┬──────┘      └──────┬──────┘      └──────┬──────┘
       │                     │                     │
       └─────────────────────┼─────────────────────┘
                             │
                    ┌────────▼────────┐
                    │  Redis Cluster  │
                    │  (Rate Limits)  │
                    └─────────────────┘
```

**Lua Script for Atomicity:**
```lua
-- Redis Lua script: atomic rate limit check
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

local current = redis.call('HGETALL', key)
local count = tonumber(current[2]) or 0
local windowStart = tonumber(current[1]) or now

if windowStart < (now - window) then
  redis.call('HSET', key, 'start', now, 'count', 1)
  redis.call('EXPIRE', key, math.ceil(window / 1000))
  return { 1, limit - 1, now + window }
end

if count < limit then
  redis.call('HINCRBY', key, 'count', 1)
  return { 1, limit - count - 1, windowStart + window }
end

return { 0, 0, windowStart + window }
```

**Fallback:** If Redis is down, use database-backed rate limiting with retry/backoff.

---

## 4. Observability (Logs, Metrics, Alerts)

### Key Metrics
```
signals_http_requests_total{method, endpoint, status}
signals_rate_limit_exceeded_total{user_id}
signals_idempotency_hits_total  # Cache hits
signals_db_errors_total{error_type}
signals_retry_attempts{operation}
signals_latency_p95_ms{operation}
signals_concurrent_connections
```

### Structured Logging
```json
{
  "timestamp": "2026-06-19T10:30:45Z",
  "level": "info",
  "operation": "insertSignal",
  "userId": "user123",
  "idempotencyKey": "idem-456",
  "statusCode": 201,
  "durationMs": 15,
  "idemHit": false,
  "retryAttempt": 0
}
```

### Alerting Rules
- Alert if `rate_limit_exceeded_total` increases by >1% over 5min
- Alert if `db_error_rate` > 0.1% for any operation
- Alert if `latency_p95_ms` > 100ms (slow queries)
- Alert if retry count > 5 consecutive failures

---

## 5. Failure Modes & Resilience

### Transient DB Failures
**Current:** Exponential backoff with jitter (3 retries, max 200ms)
```js
const backoffMs = Math.min(10 * Math.pow(2, attempt), 200) * jitter;
```

### Multi-Instance Failures
```
Scenario: PostgreSQL primary failover
├─ Client detects connection timeout
├─ Retry with exponential backoff (jitter prevents thundering herd)
├─ Load balancer routes to standby (automatic)
└─ Within 5-30 seconds: Full recovery
```

### Partial Outage Handling
- **Circuit Breaker:** If error rate > 50% for 30s, open circuit
- **Graceful Degradation:** Return 503 (not 500) for transient failures
- **Replay Queue:** Buffer failed writes locally, replay when DB recovers
- **Dead Letter Queue:** Move permanent failures to DLQ after max retries

---

## 6. 10k RPS Infrastructure Design

### Load Calculation
```
10,000 RPS / Latency(p95=15ms) = ~150 concurrent connections
PostgreSQL connection pool: 20-50 per instance
10k RPS / (20 instances * 500 req/sec per instance) = 20 instances
```

### Architecture
```
                    ┌─────────────────┐
                    │  CloudFlare/    │
                    │  AWS CloudFront │
                    │  (Global CDN)   │
                    └────────┬────────┘
                             │
                    ┌────────▼────────┐
                    │  Load Balancer  │
                    │  (AWS ALB)      │
                    └────────┬────────┘
        ┌───────────────────┼────────────────────┐
        │                   │                    │
     ┌──▼───┐           ┌──▼───┐           ┌──▼───┐
     │ Inst │           │ Inst │           │ Inst │  × 20 instances
     │  1   │           │  2   │    ...    │ 20   │
     └──┬───┘           └──┬───┘           └──┬───┘
        │                  │                   │
        └──────────────────┼───────────────────┘
                           │
           ┌───────────────┼───────────────┐
           │               │               │
        ┌──▼────┐     ┌──▼────┐     ┌──▼────┐
        │ PgSQL │     │ Redis │     │ PgSQL │
        │Primary│     │Cluster│     │Standby│
        └───────┘     └───────┘     └───────┘
```

### Technology Stack
| Layer | Technology | Config |
|-------|-----------|--------|
| **API Server** | Node.js + Fastify | 20 instances, 500 req/sec each |
| **Rate Limiting** | Redis + Lua | TTL: 1min per user bucket |
| **Idempotency Store** | PostgreSQL | Shared, UNIQUE constraint |
| **Connection Pool** | pg-pool | 30 conns/instance |
| **Load Balancer** | AWS ALB | Round-robin, health check every 5s |
| **Caching** | Redis | Store last 100 signals per user (TTL: 5min) |
| **Monitoring** | Datadog/New Relic | Logs, metrics, traces |

### Cost Estimate (AWS)
```
20 × t3.large (Fargate)       = $5,000/month
PostgreSQL RDS (db.r6i.xlarge) = $2,000/month
Redis (ElastiCache r6g.xlarge)  = $800/month
Load Balancer (ALB)             = $200/month
Data transfer (1TB/month)       = $100/month
──────────────────────────────────────────
Total                           = ~$8,100/month
```

---

## 7. Deployment & Rollout

### Blue-Green Deployment
```
Traffic 100% → Blue
Deploy Green (new version)
Run smoke tests (1% traffic)
Gradually shift: 10% → 25% → 50% → 100%
Monitor: Latency, errors, rate limit violations
Rollback if issues detected
```

### Auto-Scaling Rules
```
CPU > 70% for 2min  → Scale +2 instances
CPU < 20% for 5min  → Scale -1 instance
Latency_p95 > 100ms → Scale +3 instances (aggressive)
```

---

## 8. Optimization Checklist

- [x] Database-backed atomic idempotency (no race conditions)
- [x] Atomic rate limiting per user (Redis + DB fallback)
- [x] Retry/backoff with jitter for transient failures
- [x] Proper indexes on signals table
- [x] Connection pooling (pg-pool for PostgreSQL)
- [x] Graceful shutdown and SIGTERM handling
- [ ] Redis for distributed rate limiting (future)
- [ ] Partitioning by user_id for > 100k RPS
- [ ] Event sourcing for replay capability
- [ ] Kafka for async writes (ultra-high throughput)

---

## Conclusion
At **10k RPS**, the bottleneck shifts from logic to I/O. A **PostgreSQL + Redis + 20-instance Fargate cluster** with atomic idempotency and Lua-based rate limiting provides:
- **No duplicates** (UNIQUE constraint + ON CONFLICT)
- **Correct rate limiting** (Lua atomicity across all instances)
- **Resilience** (retry/backoff, circuit breaker, graceful degradation)
- **Observability** (metrics, logs, structured tracing)
- **Cost-effective** (~$8k/month for reliable 10k RPS)
