import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-22",
		entrypoint: "src/index.ts",
		env: {
			AUTH_ORIGIN: bindings.text("https://learn-mcp-step-08.iz1.workers.dev"),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "2b91b5e2-5480-49e5-9201-e94a7dca69cb",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "REPLACE_WITH_STEP_08_HYPERDRIVE_ID",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "REPLACE_WITH_STEP_08_HYPERDRIVE_ENTERPRISE_ID",
			}),
			SETTINGS_KV: bindings.kv({
				id: "d2f16309ffdd47d9a6ce9ff4ab1be1af",
			}),
		},
	},
});
