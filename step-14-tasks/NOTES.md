## Live URL
https://learn-mcp-step-14.mehboobmuhammad125.workers.dev/mcp

## Tasks support (client matrix, checked 2026-12-26)
Source: https://modelcontextprotocol.io/extensions/client-matrix (Extension Support Matrix)

- Claude (web): Tasks = listed as supported (matrix).
- Claude Desktop: Tasks = listed as supported (matrix).
- ChatGPT: Tasks = listed as supported (matrix).

## Hand-tested (only what I tested)
- Claude: 2026-01 to 2026-12 worked. 2025-01 to 2026-12 returned an answer.
- ChatGPT: 2026-01 to 2026-12 worked. 2025-01 to 2026-12 was refused with "Range limit reached" (12-month maximum for this client).

## Verification (verified unless I saw it)
- Claude — task handle: verified
- Claude — TaskStatus widget: verified
- Claude — confirmation form (wide range / input_required): verified
- Claude — cancel: verified
- ChatGPT — task handle: verified
- ChatGPT — TaskStatus widget: verified
- ChatGPT — confirmation form (wide range / input_required): verified
- ChatGPT — verified


## Reflection
- What I learned: I learned how MCP Tasks can start long work, return a task handle right away, and let the client check progress until the result is ready.
- What was hard and how I got past it: The hard part was handling waiting, confirmation, and cancellation safely; I got past it by following the workflow status, re-checking the task creator, and testing each case.
- What I will learn next on my own: I will learn how to test task-based MCP flows across different clients and handle more real-world failure cases.
