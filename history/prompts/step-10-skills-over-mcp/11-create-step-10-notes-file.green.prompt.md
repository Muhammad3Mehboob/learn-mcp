ID: 11
TITLE: create step 10 NOTES file
STAGE: green
DATE_ISO: 2026-12-21
SURFACE: agent
MODEL: deepseek-v4.1-flash-free (provider: opencode)
FEATURE: step-10-skills-over-mcp
BRANCH: main
USER: Muhammad Mehboob
COMMAND: Read the README.md file, create a NOTES.md file, and add the MCP live URL as the first line. At the end of the file, write a three-line replacement section.
LABELS: ["step-10", "notes", "submission", "reflection"]
LINKS:
  SPEC: docs/notes-template.md
  TICKET: null
  ADR: null
  PR: null
FILES_YAML:
  - step-10-skills-over-mcp/NOTES.md
  - history/prompts/step-10-skills-over-mcp/11-create-step-10-notes-file.green.prompt.md
TESTS_YAML:
  - none (documentation file)
PROMPT_TEXT:
Read the README.md file, create a NOTES.md file, and add the MCP live URL as the first line. At the end of the file, write a three-line replacement section.
RESPONSE_TEXT:
Read step-10-skills-over-mcp/README.md and docs/notes-template.md, then created step-10-skills-over-mcp/NOTES.md. The live /mcp URL is the first line, followed by the documented layout (title, Route, Hours, Defence video, What I built, My decisions, Client support, Practice). The file ends with the three-line Reflection section the submission checklist requires. Learner-owned values (route, hours, defence link, practice answers, reflection) are left as placeholders rather than invented. Nothing committed or pushed.
