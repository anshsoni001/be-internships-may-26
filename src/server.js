import Fastify from 'fastify';
import dotenv from 'dotenv';
import { postSignal, getSignals } from './signals.js';
import { close as closeDb } from './db.js';

dotenv.config();

const API_KEY = process.env.API_KEY || 'change-me';
const PORT = Number(process.env.PORT || 8080);

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL || 'info'
  }
});

// Authentication middleware
app.addHook('onRequest', async (req, reply) => {
  if (req.url === '/healthz') return;
  const key = req.headers['x-api-key'];
  if (!key || key !== API_KEY) {
    reply.code(401).send({ error: 'unauthorized' });
  }
});

// Health check endpoint
app.get('/healthz', async () => {
  return { ok: true, timestamp: Date.now() };
});

// Signal endpoints
app.post('/v1/signals', postSignal);
app.get('/v1/signals', getSignals);

// Graceful shutdown
process.on('SIGTERM', async () => {
  app.log.info('SIGTERM received, shutting down gracefully...');
  await app.close();
  closeDb();
  process.exit(0);
});

process.on('SIGINT', async () => {
  app.log.info('SIGINT received, shutting down gracefully...');
  await app.close();
  closeDb();
  process.exit(0);
});

app.listen({ host: '0.0.0.0', port: PORT }).catch((e) => {
  app.log.error(e);
  process.exit(1);
});

app.log.info(`Server listening on port ${PORT}`);
