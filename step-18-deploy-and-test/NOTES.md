# Step 18 notes

## Live MCP URL (staging): 
https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev/mcp

## Eval gate (reason only)

- Automated Anthropic eval: **not run (cost)**. Never marked passed.
- Teacher approved using a full manual eval pass instead of the API eval gate for Step 18 (all 30 prompts, claude.ai/Desktop + ChatGPT).
- Manual eval results must be recorded for the release commit before production; pass rate must not drop vs recorded baseline. Manual approval still required.

## Reflection (write in your own words)

- What I learned: I learned that staging and production should be kept separate, and that secrets should never be put on GitHub.
- What was hard and how I got past it: The Neon branch limit was difficult; I deleted only the test branch after confirming it, and recreated it after the cross-tenant tests.
- What I will learn next on my own: I will learn on my own how to read logs and how to do rollbacks.