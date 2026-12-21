ID: 3
TITLE: implement skills over MCP extension with shared and per-company skills
STAGE: green
DATE_ISO: 2026-12-20
SURFACE: agent
MODEL: flint-v1.1-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: continue
LABELS: ["step-10", "skills-extension", "mcp-skills", "company-playbook", "tests"]
LINKS:
  SPEC: AGENTS.md "Bundled skills" and the step-10 requirements from the conversation
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/skills/monthly-sales-review/SKILL.md (created)
  - step-10-skills-over-mcp/src/declarations.d.ts (added "*.md?raw" declaration)
  - step-10-skills-over-mcp/migrations/0011_company_playbook.sql (created)
  - step-10-skills-over-mcp/src/playbook.ts (created)
  - step-10-skills-over-mcp/src/skills.ts (created)
  - step-10-skills-over-mcp/src/index.ts (edited: SkillsExtension attach, update_company_playbook tool)
  - step-10-skills-over-mcp/tests/skills.test.ts (created)
TESTS_YAML:
  - node node_modules/typescript/bin/tsc --noEmit (passed)
  - node /tmp/opencode/check-skill.mjs (skillEntry accepted the shared SKILL.md frontmatter and built uri/digests)
  - node /tmp/opencode/check-playbook-skill.mjs (skillEntry accepted the rendered company-playbook SKILL.md)
  - node /tmp/opencode/check-source.mjs (SkillSource list/get/read contract against the SDK)
  - vite build (passed; the raw SKILL.md import is bundled)
  - npm test (blocked: TEST_DATABASE_URL not set in .dev.vars.test)
PROMPT_TEXT:
Read the Skills over MCP extension docs (from step 10's linked docs), summarize how a server provides skills to a client (skills/list, skills/get, resources/read, client approval), and plan how to add a shared monthly-sales-review skill plus a per-company company-playbook skill to the server. Then implement in order: (1) shared skill file, (2) src/skills.ts + extension attach, (3) playbook migration + tool, (4) tests.
RESPONSE_TEXT:
Summarized the extension: a server that supports the io.modelcontextprotocol/skills extension declares the capability, serves skills/list, skills/get and resources/read for skill files through a SkillSource (list/get/read with a per-request context), and clients gate those methods on the capability. Implemented: skills/monthly-sales-review/SKILL.md; src/skills.ts building a dynamic SkillSource (shared skill file plus a per-company company-playbook skill rendered from the company's playbook row and settings); SkillsExtension attach with cacheHint { ttlMs: 0, cacheScope: "private" }; migrations/0011_company_playbook.sql (public.company_playbook with forced RLS); src/playbook.ts (Zod schemas, defaults, get/update inside forTenant); admin-only update_company_playbook tool in src/index.ts; *.md?raw declaration; tests/skills.test.ts covering list/get/read shapes, unknown-uri -32602, digest change after update, member denial, cross-tenant isolation and tool-name existence.
