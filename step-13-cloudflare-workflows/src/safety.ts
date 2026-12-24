// Safe tool errors and structured tool logs.
//
// Expected, user-facing errors (bad cursor, missing customer, invalid date
// range) use SafeToolError so the tool can return a clear, recoverable message.
// Anything else is treated as an internal failure: the caller gets a generic
// retry message and the log line carries only the company, tool, outcome and
// time. Never put rows, SQL, bound parameters, connection strings or raw
// database error messages into a response or a log line.

export class SafeToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeToolError";
  }
}

export type ToolLogOutcome = "ok" | "rejected" | "error";

export function logToolEvent(
  orgId: string,
  tool: string,
  outcome: ToolLogOutcome
): void {
  try {
    console.error(
      JSON.stringify({
        event: "mcp_tool",
        orgId,
        tool,
        outcome,
        time: new Date().toISOString(),
      })
    );
  } catch {
    // Logging must never change a tool result.
  }
}

// A type alias (not an interface) so it is assignable to the SDK's
// CallToolResult, which has an index signature.
export type ToolErrorResult = {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
};

// Use for validation/domain rejections raised before or inside a tool.
export function toolRejection(
  orgId: string,
  tool: string,
  message: string
): ToolErrorResult {
  logToolEvent(orgId, tool, "rejected");
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

// Use in a catch block. SafeToolError messages are returned; all other errors
// are replaced with a generic recoverable message.
export function toolFailure(
  orgId: string,
  tool: string,
  err: unknown,
  fallbackMessage: string
): ToolErrorResult {
  if (err instanceof SafeToolError) {
    logToolEvent(orgId, tool, "rejected");
    return {
      isError: true,
      content: [{ type: "text", text: err.message }],
    };
  }
  logToolEvent(orgId, tool, "error");
  return {
    isError: true,
    content: [{ type: "text", text: fallbackMessage }],
  };
}
