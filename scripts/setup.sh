#!/usr/bin/env bash
# Provision GCP infra: APIs, GKE Autopilot, Artifact Registry, IAM.
# Run once per project. Takes ~10-15 min (Autopilot cluster create is the long pole).
set -euo pipefail

cd "$(dirname "$0")/.."
source .env

: "${PROJECT_ID:?set PROJECT_ID in .env}"
: "${REGION:=us-central1}"

echo "==> terraform init"
terraform -chdir=terraform init

echo "==> terraform apply (project=$PROJECT_ID region=$REGION)"
terraform -chdir=terraform apply \
  -var="project_id=$PROJECT_ID" \
  -var="region=$REGION" \
  -auto-approve

echo "==> fetching GKE credentials"
eval "$(terraform -chdir=terraform output -raw get_credentials_cmd)"

echo "==> configuring docker to push to Artifact Registry"
gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

echo "==> enabling Log Analytics on the _Default bucket (for the SQL audit tables in dashboard-security.json)"
gcloud logging buckets update _Default \
  --location=global --project="${PROJECT_ID}" --enable-analytics --quiet || true

echo
echo "Setup complete. Next: ./scripts/deploy.sh"
