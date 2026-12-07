import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    resources?: { uri: string; name: string; description?: string; mimeType?: string }[];
    contents?: { uri: string; text?: string; mimeType?: string }[];
    messages?: { role: string; content: { type: string; text?: string } }[];
    description?: string;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { message?: string };
};

async function callMcp(method: string, params: Record<string, unknown>): Promise<ToolCallResult> {
  const response = await exports.default.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            protocolVersion: "2026-07-28",
            capabilities: {},
          },
        },
      }),
    }),
  );

  expect(response.status).toBe(200);
  const responseText = await response.text();
  const data = responseText
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? responseText : data.slice("data: ".length)) as ToolCallResult;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  return callMcp("tools/call", { name, arguments: args });
}

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note in KV", async () => {
    let noteId: string | undefined;

    try {
      const created = await callTool("create_note", {
        title: "Karachi Foods price list",
        content: "Ali asked for a price list on Friday.",
        category: "pricing",
      });
      expect(created.result?.isError).not.toBe(true);

      const createdNote = created.result?.structuredContent?.note as
        | { id: string; title: string; content: string; category: string }
        | undefined;
      expect(createdNote).toMatchObject({
        title: "Karachi Foods price list",
        content: "Ali asked for a price list on Friday.",
        category: "pricing",
      });
      noteId = createdNote?.id;
      expect(noteId).toBeDefined();

      const listed = await callTool("list_notes", {});
      const listContent = listed.result?.structuredContent as
        | { notes: { id: string }[]; nextCursor: string | null }
        | undefined;
      expect(listContent?.notes.some((note) => note.id === noteId)).toBe(true);

      const fetched = await callTool("get_note", { id: noteId });
      expect(fetched.result?.structuredContent?.note).toMatchObject({
        id: noteId,
        title: "Karachi Foods price list",
      });

      const deleted = await callTool("delete_note", { id: noteId });
      expect(deleted.result?.structuredContent).toEqual({ id: noteId, deleted: true });

      const missing = await callTool("get_note", { id: noteId });
      expect(missing.result?.isError).toBe(true);
      expect(missing.result?.content?.[0]?.text).toContain("Use list_notes");

      const missingDelete = await callTool("delete_note", { id: noteId });
      expect(missingDelete.result?.isError).toBe(true);
      expect(missingDelete.result?.content?.[0]?.text).toContain("Use list_notes");
    } finally {
      if (noteId !== undefined) {
        await env.NOTES.delete(`note:${noteId}`);
      }
    }
  }, 15000);

  it("rejects a note with an invalid category", async () => {
    const invalid = await callTool("create_note", {
      title: "Invalid category",
      content: "This should not be saved.",
      category: "urgent",
    });

    const message = invalid.result?.content?.map(({ text }) => text ?? "").join("\n")
      ?? invalid.error?.message;
    expect(message?.toLowerCase()).toContain("category");
    expect(message).toContain("call");
  });
});

describe("note resources", () => {
  it("lists notes and reads their text by URI", async () => {
    const note = {
      id: crypto.randomUUID(),
      title: "Resource test note",
      content: "Follow up about the delivery schedule.",
      category: "follow_up",
      createdAt: new Date().toISOString(),
    };
    await env.NOTES.put(`note:${note.id}`, JSON.stringify(note));

    try {
      const listed = await callMcp("resources/list", {});
      const resources = listed.result?.resources;
      expect(resources).toContainEqual(expect.objectContaining({
        uri: `note://${note.id}`,
        name: note.title,
        description: "Sales note in the follow_up category.",
        mimeType: "text/plain",
      }));

      const read = await callMcp("resources/read", { uri: `note://${note.id}` });
      const contents = read.result?.contents;
      expect(contents).toEqual([{
        uri: `note://${note.id}`,
        mimeType: "text/plain",
        text: `${note.title}\nCategory: follow_up\n\n${note.content}`,
      }]);
    } finally {
      await env.NOTES.delete(`note:${note.id}`);
    }
  });

  it("returns a resource-not-found error for an unknown note", async () => {
    const missing = await callMcp("resources/read", {
      uri: `note://${crypto.randomUUID()}`,
    });
    expect(missing.error?.message).toContain("Resource not found");
  });
});

describe("summarize_notes prompt", () => {
  it("uses note tools and resources and applies the optional category", async () => {
    const prompt = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { category: "pricing" },
    });
    const text = prompt.result?.messages?.[0]?.content.text;

    expect(prompt.error).toBeUndefined();
    expect(text).toContain('"pricing" category');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
    expect(text).toContain("get_note");
  });

  it("summarizes all categories when the optional argument is omitted", async () => {
    const prompt = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    const text = prompt.result?.messages?.[0]?.content.text;

    expect(prompt.error).toBeUndefined();
    expect(text).toContain("Summarize the saved sales notes.");
    expect(text).not.toContain("undefined category");
  });
});
