# DocVault — Plan de réponse à incident (exigence 4.7)

> Cahier des charges, 4.7 : « Rédiger et dérouler un plan de réponse à incident (détecter, contenir,
> éradiquer, rétablir, apprendre). Vérification : une attaque rejouée apparaît dans les journaux et
> déclenche le plan de réponse. »
>
> Responsable du lot : Rawen Toumi · Dernière mise à jour : voir l'historique Git.
> Règle impérative : les attaques ne sont rejouées **que sur notre propre instance** (local ou notre cluster).

## 1. Chaîne de détection

```
Navigateur ──► NGINX (frontend) ──► API Express (backend) ──► SQLite
                │ génère $request_id   │ middleware 4.7 : request_id, journal JSON,
                │ journal JSON         │ détection de signatures, métriques /metrics
                ▼                      ▼
           stdout (JSON)          stdout/stderr (JSON) ◄── corrélées par request_id
                                       │
                                  Prometheus (collecte toutes les 5 s, règles d'alerte)
                                       │
                                  Grafana (tableau de bord « DocVault — Sécurité »)
```

| Élément | Fichier |
|---|---|
| Journal JSON, masquage des champs sensibles, empreinte d'e-mail | `backend/observability/logger.ts` |
| Identifiant de corrélation, événements de sécurité, métriques | `backend/observability/middleware.ts`, `metrics.ts` |
| Signatures d'attaque (SQLi, XSS, traversée, commande) | `backend/observability/detect.ts` |
| Journal d'accès JSON + transmission de `X-Request-Id` | `docker/nginx.conf` |
| Règles d'alerte et leurs tests unitaires | `observability/prometheus/alerts.yml`, `alerts.test.yml` |
| Tableau de bord | `observability/grafana/dashboards/docvault-securite.json` |
| Rejeu des attaques | `observability/rejouer-attaques.sh` |

**Ce qui n'est jamais journalisé** : mot de passe, jeton de session, clé, en-tête `Authorization`, cookie,
contenu de document, valeur d'une entrée suspecte (seuls le **type** d'attaque et le **nom** du champ sont
écrits), chaîne de requête de l'URL (NGINX n'écrit que `$uri`). Les adresses e-mail sont remplacées par une
empreinte de 12 caractères (`account`), qui permet de compter les échecs sur un même compte sans exposer
l'identité. Prouvé par `tests/observability.test.mjs` et par une recherche dans les journaux après rejeu.

### Événements de sécurité

| Événement (`event`) | Quand | Champs utiles |
|---|---|---|
| `security.login_failed` | 401 sur `POST /api/v1/auth/login` | `account`, `ip`, `request_id` |
| `security.login_blocked` | 429 (seuil DV-04 atteint) | `account`, `ip` |
| `security.access_denied` | toute réponse 403 | `route`, `user_id`, `ip` |
| `security.auth_required` | 401 hors connexion (jeton absent ou expiré) | `route`, `ip` |
| `security.attack_signature` | entrée correspondant à une signature | `attack_type`, `signature`, `field`, `path` |
| `http.unhandled_error` | erreur non gérée (500) | `error`, `stack` (le client ne reçoit qu'un message générique) |
| `http.request` / `http.access` | chaque requête (backend / NGINX) | `route`/`uri`, `status`, `duration_ms`, `request_id` |

## 2. Règles de détection et justification des seuils

| Alerte | Condition | Gravité | Pourquoi ce seuil |
|---|---|---|---|
| `DocVaultForceBrute` | ≥ 5 échecs de connexion **ou** ≥ 1 blocage 429 en 2 min | critique | 5 = seuil de blocage de l'application (DV-04) : l'alerte se lève au moment où l'application bloque. Un utilisateur qui se trompe 2 fois ne déclenche rien (testé). |
| `DocVaultInjectionSQL` | ≥ 1 signature SQLi en 5 min | critique | Aucune recherche légitime ne contient `' OR 1=1 --` : une seule occurrence est une attaque. DV-06 est exploitable tant qu'elle n'est pas corrigée. |
| `DocVaultInjectionXSS` | ≥ 1 signature XSS en 5 min | avertissement | Balise ou attribut exécutable dans un champ texte ; dangereux tant que DV-07 n'est pas corrigée. |
| `DocVaultAccesRefusesEnSerie` | ≥ 10 réponses 403 en 2 min | avertissement | Un utilisateur légitime reçoit rarement plus de quelques 403 ; une série signale une énumération d'identifiants de documents (tentative d'IDOR, cf. DV-02). |
| `DocVaultBackendInjoignable` | `up == 0` pendant 1 min | critique | Panne ou déni de service : plus aucune télémétrie. |

Les règles sont testées par `promtool test rules observability/prometheus/alerts.test.yml`
(déclenchement attendu, retombée après l'attaque, absence de faux positif).

## 3. Rôles et gravité

| Rôle | Qui (exercice) | Responsabilité |
|---|---|---|
| Responsable de l'incident | Rawen Toumi | décide des actions, tient la chronologie |
| Analyste | membre de garde | lit les journaux et métriques, qualifie l'alerte |
| Développeur | responsable de la faille (lots 1 et 3) | corrige le code (éradication) |
| Communication | coordination (Arij Trabelsi) | informe l'équipe, et les utilisateurs touchés le cas échéant |

| Gravité | Exemple | Délai de prise en charge (cible) |
|---|---|---|
| Critique | injection SQL réussie, force brute en cours | immédiat (< 15 min) |
| Avertissement | série de 403, tentative de XSS | dans la journée |

## 4. Les cinq phases (procédure commune)

1. **Détecter** — une alerte passe à *Firing* (Prometheus `/alerts`, tableau de bord Grafana). Noter
   l'heure, relever les `request_id`, l'`ip` et l'`account` dans les journaux. Qualifier : vrai positif ?
2. **Contenir** — limiter les dégâts sans détruire les preuves : bloquer la source, suspendre le compte
   attaquant, invalider les sessions, isoler si nécessaire. **Sauvegarder les journaux avant toute action.**
3. **Éradiquer** — supprimer la cause : corriger la faille, retirer l'accès de l'attaquant, changer les
   secrets éventuellement exposés.
4. **Rétablir** — remettre le service en état normal, vérifier (tests de `TEST-PLAN.md`, rejeu de l'attaque :
   elle doit échouer et rester détectée), surveiller de près pendant 24 h.
5. **Apprendre** — retour d'expérience sous 48 h : chronologie, cause racine, ce qui a bien ou mal
   fonctionné, actions d'amélioration avec responsable et échéance.

### Commandes utiles

```bash
# Sauvegarder les journaux (preuves) — Compose
docker compose logs --no-color --timestamps > preuves/4.7-journaux-$(date -u +%Y%m%dT%H%M%SZ).txt

# Suivre les événements de sécurité en direct
docker compose logs -f backend | grep '"event":"security\.'

# Retrouver tout le parcours d'une requête (NGINX + API) par son identifiant
docker compose logs frontend backend | grep '<request_id>'

# Kubernetes (lot 2) : mêmes recherches
kubectl -n docvault logs deploy/backend | grep '"event":"security\.'
```

## 5. Scénarios

### Scénario A — Force brute sur la connexion

| Phase | Actions |
|---|---|
| Détecter | Alerte `DocVaultForceBrute`. Dans les journaux : rafale de `security.login_failed` avec le même `account` et/ou la même `ip`, puis `security.login_blocked`. Panneaux « Échecs de connexion » et « Blocages 429 » en rouge. |
| Contenir | Vérifier que l'application bloque bien (429, fenêtre de 15 min, DV-04). Si l'attaque vient d'une IP : la bloquer à l'entrée (`deny <ip>;` dans `docker/nginx.conf`, ou NetworkPolicy/Ingress sur Kubernetes). Si l'attaque est distribuée : suspendre temporairement le compte visé (`PATCH /api/v1/admin/users/<id>/status` → `suspended`), ce qui invalide l'accès. |
| Éradiquer | Si une connexion a réussi pendant l'attaque (`http.request` 200 sur `/auth/login` pour ce compte) : réinitialiser le mot de passe, supprimer toutes les sessions du compte, vérifier son journal d'audit. |
| Rétablir | Réactiver le compte avec un nouveau mot de passe ; vérifier qu'une connexion normale fonctionne ; surveiller le compteur d'échecs 24 h. |
| Apprendre | Le seuil par e-mail (5) et par IP (20) a-t-il suffi ? Pistes : double authentification obligatoire pour les administrateurs, délai progressif, alerte envoyée à l'utilisateur visé. |

### Scénario B — Injection SQL

| Phase | Actions |
|---|---|
| Détecter | Alerte `DocVaultInjectionSQL`. Événement `security.attack_signature` (`attack_type: sqli`, `field: query`, `path: /api/v1/documents`), relié par `request_id` à la ligne `http.request` (statut, `bytes_out` : une réponse volumineuse indique une extraction réussie) et à la ligne NGINX. |
| Contenir | Suspendre le compte authentifié qui a envoyé la requête (`user_id`) et supprimer ses sessions ; bloquer l'IP source. Si la faille est confirmée exploitable : désactiver temporairement la recherche (ou filtrer le paramètre `query` à l'entrée) en attendant le correctif. |
| Éradiquer | Corriger DV-06 : requête paramétrée dans `backend/routes/documents.ts` (lot 3). Vérifier avec `TEST-PLAN.md` et ZAP que la faille a disparu ; Semgrep repasse au vert. Évaluer les données exposées (documents renvoyés) et, si des données sensibles ont fuité, prévenir les propriétaires. |
| Rétablir | Réactiver la recherche corrigée, rejouer l'attaque : la réponse ne doit plus contenir les documents d'autrui, **et l'alerte doit toujours se lever** (la détection reste utile après correction). |
| Apprendre | Semgrep signalait la requête construite par concaténation : pourquoi une exception a-t-elle été acceptée ? Règle : une exception Semgrep sur une injection doit avoir une échéance courte et une détection compensatoire. |

**Constat de l'exercice (13/12/2026)** : la charge `' OR 1=1 --` est détectée (alerte en < 15 s) mais
n'extrait rien (`bytes_out: 2`, réponse `[]`) : la requête reste injectable (DV-06), mais le filtrage par
document ajouté par la correction de DV-02 retire les documents d'autrui avant la réponse — défense en
profondeur. Une injection « à l'aveugle » (booléenne ou temporelle) reste possible, et la détection la
signale aussi. La ligne DV-06 de `TEST-PLAN.md` (« tous les documents ») est donc à mettre à jour.

### Scénario C — Série d'accès refusés

| Phase | Actions |
|---|---|
| Détecter | Alerte `DocVaultAccesRefusesEnSerie`. Événements `security.access_denied` répétés avec le même `user_id`, sur `/api/v1/documents/*` : le compte essaie des identifiants de documents qui ne sont pas à lui. |
| Contenir | Les contrôles d'accès (DV-02 corrigée) bloquent déjà : 403. Suspendre le compte s'il s'agit d'une énumération manifeste. |
| Éradiquer | Vérifier qu'aucune réponse 200 n'a été obtenue sur un document d'autrui pendant la série (rechercher `http.request` 200 pour ce `user_id`). Si oui : traiter comme une fuite de données. |
| Rétablir | Réactiver le compte après échange avec l'utilisateur, ou le supprimer. |
| Apprendre | Les identifiants de documents sont-ils devinables ? (ils sont aléatoires : `doc-<uuid>`, ce qui limite l'énumération). |

### Scénario D — Autres signatures (XSS, traversée, commande)

Même déroulé : qualifier (vrai ou faux positif : un champ texte peut contenir légitimement `<`), contenir
(suspendre le compte), éradiquer (corriger l'affichage pour DV-07, lot 3), rétablir, apprendre.

## 6. Exercice : déroulé sur une attaque rejouée

Procédure de démonstration (soutenance) :

```bash
mkdir -p secrets && openssl rand -base64 24 > secrets/grafana_admin_password
docker compose -f compose.yaml -f compose.observability.yaml up --build -d
bash observability/rejouer-attaques.sh force-brute      # puis : sqli, 403, xss, ou tout
# Prometheus http://127.0.0.1:9090/alerts  ·  Grafana http://127.0.0.1:3000
```

### Fiche d'incident (à remplir pendant l'exercice)

| Champ | Valeur |
|---|---|
| Identifiant | INC-2026-001 |
| Scénario | A — Force brute sur la connexion (exercice, attaque rejouée par `rejouer-attaques.sh`) |
| Début de l'attaque (UTC) | 2026-12-13 17:00:13 |
| Détecté le (UTC) | 2026-12-13 17:00:21 — alerte `DocVaultForceBrute` (Firing) |
| `request_id` première / dernière tentative | `c0a994367eb2b30eec020062ee3f2698` / `aa9691d092ba5c0ad5940180e7806aca` |
| Compte visé / IP source | empreinte `ed7f6af9c65f` (1 seul compte, 5 échecs) / 172.23.0.1 |
| Contenu le (UTC) — action | 2026-12-13 17:00:14 — blocage automatique 429 dès la 6e tentative (seuil DV-04), compte verrouillé 15 min |
| Éradiqué — vérification | aucune connexion réussie pendant l'attaque (0 ligne login/200 dans les journaux) : pas de compromission, aucun mot de passe à réinitialiser |
| Rétabli le (UTC) — vérification | 2026-12-13 18:24:18 — connexion légitime de la victime acceptée (HTTP 200) après la fenêtre de verrouillage ; tableau de bord revenu à 0, aucune alerte active |
| Durée de détection (attaque → alerte) | 8 secondes (cible < 15 s atteinte) |
| Leçons retenues | Détection et blocage efficaces. Limite : une attaque répartie sur plusieurs comptes et IP (« password spraying ») resterait sous le seuil par compte — pistes : alerte sur le total des échecs toutes cibles confondues, double authentification. Si Prometheus s'arrête, plus aucune alerte (coupure observée de 6 min pendant l'exercice) : surveiller la surveillance. |
| Preuves (`preuves/`, hors Git) | `4.7-rejeu-attaques.txt`, `4.7-alertes-firing.png`, `4.7-grafana.png`, `4.7-correlation.txt`, `4.7-journaux.txt`, `4.7-retour-normal.png` |

## 7. Limites (pour la réflexion critique)

- Les signatures sont simples : un attaquant peut les contourner (encodages, variantes, commentaires SQL
  internes). La détection **complète** la correction des failles, elle ne la remplace pas.
- Faux positifs possibles sur du texte légitime (un document intitulé « union select committee »).
- Métriques en mémoire : remises à zéro au redémarrage du backend ; avec plusieurs réplicas, chaque pod a
  ses propres compteurs (Prometheus les additionne, les règles utilisent `increase` par série).
- Pas encore de centralisation des journaux (bonus SIEM avec le lot 2 : Loki dans le cluster) ni de
  notification automatique (Alertmanager vers une messagerie) : l'alerte est visible dans Prometheus et Grafana.
- La détection voit les attaques sur l'API ; une attaque qui ne passe pas par l'API (accès direct à la base,
  au volume) n'est pas couverte.
