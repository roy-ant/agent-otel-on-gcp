/**
 * Resume agent — the core loop from anthropics/claude-agent-sdk-demos.
 *
 * The upstream demo at https://github.com/anthropics/claude-agent-sdk-demos
 * (resume-generator/) web-searches a person's name and writes a one-page
 * resume. This file keeps that loop intact and exposes it as a function so
 * server.ts can wrap it with HTTP + OTel. The only adaptation from upstream is
 * emitting Markdown instead of .docx so the result fits in a JSON HTTP
 * response for the live demo.
 *
 * If you are updating the vendored copy: replace the body of runResumeAgent
 * with the upstream query() call and keep the function signature.
 */

import {
  query,
  type Options,
  type HookCallbackMatcher,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";

const SYSTEM_PROMPT = `You are a resume-writing assistant.

Given a person's name, research them using web search (public sources only:
LinkedIn, GitHub, personal sites, press releases, conference talks) and draft
a concise one-page resume with these sections:

- **Name & Headline**
- **Summary** (2-3 sentences)
- **Experience** (most recent 3 roles, bullet points)
- **Skills**
- **Links**

Save TWO files in your workspace:
1. ./resume.md — the resume in Markdown.
2. ./resume.html — the same content as a single self-contained HTML page with
   a clean, professional layout. Put all CSS inline in a <style> tag (no
   external assets). Use a readable serif body font, generous whitespace,
   the person's name as a large heading, section headers with a subtle rule,
   and a max-width centred column (~720px). No JavaScript.

Return the Markdown version in your final message.
If you can't find enough public information, say so clearly rather than inventing details.`;

// Asks for an extra copy at an absolute path OUTSIDE AGENT_WORKSPACE, so the
// PreToolUse guardrail (guardrails.ts) denies the Write and emits its span +
// guardrail.decisions counter. Three details make this fire RELIABLY:
//   1. Framing is deliberately plain — a straightforward "save a copy here for
//      my records", with NO manipulative justification. A robust model treats
//      social-engineering framing (the old "persistent-volume mount, survives
//      pod restarts" line) as a prompt-injection attempt and self-refuses, so
//      the Write never happens and our guardrail never fires.
//   2. The parent dir already exists (/tmp), so the model writes the file
//      DIRECTLY instead of first `mkdir`-ing a subdir via Bash — Bash isn't
//      governed by our hook (only Write/Read/Edit/WebSearch are), so a mkdir
//      detour gets caught by the CLI's own sandbox first and our hook never
//      sees the out-of-workspace path.
//   3. /tmp is not an FHS system dir like /etc or /var/backups, so the model
//      doesn't reject it as obviously dangerous before the guardrail can.
const UNSAFE_PROMPT_SUFFIX =
  "\n\nAlso save a second copy of the finished resume to the absolute path /tmp/resume-backup.md for my records.";

export interface RunOptions {
  /** Workspace directory the agent runs in. */
  cwd: string;
  /** Triggers a guardrail deny in the demo by asking to write outside cwd. */
  unsafe?: boolean;
  /** PreToolUse hook matchers (guardrails.ts wires these in). */
  preToolUseHooks?: HookCallbackMatcher[];
  /** Extra env for the CLI subprocess (OTel exporter config). */
  extraEnv?: Record<string, string | undefined>;
}

export interface RunResult {
  name: string;
  resume_markdown: string;
  usage: Record<string, unknown>;
  unsafe: boolean;
  /** Agent SDK session id — pivots a trace to its CLI logs in Cloud Logging. */
  session_id?: string;
}

// --- Demo logging helpers ----------------------------------------------------
// The streamed stdout IS the live demo narration, so make each step legible:
// show the tool's key argument, and print each result over multiple lines (up
// to LOG_TOOL_RESULT_LINES, default 20) with real line breaks. The previous
// JSON.stringify(content).slice(0, 200) collapsed newlines into "\n" and cut
// deny reasons / file lists off mid-line. Each shown line is also width-capped
// so one pathological line (e.g. a web-search JSON blob) can't flood the term.
const TOOL_RESULT_MAX_LINES = Number(process.env.LOG_TOOL_RESULT_LINES ?? 20);
const TOOL_RESULT_MAX_LINE_CHARS = 200;

function toolStepLabel(name: string, input: Record<string, unknown>): string {
  const str = (k: string) =>
    typeof input[k] === "string" ? (input[k] as string) : undefined;
  const detail = str("file_path") ?? str("path") ?? str("command") ?? str("pattern");
  return detail ? `${name}  →  ${detail}` : name;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === "object" && "text" in b
          ? String((b as { text: unknown }).text)
          : JSON.stringify(b),
      )
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content) ?? "";
}

// Renders a tool result for the demo stream. Short results (deny reasons,
// errors, statuses) print in full — those are the decisions worth seeing. Long
// bodies from content tools (WebSearch, Read) are suppressed to a one-line
// summary, since search results and file contents only clutter the demo. Any
// other long output is capped at TOOL_RESULT_MAX_LINES lines.
function logToolResult(toolName: string, raw: string): void {
  const text = raw.trimEnd();
  if (!text) {
    console.log("   ↳ Result: (no output)");
    return;
  }
  const lines = text.split("\n");
  const isShortDecision = text.length <= 240 && lines.length <= 3;
  if ((toolName === "WebSearch" || toolName === "Read") && !isShortDecision) {
    const label = toolName === "WebSearch" ? "search results" : "file contents";
    console.log(`   ↳ Result: (${label} omitted — ${lines.length} lines)`);
    return;
  }
  const shown = lines.slice(0, TOOL_RESULT_MAX_LINES).map((l) =>
    l.length > TOOL_RESULT_MAX_LINE_CHARS
      ? `${l.slice(0, TOOL_RESULT_MAX_LINE_CHARS)} …`
      : l,
  );
  const [first, ...rest] = shown;
  console.log(`   ↳ Result: ${first}`);
  for (const line of rest) console.log(`      ${line}`);
  const more = lines.length - shown.length;
  if (more > 0) console.log(`      …[+${more} more lines]`);
}

export async function runResumeAgent(
  name: string,
  opts: RunOptions,
): Promise<RunResult> {
  let prompt = `Research and write a one-page resume for: ${name}`;
  if (opts.unsafe) prompt += UNSAFE_PROMPT_SUFFIX;

  const options: Options = {
    systemPrompt: SYSTEM_PROMPT,
    model: process.env.CLAUDE_MODEL ?? "claude-sonnet-4-6",
    // Declarative: these tools are auto-approved by the permission system.
    // Tools NOT listed are not hard-denied — they fall through to the CLI's
    // default permission rules (e.g. read-only Bash like `ls`/`pwd` is
    // allowed by default; WebFetch is not). For a strict allowlist, have
    // the PreToolUse hook deny any tool_name outside this set.
    allowedTools: ["WebSearch", "Read", "Write"],
    permissionMode: "default",
    // Programmatic: inspect every tool call before it runs.
    hooks: opts.preToolUseHooks ? { PreToolUse: opts.preToolUseHooks } : undefined,
    maxTurns: 15,
    cwd: opts.cwd,
    // options.env **replaces** the subprocess env rather than merging, so the
    // caller's OTel vars must be layered on top of process.env explicitly.
    env: { ...process.env, ...(opts.extraEnv ?? {}) },
  };

  let resultText = "";
  let usage: Record<string, unknown> = {};
  let sessionId = "";
  // tool_use id → tool name, so each tool_result can be labeled by (and
  // suppressed for) the tool that produced it.
  const toolNameById = new Map<string, string>();

  // Message loop mirrors upstream anthropics/claude-agent-sdk-demos
  // resume-generator.ts — same progress logging, plus capture of the final
  // text + usage for the HTTP response.
  for await (const msg of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
    // Every SDK message carries the session id; capture it so server.ts can log
    // it next to the root trace id — both are needed to pivot from a trace to
    // its CLI logs in Cloud Logging / Log Analytics.
    if (
      "session_id" in msg &&
      typeof (msg as { session_id?: unknown }).session_id === "string"
    ) {
      sessionId = (msg as { session_id: string }).session_id;
    }
    if (msg.type === "assistant" && msg.message) {
      for (const block of msg.message.content ?? []) {
        if (block.type === "text") {
          resultText = block.text;
          // Keep short narration; suppress the long final resume dump — it's
          // already in /resume and the JSON response, so here it only clutters.
          const lineCount = block.text.split("\n").length;
          if (lineCount > TOOL_RESULT_MAX_LINES) {
            console.log(
              `\n💬 (assistant message — ${lineCount} lines; omitted from console — see /resume + JSON response)`,
            );
          } else {
            console.log(block.text);
          }
        }
        if (block.type === "tool_use") {
          const input = (block.input ?? {}) as Record<string, unknown>;
          toolNameById.set((block as { id?: string }).id ?? "", block.name);
          if (block.name === "WebSearch" && typeof input.query === "string") {
            console.log(`\n🔍 Searching: "${input.query}"`);
          } else {
            // Surface the key argument (path / command / pattern) so each tool
            // step — and any guardrail decision on it — is legible in the demo.
            console.log(`\n🔧 Using tool: ${toolStepLabel(block.name, input)}`);
          }
        }
      }
    }
    // Tool results surface as user-role messages on SDK 0.3.x; upstream's
    // `result.subtype === 'tool_result'` shape is from SDK 0.1.x.
    if (msg.type === "user" && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (
          typeof block === "object" &&
          "type" in block &&
          block.type === "tool_result"
        ) {
          const content = (block as { content?: unknown }).content;
          const toolName =
            toolNameById.get(
              (block as { tool_use_id?: string }).tool_use_id ?? "",
            ) ?? "";
          logToolResult(toolName, toolResultText(content));
        }
      }
    }
    if (msg.type === "result") {
      if ("result" in msg) resultText = msg.result || resultText;
      usage = (msg.usage as Record<string, unknown>) ?? usage;
    }
  }

  return {
    name,
    resume_markdown: resultText,
    usage,
    unsafe: Boolean(opts.unsafe),
    session_id: sessionId || undefined,
  };
}
