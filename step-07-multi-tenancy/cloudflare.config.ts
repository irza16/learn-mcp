import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		env: {
			AUTH_ORIGIN: bindings.text("https://learn-mcp-step-07.iz1.workers.dev"),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-07-auth",
				id: "3d80d072-d739-4081-88c1-3b2391812bfe",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "1186ae2882e1412280a244e9f88a9c88",
			}),
		},
	},
});
