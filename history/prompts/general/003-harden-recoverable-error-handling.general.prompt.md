---
id: 003
title: Harden Recoverable Error Handling in Step 02
stage: refactor
date: 2026-12-08
surface: agent
model: claude-sonnet-5-5
feature: step-02-tool-design
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "error-handling", "step-02", "workers-kv"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-02-tool-design/src/index.ts
  - step-02-tool-design/tests/stateless.test.ts
tests:
  - npm run typecheck
  - npm test
---

## Prompt

Review error handling. When a note isn't found or the input is invalid, return a clear, recoverable error message the model can act on instead of throwing.

## Response snapshot

Reviewed all four tool handlers and KV helpers in `step-02-tool-design/src/index.ts`. Added `try/catch` blocks around all KV operations so storage or JSON-parse failures return structured `{ isError: true }` responses instead of throwing opaque exceptions. Improved empty/out-of-range pagination messages in `list_notes` and not-found messages in `get_note` and `delete_note` to guide the model toward valid recovery calls (`list_notes`, `offset: 0`, `create_note`). Added tests covering invalid UUIDs and out-of-range offsets.

## Outcome

- ✅ Impact: All tools return clear, actionable, recoverable error responses without unhandled throws.
- 🧪 Tests: `npm run typecheck` passed; 10 tests passed across 2 test files.
- 📁 Files: `step-02-tool-design/src/index.ts`, `step-02-tool-design/tests/stateless.test.ts`.
- 🔁 Next prompts: Deploy or test locally via MCP Inspector.
- 🧠 Reflection: Actionable error messages (telling the model which tool or argument to use next) let the LLM self-correct on the very next turn instead of stalling or retrying the same invalid call.
