Live /mcp URL: https://learn-mcp-step-02.iz1.workers.dev/mcp

## What was built

Four notes tools: `list_notes`, `get_note`, `create_note`, and `delete_note`. They store notes in the Workers KV binding `NOTES`.

## Tool design choices

The four separate tools make each action clear instead of combining list, read, create, and delete behind one vague tool. Zod schemas constrain required fields, title and note length, UUIDs, pagination, and the `call`, `follow_up`, `pricing`, or `other` category. Read tools are annotated `readOnlyHint`; `delete_note` is marked `destructiveHint`. Each tool returns structured content alongside a short text summary. Missing notes return a message suggesting `list_notes`, and invalid inputs are rejected by schema validation with a field-specific error. Compared with the deliberately vague `notes` example in `src/badly-designed-tool.ts`, the tool names and descriptions make each action and its expected inputs clearer to the model.

## Testing

I tested all 5 prompts in Claude only (screenshots: `claude.png` plus the extra `claude-*.png` files). I did NOT test in ChatGPT.

Learned: The model only sees a tool's name, description and schema, so those decide whether it picks the right tool. Notes have to live in Workers KV, not in memory, because any copy of the Worker can answer the next call. Annotations like destructiveHint let the host ask before deleting.
Hard: The deploy and KV went smoothly, so the hard part was the concepts: why a Worker can't keep state in memory, and that KV is eventually consistent, so a write can take up to a minute to show up elsewhere.
Next: Step 3, resources and prompts. I also want to understand when to use KV versus a real database before step 5. 
