// 4.6 : résume le rapport JSON de ZAP et relie chaque alerte à une faille du projet (DV-xx).
// Usage : node zap/resume.mjs preuves/zap/out/zap-report.json [--fail-on high|medium|none]
// Code de sortie 1 si une alerte atteint le seuil (sert de contrôle bloquant en CI).
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const failIdx = process.argv.indexOf('--fail-on');
const failOn = failIdx > 0 ? process.argv[failIdx + 1] : 'high';
if (!file) { console.error('Usage : node zap/resume.mjs <zap-report.json> [--fail-on high|medium|none]'); process.exit(2); }

// Identifiants des règles ZAP -> failles documentées dans RAPPORT-PENTEST-STRIDE-OWASP.md
const DV = {
  'DV-06 injection SQL': ['40018', '40019', '40020', '40021', '40022', '40024', '40027', '90018'],
  'DV-07 XSS': ['40012', '40014', '40016', '40017', '40026'],
  'DV-09 CORS permissif': ['40040', '10098'],
  'DV-10 en-têtes de sécurité': ['10020', '10021', '10038', '10035', '10063', '10049', '90004', '10055', '10036', '10037'],
};
const dvOf = (id) => Object.entries(DV).find(([, ids]) => ids.includes(String(id)))?.[0] ?? '—';
const RISK = { 3: 'High', 2: 'Medium', 1: 'Low', 0: 'Info' };
const LEVEL = { high: 3, medium: 2, none: 99 };

const report = JSON.parse(readFileSync(file, 'utf8'));
const alerts = (report.site || []).flatMap((s) => s.alerts || []);
alerts.sort((a, b) => Number(b.riskcode) - Number(a.riskcode));

const counts = { High: 0, Medium: 0, Low: 0, Info: 0 };
console.log('Risque  | Règle  | Faille                       | Alerte (nb d\'URL)');
console.log('--------|--------|------------------------------|-------------------');
for (const a of alerts) {
  const risk = RISK[a.riskcode] ?? a.riskcode;
  counts[risk] = (counts[risk] || 0) + 1;
  const n = (a.instances || []).length || a.count || '';
  console.log(`${risk.padEnd(7)} | ${String(a.pluginid).padEnd(6)} | ${dvOf(a.pluginid).padEnd(28)} | ${a.alert} (${n})`);
}
const confirmed = [...new Set(alerts.map((a) => dvOf(a.pluginid)).filter((d) => d !== '—'))];
console.log(`\nTotal : ${counts.High} High, ${counts.Medium} Medium, ${counts.Low} Low, ${counts.Info} Info`);
console.log(`Failles du projet confirmées dynamiquement : ${confirmed.length ? confirmed.join(', ') : 'aucune'}`);

const worst = Math.max(-1, ...alerts.map((a) => Number(a.riskcode)));
if (worst >= (LEVEL[failOn] ?? 3)) {
  console.log(`\nÉCHEC : au moins une alerte de niveau ${failOn} ou plus.`);
  process.exit(1);
}
