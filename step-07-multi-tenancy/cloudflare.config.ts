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
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "e7ad23e0b64c47e3b21242a8b1acf6e3",
			}),
			SETTINGS_KV: bindings.kv({
				id: "df75aeecfe7e46c2b682c8b9274ed726",
			}),
		},
	},
});
