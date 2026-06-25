# Claude Agent on GKE with Google Cloud Observability

End-to-end demo: a [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) agent runs on GKE Autopilot, emits OpenTelemetry traces/metrics/logs, and the [Google-Built OpenTelemetry Collector](https://cloud.google.com/stackdriver/docs/instrumentation/google-built-otel) ships them to Cloud Trace, Cloud Monitoring, and Cloud Logging.

## Architecture

```mermaid
flowchart LR
  U["curl /generate?name=X"] -->|HTTP| A

  subgraph GKE["GKE Autopilot"]
    subgraph NSD["ns: default"]
      A["resume-agent pod<br/>Express + @anthropic-ai/claude-agent-sdk<br/>+ Claude Code CLI"]
    end
    subgraph NSO["ns: opentelemetry"]
      C["Google-Built OTel Collector<br/>otelcol-google:0.151.0"]
    end
    A -- "OTLP/HTTP :4318<br/>traces + metrics + logs" --> C
  end

  A -- "Messages API" --> ANT["Vertex AI / Anthropic API"]
  C -- "googlecloud exporter<br/>(Workload Identity)" --> GCO

  subgraph GCO["Google Cloud Observability"]
    T["Cloud Trace<br/>claude_code.interaction<br/>→ llm_request / tool spans"]
    M["Cloud Monitoring<br/>token + cost counters"]
    L["Cloud Logging<br/>claude-agent-otel"]
  end
```

## Guardrails — app-layer policy enforcement

The agent demonstrates **defense in depth** across three layers:

| Layer | Control | Where in this demo |
|---|---|---|
| **App (Agent SDK)** | Declarative `allowedTools` + programmatic `PreToolUse` hook | `agent/resume-agent.ts` + `agent/guardrails.ts` |
| **Runtime (Model Armor)** | Prompt-injection / jailbreak / sensitive-data scanning | optional `MODEL_ARMOR_ENDPOINT` hook in `guardrails.ts` |
| **Platform (GCP)** | Agent Identity, IAM, Workload Identity, Agent Gateway | `terraform/iam.tf` (WI) |

The `PreToolUse` hook in `guardrails.ts` runs before **every** tool call and:
- denies `Write` outside `$AGENT_WORKSPACE` (path canonicalized against `..`/symlinks)
- denies `WebSearch` queries containing blocked terms
- if `MODEL_ARMOR_ENDPOINT` is set, POSTs the call and **fails closed** on error/timeout
- emits an OTel span `guardrail.pre_tool_use` with `guardrail.decision=allow|deny` + reason

That last point is the bridge to observability: **every guardrail decision is a span in Cloud Trace**, right next to the `claude_code.tool` span it governed.

Trigger a deny live with `./scripts/demo.sh "Ada Lovelace"` — the second request sets `?unsafe=true`, which asks the agent to write a backup to `/tmp/resume-backup.md`. In Cloud Trace you'll see a `guardrail.pre_tool_use` span with `status=ERROR`, `guardrail.decision=deny`. For an optional **prompt-injection** demo (WebSearch-term deny → Model Armor hand-off), run with `DEMO_INJECTION=1`.

## What the agent does

A resume generator: give it a person's name, it web-searches public sources and drafts a one-page resume. `resume-agent.ts` is the core `query()` loop; `server.ts` adds a thin Express HTTP wrapper + OTel SDK init, and `guardrails.ts` adds the PreToolUse hook + optional Model Armor hook. The agent emits Markdown so the result can stream back in a JSON HTTP response. It's deliberately simple so the same agent can be wrapped with Model Armor / Agent Identity without restructuring.

## What you get in Cloud Trace

Each `/generate` call produces one trace rooted at `resume-agent.request` (the Express HTTP span), with `claude_code.interaction` and the app's `guardrail.pre_tool_use` spans as children:

| Span | What it tells you |
|---|---|
| `claude_code.interaction` | One full turn of the agent loop |
| `claude_code.llm_request` | Model, latency, input/output token counts per API call |
| `claude_code.tool` | Every `WebSearch` / `Write` invocation, with duration |
| `claude_code.tool.execution` | The tool's own runtime, separated from permission wait |
| `claude_code.hook` | CLI's span around each hook execution (detailed beta tracing) |
| `guardrail.pre_tool_use` | The app's PreToolUse hook decision (`guardrail.decision`, `guardrail.reason`) |

Filter on `service.name = resume-agent` or `session.id` to group spans across turns. Token and cost counters land in Cloud Monitoring; structured `claude_code.*` events land in Cloud Logging under log name `claude-agent-otel`.

## Enabling telemetry (OpenTelemetry env vars)

All telemetry here is **env-var driven**: the Claude Code CLI has OTel instrumentation built in and exports `claude_code.*` traces, metrics, and log events over OTLP when these are set (`server.ts` wires the same SDK into the Express layer). The full set lives in `k8s/agent.yaml` (GKE) and `scripts/dev-local.sh` (local); the load-bearing ones:

```bash
# Enable telemetry — traces (beta) additionally require the ENHANCED flag
CLAUDE_CODE_ENABLE_TELEMETRY=1
CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1     # required for the traces signal (beta)

# Export all three signals over OTLP/HTTP to the collector
OTEL_TRACES_EXPORTER=otlp
OTEL_METRICS_EXPORTER=otlp
OTEL_LOGS_EXPORTER=otlp
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_ENDPOINT=http://opentelemetry-collector.opentelemetry.svc.cluster.local:4318

# Name the service + tag every span/metric/event (these labels power the
# per-team and cost-center views in the dashboards)
OTEL_SERVICE_NAME=resume-agent
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=demo,service.version=0.1.0,cost_center=demo,team=example

# Detailed beta tracing: adds claude_code.hook spans + subagent nesting.
# BETA_TRACING_ENDPOINT is an OTLP/HTTP base URL (CLI appends /v1/traces,/v1/logs)
ENABLE_BETA_TRACING_DETAILED=1
BETA_TRACING_ENDPOINT=http://opentelemetry-collector.opentelemetry.svc.cluster.local:4318
OTEL_LOG_TOOL_DETAILS=1                    # tool args (paths, commands) on tool_result events

# Short export intervals so data lands while the demo is still on screen
# (defaults: metrics 60s, traces/logs 5s)
OTEL_METRIC_EXPORT_INTERVAL=10000          # ms
OTEL_TRACES_EXPORT_INTERVAL=2000
OTEL_LOGS_EXPORT_INTERVAL=2000
```

Locally, `dev-local.sh` points the endpoints at `http://localhost:4318` (port-forwarded to the in-cluster collector) and adds a `gcp_user=<you>` resource attribute for per-user attribution. This is only the subset this demo sets — for the full variable catalog, the metric/event/span schemas, and content-logging knobs like `OTEL_LOG_TOOL_CONTENT` (deliberately left off here), see:

- [Claude Code — Monitoring usage](https://code.claude.com/docs/en/monitoring-usage)
- [Agent SDK — Observability](https://code.claude.com/docs/en/agent-sdk/observability)

## Prerequisites

- A GCP project with billing enabled, `Owner` or equivalent, and Claude models enabled in [Vertex AI Model Garden](https://console.cloud.google.com/vertex-ai/model-garden)
- `gcloud` (auth'd: `gcloud auth login && gcloud auth application-default login`)
- `terraform` ≥ 1.6, `kubectl`, `docker`, `jq`, `envsubst` (macOS: `brew install gettext`)
- (Only if switching to the first-party API backend) an `ANTHROPIC_API_KEY`

## Run it

```bash
cp .env.example .env          # fill in PROJECT_ID (and ANTHROPIC_VERTEX_PROJECT_ID = same value)
./scripts/setup.sh            # terraform apply (~12 min: Autopilot cluster, AR, IAM)
./scripts/deploy.sh           # build+push image, deploy collector + agent
./scripts/dashboard.sh        # import the Cloud Monitoring dashboard, print its URL
./scripts/demo.sh "Ada Lovelace"  # trigger a normal run + an unsafe=true (denied) run, print links
```

Then open the printed Cloud Trace link and filter `SPAN:claude_code.interaction`.

### Local development (agent on host, collector on GKE)

To iterate on the agent code without rebuilding the image, run it locally and tunnel OTel to the in-cluster collector:

```bash
./scripts/setup.sh                    # once: GKE + IAM
kubectl apply -f k8s/collector.yaml   # once: collector only (skip the agent)
./scripts/dev-local.sh                # each session: port-forward + env + npm run dev
```

Spans land in Cloud Trace under `service.name = resume-agent-local`. The script preflight-checks the `claude` CLI, `agent/node_modules`, and the collector deployment, prints the curl + Cloud Trace links, and cleans up the port-forward on exit.

## Model backend: Vertex AI (default) vs Anthropic API (opt-in)

This demo defaults to [Claude on Vertex AI](https://code.claude.com/docs/en/google-vertex-ai). Auth is GCP Application Default Credentials (Workload Identity on GKE, `gcloud auth application-default login` locally) — no `ANTHROPIC_API_KEY`. To switch to `api.anthropic.com` instead, comment out the Vertex block and uncomment `ANTHROPIC_API_KEY` in `.env` (local) and `k8s/agent.yaml` (GKE). The OTel pipeline is unchanged: the CLI emits the same `claude_code.*` spans/metrics regardless of backend.

| Env var | Required | Purpose |
|---|---|---|
| `CLAUDE_CODE_USE_VERTEX=1` | ✅ | Switches the CLI backend to Vertex AI |
| `CLOUD_ML_REGION` | ✅ | Vertex endpoint: `global`, a multi-region (`us`/`eu`), or a region (`us-east5`) |
| `ANTHROPIC_VERTEX_PROJECT_ID` | ✅ | GCP project hosting the Vertex model (falls back to `GOOGLE_CLOUD_PROJECT` / ADC if unset) |
| `ANTHROPIC_MODEL` | — | Pin the primary model (e.g. `claude-sonnet-4-6`); otherwise the CLI's built-in Vertex default is used |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | — | Pin the small/fast model used for background tasks |

**Where they're set:** `.env` (local) and `k8s/agent.yaml` (GKE) — both already configured for Vertex. The pod's `resume-agent` KSA is bound to `roles/aiplatform.user` in `terraform/iam.tf`; `aiplatform.googleapis.com` is enabled in `terraform/main.tf`.

**How they reach the CLI:** the SDK's `options.env` *replaces* the subprocess environment, so `resume-agent.ts` explicitly spreads `...process.env` into it. Set the vars once on the container/process and they flow through to the CLI automatically — only `TRACEPARENT` is injected per-request.

> ⚠️ **`WebSearch` on Vertex routes to Google Search grounding**, which may be blocked by org policy (`constraints/vertexai.allowed*`). If blocked, the agent still produces a resume from model knowledge for well-known names. On the Anthropic first-party backend, `WebSearch` is a native server-side tool with no extra setup.

## Dashboards & Queries (platform-admin / SecOps)

> **These dashboards are a starting point**, not a replacement for platform-native monitoring. Google's Model Armor and Vertex AI Agent Engine ship their own Cloud Monitoring integrations. The dashboards here show the **agent-SDK-specific** signals — token spend, tool calls, app-layer guardrail decisions — that the platform layer can't see. For a fuller cross-backend reference (Datadog, Grafana, Honeycomb, Cloud Monitoring) see **[anthropics/claude-code-monitoring-guide](https://github.com/anthropics/claude-code-monitoring-guide)**.

Import both with `./scripts/dashboard.sh`:

- **`observability/dashboard-ops.json`** — *Usage & Performance*: tokens by type, cost by model, LLM p50/p95 latency, tool-call breakdown, sessions.
- **`observability/dashboard-security.json`** — *Security & Audit*: guardrail allow/deny, denies-by-tool, deny-ratio, API error rate, recent-denies log panel.
- **`observability/queries.md`** — copy-pasteable Trace filters, LQL, PromQL, a log-based-metric definition, and example alert policies.

The guardrail hook emits both a **span** (`guardrail.pre_tool_use`) and a **counter** (`guardrail_decisions_total{tool,decision}`), so you can drill into a single deny in Cloud Trace *and* chart the aggregate in Cloud Monitoring.

## Notes & known edges

- **Use a fresh GCP project** if you can. The collector registers metric descriptors on first write; reusing a project that already has conflicting `claude_code_*` metric types causes silent drops.
- **Traces use the Telemetry API** (`otlp_http` → `telemetry.googleapis.com`), not the legacy `googlecloud` trace exporter, so all span attributes survive — the legacy path [caps at 32 attributes](https://cloud.google.com/trace/docs/quotas) and Agent SDK spans carry more than that.
- **The `span_metrics` connector is load-bearing.** Cloud Trace doesn't export per-span latency metrics, so the collector derives `traces_span_metrics_duration_*` histograms from spans and feeds them into the metrics pipeline. Remove that connector and the p50/p95 widgets in `dashboard-ops.json` and the p95 SLO alert in `queries.md` go silently empty.
- **Building on Apple Silicon?** `deploy.sh` forces `docker buildx --platform linux/amd64` because GKE Autopilot nodes are amd64. If you bypass the script and `docker build` directly on an M-series Mac, the pod will crashloop with `exec format error`.

## Teardown

```bash
./scripts/teardown.sh
```

## Repo layout

```
agent/         resume-agent.ts (demo core) + server.ts + guardrails.ts, Dockerfile
terraform/     GKE Autopilot, Artifact Registry, API enablement, Workload Identity IAM
k8s/           collector.yaml (Google-Built OTel), agent.yaml (resume-agent)
scripts/       setup / deploy / dashboard / demo / teardown / dev-local
observability/ dashboard-ops.json + dashboard-security.json (Cloud Monitoring) + queries.md
```

## References

- [Agent SDK — Observability](https://code.claude.com/docs/en/agent-sdk/observability)
- [Google-Built OTel Collector on GKE](https://cloud.google.com/stackdriver/docs/instrumentation/opentelemetry-collector-gke)
- [claude-agent-sdk-demos](https://github.com/anthropics/claude-agent-sdk-demos)
