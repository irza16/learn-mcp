import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { message?: string };
};

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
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
        method: "tools/call",
        params: {
          name,
          arguments: args,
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
  });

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
