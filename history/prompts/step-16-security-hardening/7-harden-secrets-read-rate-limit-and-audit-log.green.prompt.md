---
ID: 7
TITLE: Harden secrets, read rate limit and audit log
STAGE: green
DATE_ISO: 2026-12-29
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-16-security-hardening
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Verify no secret appears in code, logs, errors or tool results and document how to rotate each secret; add a per-user read-tool rate limit of 60 calls per user per 60 seconds separate from the write limit, failing closed if UserState is missing; add a tool-call audit log with orgId, userId, tool, time, duration and result (ok/rejected/error) that never records tokens, arguments or personal data, with Workers Logs enabled and a note that logs are kept only for a limited time and are not easy to query.
LABELS: ["step-16", "security", "secrets", "rotation", "rate-limit", "audit-log", "workers-logs"]
LINKS:
  SPEC: null
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-16-security-hardening/src/audit.ts
  - step-16-security-hardening/src/safety.ts
  - step-16-security-hardening/src/user-state.ts
  - step-16-security-hardening/src/index.ts
  - step-16-security-hardening/src/event-outbox.ts
  - step-16-security-hardening/cloudflare.config.ts
  - step-16-security-hardening/tests/safety.test.ts
  - step-16-security-hardening/tests/user-state.test.ts
  - step-16-security-hardening/SECURITY.md
  - history/prompts/step-16-security-hardening/7-harden-secrets-read-rate-limit-and-audit-log.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/user-state.test.ts tests/safety.test.ts tests/confirmations.test.ts tests/untrusted-text.test.ts (46 passed)
  - npx vitest run (targeted suites across 33 files; all passed except tests/imports.test.ts "demoting the admin between two batches refuses the remaining batches", which failed again when rerun alone with Neon proxy "cannot connect to the specified address" / "Connection terminated unexpectedly", matching the known remote test-branch flakiness)
  - npx tsc --noEmit (13 pre-existing errors in src/event-outbox.ts, src/events-handlers.ts and src/index.ts; none in the new code)
  - npx cf build (passed after enabling Workers Logs in cloudflare.config.ts)
PROMPT_TEXT: |
  Verify no secret appears in code, logs, errors or tool results, and document how to rotate each secret. Add a per-user read-tool rate limit of 60 calls per user per 60 seconds, separate from the write limit, failing closed if UserState is missing. Add a tool-call audit log with orgId, userId, tool, time, duration and result (ok, rejected or error) that never includes tokens, arguments or personal data, with Workers Logs enabled and a note that logs are kept only for a limited time and are not easy to query.

RESPONSE_TEXT: |
  Added src/audit.ts and a central wrapper around server.registerTool so every registered tool handler (including widget tools) emits one mcp_tool JSON audit line with orgId, userId, tool, time, duration_ms and result, and never arguments, tokens, results or personal data. Tool error helpers mark rejected vs error outcomes. Added a separate 60-per-minute per-user read budget in UserStateCore for read-only tools, checked by the wrapper before the handler and failing closed when UserState is missing; tests cover call 61 refusal, shared read budget across tools, separation from writes, another user unaffected, sliding window and simultaneous calls. Removed raw error messages from event/webhook logs and fixed webhook/verification failure strings, scanned source/config/examples for secret patterns, confirmed real local secret files are git-ignored, verified Workers Logs config with cf build, and documented no-leak verification, retention/query limits, rate limits and rotation steps for every secret in SECURITY.md section 1.2. No commits, pushes or deploys.
