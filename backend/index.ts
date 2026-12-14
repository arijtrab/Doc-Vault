import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.js';
import documentRoutes from './routes/documents.js';
import adminRoutes from './routes/admin.js';
import { db } from '../database/db.js';
import { loadMasterKey } from '../security/runtimeKeys.js';
import { errorHandler, metricsHandler, observability } from './observability/middleware.js';
import { logger } from './observability/logger.js';

// 4.4: the master key is supplied at runtime (mounted secret file); startup fails without it.
const masterKey = loadMasterKey();

const app = express();
// DV-11 fix: trust exactly one proxy hop (NGINX, which overwrites X-Forwarded-For); req.ip is then the real client.
// Safe only because the API is not published: clients can reach it through NGINX alone.
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || '127.0.0.1';
const containerLab = process.env.DOCVAULT_DOCKER_LAB === 'true';
if (!['127.0.0.1', '::1', 'localhost'].includes(HOST) && !(containerLab && HOST === '0.0.0.0')) {
  throw new Error('Pentest lab is restricted to loopback interfaces.');
}

// INTENTIONAL LAB FLAWS: unrestricted CORS and omitted security response headers.
// DV-09 : n'autoriser que des origines connues (liste blanche) au lieu de refléter toute origine.
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://127.0.0.1:8080,http://localhost:8080')
  .split(',').map((o) => o.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    // Pas d'en-tête Origin (même origine, curl, appli mobile) : autorisé. Sinon, seulement la liste blanche.
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  credentials: true,
}));
app.use(express.json({ limit: '70mb' }));
app.use(express.urlencoded({ extended: true }));
// 4.7: correlation id + JSON access log + security events + metrics (observes the routes, does not change them).
app.use(observability());

// API Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/admin', adminRoutes);

// Health check
app.get('/api/health', (_req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ status: 'ok', timestamp: new Date().toISOString(), database: 'SQLite (better-sqlite3)' });
  } catch {
    res.status(503).json({ status: 'unavailable', timestamp: new Date().toISOString() });
  }
});

// 4.7: Prometheus scrape endpoint. NGINX only relays /api/, so this path is reachable from the internal network only.
app.get('/metrics', metricsHandler);

// 4.7: last handler — full error in the JSON log, generic message to the client.
app.use(errorHandler);

// Start server
app.listen(PORT, HOST, () => {
  logger.info('server.started', {
    port: PORT,
    database: process.env.DOCVAULT_DB_PATH || 'database/data/docvault.db',
    // fingerprint only: the key value is never logged
    key_version: masterKey.version,
    key_fingerprint: masterKey.fingerprint,
  });
});

export default app;
