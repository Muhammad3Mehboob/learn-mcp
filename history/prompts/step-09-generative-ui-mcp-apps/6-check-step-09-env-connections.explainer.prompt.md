ID: 6
TITLE: check step 09 env connection strings without printing values
STAGE: explainer
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Check pasted Neon connection strings without printing any value or password
LABELS: ["step-09", "neon", "env-check", "secrets"]
LINKS:
  SPEC: User's four-part env verification request
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - (no repo files changed; temporary check script read step-09 git-ignored env files and was deleted)
TESTS_YAML:
  - Parsed .env.production, .dev.vars, .dev.vars.test and .env.tenants and checked key presence, placeholder absence, host -pooler absence, distinct hosts and Hyperdrive host/database alignment without emitting values
PROMPT_TEXT:
I have pasted the Neon connection strings into .env.production, .dev.vars, .dev.vars.test and .env.tenants. Check them WITHOUT printing any value or password. Report only pass/fail for each:
1. The keys exist and are not placeholders: DATABASE_URL (.env.production), DATABASE_URL (.dev.vars), TEST_DATABASE_URL (.dev.vars.test), HYPERDRIVE and HYPERDRIVE_ENTERPRISE (.env.tenants).
2. No host contains "-pooler".
3. The step-09, step-09-dev and step-09-test hosts are all different from each other.
4. HYPERDRIVE and .env.production's DATABASE_URL point to the same host and database (neondb), and HYPERDRIVE_ENTERPRISE has the same host but database stockroom_enterprise.
Never echo, log or quote any connection string. If something fails, tell me which file and key, not the value.
RESPONSE_TEXT:
Reported all keys present and valid, no placeholders; all five hosts contain -pooler (FAIL); step-09, step-09-dev and step-09-test hosts are distinct; Hyperdrive targets match the production host and expected databases. Told the learner to switch every pasted URL to the direct host without -pooler.
