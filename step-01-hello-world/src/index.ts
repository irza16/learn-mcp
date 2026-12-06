import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for the person named. Use when the user asks to greet or say hello to someone.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The person's name"),
      }),
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}!` }],
    }),
  );

  const timeZoneSchema = z.string().refine(
    (timeZone) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone });
        return true;
      } catch (error) {
        if (error instanceof RangeError) {
          return false;
        }
        throw error;
      }
    },
    { message: "Use a valid IANA time zone, such as Asia/Karachi." },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time in an optional IANA time zone. Defaults to UTC. Use when the user asks what time or date it is, in any city or time zone.",
      inputSchema: z.object({
        timezone: timeZoneSchema
          .optional()
          .describe("An IANA time zone, such as Asia/Karachi. Defaults to UTC."),
      }),
    },
    async ({ timezone }) => ({
      content: [
        {
          type: "text",
          text: new Intl.DateTimeFormat("en-US", {
            dateStyle: "full",
            timeStyle: "long",
            timeZone: timezone ?? "UTC",
          }).format(new Date()),
        },
      ],
    }),
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
