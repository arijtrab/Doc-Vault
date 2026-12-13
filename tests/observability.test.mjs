// 4.7 — Tests de l'observabilité : corrélation, journaux sans données sensibles, détections, métriques.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'docvault-obs-test-'));
process.env.DOCVAULT_DB_PATH = join(dataDir, 'test.db');
process.env.DOCVAULT_MASTER_KEY = 'b'.repeat(64);

const [{ default: authRoutes }, { default: documentRoutes }, obs, metrics, { detectAttacks }] = await Promise.all([
  import('../backend/routes/auth.ts'),
  import('../backend/routes/documents.ts'),
  import('../backend/observability/middleware.ts'),
  import('../backend/observability/metrics.ts'),
  import('../backend/observability/detect.ts'),
]);

// Capture des lignes JSON écrites sur stdout/stderr.
const lines = [];
const capture = (stream) => {
  const original = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    const text = String(chunk);
    if (text.startsWith('{')) lines.push(...text.trim().split('\n').map((l) => JSON.parse(l)));
    return original(chunk, ...rest);
  };
};
capture(process.stdout);
capture(process.stderr);

const app = express();
app.use(express.json({ limit: '70mb' }));
app.use(obs.observability());
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/documents', documentRoutes);
app.get('/metrics', obs.metricsHandler);
app.get('/boom', () => { throw new Error('panne simulée'); });
app.use(obs.errorHandler);

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => { lines.length = 0; metrics.resetMetrics(); });

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('chaque réponse porte un identifiant de corrélation, repris dans le journal', async () => {
  const res = await fetch(`${base}/api/v1/documents`);
  const id = res.headers.get('x-request-id');
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.ok(lines.some((l) => l.event === 'http.request' && l.request_id === id));
});

test("l'identifiant transmis par NGINX est conservé, un identifiant malveillant est remplacé", async () => {
  const ok = await fetch(`${base}/api/v1/documents`, { headers: { 'X-Request-Id': 'nginx-abc123def456' } });
  assert.equal(ok.headers.get('x-request-id'), 'nginx-abc123def456');
  const forged = 'x","event":"faux';
  const bad = await fetch(`${base}/api/v1/documents`, { headers: { 'X-Request-Id': forged } });
  assert.notEqual(bad.headers.get('x-request-id'), forged);
  assert.match(bad.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
});

test("un échec de connexion est journalisé et compté, sans mot de passe ni e-mail en clair", async () => {
  await post('/api/v1/auth/register', { name: 'Test', email: 'victime@example.test', password: 'BonMotDePasse1!' });
  lines.length = 0;
  const res = await post('/api/v1/auth/login', { email: 'victime@example.test', password: 'MotDePasseSecretFaux' });
  assert.equal(res.status, 401);
  const failed = lines.find((l) => l.event === 'security.login_failed');
  assert.ok(failed, 'événement security.login_failed attendu');
  assert.match(failed.account, /^[0-9a-f]{12}$/);
  assert.equal(metrics.counterValue('docvault_auth_login_failures_total'), 1);
  const all = JSON.stringify(lines);
  assert.ok(!all.includes('MotDePasseSecretFaux'), 'le mot de passe ne doit jamais être journalisé');
  assert.ok(!all.includes('victime@example.test'), "l'e-mail ne doit pas apparaître en clair");
});

test('la force brute déclenche le blocage (429), journalisé et compté', async () => {
  for (let i = 0; i < 6; i += 1) await post('/api/v1/auth/login', { email: 'cible@example.test', password: `essai${i}` });
  assert.ok(metrics.counterValue('docvault_auth_login_blocked_total') >= 1);
  assert.ok(lines.some((l) => l.event === 'security.login_blocked'));
});

test('une injection SQL (charge utile DV-06) est détectée sans recopier la valeur', async () => {
  await fetch(`${base}/api/v1/documents?query=${encodeURIComponent("' OR 1=1 --")}`);
  const ev = lines.find((l) => l.event === 'security.attack_signature');
  assert.ok(ev);
  assert.equal(ev.attack_type, 'sqli');
  assert.equal(ev.field, 'query');
  assert.ok(!JSON.stringify(lines).includes('1=1'), 'la charge utile ne doit pas être recopiée');
  assert.equal(metrics.counterValue('docvault_security_injection_attempts_total', { type: 'sqli' }), 1);
});

test('détecteur : XSS, traversée, aucun faux positif sur une recherche normale, champs sensibles ignorés', () => {
  assert.equal(detectAttacks({ body: { title: '<img src=x onerror=alert(1)>' } })[0].type, 'xss');
  assert.equal(detectAttacks({ query: { path: '../../etc/passwd' } })[0].type, 'path_traversal');
  assert.equal(detectAttacks({ query: { query: "rapport d'activité 2026" } }).length, 0);
  assert.equal(detectAttacks({ body: { password: "' OR 1=1 --" } }).length, 0);
});

test('les métriques sont exposées au format Prometheus, séries de sécurité initialisées à 0', async () => {
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /# TYPE docvault_auth_login_failures_total counter/);
  assert.match(text, /docvault_security_injection_attempts_total\{type="sqli"\} 0/);
  assert.match(text, /docvault_access_denied_total 0/);
});

test('une erreur interne est journalisée en détail, le client ne reçoit qu\'un message générique', async () => {
  const res = await fetch(`${base}/boom`);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'Internal server error.' });
  assert.ok(lines.some((l) => l.event === 'http.unhandled_error' && l.error === 'panne simulée'));
});
