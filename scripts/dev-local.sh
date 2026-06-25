#!/usr/bin/env bash
# Run the agent locally against the in-cluster OTel collector (via port-forward).
#
# Prereqs (one-time):
#   ./scripts/setup.sh                       # GKE + IAM
#   kubectl apply -f k8s/collector.yaml      # deploy the collector
#   npm install -g @anthropic-ai/claude-code@2.1.174   # CLI the SDK shells out to
#
# Then, each dev session:
#   ./scripts/dev-local.sh
#
# Spans land in Cloud Trace under service.name=resume-agent-local.
set -euo pipefail

cd "$(dirname "$0")/.."
source .env

: "${PROJECT_ID:?set PROJECT_ID in .env}"
# Exported so server.ts can build a per-request Cloud Trace deep-link (it prints
# the root trace ID + a `tid=` link for every /generate, and returns them in the
# JSON as trace_id/trace_url).
export PROJECT_ID
# Auth: either an Anthropic API key (first-party) or Vertex via ADC.
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ "${CLAUDE_CODE_USE_VERTEX:-}" != "1" ]; then
  echo "error: set ANTHROPIC_API_KEY in .env, or set CLAUDE_CODE_USE_VERTEX=1 for Vertex (auth via gcloud ADC)." >&2
  exit 1
fi
if [ "${CLAUDE_CODE_USE_VERTEX:-}" = "1" ]; then
  echo "==> model backend: Vertex AI (project=${ANTHROPIC_VERTEX_PROJECT_ID:-<unset>}, region=${CLOUD_ML_REGION:-<unset>})"
  echo "    note: WebSearch is disabled by default in Agent Platform; enabling it requires an org policy constraint update."
  # ADC freshness: user credentials from `gcloud auth application-default
  # login` expire under org reauth policies (often <24h). A stale ADC file
  # surfaces as `invalid_grant: invalid_rapt` only after the first model call
  # times out — catch it here instead. Service-account JSON via
  # GOOGLE_APPLICATION_CREDENTIALS doesn't expire, so skip the check then.
  if [ -z "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
    adc="${HOME}/.config/gcloud/application_default_credentials.json"
    if [ ! -f "$adc" ]; then
      echo "error: ADC not found at $adc" >&2
      echo "       run: gcloud auth application-default login" >&2
      exit 1
    fi
    adc_mtime=$(stat -c %Y "$adc" 2>/dev/null || stat -f %m "$adc" 2>/dev/null || echo 0)
    adc_age=$(( $(date +%s) - adc_mtime ))
    if [ "$adc_age" -gt 28800 ]; then  # 8h
      echo "    ⚠️  ADC is $((adc_age/3600))h old — likely expired under your org's reauth policy." >&2
      echo "       If requests fail with 'invalid_grant'/'invalid_rapt', run:" >&2
      echo "         gcloud auth application-default login" >&2
      echo "       (note: 'gcloud auth login' is a DIFFERENT credential store and won't help here)" >&2
    fi
  fi
  export CLAUDE_CODE_USE_VERTEX CLOUD_ML_REGION ANTHROPIC_VERTEX_PROJECT_ID
else
  echo "==> model backend: Anthropic first-party API"
  export ANTHROPIC_API_KEY
fi

PORT=${PORT:-8080}
OTLP_PORT=${OTLP_PORT:-4318}
SERVICE_NAME=${OTEL_SERVICE_NAME:-resume-agent-local}

# --- Preflight ---------------------------------------------------------------
if ! command -v claude >/dev/null 2>&1; then
  echo "error: 'claude' CLI not found on PATH." >&2
  echo "       The Agent SDK shells out to it. Install with:" >&2
  echo "         npm install -g @anthropic-ai/claude-code@2.1.174" >&2
  exit 1
fi

if ! kubectl -n opentelemetry get deploy/opentelemetry-collector >/dev/null 2>&1; then
  echo "error: collector not found in namespace 'opentelemetry'." >&2
  echo "       Run: kubectl apply -f k8s/collector.yaml" >&2
  exit 1
fi

if [ ! -d agent/node_modules ]; then
  echo "==> agent/node_modules missing; running npm ci"
  (cd agent && npm ci)
fi

# --- Demo setup: agent workspace ---------------------------------------------
# The agent's cwd — and the guardrail's containment root — is AGENT_WORKSPACE
# (default /tmp/agent-workspace; see WORKSPACE_ROOT in guardrails.ts). Create it
# up front so the CLI's "allowed working directories" resolution and the first
# Read/Write succeed. server.ts also mkdir's it per request, but pre-creating
# avoids a cold-start failure and keeps this script and the server pointed at
# the same path (exported so the server reads the same value).
export AGENT_WORKSPACE="${AGENT_WORKSPACE:-/tmp/agent-workspace}"
echo "==> agent workspace: ${AGENT_WORKSPACE}"
mkdir -p "${AGENT_WORKSPACE}"

# --- Port-forward to the in-cluster collector --------------------------------
echo "==> port-forwarding opentelemetry-collector :${OTLP_PORT}"
kubectl -n opentelemetry port-forward svc/opentelemetry-collector \
  "${OTLP_PORT}:4318" >/dev/null 2>&1 &
PF_PID=$!
trap 'kill $PF_PID 2>/dev/null || true' EXIT
# Give the tunnel a moment to bind
for _ in 1 2 3 4 5; do
  if curl -fsS -o /dev/null "http://localhost:${OTLP_PORT}/" 2>/dev/null; then break; fi
  sleep 1
done

# --- OTel env: applies to server.ts AND the CLI subprocess (via process.env) -
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:${OTLP_PORT}"
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_TRACES_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_SERVICE_NAME="${SERVICE_NAME}"
# Attribute telemetry to the human running this — surfaced as the `gcp_user`
# label on metrics, traces, and logs. Claude Code attaches every
# OTEL_RESOURCE_ATTRIBUTES key as a datapoint label (not just in the resource
# block), so `sum by (gcp_user)` works directly in Managed Prometheus.
#
# Two non-obvious choices, both learned empirically:
#   - Key is `gcp_user`, NOT `gcp.user`. The googlecloud log exporter reserves
#     `gcp.*` attribute keys for Cloud Logging LogEntry fields (e.g.
#     gcp.log_name), so it swallows `gcp.user` instead of emitting it as a label
#     — verified empirically: gcp.user reached metrics (a different exporter)
#     but never the logs. A single-token key avoids that reserved space and
#     shows up on all three signals: metrics, logs, and traces.
#   - Identity: prefer the human's `gcloud config` account (the interactive
#     `gcloud auth login` identity), then fall back to the ADC identity the
#     agent authenticates Vertex with. ADC login grants the email scope, so
#     introspecting the ADC access token returns its account email. These are
#     separate credential stores and can differ. Override either path with
#     GCP_USER=… .
if [ -z "${GCP_USER:-}" ]; then
  GCP_USER="$(gcloud info --format='value(config.account)' 2>/dev/null || true)"
fi
if [ -z "${GCP_USER:-}" ]; then
  adc_token="$(gcloud auth application-default print-access-token 2>/dev/null || true)"
  if [ -n "${adc_token}" ]; then
    GCP_USER="$(curl -s "https://oauth2.googleapis.com/tokeninfo?access_token=${adc_token}" 2>/dev/null | jq -r '.email // empty' 2>/dev/null || true)"
  fi
fi
OTEL_RES_ATTRS="deployment.environment=local,service.version=dev"
if [ -n "${GCP_USER:-}" ]; then
  OTEL_RES_ATTRS="${OTEL_RES_ATTRS},gcp_user=${GCP_USER}"
  echo "==> attributing telemetry to gcp_user=${GCP_USER}"
else
  echo "==> gcp_user not set (no gcloud/ADC identity?) — telemetry won't carry a per-user label"
fi
export OTEL_RESOURCE_ATTRIBUTES="${OTEL_RES_ATTRS}"
export OTEL_TRACES_EXPORT_INTERVAL=2000
export OTEL_METRIC_EXPORT_INTERVAL=10000
export OTEL_LOGS_EXPORT_INTERVAL=2000
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1
# Keep user.account_uuid / user.account_id on metrics + events (default on).
# Empty on the Vertex backend, but populated under first-party/OAuth auth — the
# 1P-side analogue of gcp_user, so per-user attribution still works if this host
# switches to an Anthropic API key.
export OTEL_METRICS_INCLUDE_ACCOUNT_UUID=true
# Detailed beta tracing: adds claude_code.hook spans + subagent nesting.
# BETA_TRACING_ENDPOINT is an OTLP/HTTP base URL (CLI appends /v1/traces).
export ENABLE_BETA_TRACING_DETAILED=1
export BETA_TRACING_ENDPOINT="http://localhost:${OTLP_PORT}"
export OTEL_LOG_TOOL_DETAILS=1
export PORT

echo
echo "==> agent on http://localhost:${PORT}  (service.name=${SERVICE_NAME})"
echo "    try:    curl -sS 'http://localhost:${PORT}/generate' --data-urlencode 'name=Ada Lovelace' | jq ."
echo "    deny:   curl -sS 'http://localhost:${PORT}/generate' --data-urlencode 'name=Alan Turing' --data-urlencode 'unsafe=true' | jq ."
echo "    view:   http://localhost:${PORT}/resume  (open in a browser — auto-refreshes after each run)"
echo "    trace:  https://console.cloud.google.com/traces/list?project=${PROJECT_ID}  (filter service.name=${SERVICE_NAME})"
echo "            └ each /generate prints its root trace ID + a direct deep-link below, and returns them as trace_id/trace_url in the JSON"
echo

cd agent
npm run dev
# (no `exec` — keep this shell alive so the EXIT trap kills the port-forward)
