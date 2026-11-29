#!/usr/bin/env bash
# Non-regression tests for the group A fixes (DV-01, 02, 03, 04, 08, 11).
# Usage: bash tests/non-regression-lot1.sh [base_url]   (default: http://127.0.0.1:8080/api/v1)
# Runs only against our own local instance. Creates throwaway accounts with a random suffix.
set -u
A="${1:-http://127.0.0.1:8080/api/v1}"
J='Content-Type: application/json'
PW='LabPass123!'
S="$(date +%s)$RANDOM"
FAIL=0

check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "OK      $1 (attendu $2, obtenu $3)"; else echo "ECHEC   $1 (attendu $2, obtenu $3)"; FAIL=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
register() { curl -s -X POST "$A/auth/register" -H "$J" -d "{\"name\":\"$1\",\"email\":\"$2\",\"password\":\"$PW\"}"; }
field() { sed -E "s/.*\"$1\":\"([^\"]+)\".*/\1/"; }

R=$(register Alice "alice.$S@example.test"); TA=$(echo "$R" | field token)
R=$(register Bob "bob.$S@example.test"); TB=$(echo "$R" | field token); IB=$(echo "$R" | sed -E 's/.*"user":\{"id":"([^"]+)".*/\1/')
DOC=$(curl -s -X POST "$A/documents" -H "Authorization: Bearer $TA" -H "$J" \
  -d '{"title":"NR","originalFileName":"a.txt","fileType":"txt","fileSizeBytes":8,"sensitivity":"Restricted","category":"Operations","fileContentBase64":"VGVzdElET1I="}' | field id)

echo "== DV-01 mot de passe"
check "DV-01 mauvais mot de passe" 401 "$(code -X POST "$A/auth/login" -H "$J" -d "{\"email\":\"bob.$S@example.test\",\"password\":\"faux\"}")"
check "DV-01 bon mot de passe"     200 "$(code -X POST "$A/auth/login" -H "$J" -d "{\"email\":\"bob.$S@example.test\",\"password\":\"$PW\"}")"

echo "== DV-04 limitation des tentatives"
for i in 1 2 3 4 5; do code -X POST "$A/auth/login" -H "$J" -d "{\"email\":\"inconnu.$S@example.test\",\"password\":\"x\"}" >/dev/null; done
check "DV-04 6e echec sur la meme adresse" 429 "$(code -X POST "$A/auth/login" -H "$J" -d "{\"email\":\"inconnu.$S@example.test\",\"password\":\"x\"}")"

echo "== DV-02 controle d'acces par document"
check "DV-02 Bob lit le document d'Alice"        403 "$(code "$A/documents/$DOC" -H "Authorization: Bearer $TB")"
check "DV-02 Bob previsualise"                   403 "$(code "$A/documents/$DOC/preview" -H "Authorization: Bearer $TB")"
check "DV-02 Bob telecharge"                     403 "$(code -X POST "$A/documents/$DOC/download" -H "Authorization: Bearer $TB")"
check "DV-02 Bob modifie"                        403 "$(code -X PATCH "$A/documents/$DOC" -H "Authorization: Bearer $TB" -H "$J" -d '{"title":"pirate"}')"
check "DV-02 Alice lit son document"             200 "$(code "$A/documents/$DOC" -H "Authorization: Bearer $TA")"

echo "== DV-03 API d'administration"
check "DV-03 Bob liste les comptes"              403 "$(code "$A/admin/users" -H "Authorization: Bearer $TB")"
check "DV-03 Bob lit l'audit global"             403 "$(code "$A/admin/audit-logs" -H "Authorization: Bearer $TB")"
check "DV-03 Bob se promeut admin"               403 "$(code -X PATCH "$A/admin/users/$IB/role" -H "Authorization: Bearer $TB" -H "$J" -d '{"role":"admin"}')"

echo "== DV-11 journal d'audit"
check "DV-11 faux evenement Deleted"             400 "$(code -X POST "$A/documents/$DOC/audit" -H "Authorization: Bearer $TA" -H "$J" -d '{"action":"Deleted"}')"
check "DV-11 evenement Viewed"                   200 "$(code -X POST "$A/documents/$DOC/audit" -H "Authorization: Bearer $TA" -H "$J" -d '{"action":"Viewed"}')"

echo "== DV-08 types de fichiers"
up() { code -X POST "$A/documents" -H "Authorization: Bearer $TA" -H "$J" -d "{\"title\":\"t\",\"originalFileName\":\"$1\",\"fileType\":\"$2\",\"fileSizeBytes\":$4,\"sensitivity\":\"Internal\",\"category\":\"Operations\",\"fileContentBase64\":\"$3\"}"; }
check "DV-08 executable .exe"                    415 "$(up notepad.exe txt TVqQAAMA 6)"
check "DV-08 executable deguise en PDF"          415 "$(up facture.pdf pdf TVqQAAMA 6)"
check "DV-08 vrai PDF"                           201 "$(up rapport.pdf pdf JVBERi0xLjcK 9)"

echo
if [ "$FAIL" = 0 ]; then echo "RESULTAT : tous les tests passent"; else echo "RESULTAT : au moins un test echoue"; fi
exit "$FAIL"
