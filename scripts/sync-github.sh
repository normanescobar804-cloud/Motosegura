#!/usr/bin/env bash
set -euo pipefail

# Uso:
#   ./scripts/sync-github.sh [REPO_URL] [MENSAJE_COMMIT] [--deploy-pages]
#
# Ejemplo inicialización + conexión + push:
#   ./scripts/sync-github.sh https://github.com/<TU_USUARIO>/<TU_REPOSITORIO>.git "Actualización Moto Mandados"

DEFAULT_REPO_URL="${GITHUB_REPO_URL:-}"
REPO_URL="${1:-$DEFAULT_REPO_URL}"
COMMIT_MSG="${2:-Actualización Moto Mandados ($(date '+%Y-%m-%d %H:%M'))}"
DEPLOY_PAGES="${3:-}"

if [[ "$REPO_URL" == "--deploy-pages" ]]; then
  REPO_URL="$DEFAULT_REPO_URL"
  COMMIT_MSG="Actualización Moto Mandados ($(date '+%Y-%m-%d %H:%M'))"
  DEPLOY_PAGES="--deploy-pages"
elif [[ "$COMMIT_MSG" == "--deploy-pages" ]]; then
  COMMIT_MSG="Actualización Moto Mandados ($(date '+%Y-%m-%d %H:%M'))"
  DEPLOY_PAGES="--deploy-pages"
fi

IS_NEW_REPO=0
echo "==> 1. Verificando repositorio Git local..."
if [ ! -d ".git" ]; then
  git init -b main
  IS_NEW_REPO=1
  echo "    Repositorio Git inicializado en rama main."
else
  git branch -M main
fi

if [ -z "$(git config user.name || true)" ]; then
  git config user.name "Moto Mandados"
fi

if [ -z "$REPO_URL" ]; then
  echo "Error: indica la URL de tu repositorio de GitHub: ./scripts/sync-github.sh https://github.com/<TU_USUARIO>/<TU_REPOSITORIO>.git"
  exit 1
fi

if [ -z "$(git config user.email || true)" ]; then
  git config user.email "usuario@ejemplo.com"
fi

echo "==> 2. Conectando remoto origin -> $REPO_URL"
if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "$REPO_URL"
else
  git remote add origin "$REPO_URL"
fi

echo "==> 3. Sincronizando historial con origin/main..."
if git ls-remote --exit-code --heads origin main >/dev/null 2>&1; then
  git fetch origin main
  if [ "$IS_NEW_REPO" -eq 1 ]; then
    # Conecta el proyecto local recién inicializado sobre el historial existente de origin/main sin conflictos
    git reset --mixed origin/main
  else
    git pull --rebase origin main
  fi
fi

echo "==> 4. Guardando cambios y subiendo a GitHub (main)..."
git add -A
if ! git diff --cached --quiet; then
  git commit -m "$COMMIT_MSG"
else
  echo "    No hay cambios nuevos pendientes de commit."
fi

git push -u origin main

if [[ "$DEPLOY_PAGES" == "--deploy-pages" ]]; then
  echo "==> 5. Publicando también compilación manual en gh-pages..."
  node scripts/deploy-pages.mjs
fi

echo "Listo: código subido a main. GitHub Actions desplegará la web automáticamente."
