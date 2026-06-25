#!/usr/bin/env bash
# Import the two Cloud Monitoring dashboards (ops + security) and print URLs.
set -euo pipefail

cd "$(dirname "$0")/.."
source .env
: "${PROJECT_ID:?set PROJECT_ID in .env}"

import_dashboard() {
  local file="$1"
  local tmp; tmp=$(mktemp)
  sed "s/\${PROJECT_ID}/${PROJECT_ID}/g" "$file" > "$tmp"
  local name; name=$(gcloud monitoring dashboards create \
    --project="${PROJECT_ID}" --config-from-file="$tmp" --format="value(name)")
  rm -f "$tmp"
  echo "  ${file##*/}: https://console.cloud.google.com/monitoring/dashboards/builder/${name##*/}?project=${PROJECT_ID}"
}

echo "==> creating Cloud Monitoring dashboards"
import_dashboard observability/dashboard-ops.json
import_dashboard observability/dashboard-security.json
