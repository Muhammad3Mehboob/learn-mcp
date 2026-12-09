---
id: 009
title: Step 03 NOTES.md Write-up
stage: general
date: 2026-12-09
surface: agent
model: Omniroute-free
feature: step-03-resources-and-prompts
branch: main
user: Muhammad Mehboob
command: null
labels: ["mcp", "step-03", "notes", "prompts-vs-skills", "documentation"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-03-resources-and-prompts/NOTES.md
tests: []
---

## Prompt

Do the NOTES.md write-up now, in this order: (1) start NOTES.md with a placeholder line for the live /mcp URL, which I will fill after deploy; (2) prompt 4's explanation: why MCP prompts are rarely used today, and how a skill served over MCP (step 10) differs (who picks it, when it loads, why it works better across clients); (3) prompt 5: for each feature (list_notes, get_note, create_note, delete_note, the note://{id} resource, the summarize_notes prompt) say whether it is a tool, resource or prompt and why, and suggest anything that should move; (4) a short line explaining that the prompt argument is named "tag" but means the note category. Keep it short and in simple English. Do not write the reflection section, I will write that myself.

## Response snapshot

Created `step-03-resources-and-prompts/NOTES.md` (no prior file existed) with four sections in the requested order: a placeholder `/mcp` URL line to fill after deploy; a short explanation of why prompts are rarely used (menu-dependent, person-picked) versus skills (model-picked, loaded on demand, client-independent); a table reviewing all six features (list_notes, get_note, create_note, delete_note, the note://{id} resource, summarize_notes) as tool/resource/prompt with a one-line reason each, concluding nothing must move now but flagging summarize_notes as a good future skill candidate; and a closing note that the prompt's "tag" argument really means the note's category. The Reflection section was deliberately left out for the user to write.

## Outcome

- ✅ Impact: Step-03's NOTES.md now documents the prompts-vs-skills reasoning and the tool/resource/prompt review the step's README asks for, ready for the user to add the deploy URL and their own Reflection.
- 🧪 Tests: None (documentation only).
- 📁 Files: Created `step-03-resources-and-prompts/NOTES.md`.
- 🔁 Next prompts: Deploy the server, fill in the live /mcp URL at the top of NOTES.md, test resources and the prompt in claude.ai/Claude Desktop/ChatGPT, take claude.png/chatgpt.png screenshots, and write the Reflection.
- 🧠 Reflection: Keeping the write-up to short, plain sentences (no jargon beyond what the step already defines) matches the step's audience and avoids re-explaining code that's already visible in src/index.ts.
