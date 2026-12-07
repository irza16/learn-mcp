import { env } from "cloudflare:workers";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const noteCategorySchema = z.enum(["call", "follow_up", "pricing", "other"]);

const noteSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(2000),
  category: noteCategorySchema,
  createdAt: z.string().datetime(),
});

const noteSummarySchema = noteSchema.omit({ content: true });
const noteIdSchema = z.string().uuid();

const listNotesInputSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20).describe(
    "Maximum number of notes to return. Defaults to 20; the hard maximum is 50.",
  ),
  cursor: z.string().min(1).max(2048).optional().describe(
    "Opaque cursor returned by the previous list_notes call. Omit for the first page.",
  ),
});

const listNotesOutputSchema = z.object({
  notes: z.array(noteSummarySchema),
  nextCursor: z.string().nullable(),
});

const getNoteInputSchema = z.object({
  id: z.string().uuid().describe("The UUID returned when the note was created or listed."),
});

const getNoteOutputSchema = z.object({
  note: noteSchema,
});

const createNoteInputSchema = z.object({
  title: z.string().trim().min(1).max(120).describe(
    "Short title for the sales note, up to 120 characters.",
  ),
  content: z.string().trim().min(1).max(2000).describe(
    "The note text, up to 2,000 characters. Include only details the user wants saved.",
  ),
  category: noteCategorySchema.default("other").describe(
    "Note category: call, follow_up, pricing, or other. Defaults to other.",
  ),
});

const createNoteOutputSchema = z.object({
  note: noteSchema,
});

const deleteNoteInputSchema = z.object({
  id: z.string().uuid().describe("The UUID of the saved note to permanently delete."),
});

const deleteNoteOutputSchema = z.object({
  id: z.string().uuid(),
  deleted: z.boolean(),
});

const noteKey = (id: string) => `note:${id}`;

async function listAllNotes() {
  const notes: z.infer<typeof noteSchema>[] = [];
  let cursor: string | undefined;

  while (true) {
    const page = await env.NOTES.list({
      prefix: "note:",
      limit: 1000,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const storedNotes = await Promise.all(
      page.keys.map(async ({ name }) => ({
        key: name,
        value: await env.NOTES.get<unknown>(name, "json"),
      })),
    );

    for (const { key, value } of storedNotes) {
      if (value === null) continue;
      const parsed = noteSchema.safeParse(value);
      if (!parsed.success) {
        throw new Error(`Saved note at ${key} is unreadable; inspect or remove that KV record.`);
      }
      notes.push(parsed.data);
    }

    if (page.list_complete) return notes;
    if (page.cursor === undefined) {
      throw new Error("KV returned an incomplete note list without a continuation cursor.");
    }
    cursor = page.cursor;
  }
}

async function readNote(uri: URL, id: string) {
  if (!noteIdSchema.safeParse(id).success) {
    throw new ResourceNotFoundError(uri.href);
  }

  const value = await env.NOTES.get<unknown>(noteKey(id), "json");
  if (value === null) throw new ResourceNotFoundError(uri.href);

  const parsed = noteSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Saved note ${id} is unreadable; inspect or remove its KV record.`);
  }
  return parsed.data;
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => ({
        resources: (await listAllNotes()).map((note) => ({
          uri: `note://${note.id}`,
          name: note.title,
          description: `Sales note in the ${note.category} category.`,
          mimeType: "text/plain",
        })),
      }),
    }),
    {
      title: "Sales notes",
      description: "Read a saved sales note by its UUID.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      if (typeof id !== "string") throw new ResourceNotFoundError(uri.href);
      const note = await readNote(uri, id);
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: `${note.title}\nCategory: ${note.category}\n\n${note.content}`,
        }],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize sales notes",
      description: "Summarize saved sales notes, optionally limited to one category.",
      argsSchema: z.object({
        category: noteCategorySchema.optional().describe(
          "Optional note category to summarize: call, follow_up, pricing, or other.",
        ),
      }),
    },
    ({ category }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `Summarize the saved sales notes${category === undefined ? "" : ` in the "${category}" category`}.`,
            "Use the list_notes tool to find notes and their categories, following every page cursor until the list is complete.",
            "For each matching note, read its note://{id} resource to get the full text; use get_note if you need its structured fields.",
            "Base the summary only on notes you actually read. Group related account context, call out follow-ups or pricing requests, and say when there are no matching notes.",
          ].join("\n\n"),
        },
      }],
    }),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List sales notes",
      description:
        "List saved sales-rep notes for finding a note or reviewing recent account context. Returns note IDs, titles, categories and creation times, not full note text; use get_note to read one note. Results are paginated.",
      inputSchema: listNotesInputSchema,
      outputSchema: listNotesOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list({
        prefix: "note:",
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });

      const storedNotes = await Promise.all(
        page.keys.map(async ({ name }) => ({
          key: name,
          value: await env.NOTES.get<unknown>(name, "json"),
        })),
      );
      const notes: z.infer<typeof noteSummarySchema>[] = [];

      for (const { key, value } of storedNotes) {
        const parsed = noteSchema.safeParse(value);
        if (!parsed.success) {
          return toolError(
            `Saved note at ${key} is unreadable. It was not included; inspect or remove that KV record before retrying.`,
          );
        }
        notes.push(noteSummarySchema.parse(parsed.data));
      }

      const nextCursor = page.list_complete ? null : page.cursor;
      const summary = notes.length === 0
        ? "No saved notes found."
        : `Found ${notes.length} saved note${notes.length === 1 ? "" : "s"}.${nextCursor === null ? "" : " More notes are available on the next page."} Use get_note with an ID to read a note.`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { notes, nextCursor },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a sales note",
      description:
        "Read the full text of one saved sales-rep note by its UUID. Use when the user asks for a particular note or needs the details behind an item returned by list_notes.",
      inputSchema: getNoteInputSchema,
      outputSchema: getNoteOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }) => {
      const value = await env.NOTES.get<unknown>(noteKey(id), "json");
      if (value === null) {
        return toolError(`No saved note has ID ${id}. Use list_notes to find an existing note.`);
      }

      const parsed = noteSchema.safeParse(value);
      if (!parsed.success) {
        return toolError(`Saved note ${id} is unreadable. Inspect or remove its KV record before retrying.`);
      }

      return {
        content: [{
          type: "text",
          text: `${parsed.data.title} (${parsed.data.category}): ${parsed.data.content}`,
        }],
        structuredContent: { note: parsed.data },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a sales note",
      description:
        "Save a sales-rep note with a short title, note text and category. Use when the user asks to record or remember account context, such as a customer call or a pricing request. Returns the new note and its UUID.",
      inputSchema: createNoteInputSchema,
      outputSchema: createNoteOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, content, category }) => {
      const note = noteSchema.parse({
        id: crypto.randomUUID(),
        title,
        content,
        category,
        createdAt: new Date().toISOString(),
      });
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
      handler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Created note "${note.title}" with ID ${note.id}.` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a sales note",
      description:
        "Permanently remove one saved sales-rep note by its UUID. Use for an explicit request to delete a particular note; this tool does not edit or archive notes.",
      inputSchema: deleteNoteInputSchema,
      outputSchema: deleteNoteOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const value = await env.NOTES.get(key);
      if (value === null) {
        return toolError(`No saved note has ID ${id}. Use list_notes to find an existing note.`);
      }

      await env.NOTES.delete(key);
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
