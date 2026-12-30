ID: 6
TITLE: Add destructive tool elicitation confirmations
STAGE: green
DATE_ISO: 2026-12-28
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-16-security-hardening
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Read the MCP elicitation and multi round-trip request docs linked in this step. For every destructive or irreversible tool (for example cancelling an order, deleting a note, or an import that replaces data), return input_required with a form-mode elicitation that says exactly what will happen and asks the user to type the order number, or the word the tool names, to confirm. Seal requestState with an HMAC key kept as a Worker secret, bind it to the company, user, tool name, arguments and a short expiry (MCP SDK v2's createRequestStateCodec does the sealing, expiry and constant-time check; use it, and show me exactly what our bind function puts in, because the codec only binds what we give it), and refuse a retry whose state is missing, changed, expired or from another user. Never ask for passwords, tokens or payment details in a form. For clients that don't support elicitation, fall back to two calls: the first returns a summary and a sealed confirmation token, and the second must send it back. Add tests for each refusal, including a confirmation replayed by a user from another company.
LABELS: ["step-16", "security", "elicitation", "mrtr", "requestState", "hmac", "multi-tenancy"]
LINKS:
  SPEC: MCP 2026-07-28 Elicitation and Multi Round-Trip Requests; AGENTS.md "Multi-tenancy"
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-16-security-hardening/src/confirmations.ts
  - step-16-security-hardening/src/index.ts
  - step-16-security-hardening/src/scopes.ts
  - step-16-security-hardening/src/env.d.ts
  - step-16-security-hardening/.dev.vars.example
  - step-16-security-hardening/SECURITY.md
  - step-16-security-hardening/tests/confirmations.test.ts
  - history/prompts/step-16-security-hardening/6-add-destructive-tool-elicitation-confirmations.green.prompt.md
TESTS_YAML:
  - npx vitest run tests/confirmations.test.ts (19 tests passed after fixes)
  - npm test (full suite in progress)
  - npx tsc -p tsconfig.json --noEmit (only 13 pre-existing errors remain; none in new code)
PROMPT_TEXT:
Read the MCP elicitation and multi round-trip request docs linked in this step. For every destructive or irreversible tool (for example cancelling an order, deleting a note, or an import that replaces data), return input_required with a form-mode elicitation that says exactly what will happen and asks the user to type the order number, or the word the tool names, to confirm. Seal requestState with an HMAC key kept as a Worker secret, bind it to the company, user, tool name, arguments and a short expiry (MCP SDK v2's createRequestStateCodec does the sealing, expiry and constant-time check; use it, and show me exactly what our bind function puts in, because the codec only binds what we give it), and refuse a retry whose state is missing, changed, expired or from another user. Never ask for passwords, tokens or payment details in a form. For clients that don't support elicitation, fall back to two calls: the first returns a summary and a sealed confirmation token, and the second must send it back. Add tests for each refusal, including a confirmation replayed by a user from another company.

RESPONSE_TEXT:
Read the MCP 2026-07-28 Elicitation, Multi Round-Trip Requests and field guide F8 docs. Added src/confirmations.ts with a seven-tool destructive registry, exact action summaries and typed phrases (document ID, run ID, target user ID, IMPORT/CLEAR/UPDATE), form-mode inputRequired.elicit with a single `phrase` field (no sensitive fields), SDK createRequestStateCodec sealing under CONFIRMATION_HMAC_KEY (120s TTL) with bindValues putting `"confirm"\0orgId\0userId\0role\0tier\0databaseBinding\0method\0clientId\0mode` into the domain-separated HMAC bind tag from the current request's AuthInfo.extra tenant, plus tool name and canonical arguments digest in the HMAC-protected payload checked on retry. Wired McpServerOptions.requestState.verify, the /mcp confirmation gate, strict input schema extension with optional confirmation_token/confirmation_phrase, and a two-call fallback for clients without form elicitation. Added 19 tests in tests/confirmations.test.ts covering every refusal including cross-company replay; updated SECURITY.md section 1.1. No commits or deploys.
