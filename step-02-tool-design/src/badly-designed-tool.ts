import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Kept separate from src/index.ts so the example is never exposed by the live server.
export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        text: z.string().optional(),
      }).passthrough(),
    },
    async () => ({
      content: [{ type: "text", text: "Done." }],
    }),
  );
}
