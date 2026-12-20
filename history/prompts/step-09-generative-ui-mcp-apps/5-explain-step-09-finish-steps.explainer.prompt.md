ID: 5
TITLE: explain remaining step 09 setup and testing
STAGE: explainer
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-09-generative-ui-mcp-apps
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Explain what I need to do and how to do it, step by step.
LABELS: ["step-09", "setup", "neon", "hyperdrive", "deploy", "testing"]
LINKS:
  SPEC: AGENTS.md "Copying a step"; step-09 README instructions 6 and 7; docs/cloudflare-cli-with-your-agent.md
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - (no file changes; status checked across step-09-generative-ui-mcp-apps env files, cloudflare.config.ts, scripts, tests and README)
TESTS_YAML:
  - npx cf d1 --help / npx cf d1 query --help (read-only CLI discovery)
PROMPT_TEXT:
Explain what I need to do and how to do it, step by step.
RESPONSE_TEXT:
Explained the remaining step-09 work as ordered steps: create Neon branches (step-09 from step-08; step-09-dev and step-09-test from step-09), fill the git-ignored env files with owner direct URLs, run the three connector/password setup scripts and align the dev enterprise Hyperdrive local URL, apply migrations and run tests, create the two Hyperdrive configs with caching disabled and put their IDs in cloudflare.config.ts, set the production BETTER_AUTH_SECRET and deploy, connect in Claude and ChatGPT, seed demo data for the signed-in org, run the widget prompts and client checklist, save screenshots, write NOTES.md and commit/tag step-09-done in GitHub Desktop. No code changed.
