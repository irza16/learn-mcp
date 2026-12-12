export const AUTH_BASE_PATH = "/api/auth";
export const AUTH_ORIGIN = process.env.AUTH_ORIGIN;

if (!AUTH_ORIGIN) {
  throw new Error("AUTH_ORIGIN must be set to the canonical Worker origin.");
}

const authOrigin = new URL(AUTH_ORIGIN);

if (
  authOrigin.pathname !== "/" ||
  authOrigin.search ||
  authOrigin.hash ||
  (authOrigin.protocol !== "https:" &&
    authOrigin.hostname !== "localhost" &&
    authOrigin.hostname !== "127.0.0.1" &&
    authOrigin.hostname !== "[::1]")
) {
  throw new Error("AUTH_ORIGIN must be an origin using HTTPS, or a loopback HTTP origin for local development.");
}

export const AUTH_ISSUER_URL = new URL(AUTH_BASE_PATH, authOrigin).href;
export const MCP_RESOURCE_URL = new URL("/mcp", authOrigin).href;
