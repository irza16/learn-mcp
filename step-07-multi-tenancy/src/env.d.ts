interface Env {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE: Hyperdrive;
  SETTINGS_KV: KVNamespace;
}

declare namespace Cloudflare {
  interface Env {
    AUTH_DB: D1Database;
    BETTER_AUTH_SECRET: string;
    HYPERDRIVE: Hyperdrive;
    HYPERDRIVE_ENTERPRISE: Hyperdrive;
    SETTINGS_KV: KVNamespace;
  }
}
