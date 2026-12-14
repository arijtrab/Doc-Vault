/**
 * 4.7 — Middleware d'observabilité : identifiant de corrélation, journal d'accès JSON,
 * événements de sécurité et métriques. Il OBSERVE les réponses des routes existantes
 * (auth.ts, documents.ts, admin.ts) sans les modifier : aucun conflit avec les lots 1 et 3.
 */
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { detectAttacks } from './detect.js';
import { emailFingerprint, logger, requestContext } from './logger.js';
import { inc, observe, renderMetrics } from './metrics.js';

const LOGIN_PATH = '/api/v1/auth/login';
// Identifiant reçu de NGINX ($request_id) ou d'un client : accepté seulement s'il est court et inoffensif.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Route sous forme de MODÈLE (/api/v1/documents/:id) : cardinalité bornée, aucun identifiant réel. */
function routeTemplate(req: Request): string {
  if (req.route?.path) {
    const p = typeof req.route.path === 'string' ? req.route.path : String(req.route.path);
    return `${req.baseUrl}${p === '/' ? '' : p}` || '/';
  }
  // Requête arrêtée par un middleware de routeur (ex. contrôle d'accès de documents.ts) : on garde le préfixe.
  if (req.baseUrl) return `${req.baseUrl}/*`;
  return 'non_route'; // 404 : aucune route ne correspond
}

export function observability() {
  return (req: Request, res: Response, next: NextFunction) => {
    const incoming = req.get('x-request-id');
    const requestId = incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const started = process.hrtime.bigint();

    requestContext.run({ requestId }, () => {
      // Détection avant traitement : le corps JSON est déjà analysé par express.json().
      const findings = detectAttacks({ query: req.query, body: req.body, path: req.path });
      for (const f of findings) {
        inc('docvault_security_injection_attempts_total', { type: f.type });
        logger.warn('security.attack_signature', {
          attack_type: f.type, signature: f.signature, location: f.location, field: f.field,
          method: req.method, path: req.path, ip: req.ip,
        });
      }

      res.on('finish', () => {
        requestContext.run({ requestId }, () => {
          const status = res.statusCode;
          const seconds = Number(process.hrtime.bigint() - started) / 1e9;
          const route = req.originalUrl.split('?')[0] === LOGIN_PATH ? LOGIN_PATH : routeTemplate(req);
          const userId: string | undefined = res.locals?.user?.id;

          inc('docvault_http_requests_total', { method: req.method, route, status: String(status) });
          observe('docvault_http_request_duration_seconds', { route }, seconds);

          const base = { method: req.method, route, status, ip: req.ip, user_id: userId };
          if (route === LOGIN_PATH && req.method === 'POST' && status === 401) {
            inc('docvault_auth_login_failures_total');
            logger.warn('security.login_failed', { ...base, account: emailFingerprint(req.body?.email) });
          } else if (route === LOGIN_PATH && status === 429) {
            inc('docvault_auth_login_blocked_total');
            logger.warn('security.login_blocked', { ...base, account: emailFingerprint(req.body?.email) });
          } else if (status === 401) {
            inc('docvault_auth_required_total');
            logger.info('security.auth_required', base);
          } else if (status === 403) {
            inc('docvault_access_denied_total');
            logger.warn('security.access_denied', base);
          } else if (status >= 500) {
            inc('docvault_server_errors_total');
          }

          logger.info('http.request', { ...base, duration_ms: Math.round(seconds * 1000), bytes_out: Number(res.getHeader('content-length')) || undefined });
        });
      });

      next();
    });
  };
}

/**
 * Point de collecte Prometheus. Il n'est PAS publié par NGINX (seul /api/ est relayé) :
 * seul un collecteur placé sur le réseau interne (Compose, ou Kubernetes + NetworkPolicy) peut le lire.
 * Si DOCVAULT_METRICS_TOKEN est défini, un jeton Bearer est exigé en plus.
 */
export function metricsHandler(req: Request, res: Response): void {
  const expected = process.env.DOCVAULT_METRICS_TOKEN;
  if (expected && req.get('authorization') !== `Bearer ${expected}`) {
    res.status(401).end();
    return;
  }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(renderMetrics());
}

/** Gestionnaire d'erreurs final : trace complète dans le journal, message générique au client. */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  const e = err as { message?: string; stack?: string; status?: number; type?: string };
  const status = e?.status && e.status >= 400 && e.status < 600 ? e.status : 500;
  logger.error('http.unhandled_error', { status, error: e?.message, error_type: e?.type, stack: e?.stack?.split('\n').slice(0, 6).join(' | ') });
  if (res.headersSent) return;
  res.status(status).json({ error: status >= 500 ? 'Internal server error.' : 'Bad request.' });
}
