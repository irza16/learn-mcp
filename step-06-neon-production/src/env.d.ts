interface Env {
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    DATABASE_URL: string;
  }
}
