# Step 00: Readiness Check Notes

## Tool Versions

Verified on 2026-12-06:

- **Node.js**: v24.23.0 ✓
- **npm**: 12.2.3 ✓
- **Git**: 2.48.1.windows.1 ✓
- **Wrangler**: 4.171.0 ✓

All tools are installed and meet the minimum requirements.

## Readiness Checks

| Check | Passed? | What I read |
|-------|---------|-------------|
| 1. Git and GitHub | ✓ Yes | Completed fork and clone in GitHub Desktop. Ready to commit, tag and push after completing all checks. |
| 2. The terminal | ✓ Yes | Verified all version commands run successfully. Understand environment variables and their scope (they don't persist to new terminal windows unless set permanently). |
| 3. Reading TypeScript | ✓ Yes | Read the `checkStock` function test. Understand Zod validation, async/await, and error handling patterns that will appear in MCP tools. |
| 4. HTTP, JSON and APIs | ✓ Yes | Understand HTTP request/response structure, status codes, headers, and JSON parsing. Know that Authorization headers carry API keys. |
| 5. SQL basics | ✓ Yes | Can read SELECT with WHERE, JOIN, and GROUP BY. Understand primary keys and foreign keys. Ready for relational database work in Step 5. |
| 6. Keeping secrets safe | ✓ Yes | Verified `.gitignore` contains `.dev.vars`. Know that secrets go in `.dev.vars` locally (ignored by git) and are set with `wrangler secret put` in production. If a key leaks, rotate it immediately before cleaning history. |
| 7. Working with Claude in a Claude project | ✓ Yes | Set up Claude project with local folder and GitHub fork. Verified Claude can invoke `build-mcp-server` skill, proposes plans before acting, and correctly identified remote HTTP as the deployment model for internet-accessible MCP servers. Confirmed Claude will never commit or push. |

## Project Setup

- **Fork**: https://github.com/Muhammad3Mehboob/learn-mcp
- **Local clone**: C:\Users\M Mehboob\learn-mcp\learn-mcp
- **Claude project**: Created with local folder and GitHub fork added
- **Project instructions**: Claude never commits or pushes
- **Skills available**: build-mcp-server, build-mcp-app, build-mcpb

## Reflection

**What I learned**: I learned how Claude Code works in a Claude project, the difference between reading permissions vs actual capabilities, and that the bootcamp uses a local-first workflow where I review every change before committing in GitHub Desktop. I also confirmed the tech stack: remote MCP servers on Cloudflare Workers, accessed over HTTP by Claude and ChatGPT.

**What was hard and how I got past it**: Understanding the permission system initially seemed complex, but asking Claude to explain the difference between Auto mode and custom rules clarified it. The key insight was that explicit instructions in the conversation provide an additional gate beyond the permission system.

**What I will learn next on my own**: I want to explore the MCP specification at modelcontextprotocol.io before starting Step 01, particularly the differences between tools, resources, and prompts. I'll also review the Cloudflare Workers documentation to understand the runtime environment where our servers will deploy.
