// Tenant resolution through the real /mcp gate. These tests use only the D1
// sign-in database, so they run without the Neon branch.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createWorkerAuth } from "../src/auth";
import { AUTH_ISSUER_URL, MCP_RESOURCE_URL } from "../src/auth-urls";
import { resolveTenant } from "../src/tenant";
import authMigration from "../migrations/0001_auth.sql?raw";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";

type McpBody = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[];
  };
  error?: { message?: string };
};

async function createAccessToken(userId: string, orgId: string) {
  const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
  const now = Math.floor(Date.now() / 1000);
  const result = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        orgId,
        iss: AUTH_ISSUER_URL,
        aud: MCP_RESOURCE_URL,
        azp: "tenant-test",
        scope: "mcp:tools",
        iat: now,
        exp: now + 3600,
      },
    },
  });
  return result.token;
}

async function addOrganization(metadata: string | null = null) {
  const orgId = `tenant-org-${crypto.randomUUID()}`;
  await env.AUTH_DB.prepare(
    'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "metadata") VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?)',
  ).bind(orgId, `Company ${orgId}`, orgId, metadata).run();
  return orgId;
}

async function addMember(orgId: string, role: string) {
  const userId = `tenant-user-${crypto.randomUUID()}`;
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).bind(userId, `User ${userId}`, `${userId}@example.test`).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(`member-${userId}`, orgId, userId, role).run();
  return userId;
}

function setRole(orgId: string, userId: string, role: string) {
  return env.AUTH_DB.prepare(
    'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
  ).bind(role, orgId, userId).run();
}

function removeMember(orgId: string, userId: string) {
  return env.AUTH_DB.prepare(
    'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
  ).bind(orgId, userId).run();
}

function postMcp(method: string, params: Record<string, unknown>, token: string) {
  return exports.default!.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: { protocolVersion: "2026-07-28", capabilities: {} } },
      }),
    }),
  );
}

async function readBody(response: Response): Promise<McpBody> {
  const text = await response.text();
  const data = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? text : data.slice("data: ".length)) as McpBody;
}

function callTool(name: string, args: Record<string, unknown>, token: string) {
  return postMcp("tools/call", { name, arguments: args }, token);
}

beforeAll(async () => {
  const existing = await env.AUTH_DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'")
    .first();
  if (existing === null) await env.AUTH_DB.exec(authMigration);
});

describe("resolveTenant", () => {
  it("resolves company, user, role and tier from membership and the tenants table (ignoring org metadata)", async () => {
    const orgId = await addOrganization('{"tier":"enterprise"}');
    const userId = await addMember(orgId, "member,admin");

    // Even when organization.metadata claims enterprise, tier comes only from the tenants table lookup.
    const sharedResult = await resolveTenant(
      env.AUTH_DB,
      { orgId, userId },
      "req-shared",
      async () => ({ tier: "shared", databaseBinding: "HYPERDRIVE" }),
    );
    expect(sharedResult).toEqual({
      ok: true,
      tenant: { orgId, userId, role: "admin", tier: "shared", requestId: "req-shared" },
    });

    const enterpriseResult = await resolveTenant(
      env.AUTH_DB,
      { orgId, userId },
      "req-1",
      async () => ({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" }),
    );
    expect(enterpriseResult).toEqual({
      ok: true,
      tenant: { orgId, userId, role: "admin", tier: "enterprise", requestId: "req-1" },
    });
  });

  it("refuses a user who is a member of a different company only", async () => {
    const orgA = await addOrganization();
    const orgB = await addOrganization();
    const userId = await addMember(orgA, "owner");
    const result = await resolveTenant(env.AUTH_DB, { orgId: orgB, userId }, "req-2");
    expect(result.ok).toBe(false);
  });

  it("refuses a role this server does not know", async () => {
    const orgId = await addOrganization();
    const userId = await addMember(orgId, "superuser");
    const result = await resolveTenant(env.AUTH_DB, { orgId, userId }, "req-3");
    expect(result.ok).toBe(false);
  });
});

describe("tenant gate on /mcp", () => {
  it("refuses a removed member's token on the next call", async () => {
    const orgId = await addOrganization();
    const userId = await addMember(orgId, "member");
    const token = await createAccessToken(userId, orgId);

    const before = await postMcp("tools/list", {}, token);
    expect(before.status).toBe(200);

    await removeMember(orgId, userId);

    // The token is still valid for an hour, but the membership is gone.
    const after = await callTool("list_orders", {}, token);
    expect(after.status).toBe(403);
    const body = await after.json<{ error_description: string }>();
    expect(body.error_description).toContain("Forbidden (403)");
    expect(body.error_description).toContain("no longer a member");
  });

  it("refuses a token for a company the user never joined", async () => {
    const orgA = await addOrganization();
    const orgB = await addOrganization();
    const userId = await addMember(orgA, "owner");
    const token = await createAccessToken(userId, orgB);

    const response = await postMcp("tools/list", {}, token);
    expect(response.status).toBe(403);
  });

  it("refuses an admin tool once the admin is demoted", async () => {
    const orgId = await addOrganization();
    const userId = await addMember(orgId, "admin");
    const token = await createAccessToken(userId, orgId);

    const asAdmin = await readBody(await callTool("list_company_members", {}, token));
    expect(asAdmin.result?.isError).not.toBe(true);
    expect(asAdmin.result?.structuredContent?.members).toEqual([
      expect.objectContaining({ userId, role: "admin" }),
    ]);

    await setRole(orgId, userId, "member");

    // Same token, same company: still a member, but the role is read fresh.
    const asMember = await readBody(await callTool("list_company_members", {}, token));
    expect(asMember.result?.isError).toBe(true);
    expect(asMember.result?.content?.[0]?.text).toContain("Forbidden (403)");
    expect(asMember.result?.content?.[0]?.text).toContain("only a company admin");
  });

  it("ignores a tool argument that names another company", async () => {
    const orgA = await addOrganization();
    const orgB = await addOrganization();
    const adminA = await addMember(orgA, "admin");
    const userB = await addMember(orgB, "member");
    const token = await createAccessToken(adminA, orgA);

    for (const args of [
      { org_id: orgB },
      { orgId: orgB, user_id: userB },
      { organizationId: orgB },
    ]) {
      const body = await readBody(await callTool("list_company_members", args, token));
      if (body.result?.isError === true || body.error !== undefined) continue;
      // If the call is not rejected, it must still answer for company A only.
      const members = body.result?.structuredContent?.members as { userId: string }[];
      expect(members.map(({ userId }) => userId)).toEqual([adminA]);
    }
  });

  it("offers no tool that takes a company or user ID as input", async () => {
    const orgId = await addOrganization();
    const userId = await addMember(orgId, "owner");
    const token = await createAccessToken(userId, orgId);

    const body = await readBody(await postMcp("tools/list", {}, token));
    const tools = body.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    const forbidden = /^(org|organization|company|tenant|user|member)[_-]?id$/i;
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema?.properties ?? {})) {
        expect(property, `${tool.name} takes ${property}`).not.toMatch(forbidden);
      }
    }
  });
});
