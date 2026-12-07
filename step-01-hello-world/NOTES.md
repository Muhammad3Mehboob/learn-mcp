# Step 01: Hello World - Notes

## What This Is

A minimal remote MCP server on Cloudflare Workers with two tools:
- `greet` - Returns a personalized greeting
- `get_time` - Returns current time in any IANA timezone (defaults to UTC)

Built with:
- **MCP SDK v2** (`@modelcontextprotocol/server@2.4.0`)
- **Cloudflare's stateless handler** (`createMcpHandler` from `agents/mcp/server`)
- **Zod 4** for input validation
- **Vitest** with Cloudflare plugin for testing in Workers runtime

## Key Architecture Decisions

**Stateless by design:** The `McpServer` is created fresh per request inside a factory function, not at module level. This prevents state leakage between requests and ensures true statelessness.

```typescript
// ✅ Correct - factory creates fresh instance per request
const handler = createMcpHandler(() => new McpServer(...));

// ❌ Wrong - shared instance across all requests
const server = new McpServer(...);
const handler = createMcpHandler(() => server);
```

## Live Server

**Production URL:**
```
https://learn-mcp-step-01.mehboobmuhammad125.workers.dev/mcp
```

## Commands

### Development
```bash
npm run dev          # Start local server at http://localhost:8787/mcp
npm test             # Run concurrency test (20 concurrent requests)
npm run typecheck    # Type-check with TypeScript
```

### Deployment
```bash
npx wrangler login   # First time only
npm run deploy       # Deploy to Cloudflare Workers
```

## Testing in Clients

### MCP Inspector
1. Open https://inspector.anthropic.com/
2. Select **HTTP (Streamable)** transport
3. Enter URL: `https://learn-mcp-step-01.mehboobmuhammad125.workers.dev/mcp`
4. Click **Connect**

### Claude Desktop
1. Settings → Connectors → Add custom connector
2. Enter the production URL above
3. Try: *"Use the greet tool to say hello to [name]"*

### ChatGPT
1. Settings → ChatGPT Plugins (or Custom MCP servers)
2. Add the production URL
3. Test with the same greeting request

## Manual Testing

```bash
# List tools
curl -X POST https://learn-mcp-step-01.mehboobmuhammad125.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Call greet
curl -X POST https://learn-mcp-step-01.mehboobmuhammad125.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"greet","arguments":{"name":"World"}}}'

# Call get_time (Asia/Karachi)
curl -X POST https://learn-mcp-step-01.mehboobmuhammad125.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_time","arguments":{"timezone":"Asia/Karachi"}}}'
```

## What I Learned

1. **MCP SDK v2 API:** `server.registerTool()` instead of v1's `server.tool()`. Input and output schemas must be wrapped in `z.object(...)`.

2. **Stateless handler pattern:** `createMcpHandler` takes a factory function that returns a fresh `McpServer` per request. The handler itself is created once at module level, but calls the factory for each request.

3. **Cloudflare Vitest plugin:** Needs `main: "./src/index.ts"` in the config to access worker exports via `import { exports } from "cloudflare:workers"`.

4. **MCP transport requirements:** The handler requires `Accept: application/json, text/event-stream` header and returns SSE by default. Response format: `event: message\ndata: {...json-rpc...}`.

5. **Tool design:** Keep descriptions clear and specific. Use `readOnlyHint: true` for read-only tools. Return structured errors with `isError: true` rather than throwing exceptions.

## Verification Checklist

- [x] Typecheck passes
- [x] Tests pass (20 concurrent requests without mixing responses)
- [x] Local server works (`npm run dev`)
- [x] Deployed to Cloudflare Workers
- [x] Both tools work in production
- [x] Error handling works (invalid timezone returns clear error)
- [ ] Tested in Claude Desktop (screenshots pending)
- [ ] Tested in ChatGPT (screenshots pending)
