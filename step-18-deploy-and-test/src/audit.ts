// Structured audit log for MCP tool calls.
//
// One line is written per tool call with the verified company and user, the
// tool name, the time, how long the handler took and the coarse result
// (ok, rejected or error). Tokens, tool arguments, tool results and personal
// data are never included. Workers Logs collects these lines when the Worker's
// observability setting is enabled in cloudflare.config.ts. Cloudflare keeps
// Workers Logs only for a limited time and they are not easy to query, so this
// is an operational audit trail rather than a long-term record.

export type ToolAuditResult = "ok" | "rejected" | "error";

// Tool error helpers mark the result object they build, so the tool wrapper
// can report "rejected" (a safe, user-facing refusal) separately from "error"
// (an internal failure) without changing the result the client receives.
const outcomes = new WeakMap<object, ToolAuditResult>();

export function markAuditOutcome<T extends object>(
  result: T,
  outcome: ToolAuditResult
): T {
  outcomes.set(result, outcome);
  return result;
}

export function auditOutcomeOf(result: unknown): ToolAuditResult {
  if (typeof result === "object" && result !== null) {
    const marked = outcomes.get(result);
    if (marked) return marked;
    if ((result as { isError?: unknown }).isError === true) return "rejected";
  }
  return "ok";
}

export function errorTypeOf(err: unknown): string {
  if (err instanceof Error && err.name && err.name !== "Error") return err.name;
  if (typeof err === "object" && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0 && code.length < 64) return code;
  }
  return "internal_error";
}

export function logToolAudit(
  orgId: string,
  userId: string,
  tool: string,
  durationMs: number,
  result: ToolAuditResult,
  errorType?: string,
  environment?: string
): void {
  try {
    const line: Record<string, unknown> = {
      event: "mcp_tool",
      orgId,
      userId,
      tool,
      time: new Date().toISOString(),
      duration_ms: Math.max(0, Math.round(durationMs)),
      result,
    };
    if (environment) line.environment = environment;
    if (errorType) line.error_type = errorType;
    console.error(JSON.stringify(line));
  } catch {
    // Logging must never change a tool result.
  }
}
