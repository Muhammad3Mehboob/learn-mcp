---
id: 002
title: Implement Tool Annotations and Structured Responses in Step 02
stage: green
date: 2026-12-08
surface: agent
model: claude-sonnet-5-5
feature: step-02-tool-design
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "tool-annotations", "structured-content", "step-02"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-02-tool-design/src/index.ts
  - step-02-tool-design/tests/stateless.test.ts
tests:
  - npm test
---

## Prompt

Make each tool return structured content alongside a short human-readable text summary. Add tool annotations: mark the read tools readOnlyHint and delete_note destructiveHint. Explain how Claude and ChatGPT use these hints.

## Response snapshot

Added `structuredContent` to all four notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) alongside concise text summaries. Configured `annotations` on each tool (`readOnlyHint: true` for read/list tools, `destructiveHint: true` for `delete_note`, and `idempotentHint` where applicable). Explained how LLM chat interfaces (Claude and ChatGPT) interpret these hints for safety prompts, auto-approval heuristics, and execution planning.

## Outcome

- ✅ Impact: Complete structured content and semantic tool annotations implemented and verified in step-02.
- 🧪 Tests: 8 passed (Vitest + Cloudflare Workers pool).
- 📁 Files: `step-02-tool-design/src/index.ts`, `step-02-tool-design/tests/stateless.test.ts`.
- 🔁 Next prompts: Proceed to step-03 (resources and prompts).
- 🧠 Reflection: Tool annotations provide critical metadata that client applications use to determine whether a tool call requires user confirmation before execution.
