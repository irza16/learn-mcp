interface Env {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  HYPERDRIVE: Hyperdrive;
}

declare namespace Cloudflare {
  interface Env {
    AUTH_DB: D1Database;
    BETTER_AUTH_SECRET: string;
    HYPERDRIVE: Hyperdrive;
  }
}
