Live server: https://learn-mcp-step-03.iz1.workers.dev/mcp

# Step 03 notes

The optional `summarize_notes` prompt filter is a note **category**, not a tag. Notes already store one validated category (`call`, `follow_up`, `pricing`, or `other`); they have no tags field. Keep the prompt argument named `category` and filter on that existing field rather than implying the server supports tags.

MCP prompts are still part of the protocol, but they are rarely used because a person must deliberately find and select one in a client's prompt menu or slash-command UI, and clients expose that UI inconsistently. A prompt is useful for a user-started, repeatable request such as this notes summary; it does not automatically teach the model a procedure when a related task comes up.

In step 10, a skill served over MCP packages reusable instructions alongside the tools they explain. The user approves the server's skill, then the model can load it when the task is relevant (progressive disclosure), rather than requiring the user to invoke a named prompt every time. This can work better across clients because the skill's instructions are served through MCP's resource mechanism instead of depending on a particular prompt-menu UI. Skills over MCP is a separate extension, though, and client support varies; check the current support matrix rather than assuming every client supports it.

## Which MCP primitive fits each feature?

- **`list_notes` — tool.** The model chooses when to search account context, and it can request a bounded page using the cursor. It returns compact structured summaries rather than forcing every note into context.
- **`get_note` — tool.** The model chooses a specific note after discovering its ID, and the tool returns the full structured note. It remains useful when the model needs a targeted lookup or the client does not make resources easy to browse.
- **`create_note` — tool.** Saving a note changes state, so it belongs behind an explicit model-invoked operation with validated inputs and a result confirming what was saved.
- **`delete_note` — tool.** Deletion changes state and must be an explicit operation, not a side effect of reading a resource or selecting a prompt.
- **`note://{id}` — resource template.** It exposes each saved note as read-only context at a stable URI. The host or user can choose which note to attach; `resources/list` lets the host discover the available note URIs, and `resources/read` returns the note text.
- **`summarize_notes` — prompt.** It is a user-selected starting message for a repeatable summary workflow, with an optional category. The prompt tells the model which tools and resources to use; it does not fetch or modify notes itself.
- **`notifications/resources/list_changed` — resource-list notification, not a fourth primitive.** It tells listening clients to refresh their resource list after a successful create or delete. It does not carry note content or replace `resources/read`.

The features are in the right place; nothing needs to move. `get_note` overlaps with reading a note resource, but it returns structured note data and can be called by the model on demand, while the resource is browsable context the host or user chooses to attach. Keep both paths so clients and workflows can use whichever fits.

`src/badly-designed-tool.ts` is an isolated teaching example, not a live server feature: `createServer` never registers it. Its catch-all `notes` action would combine unrelated operations behind a loose schema, so the four focused tools in `src/index.ts` are the better design.

Learned: MCP has three primitives. The model picks tools, the app or user picks resources, and the user picks prompts. I made notes attachable as note://{id} resources and added a summarize_notes prompt, while keeping the tools as a fallback.
Hard: the list-changed notification can't be seen in claude.ai because it doesn't support subscriptions. I tested it with a subscriptions/listen stream in PowerShell.
Next: I'll learn how sign-in and per-user access work in step 4, so a resource can't be read by someone who doesn't own the note.