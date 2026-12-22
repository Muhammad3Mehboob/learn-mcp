ID: 9
TITLE: confirm draft cleanup alarm and idle behavior
STAGE: misc
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Set an alarm in UserState that clears a draft left untouched for 24 hours. Explain what happens to the object when no requests arrive.
LABELS: ["step-11", "durable-objects", "alarms", "cleanup"]
LINKS:
  SPEC: step-11-durable-objects/README.md "Build it with Claude Code" instruction 6
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-11-durable-objects/tests/user-state.test.ts
TESTS_YAML:
  - npm run typecheck (passed)
  - npx vitest run tests/user-state.test.ts tests/tenant.test.ts --config .vitest-nomigrate.config.ts (26 passed)
PROMPT_TEXT:
Set an alarm in UserState that clears a draft left untouched for 24 hours. Explain what happens to the object when no requests arrive.
RESPONSE_TEXT:
Confirmed UserState already sets a Durable Object alarm for updated_at + 24 hours on add_to_draft and releaseClaim and deletes the draft in handleAlarm when due, never deleting a submitting draft (reschedules in 10 minutes instead). Added a test for alarm scheduling, edit extension, early-alarm rescheduling and deletion at expiry. Explained that an idle Durable Object can be evicted from memory while its storage and alarm persist; at the alarm time Cloudflare wakes it with no incoming requests, runs alarm(), then it can be evicted again. 26 tests passed; no migrations/deploy/commit.
