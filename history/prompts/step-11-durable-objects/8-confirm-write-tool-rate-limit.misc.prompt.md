ID: 8
TITLE: confirm write-tool rate limit in UserState
STAGE: misc
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Add a rate limit in UserState: at most 20 write-tool calls per user per minute. Check it at the start of every write tool, and when it's exceeded return a clear, recoverable error that tells the model when to try again.
LABELS: ["step-11", "durable-objects", "rate-limit"]
LINKS:
  SPEC: step-11-durable-objects/README.md "Build it with Claude Code" instruction 5
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-11-durable-objects/tests/user-state.test.ts
TESTS_YAML:
  - npx vitest run tests/user-state.test.ts tests/tenant.test.ts --config .vitest-nomigrate.config.ts (25 passed)
PROMPT_TEXT:
Add a rate limit in UserState: at most 20 write-tool calls per user per minute. Check it at the start of every write tool, and when it's exceeded return a clear, recoverable error that tells the model when to try again.
RESPONSE_TEXT:
Confirmed the per-user sliding-window write-tool rate limit is already implemented in UserStateCore/UserState (20 calls per 60,000 ms stored in the user's Durable Object), enforceWriteRateLimit runs first in all 9 write tools, and the rejection includes retry_after_seconds. Added a test that exhausts the budget and confirms every write tool is blocked with the 60-second retry message. 25 tests passed.
