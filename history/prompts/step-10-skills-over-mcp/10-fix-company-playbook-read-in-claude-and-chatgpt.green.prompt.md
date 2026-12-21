ID: 10
TITLE: fix company playbook read in Claude and ChatGPT
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: investigate and fix company-playbook not available in Claude and ChatGPT
LABELS: ["step-10", "skills", "company-playbook", "fallback-tool", "claude", "chatgpt"]
LINKS:
  SPEC: step-10 README company-playbook skill
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/src/index.ts
  - step-10-skills-over-mcp/src/skills.ts
  - step-10-skills-over-mcp/tests/skills.test.ts
  - history/prompts/step-10-skills-over-mcp/10-fix-company-playbook-read-in-claude-and-chatgpt.green.prompt.md
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (26 files, 313 tests passed)
  - Live tools/list includes get_company_playbook
  - Live tools/call get_company_playbook returns Company A exact values
PROMPT_TEXT:
The same problem is occurring in both Claude and ChatGPT. I pasted the prompt into a new chat, but the issue still persists. Please investigate and fix it.           Use the company-playbook skill to tell me our monthly sales target, product terms, and sign-off steps. Quote the exact values and do not guess.

Looking for a company playbook tool.

I'll look up your company's playbook.

I couldn't get your monthly sales target, product terms or sign-off steps, because I don't have the company-playbook skill in this chat. It isn't among my available skills, and a search of your organization's skill catalog returned nothing.

Your connected company server can update the playbook, but the tools I loaded from it include none that reads it back. Its company settings cover only currency, fiscal year start and a sales threshold, and that threshold shouldn't be read as your monthly sales target.

To get the exact values, you can:
- Paste the playbook text here, or upload the skill file, and I'll quote the three items word for word.
- Check that the company-playbook skill is added and enabled for your account, then try again in a new chat. If you don't see it, ask your company admin.
I can also search your sales policies for sign-off or approval rules. Those would come from the policy documents rather than the playbook, and I'd label them that way.
RESPONSE_TEXT:
Verified the deployed skills extension and digests were valid; the blocker was that the playbook values were only exposed through the company-playbook skill, which Claude/ChatGPT did not load. Added a read-only get_company_playbook tool (available to members, returns exact playbook values), added server-instruction guidance and a clearer skill trigger description, and added isolation/default tests. Typecheck and all 313 tests passed; deployed version 5fc8fb6f-e468-4a54-b24a-06ac7da94852. Live tools/call returns Company A's exact values. No secrets printed, nothing committed or pushed.
