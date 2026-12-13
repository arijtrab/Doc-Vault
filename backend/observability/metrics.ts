/**
 * 4.7 — Métriques de sécurité au format d'exposition texte Prometheus.
 *
 * Implémentation volontairement SANS dépendance (pas de prom-client) : aucune nouvelle
 * bibliothèque à analyser par Trivy, aucun impact sur l'image distroless ni sur les lockfiles.
 *
 * Les étiquettes ont une cardinalité bornée : la route est le MODÈLE Express
 * (/api/v1/documents/:id), jamais l'URL réelle, et aucune donnée utilisateur n'y figure.
 */
type Labels = Record<string, string>;

const HELP: Record<string, string> = {
  docvault_http_requests_total: 'Requêtes HTTP traitées, par méthode, route (modèle) et code de statut.',
  docvault_http_request_duration_seconds: 'Durée de traitement des requêtes HTTP.',
  docvault_auth_login_failures_total: 'Échecs de connexion (HTTP 401 sur /api/v1/auth/login).',
  docvault_auth_login_blocked_total: 'Connexions refusées par le seuil anti-force brute (HTTP 429).',
  docvault_access_denied_total: 'Accès refusés (HTTP 403).',
  docvault_auth_required_total: 'Requêtes sans authentification valide (HTTP 401 hors connexion).',
  docvault_security_injection_attempts_total: "Entrées correspondant à une signature d'attaque, par type.",
  docvault_server_errors_total: 'Erreurs serveur (HTTP 5xx).',
};

// Types d'attaque détectés (voir detect.ts). Les séries sont créées à 0 dès le démarrage :
// sans cela, la PREMIÈRE tentative d'un type ne serait jamais vue par increase() côté Prometheus
// (une série qui apparaît directement à 1 n'a pas de point de départ).
export const ATTACK_TYPES = ['sqli', 'xss', 'path_traversal', 'command_injection'] as const;

const TYPES: Record<string, 'counter' | 'histogram'> = {
  docvault_http_request_duration_seconds: 'histogram',
};

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

const startTime = Date.now();
const counters = new Map<string, Map<string, { labels: Labels; value: number }>>();
const histograms = new Map<string, Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>>();

const key = (labels: Labels) =>
  Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(',');

const escapeLabel = (v: string) => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

const fmt = (labels: Labels) => {
  const entries = Object.entries(labels);
  return entries.length ? `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}` : '';
};

export function inc(name: string, labels: Labels = {}, by = 1): void {
  let series = counters.get(name);
  if (!series) counters.set(name, (series = new Map()));
  const k = key(labels);
  const cur = series.get(k);
  if (cur) cur.value += by;
  else series.set(k, { labels, value: by });
}

export function observe(name: string, labels: Labels, seconds: number): void {
  let series = histograms.get(name);
  if (!series) histograms.set(name, (series = new Map()));
  const k = key(labels);
  let h = series.get(k);
  if (!h) series.set(k, (h = { labels, counts: BUCKETS.map(() => 0), sum: 0, count: 0 }));
  BUCKETS.forEach((b, i) => { if (seconds <= b) h!.counts[i] += 1; });
  h.sum += seconds;
  h.count += 1;
}

/** Valeur courante d'un compteur (utilisée par les tests). */
export function counterValue(name: string, labels: Labels = {}): number {
  return counters.get(name)?.get(key(labels))?.value ?? 0;
}

export function resetMetrics(): void {
  counters.clear();
  histograms.clear();
  initSeries();
}

export function renderMetrics(): string {
  const lines: string[] = [];
  const names = new Set([...Object.keys(HELP), ...counters.keys(), ...histograms.keys()]);
  for (const name of names) {
    const type = TYPES[name] || 'counter';
    lines.push(`# HELP ${name} ${HELP[name] || name}`);
    lines.push(`# TYPE ${name} ${type}`);
    if (type === 'counter') {
      const series = counters.get(name);
      if (!series || series.size === 0) lines.push(`${name} 0`);
      else for (const { labels, value } of series.values()) lines.push(`${name}${fmt(labels)} ${value}`);
    } else {
      for (const h of histograms.get(name)?.values() ?? []) {
        BUCKETS.forEach((b, i) => lines.push(`${name}_bucket${fmt({ ...h.labels, le: String(b) })} ${h.counts[i]}`));
        lines.push(`${name}_bucket${fmt({ ...h.labels, le: '+Inf' })} ${h.count}`);
        lines.push(`${name}_sum${fmt(h.labels)} ${h.sum}`);
        lines.push(`${name}_count${fmt(h.labels)} ${h.count}`);
      }
    }
  }
  lines.push('# HELP docvault_process_start_time_seconds Heure de démarrage du processus (epoch).');
  lines.push('# TYPE docvault_process_start_time_seconds gauge');
  lines.push(`docvault_process_start_time_seconds ${Math.floor(startTime / 1000)}`);
  return `${lines.join('\n')}\n`;
}

function initSeries(): void {
  for (const name of Object.keys(HELP)) if ((TYPES[name] || 'counter') === 'counter') inc(name, {}, 0);
  counters.delete('docvault_security_injection_attempts_total');
  for (const type of ATTACK_TYPES) inc('docvault_security_injection_attempts_total', { type }, 0);
  counters.delete('docvault_http_requests_total');
}

initSeries();
