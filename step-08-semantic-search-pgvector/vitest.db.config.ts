import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "tests/connector-role.test.ts",
      "tests/gaps.test.ts",
      "tests/matrix.test.ts",
      "tests/query-check.test.ts",
    ],
    testTimeout: 30000,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
  },
});
