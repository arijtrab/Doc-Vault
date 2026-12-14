# Rapport 4.7 — Observabilité et réponse à incident

> Lot 4 · Rawen Toumi · Branche `feat/logs-json`
> Exigence : journaux structurés (identifiant de corrélation, sans donnée sensible) et métriques de
> sécurité ; détecter au moins une attaque dans la télémétrie ; rédiger et dérouler un plan de réponse.
> **Vérification attendue : une attaque rejouée apparaît dans les journaux et déclenche le plan de réponse.**

## 1. Ce qui a été mis en place

| Exigence | Réalisation | Fichiers |
|---|---|---|
| Journaux structurés | Une ligne JSON par événement, côté API et côté NGINX | `backend/observability/logger.ts`, `docker/nginx.conf` |
| Identifiant de corrélation | NGINX génère `$request_id`, le transmet (`X-Request-Id`) ; l'API le reprend dans chaque ligne et le renvoie au client. Un identifiant client mal formé est remplacé (pas d'injection dans les journaux). | `backend/observability/middleware.ts` |
| Sans donnée sensible | Masquage par nom de champ (mot de passe, jeton, clé, contenu…), e-mail remplacé par une empreinte, valeur des entrées suspectes jamais recopiée, chaîne de requête non journalisée par NGINX | `logger.ts`, `detect.ts`, `nginx.conf` |
| Métriques de sécurité | Échecs de connexion, blocages 429, refus 403, 401, tentatives d'injection par type, erreurs 5xx, requêtes et latence par route — au format Prometheus, **sans nouvelle dépendance** | `backend/observability/metrics.ts`, `/metrics` |
| Détection | 5 règles Prometheus (force brute, injection SQL, XSS, série de 403, backend injoignable), testées unitairement | `observability/prometheus/alerts.yml`, `alerts.test.yml` |
| Visualisation | Tableau de bord Grafana « DocVault — Sécurité » provisionné automatiquement | `observability/grafana/` |
| Plan de réponse | 5 phases, 4 scénarios, fiche d'incident | `INCIDENT-RESPONSE.md` |
| Rejeu | Script limité aux instances locales | `observability/rejouer-attaques.sh` |

Choix d'architecture : le middleware **observe** les réponses des routes existantes (`auth.ts`,
`documents.ts`, `admin.ts`) sans les modifier ; seul `backend/index.ts` change (branchement, `/metrics`,
gestionnaire d'erreurs). Aucun conflit avec les corrections des lots 1 et 3, et DV-06/DV-07 restent
volontairement exploitables pour la confirmation par ZAP (règle n° 4 de l'équipe).

`/metrics` n'est pas publié : NGINX ne relaie que `/api/`, et le backend n'a pas de port publié.
Seul Prometheus, sur le réseau interne, peut le lire (sur Kubernetes : à restreindre par NetworkPolicy, lot 2).

## 2. Preuves

| # | Preuve | Résultat obtenu | Fichier |
|---|---|---|---|
| 1 | Tests automatiques (`npm test`) | 9/9 réussis, dont : pas de mot de passe ni d'e-mail dans les journaux, identifiant forgé remplacé, charge SQLi détectée sans être recopiée | `tests/observability.test.mjs` |
| 2 | Tests des règles (`promtool test rules`) | SUCCESS : déclenchement, retombée après 2 min, pas d'alerte pour 2 échecs isolés | `observability/prometheus/alerts.test.yml` |
| 3 | Corrélation de bout en bout | un même `request_id` dans la ligne NGINX et les lignes API d'une requête | *capture à ajouter : `preuves/4.7-correlation.png`* |
| 4 | Attaque rejouée → alerte | `rejouer-attaques.sh tout` : `DocVaultForceBrute`, `DocVaultInjectionSQL`, `DocVaultInjectionXSS`, `DocVaultAccesRefusesEnSerie` en *Firing* en moins de 15 s | *capture à ajouter : `preuves/4.7-alertes-firing.png`* |
| 5 | Tableau de bord | panneaux en rouge pendant l'attaque | *capture à ajouter : `preuves/4.7-grafana.png`* |
| 6 | Aucune donnée sensible | recherche du mot de passe de test, des e-mails, du contenu du document dans tous les journaux après rejeu : 0 occurrence | *sortie à ajouter : `preuves/4.7-recherche-donnees-sensibles.txt`* |
| 7 | Plan de réponse déroulé | fiche INC-2026-001 remplie (scénario A) | `INCIDENT-RESPONSE.md` §6 |

## 3. Réflexion critique — ce que ces contrôles ne prouvent PAS

- **Une détection n'est pas une protection** : DV-06 reste exploitable tant qu'elle n'est pas corrigée ;
  l'alerte permet seulement de réagir vite.
- **Signatures contournables** : encodages et variantes de syntaxe échappent à des expressions régulières ;
  un WAF ou des requêtes paramétrées partout sont les vraies réponses.
- **Faux positifs** possibles sur du texte légitime ; seuils choisis pour une démonstration, à recalibrer
  sur du trafic réel.
- **Compteurs en mémoire** (perdus au redémarrage) et **pas encore de centralisation** des journaux ni de
  notification : prolongements prévus (bonus SIEM avec le lot 2, Alertmanager).
- **Portée** : seules les attaques qui passent par l'API sont vues.

## 4. Usage d'outils d'IA

Un assistant IA (Claude) a produit le code de `backend/observability/`, les tests, la configuration
Prometheus/Grafana, le script de rejeu, `INCIDENT-RESPONSE.md` et ce brouillon. Il a exécuté les tests,
`promtool` et le rejeu des attaques sur une instance locale. Rawen Toumi a relu le code, lancé la pile sur
sa machine, rejoué les attaques, réalisé les captures et rempli la fiche d'incident. *(à compléter et
vérifier par Rawen)*
