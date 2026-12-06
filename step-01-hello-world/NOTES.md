https://learn-mcp-step-01.iz1.workers.dev/mcp

# Step 01 server notes

Run these commands from `step-01-hello-world/`:

```bash
npm install
npm run dev
```

The local MCP endpoint is `http://localhost:8787/mcp`. To test the Worker, run `npm test`; to regenerate Worker types and check TypeScript, run `npm run typecheck`.

To deploy the Worker to Cloudflare, first authenticate Wrangler with `npx wrangler login`, then run:

```bash
npm run deploy
```

The deployed MCP endpoint is the URL at the top of this file. This server currently has no authentication.

## Reflection
- **What I learned:** I learned how a stateless MCP server works and how to build one on Cloudflare Workers: the handler is created once, a fresh McpServer is built for every request, and no state is kept between calls. I also learned how to test it locally with the Inspector, deploy it with Wrangler, and connect it to Claude and ChatGPT.
- **What was hard and how I got past it:** The commands and all the separate places to check were the hardest part: Wrangler, the Inspector, the live URL and the Claude connector. Two bugs taught me the most. The compatibility date has to be in UTC, and my Karachi date was ahead of it. The connector also needs the full `/mcp` URL, or it gets a 404. I fixed both by reading the error messages and checking each layer on its own, starting with the Inspector.
- **What I'll learn next on my own:** How to design better tools, with clearer schemas, descriptions and error messages so the model picks and fills them correctly. I also want to learn how to store data properly (KV, D1, Neon), since the server itself remembers nothing.
