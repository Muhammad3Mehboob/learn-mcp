ID: 1
TITLE: plan copy step 16 to step 17
STAGE: plan
DATE_ISO: 2026-12-30
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-17-testing-and-observability
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Copy my step-16 code into step-17-testing-and-observability/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-17 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
LABELS: ["step-17", "copy-step", "plan", "cloudflare-cli", "d1", "kv", "queues", "neon", "hyperdrive", "workflows", "testing", "observability"]
LINKS:
  SPEC: AGENTS.md "Copying a step"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - history/prompts/step-17-testing-and-observability/1-plan-copy-step-16-to-step-17.plan.prompt.md
TESTS_YAML:
  - (no state-changing commands run; read-only inspection of step-16-security-hardening tracked/ignored files, cloudflare.config.ts, package files, env key names and hosts with secrets redacted, and prior step-16 setup records)
PROMPT_TEXT:
Copy my step-16 code into step-17-testing-and-observability/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-17 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
RESPONSE_TEXT:
Listed the step-16 source and config files to copy into step-17-testing-and-observability (excluding bootcamp README.md, NOTES.md, SECURITY.md, screenshots, scratch script, git-ignored env/secret files, node_modules, .cloudflare, widgets-dist), the step-16 to step-17 renames (package and lock name, Worker/server names, queue and DLQ names, Workflow name, BETTER_AUTH_URL, compatibilityDate 2026-12-30 UTC, active source/test/script/comment and example-env references), the new resources to create (D1 learn-mcp-step-17-auth with both D1 migrations, KV learn-mcp-step-17-settings, four queues, two Hyperdrive configs for the step-17 Neon branch shared and enterprise databases, fresh git-ignored local env scaffolds), and the hand work required (create Neon branches step-17, step-17-dev and step-17-test and put owner URLs into git-ignored files, run the two Hyperdrive create commands with the password placeholder, set deployed BETTER_AUTH_SECRET and CONFIRMATION_HMAC_KEY by hand, approve D1/KV/queue creation and remote D1 migrations, and clean up graded resources yourself if account limits are reached). Created nothing in step-17-testing-and-observability yet.
