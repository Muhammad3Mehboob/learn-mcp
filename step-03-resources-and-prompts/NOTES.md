## MPC URL

Live /mcp URL: https://learn-mcp-step-03.mehboobmuhammad125.workers.dev/mcp

## Why MCP prompts are rarely used, and how skills differ

Prompts are still part of the MCP spec, but almost no one uses them in practice.
A prompt only runs when a **person** picks it from a menu, so it only helps if
the client shows that menu well and the user remembers to open it. Most clients
don't make that easy, and most tasks the model can already figure out from
plain conversation, so the extra step rarely earns its keep.

Skills served over MCP (step 10) solve the same problem — giving the model a
ready-made procedure — in a way that fits how models actually work:

- **Who picks it:** A prompt is picked by a person, from a menu. A skill is
  picked by the **model itself**, while it is deciding what to do, like any
  other piece of context it can reach for.
- **When it loads:** A prompt's text is only sent to the model after the user
  selects it. A skill is loaded by the model exactly when the current task
  needs it, with no person in the loop.
- **Why skills work better across clients:** Clients vary a lot in whether and
  how they show a prompt menu, so a prompt that works well in one client can
  be invisible in another. A skill doesn't depend on a client UI at all; it is
  just something the model can discover and read, so it behaves the same way
  everywhere.

## Tool, resource, or prompt? A review of this server's features

| Feature | Type | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides on its own when it needs to search or browse notes (e.g. "find my sales notes"), so this has to be something the model can call itself. |
| `get_note` | Tool | Same reasoning: the model fetches a specific note by ID as part of answering a request, without the user attaching anything by hand. |
| `create_note` | Tool | Creating data is an action with a side effect, which only tools can do. Resources are read-only and prompts don't write data. |
| `delete_note` | Tool | Also an action with a side effect (and a destructive one), so it has to be a tool, never a resource or a prompt. |
| `note://{id}` resource | Resource | A note is just data at a fixed address. The user or the host app, not the model, decides to attach a specific note to the conversation — that's exactly what resources are for. |
| `summarize_notes` prompt | Prompt | This is a ready-made task a person picks on purpose ("summarize my notes"), with an argument they choose, rather than something the model decides to do by itself. |

Nothing here needs to move. The four data actions (list/get/create/delete) all
belong as tools because the model must be able to call them on its own, and
the note content fits a resource because a human chooses whether to attach it.
`summarize_notes` fits a prompt today, but step 10's note says it's a good
candidate to become a skill, since skills work the same way across every
client and don't depend on a menu a user has to find.

## A naming note: "tag" means "category"

The `summarize_notes` prompt has one optional argument, named `tag` (as the
step brief asked for). Notes in this server don't actually have tags — they
have a fixed `category` (`general`, `sales`, `follow-up`, or `internal`). So
when you pass `tag`, you are really choosing which category to summarize; the
prompt's own description spells this out so it isn't confusing.
