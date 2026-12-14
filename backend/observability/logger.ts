/**
 * 4.7 — Journalisation structurée (une ligne JSON par événement, sur la sortie standard).
 *
 * Règles (cahier des charges + règle n° 7 de l'équipe) :
 *  - chaque ligne porte l'identifiant de corrélation de la requête en cours (request_id) ;
 *  - aucune valeur sensible : mot de passe, jeton, clé, cookie, contenu de document ne sont jamais écrits.
 *    Les champs dont le NOM est sensible sont remplacés par "[MASQUÉ]" avant l'écriture, quel que soit
 *    l'appelant (défense en profondeur si un futur appel passe un objet trop large) ;
 *  - une adresse e-mail n'est jamais écrite en clair : on écrit une empreinte courte (emailFingerprint),
 *    suffisante pour corréler plusieurs échecs sur un même compte sans révéler l'identité.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface RequestContext {
  requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[(process.env.DOCVAULT_LOG_LEVEL as LogLevel) || 'info'] ?? LEVELS.info;

// Noms de champs dont la valeur ne doit JAMAIS apparaître dans un journal.
const SENSITIVE_KEY = /pass(word)?|pwd|secret|token|authorization|cookie|session|api[-_]?key|master[-_]?key|^key$|content|data_?url|file_?data|base64|body/i;
const MAX_STRING = 300;

function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[tronqué]` : value;
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[objet trop profond]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitize(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[MASQUÉ]' : sanitize(v, depth + 1);
  }
  return out;
}

/** Empreinte non réversible d'une adresse e-mail (corrélation sans exposer la donnée personnelle). */
export function emailFingerprint(email: string): string {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return '';
  return createHash('sha256').update(`docvault-log:${normalized}`).digest('hex').slice(0, 12);
}

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  if (LEVELS[level] < minLevel) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    service: 'docvault-backend',
    event,
    request_id: currentRequestId(),
    ...(sanitize(fields) as Record<string, unknown>),
  };
  const text = JSON.stringify(line);
  if (level === 'error' || level === 'warn') process.stderr.write(`${text}\n`);
  else process.stdout.write(`${text}\n`);
}

export const logger = {
  debug: (event: string, fields?: Record<string, unknown>) => log('debug', event, fields),
  info: (event: string, fields?: Record<string, unknown>) => log('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => log('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => log('error', event, fields),
};
