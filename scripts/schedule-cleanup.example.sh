#!/usr/bin/env bash
# Example only. Do not run from a task workspace.
# Posts dryRun=1. A live delete is a later owner step after the staging dry-run in docs/cleanup-and-trust.md.
set -euo pipefail
if [ "${WRITTENBOARD_CONFIRM_PRODUCTION:-}" != "cleanup" ]; then
  echo "Refusing cleanup example: set WRITTENBOARD_CONFIRM_PRODUCTION=cleanup only for an owner-operated staging check." >&2
  exit 1
fi
APP_HOST="${APP_HOST:?set APP_HOST to your App Hosting URL}"
: "${CLEANUP_JOB_SECRET:?set CLEANUP_JOB_SECRET}"

curl -fsS -X POST "${APP_HOST%/}/api/cleanup/media?dryRun=1" \
  -H "Content-Type: application/json" \
  -H "x-cleanup-secret: ${CLEANUP_JOB_SECRET}" \
  -d '{"dryRun":true}'

echo
echo "Cleanup dry-run request completed."
