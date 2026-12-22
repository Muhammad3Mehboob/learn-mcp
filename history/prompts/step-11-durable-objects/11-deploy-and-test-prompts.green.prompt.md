ID: 11
TITLE: deploy step 11 and add simultaneous rate-limit tests
STAGE: green
DATE_ISO: 2026-12-22
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-11-durable-objects
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Deploy, then give me prompts to try in Claude and ChatGPT that build a draft order over several messages, submit it, and trigger the rate limit. Some clients run "parallel" calls one after another while the limit refills, so ask for enough calls to pass it at that pace, and prove the limit in a unit test with truly simultaneous calls. Show me the Durable Object namespace with cf (npx cf durable-objects namespaces list).
LABELS: ["step-11", "durable-objects", "deploy", "rate-limit", "tests"]
LINKS:
  SPEC: step-11-durable-objects/README.md "Build it with Claude Code" instruction 7
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-11-durable-objects/tests/user-state.test.ts
TESTS_YAML:
  - npm run typecheck (passed)
  - npx vitest run tests/user-state.test.ts tests/tenant.test.ts --config .vitest-nomigrate.config.ts (28 passed)
PROMPT_TEXT:
Deploy, then give me prompts to try in Claude and ChatGPT that build a draft order over several messages, submit it, and trigger the rate limit. Some clients run "parallel" calls one after another while the limit refills, so ask for enough calls to pass it at that pace, and prove the limit in a unit test with truly simultaneous calls. Show me the Durable Object namespace with cf (npx cf durable-objects namespaces list).
RESPONSE_TEXT:
Added truly simultaneous rate-limit tests (30 parallel core checks -> exactly 20 allowed; 25 parallel clear_draft tool calls -> 20 succeed, 5 rejected). Applied Neon migration 0012 to the HYPERDRIVE and HYPERDRIVE_ENTERPRISE production databases, deployed learn-mcp-step-11, confirmed the UserState Durable Object namespace, and noted BETTER_AUTH_SECRET must be set by the learner. Provided Claude/ChatGPT setup steps and pasteable prompts for a multi-message draft, submit, retry, and 60-call rate-limit test.
