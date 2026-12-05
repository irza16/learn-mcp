import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("stateless MCP handler", () => {
  it("keeps concurrent greet calls isolated", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Learner ${index}`);
    const responses = await Promise.all(
      names.map(async (name, id) => {
        const response = await exports.default.fetch(
          new Request("https://worker.test/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: {
                name: "greet",
                arguments: { name },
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
        const body: unknown = JSON.parse(
          data === undefined ? responseText : data.slice("data: ".length),
        );
        return { body, name };
      }),
    );

    for (const { body, name } of responses) {
      expect(body).toMatchObject({
        result: {
          content: [{ type: "text", text: `Hello, ${name}!` }],
        },
      });
    }
  });
});
