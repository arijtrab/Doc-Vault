#!/usr/bin/env bash
# 4.6 : scan ZAP authentifié contre NOTRE instance DocVault (pile Compose locale).
# Règle impérative du cahier des charges : uniquement notre propre application, en local.
#
# Usage (racine du dépôt, pile lancée avec "docker compose up -d --build") :
#   bash zap/scan-authentifie.sh            # rapport dans preuves/zap/out/
#   FAIL_ON=none bash zap/scan-authentifie.sh   # ne pas échouer (premier scan "avant correction")
set -euo pipefail
export MSYS_NO_PATHCONV=1

PUBLIC_URL="${PUBLIC_URL:-http://127.0.0.1:8080}"   # pour préparer le compte depuis l'hôte
ZAP_IMAGE="${ZAP_IMAGE:-ghcr.io/zaproxy/zaproxy:stable}"
FAIL_ON="${FAIL_ON:-high}"
OUT=preuves/zap

case "$PUBLIC_URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "Refus : cible hors de notre instance locale ($PUBLIC_URL)."; exit 1 ;;
esac

# Réseau Docker de la pile Compose : ZAP tourne dans un conteneur et vise le frontend par son nom.
FRONT=$(docker compose ps -q frontend)
[ -n "$FRONT" ] || { echo "La pile n'est pas lancée : docker compose up -d --build"; exit 1; }
NET=$(docker inspect "$FRONT" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')
TARGET="${TARGET:-http://frontend:8080}"

echo "==> 1/4 Compte et document de test jetables"
A="$PUBLIC_URL/api/v1"
STAMP=$(date +%s)
EMAIL="zap.$STAMP@example.test"
REG=$(curl -s -X POST "$A/auth/register" -H 'Content-Type: application/json' \
  -d "{\"name\":\"Scanner ZAP\",\"email\":\"$EMAIL\",\"password\":\"LabPass123!\"}")
TOKEN=$(printf '%s' "$REG" | sed -n 's/.*"token":"\([0-9a-f]*\)".*/\1/p')
[ -n "$TOKEN" ] || { echo "Inscription impossible : $REG"; exit 1; }
CONTENT=$(printf 'Rapport ZAP de test' | base64)
DOC=$(curl -s -X POST "$A/documents" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"title\":\"Rapport ZAP\",\"originalFileName\":\"rapport.txt\",\"fileType\":\"txt\",\"fileSizeBytes\":19,\"sensitivity\":\"Internal\",\"category\":\"Operations\",\"fileContentBase64\":\"$CONTENT\"}")
DOC_ID=$(printf '%s' "$DOC" | sed -n 's/.*"id":"\(doc-[0-9a-f-]*\)".*/\1/p')
[ -n "$DOC_ID" ] || { echo "Création du document impossible : $DOC"; exit 1; }
echo "compte $EMAIL, document $DOC_ID (jeton non affiché)"
ME=$(curl -s -o /dev/null -w '%{http_code}' "$A/auth/me" -H "Authorization: Bearer $TOKEN")
echo "contrôle du jeton : GET /api/v1/auth/me -> $ME (attendu 200)"
[ "$ME" = 200 ] || { echo "Jeton refusé : le scan ne serait pas authentifié."; exit 1; }

echo "==> 2/4 Scan ZAP authentifié ($TARGET, réseau $NET) — 10 à 20 min"
mkdir -p "$OUT/out"
# Copie temporaire du plan avec le jeton (jeton jetable, compte déconnecté à la fin) ; supprimée après.
sed "/Authorization:/ s|__DOCVAULT_AUTH__|Bearer $TOKEN|" zap/docvault-plan.yaml > "$OUT/docvault-plan.yaml"
trap 'rm -f "$OUT/docvault-plan.yaml"' EXIT
chmod -R a+rwX "$OUT" 2>/dev/null || true
HOSTDIR=$(cd "$OUT" && (pwd -W 2>/dev/null || pwd))
# -addoninstall ascanrulesBeta : règles actives "beta" de ZAP, dont CORS (40040) et SQLite (40024),
# absentes de l'image par défaut. La sortie console est gardée (sans jeton) dans zap-console.log.
docker run --rm --network "$NET" \
  -e TARGET="$TARGET" -e DOC_ID="$DOC_ID" \
  -v "$HOSTDIR:/zap/wrk:rw" \
  "$ZAP_IMAGE" zap.sh -cmd -addonupdate -addoninstall ascanrulesBeta -autorun /zap/wrk/docvault-plan.yaml 2>&1 \
  | grep -v -i 'bearer' | tee "$OUT/zap-console.log" || true
echo "--- Avertissements et erreurs du plan (vide = aucun) ---"
grep -i -E 'warn|error|unexpected|response code' "$OUT/zap-console.log" | grep -v -i 'bearer' | tail -15 || true
rm -f "$OUT/docvault-plan.yaml"

# Un scan non authentifié ne prouve rien : si ZAP a reçu 401 là où le plan attend 200, on échoue.
if grep -q 'Expected : 200 Received : 401' "$OUT/zap-console.log"; then
  AUTH_KO=1
  echo "ÉCHEC : ZAP a reçu 401 avec le jeton -> le scan n'était PAS authentifié."
fi

echo "==> 3/4 Déconnexion du compte de test (le jeton devient inutilisable)"
curl -s -o /dev/null -X POST "$A/auth/logout" -H "Authorization: Bearer $TOKEN" || true

echo "==> 4/4 Résultat"
[ -s "$OUT/out/zap-report.json" ] || { echo "Pas de rapport produit."; exit 1; }
RC=0
node zap/resume.mjs "$OUT/out/zap-report.json" --fail-on "$FAIL_ON" || RC=$?
echo "Rapport complet : $OUT/out/zap-report.html"
[ -z "${AUTH_KO:-}" ] || { echo "Le scan n'était pas authentifié : résultat non valable."; exit 1; }
exit "$RC"
