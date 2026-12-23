interface Env {
  AI: Ai;
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE: Hyperdrive;
  POLICY_SIMILARITY_THRESHOLD?: string;
  SETTINGS_KV: KVNamespace;
  USE_TEST_EMBEDDER?: string;
}

declare namespace Cloudflare {
  interface Env {
    AI: Ai;
    AUTH_DB: D1Database;
    BETTER_AUTH_SECRET: string;
    HYPERDRIVE: Hyperdrive;
    HYPERDRIVE_ENTERPRISE: Hyperdrive;
    POLICY_SIMILARITY_THRESHOLD?: string;
    SETTINGS_KV: KVNamespace;
    USE_TEST_EMBEDDER?: string;
  }
}
