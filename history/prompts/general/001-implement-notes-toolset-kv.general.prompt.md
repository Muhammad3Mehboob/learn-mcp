---
id: 001
title: Implement Notes Toolset with Workers KV in Step 02
stage: green
date: 2026-12-08
surface: agent
model: Omniroute-free
feature: step-02-tool-design
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "workers-kv", "tool-design", "step-02", "cloudflare-workers"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-02-tool-design/src/index.ts
  - step-02-tool-design/wrangler.jsonc
  - step-02-tool-design/vitest.config.ts
  - step-02-tool-design/tests/stateless.test.ts
tests:
  - npm run typecheck
  - npm test
---

## Prompt

Replace the demo tools with a notes toolset: list_notes, get_note, create_note and delete_note. Store the notes in a Workers KV namespace bound as NOTES, not in the Worker's memory, and explain why memory would fail once the server is online. Give me the Wrangler command to create the namespace and add the binding to the wrangler config. Use precise input schemas (required fields, string limits, enums where it makes sense) and descriptions that tell the model when to use each tool.

## Response snapshot

Implemented a complete notes toolset (list_notes, get_note, create_note, delete_note) stored in Cloudflare Workers KV under the `NOTES` binding. Explained why in-memory state fails in distributed serverless isolates. Documented wrangler CLI commands, config schema, model-oriented descriptions, and precise Zod schemas with category enums and string bounds. Configured Vitest Miniflare KV bindings and verified with all tests passing.

## Outcome

- ✅ Impact: Replaced placeholder greet/get_time tools with durable KV-backed notes tools in step-02.
- 🧪 Tests: 8 passed across 2 test files (Vitest + Cloudflare Workers plugin).
- 📁 Files: Updated src/index.ts, wrangler.jsonc, vitest.config.ts, tests/stateless.test.ts.
- 🔁 Next prompts: Test locally via MCP Inspector or proceed to step-03.
- 🧠 Reflection: Workers KV provides global eventual consistency suitable for notes, while binding access via `cloudflare:workers` `env` ensures stateless request handling without global state leaks.

## Evaluation notes (flywheel)

- Failure modes observed: None
- Graders run and results (PASS/FAIL): PASS (typecheck + vitest)
- Prompt variant (if applicable): none
- Next experiment (smallest change to try): Manual verification with MCP Inspector
