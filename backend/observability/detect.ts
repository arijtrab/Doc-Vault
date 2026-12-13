/**
 * 4.7 — Détection de tentatives d'attaque dans les entrées (paramètres d'URL et champs JSON courts).
 *
 * Ce module DÉTECTE et SIGNALE ; il ne bloque rien et ne modifie pas la requête.
 * (Ne pas corriger DV-06/DV-07 avant leur confirmation par ZAP : règle n° 4 de l'équipe.)
 * Il ne journalise jamais la valeur saisie : seulement le type d'attaque, l'emplacement et le NOM du champ.
 *
 * Limites connues (à citer dans la réflexion critique) : signatures simples, contournables par
 * encodage ou obfuscation ; faux positifs possibles sur du texte légitime contenant ces motifs.
 */
import type { ATTACK_TYPES } from './metrics.js';

export type AttackType = (typeof ATTACK_TYPES)[number];

export interface Finding {
  type: AttackType;
  location: 'query' | 'body' | 'path';
  field: string;
  signature: string;
}

const SIGNATURES: { type: AttackType; name: string; re: RegExp }[] = [
  // Injection SQL : tautologies, commentaires de fin, UNION, empilement, temporisation.
  { type: 'sqli', name: 'tautology', re: /'\s*(or|and)\s+('?\w+'?\s*=\s*'?\w+'?|\d+\s*=\s*\d+|true|false)/i },
  { type: 'sqli', name: 'comment_terminator', re: /'\s*(--|#|\/\*)/ },
  { type: 'sqli', name: 'union_select', re: /\bunion\b[\s\S]{0,20}\bselect\b/i },
  { type: 'sqli', name: 'stacked_query', re: /;\s*(drop|delete|insert|update|alter|create)\b/i },
  { type: 'sqli', name: 'time_based', re: /\b(sleep|benchmark|pg_sleep|waitfor\s+delay)\s*\(/i },
  { type: 'sqli', name: 'sqlite_schema', re: /\bsqlite_(master|schema)\b/i },
  // XSS : balises/attributs exécutables.
  { type: 'xss', name: 'script_tag', re: /<\s*script\b/i },
  { type: 'xss', name: 'event_handler', re: /<[^>]+\bon[a-z]+\s*=/i },
  { type: 'xss', name: 'javascript_uri', re: /javascript\s*:/i },
  // Traversée de répertoire.
  { type: 'path_traversal', name: 'dot_dot_slash', re: /(\.\.[\\/])|(%2e%2e(%2f|%5c))/i },
  // Injection de commande.
  { type: 'command_injection', name: 'shell_metachar', re: /[;&|`]\s*(cat|ls|id|whoami|curl|wget|nc|sh|bash)\b|\$\([^)]*\)/i },
];

// Champs jamais inspectés : secrets (inutile et risqué) et gros contenus (coût, faux positifs).
const SKIPPED_FIELD = /pass(word)?|token|secret|content|data_?url|file|base64|avatar/i;
const MAX_INSPECTED_LENGTH = 2048;
const MAX_FIELDS = 200;

function scan(value: string, location: Finding['location'], field: string, out: Finding[]): void {
  if (value.length > MAX_INSPECTED_LENGTH) return;
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* valeur non encodée */ }
  for (const sig of SIGNATURES) {
    if (sig.re.test(decoded)) {
      out.push({ type: sig.type, location, field, signature: sig.name });
      return; // une seule alerte par champ suffit
    }
  }
}

function walk(node: unknown, location: Finding['location'], path: string, out: Finding[], budget: { n: number }, depth = 0): void {
  if (budget.n-- <= 0 || depth > 5 || node === null || node === undefined) return;
  if (typeof node === 'string') return scan(node, location, path || '(racine)', out);
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) { node.slice(0, 50).forEach((v, i) => walk(v, location, `${path}[${i}]`, out, budget, depth + 1)); return; }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (SKIPPED_FIELD.test(k)) continue;
    walk(v, location, path ? `${path}.${k}` : k, out, budget, depth + 1);
  }
}

export function detectAttacks(input: { query?: unknown; body?: unknown; path?: string }): Finding[] {
  const out: Finding[] = [];
  const budget = { n: MAX_FIELDS };
  walk(input.query, 'query', '', out, budget);
  walk(input.body, 'body', '', out, budget);
  if (input.path) scan(input.path, 'path', '(chemin)', out);
  return out;
}
