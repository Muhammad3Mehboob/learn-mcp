# Good vs. Bad MCP Tool Design: `create_note` vs. `do_note`

This comparison contrasts the production `create_note` tool in `src/index.ts` with the deliberately flawed `do_note` example in `src/bad-tool-example.ts`.

## Side-by-Side Comparison

| Dimension | Bad: `do_note` (`src/bad-tool-example.ts`) | Good: `create_note` (`src/index.ts`) |
| --- | --- | --- |
| **Tool Name** | `do_note` — vague verb; unclear whether it creates, reads, updates, or deletes. | `create_note` — explicit `verb_noun` name matching user intent. |
| **Description** | Omitted — the model has to guess when to call it and what it returns. | Explains what it does, when to use it ("save, record, or jot down a new note"), and what it returns (including the generated UUID). |
| **Input Schema** | All fields optional, `z.unknown()` payload, free-form `kind` string, no length limits. | Tight Zod 4 `z.object(...)` with required `title` (1–200 chars), `content` (1–10,000 chars), and `category` enum (`general`, `sales`, `follow-up`, `internal`). |
| **Annotations** | None — host clients must assume the worst and may prompt unnecessarily or misclassify risk. | `{ destructiveHint: false, idempotentHint: false, openWorldHint: false }` — tells clients it creates new data without deleting anything or calling external APIs. |
| **Error Handling** | Throws `new Error("bad input")` — opaque failure with no recovery path. | Zod rejects invalid inputs with field-level details; runtime/KV errors return `{ isError: true }` with an actionable message. |
| **Response Shape** | Raw `{"ok":true,"id":"..."}` string only. | Human-readable confirmation summary **plus** typed `structuredContent: { note }` for programmatic consumption. |

## Why `create_note` Gets Called Correctly More Often

1. **Tool descriptions and schemas act as prompts.** LLMs choose tools by reading the tool's name, description, and JSON Schema. When `do_note` omits a description and accepts `data: z.unknown()`, the model must guess the payload shape (`{ text: "..." }`? `{ title, body }`? a raw string?), leading to malformed arguments or avoiding the tool altogether.
2. **Tight constraints prevent silent garbage.** With `create_note`, `.trim().min(1).max(200)` and `z.enum(NOTE_CATEGORIES)` tell the model the exact valid values *before* it generates the tool call. It will reliably pass `category: "sales"` instead of inventing `"SalesNotes"` or `"misc"`.
3. **Clear return values enable multi-step workflows.** Because `create_note` documents and returns the generated `id` in both `content` and `structuredContent`, the model can immediately chain `get_note` or `delete_note` with that UUID without extra round-trips.
4. **Recoverable errors keep the agent loop moving.** Returning `{ isError: true }` with guidance lets the model self-correct on the next turn, whereas throwing an opaque error stalls the conversation.
