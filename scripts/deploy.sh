#!/usr/bin/env bash
# Build + push the agent image, deploy the collector and agent to GKE.
set -euo pipefail

cd "$(dirname "$0")/.."
source .env

: "${PROJECT_ID:?set PROJECT_ID in .env}"
: "${REGION:=us-central1}"
# ANTHROPIC_API_KEY is only needed when k8s/agent.yaml is switched to the
# first-party backend; default (Vertex) uses Workload Identity → ADC.
: "${ANTHROPIC_API_KEY:=unused-on-vertex}"

AR_REPO=$(terraform -chdir=terraform output -raw artifact_registry_repo)
TAG=${TAG:-$(date +%Y%m%d-%H%M%S)}
export IMAGE="${AR_REPO}/resume-agent:${TAG}"

echo "==> building + pushing $IMAGE"
# GKE Autopilot nodes are amd64; force the platform so Apple Silicon hosts
# don't produce an arm64 image that crashloops with "exec format error".
docker buildx build --platform linux/amd64 -t "$IMAGE" --push ./agent

echo "==> deploying Google-Built OTel collector"
kubectl apply -f k8s/collector.yaml
kubectl -n opentelemetry rollout status deploy/opentelemetry-collector --timeout=180s

echo "==> deploying resume-agent"
export ANTHROPIC_API_KEY_B64=$(printf %s "$ANTHROPIC_API_KEY" | base64 | tr -d '\n')
export PROJECT_ID
envsubst '${IMAGE} ${ANTHROPIC_API_KEY_B64} ${PROJECT_ID}' < k8s/agent.yaml | kubectl apply -f -
kubectl rollout status deploy/resume-agent --timeout=300s

echo
echo "Deployed. Next: ./scripts/demo.sh 'Your Name'"
