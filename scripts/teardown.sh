#!/usr/bin/env bash
# Delete k8s workloads and destroy terraform-managed infra.
set -euo pipefail

cd "$(dirname "$0")/.."
source .env

: "${PROJECT_ID:?set PROJECT_ID in .env}"
: "${REGION:=us-central1}"

echo "==> deleting k8s workloads (ignore not-found errors)"
kubectl delete deploy/resume-agent svc/resume-agent secret/anthropic-api-key sa/resume-agent -n default --ignore-not-found || true
kubectl delete -f k8s/collector.yaml --ignore-not-found || true

echo "==> terraform destroy"
terraform -chdir=terraform destroy \
  -var="project_id=$PROJECT_ID" \
  -var="region=$REGION" \
  -auto-approve

echo "Teardown complete."
