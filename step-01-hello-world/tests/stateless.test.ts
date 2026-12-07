import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

interface MCPResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content: Array<{ type: string; text: string }>;
  };
  error?: {
    code: number;
    message: string;
  };
}

function parseMCPResponse(body: string, contentType: string | null): MCPResponse {
  let parsed: MCPResponse;

  // Handle SSE response
  if (contentType?.includes("text/event-stream")) {
    const lines = body.trim().split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        try {
          parsed = JSON.parse(trimmed.slice(6)) as MCPResponse;
          break;
        } catch {
          continue;
        }
      }
    }
    if (!parsed) {
      throw new Error(`No valid JSON in SSE response. Body:\n${body}`);
    }
  } else {
    // JSON response
    parsed = JSON.parse(body) as MCPResponse;
  }

  // Fail immediately if there's an error field
  if (parsed.error) {
    throw new Error(
      `MCP error response: ${parsed.error.message} (code: ${parsed.error.code})\nFull body:\n${body}`
    );
  }

  return parsed;
}

describe("Stateless server test", () => {
  it("handles 20 concurrent greet requests without mixing responses", async () => {
    const promises = Array.from({ length: 20 }, (_, i) =>
      exports.default.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Host": "localhost",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: {
              name: "greet",
              arguments: { name: `User${i}` },
            },
          }),
        })
      )
    );

    const responses = await Promise.all(promises);
    const results = await Promise.all(
      responses.map(async (r) => {
        const body = await r.text();
        const contentType = r.headers.get("content-type");
        return parseMCPResponse(body, contentType);
      })
    );

    // Verify each response has the correct id and name
    results.forEach((result, i) => {
      expect(result.id).toBe(i + 1);
      expect(result.result?.content[0].text).toContain(`User${i}`);
    });
  });
});
