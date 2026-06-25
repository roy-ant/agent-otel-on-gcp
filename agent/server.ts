/**
 * Thin HTTP wrapper around the resume-generator demo for GKE + OTel.
 *
 * Guardrails: the PreToolUse hook in guardrails.ts inspects every
 * tool call, enforces policy, and emits an OTel span per decision.
 *
 * Observability: the Agent SDK's CLI subprocess emits
 * claude_code.* spans/metrics/logs via env-var OTel config; this server emits
 * its own span for the HTTP request and injects TRACEPARENT into the
 * subprocess so claude_code.interaction becomes a child of the request span.
 * All of it flows through the Google-Built OTel Collector into Cloud Trace /
 * Monitoring / Logging.
 */

import * as fs from "node:fs";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  context,
  propagation,
  trace,
  SpanStatusCode,
} from "@opentelemetry/api";

// --- OpenTelemetry: app-side tracer -----------------------------------------
// NOTE: ESM hoists `import` statements above all top-level code, so this
// start() actually runs *after* guardrails.ts has been evaluated. Tracers
// late-bind (startActiveSpan resolves the provider at call time), so spans
// from guardrails.ts work; meter instruments do NOT late-bind, which is why
// guardrails.ts creates its counter lazily on first use instead of at import.
const otelSdk = new NodeSDK({
  resource: resourceFromAttributes({
    "service.name": process.env.OTEL_SERVICE_NAME ?? "resume-agent",
  }),
  traceExporter: new OTLPTraceExporter(),
  metricReader: new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(),
    exportIntervalMillis: 10000,
  }),
  logRecordProcessors: [
    new BatchLogRecordProcessor(new OTLPLogExporter(), {
      scheduledDelayMillis: 2000,
    }),
  ],
});
otelSdk.start();
const tracer = trace.getTracer("resume-agent.http");

import express from "express";
import { WORKSPACE_ROOT, preToolUseGuard } from "./guardrails.js";
import { runResumeAgent } from "./resume-agent.js";

const app = express();
app.use(express.urlencoded({ extended: true }));

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

app.all("/generate", async (req, res) => {
  const src = { ...req.query, ...req.body } as Record<string, unknown>;
  const name = String(src.name ?? "").trim();
  const unsafe = ["1", "true", "yes"].includes(
    String(src.unsafe ?? "").toLowerCase(),
  );
  if (!name) {
    return res.status(400).json({ error: "missing required parameter: name" });
  }
  if (name.length > 200) {
    return res.status(400).json({ error: "name too long" });
  }
  fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });

  await tracer.startActiveSpan("resume-agent.request", async (span) => {
    span.setAttribute("demo.unsafe_mode", unsafe);
    span.setAttribute("http.route", "/generate");
    // Root trace id everything nests under (HTTP span → claude_code.interaction
    // → guardrail spans). Surface it up front so the run is findable in Cloud
    // Trace even if it errors mid-flight. PROJECT_ID (exported by dev-local.sh)
    // builds a direct deep-link; `tid=` opens that specific trace.
    const traceId = span.spanContext().traceId;
    const traceUrl = process.env.PROJECT_ID
      ? `https://console.cloud.google.com/traces/list?project=${process.env.PROJECT_ID}&tid=${traceId}`
      : undefined;
    console.log(`\n🔭 root trace ${traceId}${traceUrl ? `\n   ${traceUrl}` : ""}`);
    // Inject the active span context as W3C traceparent so the CLI
    // subprocess's claude_code.* spans parent under this request.
    // The SDK has auto-injection, but it uses a bundled @opentelemetry/api
    // (not a peerDependency), so its context.active() doesn't see our
    // span — verified empirically: without this, claude_code.interaction
    // lands in a separate trace with an orphaned parent.
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    const extraEnv = carrier.traceparent
      ? { TRACEPARENT: carrier.traceparent }
      : undefined;
    try {
      const result = await runResumeAgent(name, {
        cwd: WORKSPACE_ROOT,
        unsafe,
        preToolUseHooks: [{ hooks: [preToolUseGuard] }],
        extraEnv,
      });
      if (result.session_id) {
        span.setAttribute("claude_code.session_id", result.session_id);
        console.log(`   session_id ${result.session_id}`);
      }
      res.json({
        ...result,
        trace_id: traceId,
        ...(traceUrl ? { trace_url: traceUrl } : {}),
      });
    } catch (e) {
      console.error("agent run failed", e);
      span.recordException(e instanceof Error ? e : new Error(String(e)));
      span.setStatus({ code: SpanStatusCode.ERROR, message: "agent run failed" });
      res.status(500).json({ error: "agent run failed" });
    } finally {
      span.end();
    }
  });
});

// Serve the agent's HTML output for the side-by-side browser demo. Wraps
// whatever the agent wrote in a thin shell with a 3s auto-refresh so the
// browser tab updates after each `curl /generate` from the terminal.
app.get("/resume", (_req, res) => {
  const htmlPath = `${WORKSPACE_ROOT}/resume.html`;
  let body: string;
  let mtime = "";
  if (fs.existsSync(htmlPath)) {
    body = fs.readFileSync(htmlPath, "utf8");
    mtime = fs.statSync(htmlPath).mtime.toISOString();
  } else {
    body = `<main style="font:16px/1.6 system-ui;max-width:640px;margin:4rem auto;color:#555;text-align:center">
      <h2>No resume yet</h2>
      <p>Run <code>curl /generate?name=…</code> in the terminal — this page refreshes automatically.</p>
    </main>`;
  }
  // Agent-authored HTML is untrusted (a prompt-injected `name` could embed
  // script). A strict CSP keeps the inline styles working while blocking
  // any script/frame/fetch the agent might be coaxed into emitting.
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
  );
  res.type("html").send(`<!doctype html><meta charset="utf-8">
<meta http-equiv="refresh" content="3">
<title>resume-agent — latest output</title>
<div style="position:fixed;top:8px;right:12px;font:12px ui-monospace,monospace;color:#888">
  ${mtime ? `written ${mtime}` : "waiting…"} · auto-refresh 3s
</div>
${body}`);
});

app.get("/", (_req, res) => {
  res.json({
    service: "resume-agent",
    endpoints: {
      "/generate?name=<person>": "run the agent",
      "/generate?name=<person>&unsafe=true": "trigger a guardrail deny (demo)",
      "/resume": "latest resume.html (auto-refreshes; for side-by-side demo)",
      "/healthz": "liveness",
    },
  });
});

const port = Number(process.env.PORT ?? 8080);
app.listen(port, "0.0.0.0", () => {
  console.log(`resume-agent listening on :${port}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    await otelSdk.shutdown().catch(() => {});
    process.exit(0);
  });
}
