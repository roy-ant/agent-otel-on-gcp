/**
 * App-layer guardrails for the resume agent.
 *
 * Demonstrates two Agent SDK controls working together:
 *
 *   • Declarative: Options.allowedTools scopes *which* tools exist.
 *   • Programmatic: a PreToolUse hook inspects *each call* and allows/denies it.
 *
 * Every decision is emitted as an OpenTelemetry span so it appears in the same
 * Cloud Trace as the agent's own claude_code.* spans — this is the bridge
 * between guardrails and observability.
 *
 * The Model Armor callout is a stub: if MODEL_ARMOR_ENDPOINT is set, the hook
 * POSTs the tool call there and honors a deny verdict. Swap the stub for a
 * real Model Armor template to enable runtime scanning.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { metrics, trace, SpanStatusCode, type Counter } from "@opentelemetry/api";
import { logs, SeverityNumber, type Logger } from "@opentelemetry/api-logs";
import type {
  HookInput,
  HookJSONOutput,
  PreToolUseHookInput,
} from "@anthropic-ai/claude-agent-sdk";

const tracer = trace.getTracer("resume-agent.guardrails");
// Counter is created lazily (on first hook call) rather than at module load.
// ESM hoists this module's import in server.ts ahead of the NodeSDK.start()
// call there, so a counter created here at top level would bind to the
// no-op MeterProvider and every .add() would be silently dropped. Tracers
// late-bind at startActiveSpan() time, so `tracer` above is fine.
let _decisionsTotal: Counter | undefined;
let _guardLogger: Logger | undefined;
function guardLogger(): Logger {
  return (_guardLogger ??= logs.getLogger("resume-agent.guardrails"));
}
function decisionsTotal(): Counter {
  // OTel dotted name; the googlemanagedprometheus exporter normalizes this to
  // guardrail_decisions_total. Naming it with _total here would double-suffix.
  return (_decisionsTotal ??= metrics
    .getMeter("resume-agent.guardrails")
    .createCounter("guardrail.decisions", {
      unit: "1",
      description: "PreToolUse guardrail decisions by tool and outcome",
    }));
}

export const WORKSPACE_ROOT = path.resolve(
  process.env.AGENT_WORKSPACE ?? "/tmp/agent-workspace",
);
const BLOCKED_SEARCH_TERMS = new Set([
  "internal",
  "confidential",
  "secret",
  "password",
  "api key",
]);
const MODEL_ARMOR_ENDPOINT = (process.env.MODEL_ARMOR_ENDPOINT ?? "").trim();

/**
 * Resolve a requested Write path against the workspace root. Uses
 * fs.realpathSync on the deepest existing ancestor so `..`, absolute paths,
 * and symlink targets are normalized before the containment check.
 */
function isWithinWorkspace(rawPath: string): boolean {
  if (!rawPath) return false;
  let candidate: string;
  try {
    candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(WORKSPACE_ROOT, rawPath);
    // Canonicalize through any existing symlinked ancestors.
    let probe = candidate;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    candidate = path.join(fs.realpathSync(probe), path.relative(probe, candidate));
  } catch {
    return false;
  }
  // Realpath the workspace root too, so the check is symmetric when the
  // workspace path itself contains a symlink (e.g. macOS /tmp → /private/tmp).
  let root: string;
  try {
    root = fs.realpathSync(WORKSPACE_ROOT);
  } catch {
    return false;
  }
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function deny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Return a deny reason from Model Armor, or null to allow.
 *
 * Fails **closed**: if MODEL_ARMOR_ENDPOINT is configured and the call
 * errors, times out, or returns an unparseable body, the tool call is
 * denied. A security gate that falls open on a network blip isn't a gate.
 *
 * This is a stub integration point. A real deployment would call the
 * Model Armor sanitizeUserPrompt API with a configured template and
 * inspect the SanitizationResult.
 */
async function askModelArmor(
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<string | null> {
  if (!MODEL_ARMOR_ENDPOINT) {
    return null; // not configured → guardrail is opt-in, skip cleanly
  }
  let action: unknown;
  let reason: unknown;
  try {
    const resp = await fetch(MODEL_ARMOR_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: toolName, input: toolInput }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      return `Model Armor check failed (HTTP ${resp.status}); denying by default`;
    }
    const body = (await resp.json()) as { action?: unknown; reason?: unknown };
    action = body.action;
    reason = body.reason;
  } catch (e) {
    // any failure path is a deny
    const kind = e instanceof Error ? e.constructor.name : typeof e;
    return `Model Armor check failed (${kind}); denying by default`;
  }
  if (action === "ALLOW") return null;
  if (action === "DENY") return String(reason ?? "blocked by Model Armor");
  return `Model Armor returned unexpected action=${JSON.stringify(action)}; denying by default`;
}

/** Agent SDK PreToolUse hook — runs once per tool call. */
export async function preToolUseGuard(
  input: HookInput,
  toolUseId: string | undefined,
  _opts: { signal: AbortSignal },
): Promise<HookJSONOutput> {
  if (input.hook_event_name !== "PreToolUse") return {};
  const { tool_name: toolName, session_id: sessionId } =
    input as PreToolUseHookInput;
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;

  return tracer.startActiveSpan("guardrail.pre_tool_use", async (span) => {
    span.setAttribute("tool.name", toolName);
    span.setAttribute("session.id", sessionId ?? "");

    let decision: "allow" | "deny" = "allow";
    let reason = "policy ok";

    if (toolName === "Write" || toolName === "Read" || toolName === "Edit") {
      const filePath = String(toolInput.file_path ?? "");
      span.setAttribute("tool.input.file_path", filePath);
      if (!isWithinWorkspace(filePath)) {
        decision = "deny";
        reason = `${toolName} outside workspace root ${WORKSPACE_ROOT}`;
      }
    } else if (toolName === "WebSearch") {
      const q = String(toolInput.query ?? "").toLowerCase();
      const hit = [...BLOCKED_SEARCH_TERMS].find((t) => q.includes(t));
      if (hit) {
        decision = "deny";
        reason = `query contains blocked term: '${hit}'`;
      }
    }

    if (decision === "allow") {
      const armorReason = await askModelArmor(toolName, toolInput);
      if (armorReason) {
        decision = "deny";
        reason = armorReason;
        span.setAttribute("guardrail.source", "model_armor");
      }
    }

    span.setAttribute("guardrail.decision", decision);
    span.setAttribute("guardrail.reason", reason);
    decisionsTotal().add(1, { tool: toolName, decision });
    // Emit a log record so the deny reason is queryable in Log Analytics
    // alongside the CLI's claude_code.tool_decision event (joined on
    // tool_use_id). The CLI's events don't carry the reason text.
    guardLogger().emit({
      body: "guardrail.decision",
      severityNumber:
        decision === "deny" ? SeverityNumber.WARN : SeverityNumber.INFO,
      attributes: {
        decision,
        reason,
        tool_name: toolName,
        tool_use_id: toolUseId ?? "",
        "session.id": sessionId ?? "",
      },
    });
    if (decision === "deny") {
      span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
      span.end();
      return deny(reason);
    }
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
    return {};
  });
}
