#!/usr/bin/env bash
# 4.7 — Rejoue des attaques contre NOTRE instance locale pour vérifier la détection
# et dérouler le plan de réponse (INCIDENT-RESPONSE.md).
#
#   bash observability/rejouer-attaques.sh [force-brute|sqli|403|xss|tout] [URL_API]
#
# URL_API par défaut : http://127.0.0.1:8080/api/v1 (application derrière NGINX).
# RÈGLE IMPÉRATIVE : uniquement sur notre propre instance (local ou notre cluster).
# Fonctionne sous Linux, macOS et Git Bash (Windows) : seuls bash, curl, grep et cut sont nécessaires.
set -u

SCENARIO="${1:-tout}"
A="${2:-http://127.0.0.1:8080/api/v1}"
case "$A" in
  http://127.0.0.1*|http://localhost*|http://docvault.local*) ;;
  *) echo "Refusé : $A n'est pas une instance locale (règle : tests offensifs sur notre instance uniquement)."; exit 1 ;;
esac

PASS='LabPass123!'            # mot de passe de TEST, comptes créés pour l'exercice
SUFFIX=$(date +%s)
VICTIME="victime.${SUFFIX}@example.test"
ATTAQUANT="attaquant.${SUFFIX}@example.test"

token_of() { grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4; }
id_of()    { grep -o '"id":"doc-[^"]*"' | head -1 | cut -d'"' -f4; }
req_id()   { grep -i '^x-request-id:' | head -1 | tr -d '\r' | cut -d' ' -f2; }
now()      { date -u +%Y-%m-%dT%H:%M:%SZ; }

register() { curl -s -X POST "$A/auth/register" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$1\",\"email\":\"$2\",\"password\":\"$PASS\"}" | token_of; }

curl -s -o /dev/null -w '' "$A/../health" || { echo "API injoignable sur $A"; exit 1; }
echo "== Préparation $(now) : comptes de test $VICTIME et $ATTAQUANT"
TV=$(register Victime "$VICTIME")
TA=$(register Attaquant "$ATTAQUANT")
[ -n "$TV" ] && [ -n "$TA" ] || { echo "Création des comptes impossible."; exit 1; }

force_brute() {
  echo "== [A] Force brute sur $VICTIME — début $(now)"
  for i in 1 2 3 4 5 6 7; do
    out=$(curl -s -D - -o /dev/null -X POST "$A/auth/login" -H 'Content-Type: application/json' \
      -d "{\"email\":\"$VICTIME\",\"password\":\"essai-faux-$i\"}")
    code=$(printf '%s' "$out" | head -1 | cut -d' ' -f2)
    echo "   tentative $i -> HTTP $code  (request_id $(printf '%s' "$out" | req_id))"
  done
  echo "   attendu : 401 x5 puis 429 ; alerte DocVaultForceBrute sous ~15 s"
}

sqli() {
  echo "== [B] Injection SQL (charge utile DV-06) — $(now)"
  out=$(curl -s -D - -o /dev/null -G "$A/documents" --data-urlencode "query=' OR 1=1 --" -H "Authorization: Bearer $TA")
  echo "   HTTP $(printf '%s' "$out" | head -1 | cut -d' ' -f2)  (request_id $(printf '%s' "$out" | req_id))"
  echo "   attendu : alerte DocVaultInjectionSQL ; événement security.attack_signature dans les journaux"
}

acces_refuses() {
  echo "== [C] Énumération : 12 lectures d'un document d'autrui — $(now)"
  DOC=$(curl -s -X POST "$A/documents" -H "Authorization: Bearer $TV" -H 'Content-Type: application/json' \
    -d '{"title":"Contrat confidentiel","originalFileName":"contrat.txt","fileType":"txt","fileSizeBytes":8,"sensitivity":"Restricted","category":"Operations","fileContentBase64":"VGVzdElET1I="}' | id_of)
  [ -n "$DOC" ] || { echo "   document de test non créé"; return; }
  codes=""
  for i in $(seq 1 12); do codes="$codes $(curl -s -o /dev/null -w '%{http_code}' "$A/documents/$DOC" -H "Authorization: Bearer $TA")"; done
  echo "   codes :$codes"
  echo "   attendu : 403 x12 ; alerte DocVaultAccesRefusesEnSerie"
}

xss() {
  echo "== [D] Contenu de type script (profil) — $(now)"
  curl -s -o /dev/null -w '   HTTP %{http_code}\n' -X PATCH "$A/auth/profile" -H "Authorization: Bearer $TA" \
    -H 'Content-Type: application/json' -d '{"name":"<img src=x onerror=alert(1)>"}'
  echo "   attendu : alerte DocVaultInjectionXSS"
}

case "$SCENARIO" in
  force-brute) force_brute ;;
  sqli) sqli ;;
  403) acces_refuses ;;
  xss) xss ;;
  tout) force_brute; sqli; acces_refuses; xss ;;
  *) echo "Scénario inconnu : $SCENARIO (force-brute | sqli | 403 | xss | tout)"; exit 1 ;;
esac
echo "== Fin $(now). Vérifier : Prometheus http://127.0.0.1:9090/alerts et Grafana http://127.0.0.1:3000"
