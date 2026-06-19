import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';
import { randomBytes } from 'crypto';

test('idempotency returns same resource for same key', async (t) => {
  const dbFile = `./data/signals-idem-${randomBytes(4).toString('hex')}.db`;
  const env = {
    ...process.env,
    API_KEY: 'k',
    PORT: '9091',
    DATABASE_URL: dbFile,
    LOG_LEVEL: 'error',
    NODE_ENV: 'test'
  };
  
  const proc = spawn('node', ['src/server.js'], { 
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  
  // Wait for server to start
  await wait(800);

  try {
    const base = 'http://127.0.0.1:9091';
    const idem = 'same-key-' + Date.now();

    const a = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' }
    });
    
    const b = await postJson(`${base}/v1/signals`, {
      headers: { 'x-api-key': 'k', 'Idempotency-Key': idem },
      body: { userId: 'u1', type: 'note', payload: 'x' }
    });

    assert.equal(a.id, b.id, `IDs should match: ${a.id} vs ${b.id}`);
    assert.equal(a.idempotencyKey, b.idempotencyKey, `Idempotency keys should match: ${a.idempotencyKey} vs ${b.idempotencyKey}`);
  } finally {
    proc.kill('SIGTERM');
    await wait(200);
  }
});

async function postJson(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let chunks = '';
      res.on('data', d => chunks += d);
      res.on('end', () => {
        try {
          resolve(JSON.parse(chunks || '{}'));
        } catch (e) {
          reject(new Error(`Failed to parse JSON: ${chunks}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    req.write(data);
    req.end();
  });
}
