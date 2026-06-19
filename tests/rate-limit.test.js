import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';
import { randomBytes } from 'crypto';

test('rate limit: allow 5 per minute, 6th is 429', async (t) => {
  const dbFile = `./data/signals-rl-${randomBytes(4).toString('hex')}.db`;
  const env = {
    ...process.env,
    API_KEY: 'k',
    PORT: '9092',
    RATE_LIMIT_PER_MIN: '5',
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
    const base = 'http://127.0.0.1:9092';
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const code = await postStatus(`${base}/v1/signals`, {
        headers: { 'x-api-key': 'k' },
        body: { userId: 'u1', type: 'note', payload: String(i) }
      });
      statuses.push(code);
    }
    const counts = statuses.reduce((acc, c) => (acc[c] = (acc[c] || 0) + 1, acc), {});
    assert.ok(counts[201] >= 5 || counts[200] >= 5, `Expected at least 5 successful requests, got: ${JSON.stringify(counts)}`);
    assert.ok(counts[429] >= 1, `Expected at least 1 rate limited response, got: ${JSON.stringify(counts)}`);
  } finally {
    proc.kill('SIGTERM');
    await wait(200);
  }
});

async function postStatus(url, { headers, body }) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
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
