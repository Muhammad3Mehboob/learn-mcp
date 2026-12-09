---
id: 004
title: Create Bad Tool Example and Comparison Doc in Step 02
stage: explainer
date: 2026-12-08
surface: agent
model: claude-sonnet-5-5
feature: step-02-tool-design
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "tool-design", "step-02", "comparison"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-02-tool-design/src/bad-tool-example.ts
  - step-02-tool-design/TOOL_COMPARISON.md
tests:
  - npm run typecheck
  - npm test
---

## Prompt

Create a deliberately badly designed version of one tool in a separate file (vague name, loose schema, no description), and write a short markdown comparison explaining why the good version gets called correctly more often.

## Response snapshot

Created `step-02-tool-design/src/bad-tool-example.ts` with a deliberately flawed `do_note` tool (vague name, omitted description, loose optional `z.unknown()` / `z.string()` schema, no annotations, opaque `throw`, and raw JSON response). Created `step-02-tool-design/TOOL_COMPARISON.md` comparing `do_note` against `create_note` and explaining why tight schemas, clear descriptions, annotations, structured output, and recoverable errors lead to higher tool-calling accuracy. Verified `npm run typecheck` and `npm test` pass.

## Outcome

- ✅ Impact: Added concrete good-vs-bad tool design reference in `step-02-tool-design`.
- 🧪 Tests: `npm run typecheck` passed; 10 tests passed across 2 test files.
- 📁 Files: `step-02-tool-design/src/bad-tool-example.ts`, `step-02-tool-design/TOOL_COMPARISON.md`.
- 🔁 Next prompts: Deploy step-02 or test with MCP Inspector.
- 🧠 Reflection: Tool names, descriptions, and Zod schemas are part of the model's prompt; ambiguity in any of them directly degrades call accuracy.
