---
id: 010
title: Step 04 OAuth Plan With Verified Better Auth Docs
stage: general
date: 2026-12-10
surface: agent
model: Omniroute-free
feature: step-04-auth
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "step-04", "auth", "better-auth", "oauth", "d1", "plan"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - history/prompts/general/010-step-04-auth-plan-verified-docs.general.prompt.md
tests: []
---

## Prompt

<pasted_content id="f183">

Overwritten files: No harm done, the original code is safe in step-03. Proceed and record this in NOTES.

Tenant approach: A (AsyncLocalStorage). First, verify the nodejs_compat flag and how it works on Workers.

Docs: I am allowing WebFetch. Read Better Auth's MCP, CIMD, JWT, organization, and D1 pages. Also confirm ChatGPT's registration method from OpenAI's docs. From now on, show the plan before creating any files.

Tests: Also provide a plan for authenticated test calls. Write the PHR too.

</pasted_content id="f183">

## Response snapshot

Read the docs the user allowed and showed the plan before creating any step files. Verified: Better Auth's D1 page passes `env.DB` directly as `database` (no adapter). `nodejs_compat` is on by default for compatibility dates from 2026-08-04, so the step needs no flag at 2026-12-10. The `@better-auth/mcp` docs give `requireMcpAuth(auth, handler, { resource })`, which checks signature, `iss`, `aud` and `exp` and passes verified claims to the handler. ChatGPT supports CIMD with `none` and DCR when configured; Claude supports both. Open issues: the documented CIMD fetcher is Node-only and Workers cannot pin the connection address; `getActiveMemberRole` requires session cookies, so it cannot serve bearer-token requests; the token's `orgId` claim is not yet verified. No step files were created in this turn.

## Outcome

- Impact: Records the verified auth facts and the open decisions before any step code changes.
- Tests: none run (planning only).
- Files: this PHR only. The step-04-auth code is unchanged.
- Next prompts: approve the plan (CIMD on Workers, token org claim, test approach, migrations); then create the resources and write the code.
- Reflection: Checking each import against the docs found that the earlier plan's session-based role lookup would not work for bearer-token requests.
