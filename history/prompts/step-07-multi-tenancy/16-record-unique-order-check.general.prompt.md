ID: 16
TITLE: record unique order isolation check
STAGE: general
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Add manual cross-company order check to TENANCY.md
LABELS: ["step-07", "documentation", "isolation", "orders", "tenancy"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (submission checklist)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/TENANCY.md (modified: manual cross-company order check section)
TESTS_YAML: []
PROMPT_TEXT:
Add to TENANCY.md under the test results: the demo data gives both companies the same order numbers, so my first cross-company check with order 1009 was inconclusive; I then added a unique order order-zz-ben-only-9001 only in Ben's company, and Alice's request for it returned 0 rows. Do not commit or push.

RESPONSE_TEXT:
Added a "Manual cross-company order check on the deployed server" subsection under the cross-tenant test results in TENANCY.md, recording that shared demo seed data made order-1009 inconclusive, that order-zz-ben-only-9001 was added only to Ben's dedicated database with customer ZZ Ben Only Ltd, read-only queries confirmed it was absent from Alice's org and the shared database, and Alice's request returned zero rows. Nothing committed or pushed.
