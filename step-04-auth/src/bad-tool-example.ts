/**
 * Deliberately BADLY designed MCP tool example (for comparison only — not registered on the server).
 * Compare this against `create_note` in `src/index.ts`.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadToolExample(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // 1. Vague name: does it create, update, read, or delete?
    "do_note",
    {
      // 2. No description: the model has no idea when or why to call this tool.
      // 3. Loose schema: everything is optional, untyped, and has no length limits or enums.
      inputSchema: z.object({
        // Intentionally loose `z.unknown()` to demonstrate poor schema design
        data: z.unknown().optional(),
        kind: z.string().optional(),
        flags: z.record(z.string(), z.unknown()).optional(),
      }),
      // 4. No annotations: clients cannot tell if this is read-only or destructive.
    },
    async (args) => {
      // 5. Throws an opaque exception instead of returning a recoverable `isError: true` response.
      if (!args.data) {
        throw new Error("bad input");
      }

      const id = crypto.randomUUID();
      await kv.put(`note:${id}`, JSON.stringify(args));

      // 6. Returns only raw JSON text with no human-readable summary or structuredContent.
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, id }) }],
      };
    }
  );
}
