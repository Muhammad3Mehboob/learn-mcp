ID: 10
TITLE: confirm draft alarm and idle behavior (repeat)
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
  - step-11-durable-objects/src/user-state.ts
  - step-11-durable-objects/tests/user-state.test.ts
TESTS_YAML:
  - npx vitest run tests/user-state.test.ts tests/tenant.test.ts --config .vitest-nomigrate.config.ts (26 passed, prior run)
PROMPT_TEXT:
Set an alarm in UserState that clears a draft left untouched for 24 hours. Explain what happens to the object when no requests arrive.
RESPONSE_TEXT:
Confirmed the 24-hour draft cleanup alarm is already implemented in UserStateCore.addToDraft, releaseClaim and handleAlarm, with a passing test covering scheduling, edit extension, early rescheduling and expiry deletion. Re-explained idle Durable Object behavior: eviction from memory while SQLite storage and alarm persist, wake-up by the alarm even with no incoming requests, at-least-once alarm delivery, and eviction again after completion.
