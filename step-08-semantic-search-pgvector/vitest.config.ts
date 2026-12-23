import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const UNCONFIGURED_ENTERPRISE_URL =
  "postgres://unconfigured:unconfigured@127.0.0.1:1/unconfigured";

const configuredEnterpriseUrl =
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE?.trim() ||
  process.env.ENTERPRISE_DEV_URL?.trim() ||
  "";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
  configuredEnterpriseUrl || UNCONFIGURED_ENTERPRISE_URL;

export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
      "tests/connector-role.test.ts",
      "tests/gaps.test.ts",
      "tests/matrix.test.ts",
      "tests/query-check.test.ts",
    ],
  },
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
          ENTERPRISE_DB_CONFIGURED: configuredEnterpriseUrl.length > 0,
          POLICY_SIMILARITY_THRESHOLD: "0.2",
          USE_TEST_EMBEDDER: "true",
        },
      },
    }),
  ],
});
