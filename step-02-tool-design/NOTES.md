https://learn-mcp-step-02.mehboobmuhammad125.workers.dev/mcp

## Reflection

What I learned: Tool names, descriptions, and Zod schemas act as prompts for the model—ambiguity in any of them directly degrades tool-calling accuracy. Workers KV provides globally available state, but its eventual consistency means writes may take up to a minute to propagate, which is fine for notes but would not suit business-critical data.

What was hard: Getting the `outputSchema` definitions to exactly match the `structuredContent` returned by each handler, and ensuring error messages are recoverable (telling the model exactly which tool to call next) rather than opaque. The typecheck and test cycle helped catch mismatches early.

What I will learn next on my own: Step 03 covers MCP resources and prompts, the other two primitives. I'll practice exposing the same notes data as resources and adding a prompt template for common sales workflows, and test both in claude.ai and ChatGPT.

## Practice Question Answers

1. **B** — Annotations tell the host about side effects, and hosts use them for confirmation prompts. (A) relies on a word match that hosts don't use, (C) is a request the model may ignore, and (D) shows the damage only after it's done.

2. **A** — The coordinator answers a quick question in the project conversation and sends new work to a thread, telling you which. (B) and (C) misdescribe that routing, and (D) is false: unrelated tasks in one message become separate threads.

3. **C** — Small, paged results keep the model's context for the conversation. (A) caps the size but still sends full text and hides older notes, (B) speeds up the server but returns the same large result, and (D) trims a little formatting while every note's full text still fills the context.

4. **D** — Any copy of the Worker may answer the next call, so state must live in a store every copy can read, here Workers KV. (A), (B) and (C) describe behaviour Workers don't have.

5. **A** — A clear, recoverable error says what happened and what to do next. (B) gives the model nothing to act on, (C) returns wrong data, and (D) treats a tool result as a transport failure.

6. **B** — With one tool, a harmless list call and a delete share one schema and one set of annotations, so the host can't treat them differently. (A), (C) and (D) are not true.

7. **D** — Structured content gives code something reliable to read, and the text summary keeps the answer readable. (A) builds a fragile parser, (B) makes people read JSON, and (C) drops the readable summary.

8. **A** — You can't stop a model from reading text, so you label it as data and limit what any instruction can make the server do. (B) is a keyword filter that's easy to bypass, (C) moves the burden to users, and (D) is not a guarantee.

9. **C** — KV trades consistency for fast reads, which suits notes. (A) and (B) invent causes, and (D) is wrong, because the value does arrive everywhere, just not instantly.

10. **D** — A specific brief with a check and a plan to review keeps the change small and verifiable. (A) still leaves the goal vague, (B) removes the plan you'd review, and (C) lets the author judge its own change after it is made.