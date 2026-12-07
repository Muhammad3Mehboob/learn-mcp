import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Factory function - called PER REQUEST
function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "0.1.0" },
    { instructions: "Two simple tools: greet and get_time." }
  );

  // Tool: greet - required name string, returns greeting
  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The name to greet"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      return {
        content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom's MCP server.` }],
      };
    }
  );

  // Tool: get_time - optional IANA timezone string, returns current time
  server.registerTool(
    "get_time",
    {
      description: "Get the current time in an optional IANA timezone (defaults to UTC).",
      inputSchema: z.object({
        timezone: z
          .string()
          .default("UTC")
          .describe("IANA timezone identifier (e.g., 'Asia/Karachi'). Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      // Validate timezone using Intl.DateTimeFormat
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: timezone });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid timezone: '${timezone}'. Use a valid IANA timezone like 'UTC', 'America/New_York', 'Europe/London', 'Asia/Karachi', etc.`,
            },
          ],
        };
      }

      const now = new Date();
      const timeString = now.toLocaleString("en-US", {
        timeZone: timezone,
        hourCycle: "h23",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      return {
        content: [{ type: "text", text: `Current time in ${timezone}: ${timeString}` }],
      };
    }
  );

  return server;
}

// Create handler ONCE at module level
// The factory is called per request
export const handler = createMcpHandler(createMcpServer);

// Cloudflare Worker fetch handler
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
