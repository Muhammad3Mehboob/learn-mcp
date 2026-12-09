---
id: 007
title: Expose Notes as Resources and List-Changed
stage: general
date: 2026-12-09
surface: agent
model: Omniroute-free
feature: step-03-resources-and-prompts
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "step-03", "resources", "resource-template", "list-changed", "subscriptions"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-03-resources-and-prompts/src/index.ts
tests:
  - npm run typecheck
  - npm test
---

## Prompt

Yes, proceed, with three conditions: (1) before writing code, check the installed @modelcontextprotocol/server package for the real registerResource and registerPrompt signatures and don't copy v1 examples from the skill; (2) check whether list_notes can actually filter by tag/category, and if it can't, make the prompt say how to filter, without changing the tool; (3) cap resources/list at a fixed number of notes. Then continue with prompt 3 only (resources and list-changed notification). Show me a short summary before moving to the prompt.

## Response snapshot

Verified the real v2 SDK signatures before writing any code (the vendored skill shows SDK v1 patterns). Then registered a `note://{id}` resource template with `ResourceTemplate` (its `list` callback enumerates concrete note resources, capped at `MAX_LISTED_RESOURCES = 25`) and a read callback that returns the note text as `TextResourceContents`. Added `handler.notify.resourcesChanged()` (the stateless handler's `ServerNotifier`) to `create_note` and `delete_note` success paths, which publishes `notifications/resources/list_changed` onto the shared event bus. Confirmed `list_notes` filters by `category` (not an arbitrary "tag"), so the prompt-4 message plan will say "filter by category" rather than a non-existent tag. `npm run typecheck` and `npm test` (8 passed) both pass.

## Outcome

- ✅ Impact: Notes are now reachable two ways — the tools and `resources/list` + `resources/read` over the `note://{id}` template. List-changed notifications fire on create/delete.
- 🧪 Tests: `npm run typecheck` passed; `npm test` passed (1 file, 8 tests).
- 📁 Files: Modified `step-03-resources-and-prompts/src/index.ts` (imports, `MAX_LISTED_RESOURCES`, resource registration, two `handler.notify.resourcesChanged()` calls).
- 🔁 Next prompts: Add a `summarize_notes` prompt (note: it must say "filter by category", since notes have `category`, not `tag`), plus an integration test that creates a note, lists resources, and reads it back.
- 🧠 Reflection: The list-changed notification is advisory and best-effort — it only reaches clients with an open `subscriptions/listen` stream on the same handler (bus). That is fine here because any client can always re-run `resources/list`; a stale list self-heals on the next read, so no durable notification history is needed.
