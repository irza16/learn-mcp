# Bad and good notes tool design

| Design choice | Bad example: `notes` | Good example: `create_note` |
| --- | --- | --- |
| Name | Vague; could mean any notes action. | Names a specific action and matches a request to save a note. |
| Description | Missing, so the model has no guidance on what it does or when to use it. | Explains when to save sales context and what the result contains. |
| Schema | Optional `action`, `id`, and `text` accept ambiguous or incomplete calls; `.passthrough()` accepts unknown fields. | Requires a title and content with length limits, and constrains category to `call`, `follow_up`, `pricing`, or `other`. |
| Annotations | Not provided, so the host cannot distinguish reads from writes. | Declares the tool is not read-only and does not delete data. |
| Error handling | Always returns “Done.”, even though no action is performed; the model cannot tell success from failure. | Input validation rejects unsupported values, and the other tools return actionable guidance when a note is missing. |

The good version is more likely to be selected for the right request because its action-oriented name, clear description, and narrow schema make its purpose and required arguments explicit. Separate tools for listing, reading, creating, and deleting also prevent the model from guessing which operation a generic `notes` tool should perform.
