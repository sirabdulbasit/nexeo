#!/usr/bin/env bash
# Private Isolated Cloud — first-time provisioning of one instance.
# server/docs/DEPLOYMENT_MODELS.md (P1).
#
# Run ONCE, after `docker compose ... up -d --build`, from the repository root:
#   ./deploy/isolated/provision-isolated.sh
#
# It applies the database schema (prisma migrate deploy) and creates the one
# tenant + first admin from the ISOLATED_* vars in deploy/isolated/.env.
# Both steps are idempotent, so re-running is safe (it will not reset an
# existing admin's password).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE="docker compose -p nexeo-isolated -f ${HERE}/docker-compose.yml --env-file ${HERE}/.env"

if [ ! -f "${HERE}/.env" ]; then
  echo "[provision-isolated] ${HERE}/.env not found — copy the template from README.md and fill it in first." >&2
  exit 1
fi

echo "[provision-isolated] waiting for the server container to be up..."
${COMPOSE} ps server >/dev/null 2>&1 || { echo "[provision-isolated] stack is not running — 'docker compose ... up -d --build' first." >&2; exit 1; }

echo "[provision-isolated] applying database schema (prisma migrate deploy)..."
${COMPOSE} exec -T server npx prisma migrate deploy

echo "[provision-isolated] creating the tenant and first admin..."
${COMPOSE} exec -T server node dist/scripts/provisionIsolated.js

echo "[provision-isolated] done. Open the instance at the URL in BASE_URL and log in as the admin."
