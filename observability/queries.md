# Observability Queries — Platform Admin / SecOps

> For a fuller set of dashboards and alerts across backends, see [anthropics/claude-code-monitoring-guide](https://github.com/anthropics/claude-code-monitoring-guide).

Copy-pasteable queries for Cloud Trace, Cloud Logging, and Cloud Monitoring against the telemetry this demo emits. Substitute `${PROJECT_ID}` throughout.

> **Not populated by this demo:** the Agent SDK also emits `claude_code.lines_of_code.count`, `claude_code.commit.count`, `claude_code.pull_request.count`, and `claude_code.code_edit_tool.decision`. Those stay at zero here — the resume agent does `WebSearch`/`Read`/`Write`, not git or code-edit tools — but they're the ones you'd chart for a software-engineering agent.

## Where the data lands

| Signal | Path | Written by |
|---|---|---|
| Agent SDK metrics | `prometheus.googleapis.com/claude_code_*` (via GMP) | CLI subprocess → collector (`googlemanagedprometheus`) |
| Guardrail metrics | `prometheus.googleapis.com/guardrail_decisions_total/counter` | `guardrails.ts` → collector (`googlemanagedprometheus`) |
| Traces | Cloud Trace spans `claude_code.*`, `guardrail.pre_tool_use`, `resume-agent.request` | CLI + app → collector (`otlp_http` → Telemetry API) |
| Log events | `logName="projects/${PROJECT_ID}/logs/claude-agent-otel"` | CLI → collector (`googlecloud` logs) |

---

## Cloud Trace (Trace Explorer filter expressions)

```text
# Full trace for one session
+session.id:"<session-id>"

# Slow agent turns (interaction span > 30s)
+span:claude_code.interaction +min_duration:30s

# Denied tool calls (guardrail span with error status)
+span:guardrail.pre_tool_use +status:ERROR

# All tool invocations for a given tool
+span:claude_code.tool +tool_name:"WebSearch"

# Model-Armor-sourced denies
+span:guardrail.pre_tool_use +guardrail.source:"model_armor"

# Everything from this demo's agent
+service.name:"resume-agent"

# Everything attributed to one GCP user (custom gcp_user resource attribute)
+gcp_user:"<email>"
```

---

## Cloud Logging (LQL)

> The `googlecloud` exporter maps the OTel log **body** to `textPayload` and OTel log **attributes** to `labels.*` (not `jsonPayload`). All queries below use those field paths.

```lql
-- Guardrail denies (CLI tool_decision events where a hook rejected)
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.tool_decision"
labels.decision="reject"
labels.source="hook"

-- API / inference errors
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.api_error"

-- Every tool call with outcome, grouped by tool name
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.tool_result"
| summarize count() by labels.tool_name, labels.success

-- Prompts that mentioned "internal" (needs OTEL_LOG_USER_PROMPTS=1 — off by default)
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.user_prompt"
labels.prompt=~"(?i)internal"

-- All events attributed to one GCP user — gcp_user rides onto every event
-- record as an attribute, which the googlecloud exporter maps to labels.gcp_user
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
labels.gcp_user="<email>"
```

### Audit-trail queries (per the [Map security questions to events](https://code.claude.com/docs/en/monitoring-usage#map-security-questions-to-events) table)

These power the two table widgets at the bottom of `dashboard-security.json`. They use **Log Analytics SQL** (`setup.sh` enables analytics on the `_Default` bucket; only logs written *after* enablement are queryable). The `labels` column is `JSON`; access keys via `JSON_VALUE(labels.key)`, or `JSON_VALUE(labels["dotted.key"])` for keys containing dots.

```sql
-- Tool call allowed or denied, and by what (decision = accept|reject; source = config|hook|user|...)
SELECT
  timestamp,
  JSON_VALUE(labels.tool_name)       AS tool_name,
  JSON_VALUE(labels.decision)        AS decision,
  JSON_VALUE(labels.source)          AS source,
  JSON_VALUE(labels.tool_use_id)     AS tool_use_id,      -- join key to the tool_result table
  -- JSON_VALUE(labels.tool_parameters) is only populated for Bash/WorkspaceBash/MCP tools
  -- (carries bash_command / mcp_server_name); NULL for WebSearch/Read/Write — omitted here.
  JSON_VALUE(labels["session.id"])   AS session_id
FROM `${PROJECT_ID}.global._Default._AllLogs`
WHERE log_name = "projects/${PROJECT_ID}/logs/claude-agent-otel"
  AND text_payload = "claude_code.tool_decision"
ORDER BY timestamp DESC
LIMIT 200;

-- Commands run and files touched (executed tools — tool_input carries the shell command / file path)
SELECT
  timestamp,
  JSON_VALUE(labels.tool_name)     AS tool_name,
  JSON_VALUE(labels.tool_input)    AS tool_input,      -- needs OTEL_LOG_TOOL_DETAILS=1
  JSON_VALUE(labels.success)       AS success,
  JSON_VALUE(labels.duration_ms)   AS duration_ms,
  JSON_VALUE(labels.tool_use_id)   AS tool_use_id,     -- join key back to the tool_decision table
  JSON_VALUE(labels["session.id"]) AS session_id
FROM `${PROJECT_ID}.global._Default._AllLogs`
WHERE log_name = "projects/${PROJECT_ID}/logs/claude-agent-otel"
  AND text_payload = "claude_code.tool_result"
  AND JSON_VALUE(labels.tool_name) IN ("Bash", "Write", "Edit", "Read")
ORDER BY timestamp DESC
LIMIT 200;
```

**Denied tool calls with the reason** — joins the CLI's `tool_decision` event to the app's `guardrail.decision` event (emitted by `guardrails.ts`) on `tool_use_id`. The CLI event tells you *that* a hook rejected and *which* tool; the app event carries *why*. A NULL `deny_reason` means the reject came from a layer other than the hook (e.g. `source = "config"` for `allowedTools`), or predates the app emitting log records.

```sql
SELECT
  d.timestamp,
  JSON_VALUE(d.labels.tool_name)   AS tool_name,
  JSON_VALUE(d.labels.decision)    AS decision,
  JSON_VALUE(d.labels.source)      AS source,
  JSON_VALUE(g.labels.reason)      AS deny_reason,
  JSON_VALUE(d.labels.tool_use_id) AS tool_use_id,
  JSON_VALUE(d.labels["session.id"]) AS session_id
FROM `${PROJECT_ID}.global._Default._AllLogs` d
LEFT JOIN `${PROJECT_ID}.global._Default._AllLogs` g
  ON  g.text_payload = "guardrail.decision"
  AND JSON_VALUE(g.labels.tool_use_id) = JSON_VALUE(d.labels.tool_use_id)
WHERE d.log_name = "projects/${PROJECT_ID}/logs/claude-agent-otel"
  AND d.text_payload = "claude_code.tool_decision"
  AND JSON_VALUE(d.labels.decision) = "reject"
ORDER BY d.timestamp DESC
LIMIT 200;
```

The same data is also available via **LQL** in Logs Explorer (no analytics required, but no column projection either):

```lql
logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.tool_decision"

logName="projects/${PROJECT_ID}/logs/claude-agent-otel"
textPayload="claude_code.tool_result"
labels.tool_name=("Bash" OR "Write" OR "Edit" OR "Read")
```

### Cost analysis (Log Analytics SQL)

Per-request cost & token breakdown attributed to `gcp_user`, sourced from the `claude_code.api_request` event — the CLI emits `cost_usd` and token counts on every API call, so this gives per-request granularity that the GMP `claude_code_cost_usage_USD_total` metric (see PromQL section) aggregates away. Cloud Logging labels are always strings; there's also a `cost_usd_micros` label (integer micro-USD) if you'd rather avoid float parsing.

```sql
SELECT
  timestamp,
  JSON_VALUE(labels.gcp_user)              AS user,
  JSON_VALUE(labels.model)                 AS model_name,
  JSON_VALUE(labels.input_tokens)          AS input_tokens,
  JSON_VALUE(labels.output_tokens)         AS output_tokens,
  JSON_VALUE(labels.cache_creation_tokens) AS cache_write_tokens,
  JSON_VALUE(labels.cache_read_tokens)     AS cache_read_tokens,
  JSON_VALUE(labels.cost_usd)              AS cost_usd,
  JSON_VALUE(labels["session.id"])         AS session_id
FROM `${PROJECT_ID}.global._Default._AllLogs`
WHERE log_name = "projects/${PROJECT_ID}/logs/claude-agent-otel"
  AND text_payload = "claude_code.api_request"
ORDER BY timestamp DESC
LIMIT 10000;
```

**Cost-analysis rollup** — total spend (USD) and tokens by user and model over the last day. `cost_usd` and the token labels are strings, so `CAST` before aggregating.

```sql
SELECT
  JSON_VALUE(labels.gcp_user)                                 AS user,
  JSON_VALUE(labels.model)                                    AS model_name,
  COUNT(*)                                                    AS api_requests,
  ROUND(SUM(CAST(JSON_VALUE(labels.cost_usd) AS FLOAT64)), 4) AS cost_usd,
  SUM(CAST(JSON_VALUE(labels.input_tokens)      AS INT64))    AS input_tokens,
  SUM(CAST(JSON_VALUE(labels.output_tokens)     AS INT64))    AS output_tokens,
  SUM(CAST(JSON_VALUE(labels.cache_read_tokens) AS INT64))    AS cache_read_tokens
FROM `${PROJECT_ID}.global._Default._AllLogs`
WHERE log_name = "projects/${PROJECT_ID}/logs/claude-agent-otel"
  AND text_payload = "claude_code.api_request"
  AND timestamp > TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)
GROUP BY user, model_name
ORDER BY cost_usd DESC;
```

> Adapted from the query the Log Analytics console generates (it wraps filters in `NORMALIZE_AND_CASEFOLD(...)` and orders by `timestamp, timestamp_unix_nanos, insert_id`). Plain `=` and `ORDER BY timestamp` are equivalent here and match the rest of this doc. The console sample filtered on `labels["event.name"] = "api_request"`; `text_payload = "claude_code.api_request"` is the same event and is the pattern used by the other queries here.

### Log-based metric: guardrail-deny counter

Creates a counter metric from the `tool_decision` rejection events so alerts can fire on it without a PromQL backend.

```bash
gcloud logging metrics create guardrail_denies \
  --project="${PROJECT_ID}" \
  --description="Agent SDK tool calls rejected by a PreToolUse hook" \
  --log-filter='logName="projects/'"${PROJECT_ID}"'/logs/claude-agent-otel" AND textPayload="claude_code.tool_decision" AND labels.decision="reject"'
```

---

## Cloud Monitoring (PromQL via Managed Prometheus)

```promql
# Tokens/sec by type (input vs output vs cache)
sum by (type) (rate(claude_code_token_usage_tokens_total[5m]))

# Hourly spend (USD) by model
sum by (model) (increase(claude_code_cost_usage_USD_total[1h]))

# Hourly spend (USD) by GCP user — gcp_user comes from the `gcp_user` custom
# resource attribute (OTEL_RESOURCE_ATTRIBUTES), set from your gcloud/ADC
# account in dev-local.sh. Claude Code attaches it as a datapoint label, so it
# groups directly here. This is the meaningful human attribution on the Vertex
# backend, where the built-in user_id is an anonymous per-machine id and
# user_email / user_account_uuid are absent (they appear under 1P/OAuth auth).
sum by (gcp_user) (increase(claude_code_cost_usage_USD_total[1h]))

# (anonymous fallback) Hourly spend by the built-in user.id
sum by (user_id) (increase(claude_code_cost_usage_USD_total[1h]))

# Hourly spend (USD) by service — GMP maps the service.name resource attr
# (OTEL_SERVICE_NAME, e.g. resume-agent vs resume-agent-local) to the job label.
sum by (job) (increase(claude_code_cost_usage_USD_total[1h]))

# Tool-call rate by tool name (uses the guardrail counter, which fires once per tool call)
sum by (tool) (rate(guardrail_decisions_total[5m]))

# Deny ratio (%)
100 * sum(increase(guardrail_decisions_total{decision="deny"}[15m]))
    / sum(increase(guardrail_decisions_total[15m]))

# Sessions started per hour
sum(increase(claude_code_session_count_total[1h]))

# Active time per model (seconds)
sum by (model) (increase(claude_code_active_time_total_seconds_total[1h]))
```

> Metric-name shape: the Agent SDK emits `claude_code.token.usage` (OTel dotted). The `googlemanagedprometheus` exporter normalizes to `claude_code_token_usage` and appends a unit suffix (`_tokens`) and `_total` for counters. If a query returns empty, check the actual name in Metrics Explorer — suffixes vary with collector version.

---

## SecOps alerting — example policies

Create via `gcloud alpha monitoring policies create --policy-from-file=<file>.yaml`.

> `conditionPrometheusQueryLanguage` fires whenever the query returns a series; the threshold is part of the PromQL expression, not a separate `threshold:` field.

### 1. Spike in guardrail denies

```yaml
displayName: "Agent guardrail deny spike"
combiner: OR
conditions:
  - displayName: ">20 denies in 5 min"
    conditionPrometheusQueryLanguage:
      query: sum(increase(guardrail_decisions_total{decision="deny"}[5m])) > 20
      duration: 0s
      evaluationInterval: 60s
```

### 2. Cost anomaly

```yaml
displayName: "Agent cost anomaly (hourly)"
combiner: OR
conditions:
  - displayName: ">$5 in the last hour"
    conditionPrometheusQueryLanguage:
      query: sum(increase(claude_code_cost_usage_USD_total[1h])) > 5
      duration: 0s
      evaluationInterval: 300s
```

### 3. Unusual tool usage (a tool that's normally rare suddenly spikes)

```yaml
displayName: "Unexpected tool usage"
combiner: OR
conditions:
  - displayName: "Write calls outside baseline"
    conditionPrometheusQueryLanguage:
      query: sum(increase(guardrail_decisions_total{tool="Write"}[10m])) > 50
      duration: 0s
      evaluationInterval: 60s
```

### 4. p95 interaction latency SLO

```yaml
displayName: "Agent interaction p95 > 60s"
combiner: OR
conditions:
  - displayName: "p95 latency"
    conditionPrometheusQueryLanguage:
      query: >
        histogram_quantile(0.95,
          sum by (le) (rate(traces_span_metrics_duration_milliseconds_bucket{span_name="claude_code.interaction"}[5m]))
        ) > 60000
      duration: 300s
      evaluationInterval: 60s
```

> Latency histograms are produced by the `span_metrics` connector in `k8s/collector.yaml` — Cloud Trace does not auto-export per-span latency metrics.

---

## Collector self-observability (production next step)

This demo's collector config omits the `otlp/self-metrics` receiver from [Google's reference config](https://cloud.google.com/stackdriver/docs/instrumentation/opentelemetry-collector-gke#gotc-provided-config). In production, add it so the collector exports its own health metrics (`otelcol_receiver_accepted_spans`, `otelcol_exporter_sent_spans`, `otelcol_exporter_send_failed_*`, queue depth) into the same Managed Prometheus pipeline — that's how you alert on the collector silently dropping data:

```promql
# Collector is failing to export (alert-worthy)
sum(rate(otelcol_exporter_send_failed_spans_total[5m])) > 0

# Pipeline backpressure
sum(otelcol_exporter_queue_size) by (exporter)
```

The wiring is a second OTLP receiver on `:14317` plus a `service.telemetry.metrics.readers` block that loops the collector's internal metrics back into it; see Google's reference config for the exact shape.

---

## References

- Google's nearest native equivalent: [Vertex AI Agent Engine monitoring dashboard](https://cloud.google.com/agent-builder/agent-engine/manage/monitoring) — same shape (tokens, latency, error rate, tool calls), useful as a side-by-side comparison.
- Resource attributes `cost_center` and `team` (set in `k8s/agent.yaml`) let you build per-team cost rollups: `sum by (team) (increase(claude_code_cost_usage_USD_total[1d]))`.
- The `gcp_user` attribute (set from your gcloud/ADC identity in `dev-local.sh`) attributes usage to a human: `sum by (gcp_user) (increase(claude_code_cost_usage_USD_total[1d]))`. It rides the same datapoint-label mechanism as `cost_center`/`team`, so it works across metrics, traces, and log `labels.gcp_user`. **Use the single-token key `gcp_user`, not `gcp.user`** — the googlecloud log exporter reserves `gcp.*` attribute keys for Cloud Logging LogEntry fields (e.g. `gcp.log_name`), so a dotted `gcp.user` survives in metrics but is silently dropped from logs. In-cluster (`k8s/agent.yaml`) the agent runs as the shared `resume-agent` KSA, not a human, so per-user attribution applies to the local-dev path; use `job`/`service.name` for the deployed service.
